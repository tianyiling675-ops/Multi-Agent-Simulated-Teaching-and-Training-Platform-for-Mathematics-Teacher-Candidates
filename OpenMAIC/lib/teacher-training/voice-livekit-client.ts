'use client';

import {
  LocalAudioTrack,
  Room,
  RoomEvent,
  Track,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import {
  LIVEKIT_DATA_TOPIC,
  createLiveKitDataDecoder,
  encodeLiveKitDataChunks,
} from './voice-livekit-codec';
import type { VoiceCloseResult, VoiceStatus } from './voice-client';

type GatewayMessage = {
  type: string;
  id?: string;
  data?: string;
  text?: string;
  message?: string;
  saved?: boolean;
  studentId?: string;
  epoch?: number;
  decisionId?: string;
  transportEpoch?: number;
  state?: VoiceStatus['understanding'];
  index?: number;
  seq?: number;
  interrupted?: boolean;
  students?: ({ id: string; phase: NonNullable<VoiceStatus['students']>[string] } | string)[];
};

export interface LiveKitVoiceGrant {
  url: string;
  token: string;
  roomName: string;
  ticket: string;
}

export interface LiveKitVoiceHandle {
  stop: (error?: string) => Promise<void>;
  setMicrophoneMuted: (muted: boolean) => void;
  submitText: (
    text: string,
    intent: 'explain' | 'question' | 'check',
    id?: string,
    intentSource?: 'teacher' | 'default',
  ) => Promise<void>;
  callStudent: (studentId: string) => void;
  refresh: () => void;
  setDisplayPending: (pending: boolean, keepSpeaking?: boolean) => void;
  retryStudent: (studentId: string) => void;
  interrupt: () => void;
}

export function attachLiveKitTeacherVoice(
  grant: LiveKitVoiceGrant,
  media: MediaStream,
  callbacks: {
    update: (status: Partial<VoiceStatus>) => void;
    saved: () => void;
    notice: (text: string) => void;
    closed: (error?: string, result?: VoiceCloseResult) => void;
  },
  initialState: {
    microphoneMuted: boolean;
    displayPending: boolean;
    displaySequence: number;
    displayReadyWanted: boolean;
  },
): LiveKitVoiceHandle {
  const room = new Room({ adaptiveStream: false, dynacast: false });
  const audioEl = document.createElement('audio');
  audioEl.autoplay = true;
  audioEl.setAttribute('playsinline', 'true');
  audioEl.style.display = 'none';
  document.body.appendChild(audioEl);

  let ready = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let acknowledged = false;
  let saved = false;
  let started = false;
  let closeResult: VoiceCloseResult = 'not_started';
  let floorRevoked = false;
  let playbackHeld = false;
  let activeResponseId: string | undefined;
  let transportEpoch: number | undefined;
  let floorEpoch = -1;
  let microphoneMuted = initialState.microphoneMuted;
  let displayPending = initialState.displayPending;
  let displaySequence = initialState.displaySequence;
  let displayReadyWanted = initialState.displayReadyWanted;
  let retainedDisplayOutput: string | undefined;
  let deferredCallStudent: string | undefined;
  let pendingCall:
    | { studentId: string; sentAt: number; timer: ReturnType<typeof setTimeout> }
    | undefined;
  let localAudioTrack: LocalAudioTrack | undefined;
  let attachedRemoteTrack: RemoteTrack | undefined;
  let startRetryTimer: ReturnType<typeof setInterval> | undefined;
  let connectTimeout: ReturnType<typeof setTimeout> | undefined;
  let resolveCloseWait: (() => void) | undefined;

  const responseIdentities = new Map<string, { studentId: string; epoch: number }>();
  const textRequests = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  let publishChain = Promise.resolve();

  const clearPendingCall = (clearUi = true) => {
    if (pendingCall) {
      clearTimeout(pendingCall.timer);
      pendingCall = undefined;
    }
    if (clearUi && !closed) callbacks.update({ callingStudentId: undefined });
  };

  function sendData(message: object) {
    if (closed || room.state !== 'connected') return;
    let chunks: Uint8Array<ArrayBuffer>[];
    try {
      chunks = encodeLiveKitDataChunks(message);
    } catch {
      return;
    }
    publishChain = publishChain
      .then(async () => {
        for (const chunk of chunks) {
          if (room.state !== 'connected') break;
          await room.localParticipant.publishData(chunk, {
            reliable: true,
            topic: LIVEKIT_DATA_TOPIC,
          });
        }
      })
      .catch(() => {});
  }

  function sendStart() {
    if (ready || closed || room.state !== 'connected') return;
    sendData({
      type: 'start',
      protocol: 'classroom-v2',
      ticket: grant.ticket,
      recoverablePlayback: true,
      sentencePlayback: true,
    });
  }

  function silenceRemoteOutput() {
    audioEl.muted = true;
    activeResponseId = undefined;
    playbackHeld = false;
  }

  function cleanupMedia() {
    if (startRetryTimer) {
      clearInterval(startRetryTimer);
      startRetryTimer = undefined;
    }
    if (connectTimeout) {
      clearTimeout(connectTimeout);
      connectTimeout = undefined;
    }
    if (attachedRemoteTrack) {
      try {
        attachedRemoteTrack.detach(audioEl);
      } catch {
        // Ignore detach errors during teardown.
      }
      attachedRemoteTrack = undefined;
    }
    if (localAudioTrack) {
      try {
        localAudioTrack.stop();
      } catch {
        // Ignore stop errors.
      }
      localAudioTrack = undefined;
    }
    media.getTracks().forEach((track) => track.stop());
    audioEl.pause();
    audioEl.srcObject = null;
    audioEl.remove();
  }

  function stop(error?: string) {
    if (closing) return closing;
    closed = true;
    clearPendingCall(false);
    if (startRetryTimer) {
      clearInterval(startRetryTimer);
      startRetryTimer = undefined;
    }
    if (connectTimeout) {
      clearTimeout(connectTimeout);
      connectTimeout = undefined;
    }
    for (const request of textRequests.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('语音连接已结束，补充文字尚未确认保存。'));
    }
    textRequests.clear();
    silenceRemoteOutput();
    if (localAudioTrack) {
      void localAudioTrack.mute().catch(() => {});
    }
    media.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    callbacks.update({
      phase: 'closing',
      closeReason: error,
      playback: undefined,
      hands: [],
      questionHands: [],
      studentCaption: '',
    });

    closing = (async () => {
      if (started && room.state === 'connected' && !acknowledged) {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            resolveCloseWait = undefined;
            reject(new Error('结束通话时未收到保存确认，请先恢复课堂再切换学生。'));
          }, 20_000);
          resolveCloseWait = () => {
            clearTimeout(timeout);
            resolveCloseWait = undefined;
            if (acknowledged && saved) resolve();
            else reject(new Error('通话记录尚未确认完整保存，请检查课堂记录后恢复课堂。'));
          };
          const chunks = encodeLiveKitDataChunks({ type: 'hangup' });
          publishChain = publishChain
            .then(async () => {
              for (const chunk of chunks) {
                if (room.state !== 'connected') break;
                await room.localParticipant.publishData(chunk, {
                  reliable: true,
                  topic: LIVEKIT_DATA_TOPIC,
                });
              }
            })
            .catch(() => {});
        }).finally(async () => {
          cleanupMedia();
          await room.disconnect().catch(() => {});
        });
      } else {
        cleanupMedia();
        await room.disconnect().catch(() => {});
        if (started && !(acknowledged && saved)) {
          throw new Error('通话记录尚未确认完整保存，请检查课堂记录后恢复课堂。');
        }
      }
    })();

    void closing.then(
      () => callbacks.closed(error, closeResult),
      (cause: Error) =>
        callbacks.closed(error ? `${error} ${cause.message}` : cause.message, 'unconfirmed'),
    );
    return closing;
  }

  const decodeData = createLiveKitDataDecoder<GatewayMessage>((message) => {
    if (message.type === 'closed') {
      acknowledged = true;
      saved = message.saved === true;
      closeResult = saved ? 'saved' : 'unconfirmed';
      resolveCloseWait?.();
      if (!closed) void stop();
      return;
    }
    if (closed) return;
    if (message.type === 'display-synced' && message.seq === displaySequence) {
      displayPending = false;
      retainedDisplayOutput = undefined;
      if (deferredCallStudent) {
        sendData({ type: 'call-on', studentId: deferredCallStudent });
        deferredCallStudent = undefined;
      }
      return;
    }
    if (
      displayPending &&
      message.id !== retainedDisplayOutput &&
      [
        'response',
        'student-caption',
        'sentence-end',
        'response-end',
        'playback-done',
        'resume',
      ].includes(message.type)
    ) {
      return;
    }
    if (message.transportEpoch !== undefined) {
      if (transportEpoch !== undefined && transportEpoch !== message.transportEpoch) return;
      transportEpoch = message.transportEpoch;
    }
    if (
      [
        'student-caption',
        'response-end',
        'sentence-end',
        'playback-done',
        'cut',
        'hold',
        'resume',
      ].includes(message.type)
    ) {
      const identity = message.id && responseIdentities.get(message.id);
      if (
        !identity ||
        identity.studentId !== message.studentId ||
        identity.epoch !== message.epoch
      ) {
        return;
      }
    }

    switch (message.type) {
      case 'understanding':
        if (message.state) callbacks.update({ understanding: message.state });
        break;
      case 'teacher-text-saved': {
        const request = message.id && textRequests.get(message.id);
        if (request && message.id) {
          clearTimeout(request.timer);
          textRequests.delete(message.id);
          request.resolve();
        }
        break;
      }
      case 'question-hands':
        if (Array.isArray(message.students)) {
          callbacks.update({
            questionHands: message.students.filter((id): id is string => typeof id === 'string'),
          });
        }
        break;
      case 'hands':
        if (Array.isArray(message.students)) {
          callbacks.update({
            hands: message.students.filter((id): id is string => typeof id === 'string'),
          });
        }
        break;
      case 'roster':
        if (Array.isArray(message.students)) {
          const students = Object.fromEntries(
            message.students
              .filter(
                (s): s is { id: string; phase: NonNullable<VoiceStatus['students']>[string] } =>
                  typeof s !== 'string',
              )
              .map((s) => [s.id, s.phase]),
          );
          const callingPhase = pendingCall ? students[pendingCall.studentId] : undefined;
          if (callingPhase && callingPhase !== 'listening' && callingPhase !== 'connecting') {
            clearPendingCall(true);
          }
          callbacks.update({ students });
        }
        break;
      case 'selected':
        floorRevoked = false;
        callbacks.update({ studentId: message.studentId });
        break;
      case 'ready': {
        const firstReady = !ready;
        ready = true;
        if (startRetryTimer) {
          clearInterval(startRetryTimer);
          startRetryTimer = undefined;
        }
        clearPendingCall(true);
        if (firstReady && microphoneMuted) sendData({ type: 'mic-muted', muted: true });
        if (firstReady && displayPending) {
          sendData({ type: 'display-pending', seq: displaySequence });
          if (displayReadyWanted) sendData({ type: 'display-ready', seq: displaySequence });
        } else if (firstReady && displayReadyWanted) {
          sendData({ type: 'context' });
        }
        callbacks.update({ phase: 'ready' });
        break;
      }
      case 'listening':
        floorRevoked = false;
        callbacks.update({ phase: playbackHeld ? 'holding' : 'listening', teacherCaption: '' });
        break;
      case 'thinking':
        callbacks.update({ phase: playbackHeld ? 'holding' : 'thinking' });
        break;
      case 'teacher-caption':
      case 'teacher-final':
        callbacks.update({ teacherCaption: message.text ?? '' });
        break;
      case 'response':
        if (floorRevoked) break;
        if (!message.studentId || !Number.isInteger(message.epoch) || message.epoch! < floorEpoch) {
          break;
        }
        floorEpoch = message.epoch!;
        if (message.id) {
          responseIdentities.set(message.id, {
            studentId: message.studentId,
            epoch: floorEpoch,
          });
          activeResponseId = message.id;
        }
        playbackHeld = false;
        audioEl.muted = false;
        clearPendingCall(true);
        callbacks.update({
          phase: 'speaking',
          studentCaption: '',
          studentId: message.studentId,
          playback: { studentId: message.studentId, phase: 'playing' },
        });
        break;
      case 'student-caption':
        if (message.id && message.id === activeResponseId) {
          callbacks.update({ studentCaption: message.text ?? '' });
        }
        break;
      case 'hold':
        if (message.id && message.id === activeResponseId) {
          playbackHeld = true;
          audioEl.muted = true;
          const studentId = responseIdentities.get(message.id)?.studentId;
          callbacks.update({
            phase: 'holding',
            ...(studentId ? { playback: { studentId, phase: 'holding' } } : {}),
          });
        }
        break;
      case 'resume':
        if (message.id && message.id === activeResponseId) {
          playbackHeld = false;
          audioEl.muted = false;
          const studentId = responseIdentities.get(message.id)?.studentId;
          callbacks.update({
            phase: 'speaking',
            ...(studentId ? { playback: { studentId, phase: 'playing' } } : {}),
          });
        }
        break;
      case 'cut':
      case 'playback-done':
        if (message.id) {
          responseIdentities.delete(message.id);
          if (activeResponseId === message.id) {
            silenceRemoteOutput();
            callbacks.update({ phase: 'ready', playback: undefined, studentCaption: '' });
          }
        }
        break;
      case 'saved':
        callbacks.saved();
        break;
      case 'notice':
        if (message.message) {
          if (!message.message.includes('无需重复点名')) clearPendingCall(true);
          callbacks.notice(message.message);
        }
        break;
      case 'error':
        void stop(message.message ?? '实时语音暂不可用。');
        break;
    }
  });

  room.on(
    RoomEvent.DataReceived,
    (payload: Uint8Array, _participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (topic && topic !== LIVEKIT_DATA_TOPIC) return;
      decodeData(payload);
    },
  );

  room.on(
    RoomEvent.TrackSubscribed,
    (track: RemoteTrack, _publication: RemoteTrackPublication, _participant: RemoteParticipant) => {
      if (track.kind !== Track.Kind.Audio) return;
      if (attachedRemoteTrack && attachedRemoteTrack !== track) {
        try {
          attachedRemoteTrack.detach(audioEl);
        } catch {
          // Ignore detach error.
        }
      }
      attachedRemoteTrack = track;
      track.attach(audioEl);
      audioEl.muted = playbackHeld || !activeResponseId;
      void audioEl.play().catch(() => {});
    },
  );

  room.on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
    if (participant.identity.startsWith('agent-') && !ready && !closed) {
      sendStart();
    }
  });

  room.on(RoomEvent.Disconnected, () => {
    if (closed) {
      resolveCloseWait?.();
      return;
    }
    void stop(acknowledged && saved ? undefined : '实时语音连接已结束。');
  });

  connectTimeout = setTimeout(() => {
    if (!ready && !closed) void stop('实时语音连接超时。');
  }, 15_000);

  void (async () => {
    const rawAudioTrack = media.getAudioTracks()[0];
    if (!rawAudioTrack) throw new Error('未检测到可用麦克风音轨。');
    rawAudioTrack.addEventListener(
      'ended',
      () => {
        if (!closed) void stop('麦克风已断开。');
      },
      { once: true },
    );

    await room.connect(grant.url, grant.token);
    if (closed) {
      await room.disconnect().catch(() => {});
      return;
    }
    started = true;
    closeResult = 'unconfirmed';
    await room.startAudio().catch(() => {});

    localAudioTrack = new LocalAudioTrack(rawAudioTrack);
    await room.localParticipant.publishTrack(localAudioTrack, {
      source: Track.Source.Microphone,
      dtx: false,
      red: true,
    });
    if (microphoneMuted) {
      await localAudioTrack.mute().catch(() => {});
    }

    sendStart();
    // Retry start until the agent acknowledges readiness (handles minor join-order jitter).
    startRetryTimer = setInterval(() => {
      if (ready || closed) {
        if (startRetryTimer) clearInterval(startRetryTimer);
        startRetryTimer = undefined;
        return;
      }
      sendStart();
    }, 600);
  })().catch((error) => {
    if (closed) return;
    void stop(error instanceof Error ? error.message : '无法连接 LiveKit 实时语音服务。');
  });

  return {
    stop,
    setMicrophoneMuted(muted: boolean) {
      if (closed) return;
      microphoneMuted = muted;
      if (localAudioTrack) {
        void (muted ? localAudioTrack.mute() : localAudioTrack.unmute()).catch(() => {});
      }
      media.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
      sendData({ type: 'mic-muted', muted });
      callbacks.update({ microphoneMuted: muted });
    },
    submitText(
      text: string,
      intent: 'explain' | 'question' | 'check',
      id = crypto.randomUUID(),
      intentSource?: 'teacher' | 'default',
    ) {
      if (closed || !ready || room.state !== 'connected') {
        return Promise.reject(new Error('语音正在连接，请稍后发送补充文字。'));
      }
      return new Promise<void>((resolve, reject) => {
        if (textRequests.has(id)) {
          reject(new Error('这条补充文字正在保存。'));
          return;
        }
        const timer = setTimeout(() => {
          textRequests.delete(id);
          reject(new Error('补充文字未收到保存确认，请保留文字后重试。'));
        }, 20_000);
        textRequests.set(id, { resolve, reject, timer });
        sendData({
          type: 'teacher-text',
          id,
          text,
          intent,
          ...(intentSource ? { intentSource } : {}),
        });
      });
    },
    callStudent(studentId: string) {
      if (closed) return;
      if (displayPending) {
        deferredCallStudent = studentId;
        callbacks.update({ callingStudentId: studentId });
        return;
      }
      if (pendingCall?.studentId === studentId && Date.now() - pendingCall.sentAt < 2500) {
        callbacks.notice('已点名这位学生，正在准备回答，请稍候。');
        return;
      }
      if (activeResponseId && responseIdentities.get(activeResponseId)?.studentId === studentId) {
        sendData({ type: 'call-on', studentId });
        return;
      }
      clearPendingCall(false);
      pendingCall = {
        studentId,
        sentAt: Date.now(),
        timer: setTimeout(() => clearPendingCall(true), 8000),
      };
      callbacks.update({ callingStudentId: studentId });
      floorRevoked = true;
      silenceRemoteOutput();
      sendData({ type: 'call-on', studentId });
    },
    refresh() {
      if (!closed && ready) sendData({ type: 'context' });
    },
    setDisplayPending(pending: boolean, keepSpeaking = false) {
      if (closed) return;
      displayReadyWanted = !pending;
      if (pending) {
        displayPending = true;
        displaySequence++;
        retainedDisplayOutput = keepSpeaking ? activeResponseId : undefined;
        if (!retainedDisplayOutput) {
          floorRevoked = true;
          silenceRemoteOutput();
        }
      }
      if (ready) {
        sendData({
          type: pending ? 'display-pending' : 'display-ready',
          seq: displaySequence,
          keepSpeaking,
        });
      }
    },
    retryStudent(studentId: string) {
      if (!closed) sendData({ type: 'retry-student', studentId });
    },
    interrupt() {
      if (closed) return;
      clearPendingCall(true);
      floorRevoked = true;
      const id = activeResponseId;
      silenceRemoteOutput();
      sendData({ type: 'interrupt', ...(id ? { id } : {}) });
    },
  };
}
