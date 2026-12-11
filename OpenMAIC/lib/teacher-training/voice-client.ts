'use client';
import { createPlayback } from './voice-playback';

export interface VoiceStatus {
  phase: 'connecting' | 'ready' | 'listening' | 'thinking' | 'speaking' | 'holding' | 'closing';
  teacherCaption: string;
  studentCaption: string;
  closeReason?: string;
  microphoneMuted?: boolean;
  understanding?: 'checking' | 'ready' | 'unavailable';
  studentId?: string;
  callingStudentId?: string;
  hands?: string[];
  questionHands?: string[];
  playback?: { studentId: string; phase: 'preparing' | 'playing' | 'holding' };
  students?: Record<string, 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error'>;
}

export type VoiceTicket = {
  url: string;
  ticket: string;
  transport?: 'ws' | 'livekit';
  livekit?: { url: string; token: string; roomName: string };
};
export type VoiceCloseResult = 'saved' | 'unconfirmed' | 'not_started';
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
  students?: ({ id: string; phase: NonNullable<VoiceStatus['students']>[string] } | string)[];
};

export function openTeacherVoice(
  authorize: (signal: AbortSignal) => Promise<VoiceTicket>,
  callbacks: {
    update: (status: Partial<VoiceStatus>) => void;
    saved: () => void;
    notice: (text: string) => void;
    closed: (error?: string, result?: VoiceCloseResult) => void;
  },
  options?: { protocol: 'classroom-v2' },
) {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined')
    throw new Error('请使用支持麦克风的浏览器，并通过 HTTPS 或 localhost 打开课堂。');

  const inputContext = new AudioContext();
  const context = new AudioContext();
  const abort = new AbortController();
  let stream: MediaStream | undefined;
  let microphone: AudioWorkletNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let socket: WebSocket | undefined;
  let livekitDelegate: import('./voice-livekit-client').LiveKitVoiceHandle | undefined;
  let ready = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let acknowledged = false;
  let saved = false;
  let started = false;
  let closeResult: VoiceCloseResult = 'not_started';
  let floorRevoked = false;
  let playbackHeld = false;
  let transportEpoch: number | undefined;
  let floorEpoch = -1;
  let microphoneMuted = false;
  let displayPending = false;
  let displaySequence = 0;
  let displayReadyWanted = false;
  let retainedDisplayOutput: string | undefined;
  let deferredCallStudent: string | undefined;
  let pendingCall:
    | { studentId: string; sentAt: number; timer: ReturnType<typeof setTimeout> }
    | undefined;
  const clearPendingCall = (clearUi = true) => {
    if (pendingCall) {
      clearTimeout(pendingCall.timer);
      pendingCall = undefined;
    }
    if (clearUi && !closed) callbacks.update({ callingStudentId: undefined });
  };
  const textRequests = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const responseIdentities = new Map<string, { studentId: string; epoch: number }>();
  const send = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const playbackSequences = new Map<string, number>();
  const playbackPhases = new Map<string, string>();
  function reportPlayback(id: string, phase: 'preparing' | 'playing' | 'holding' | 'idle') {
    const identity = responseIdentities.get(id);
    if (!options || !identity || playbackPhases.get(id) === phase) return;
    const sequence = (playbackSequences.get(id) ?? 0) + 1;
    playbackSequences.set(id, sequence);
    playbackPhases.set(id, phase);
    send({ type: 'playback-state', id, ...identity, sequence, phase });
    if (phase === 'idle') {
      playbackSequences.delete(id);
      playbackPhases.delete(id);
    }
  }
  function updatePlayback(id: string, phase: NonNullable<VoiceStatus['playback']>['phase']) {
    const studentId = responseIdentities.get(id)?.studentId;
    reportPlayback(id, phase);
    callbacks.update({
      phase: phase === 'playing' ? 'speaking' : phase === 'preparing' ? 'thinking' : 'holding',
      ...(studentId ? { playback: { studentId, phase } } : {}),
    });
  }
  const playback: ReturnType<typeof createPlayback> = createPlayback(
    context,
    (id, playedMs, interrupted) => {
      reportPlayback(id, 'idle');
      send({ type: 'played', id, playedMs, interrupted, ...responseIdentities.get(id) });
      responseIdentities.delete(id);
      playbackHeld = false;
      if (!closed) callbacks.update({ phase: 'ready', playback: undefined, studentCaption: '' });
    },
    (id, playing) => {
      if (!closed && playback.id === id && (playing || !playbackHeld))
        updatePlayback(id, playing ? 'playing' : 'preparing');
    },
    (id, index) => send({ type: 'sentence-played', id, index, ...responseIdentities.get(id) }),
  );

  function stop(error?: string) {
    if (livekitDelegate) return livekitDelegate.stop(error);
    if (closing) return closing;
    closed = true;
    clearPendingCall(false);
    for (const request of textRequests.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('语音连接已结束，补充文字尚未确认保存。'));
    }
    textRequests.clear();
    abort.abort();
    stream?.getTracks().forEach((track) => track.stop());
    if (microphone) microphone.port.onmessage = null;
    microphone?.disconnect();
    source?.disconnect();
    playback.stop();
    void inputContext.close().catch(() => {});
    void context.close().catch(() => {});
    callbacks.update({
      phase: 'closing',
      closeReason: error,
      playback: undefined,
      hands: [],
      questionHands: [],
      studentCaption: '',
    });
    closing = new Promise<void>((resolve, reject) => {
      const connection = socket;
      if (connection?.readyState !== WebSocket.OPEN) {
        connection?.close();
        if (!started || (acknowledged && saved)) resolve();
        else reject(new Error('通话记录尚未确认完整保存，请检查课堂记录后恢复课堂。'));
        return;
      }
      const timeout = setTimeout(() => {
        connection.close();
        reject(new Error('结束通话时未收到保存确认，请先恢复课堂再切换学生。'));
      }, 20_000);
      connection.addEventListener(
        'close',
        () => {
          clearTimeout(timeout);
          if (acknowledged && saved) resolve();
          else reject(new Error('通话记录尚未确认完整保存，请检查课堂记录后恢复课堂。'));
        },
        { once: true },
      );
      send({ type: 'hangup' });
    });
    // Attach both handlers even when a caller intentionally ignores stop().
    void closing.then(
      () => callbacks.closed(error, closeResult),
      (cause: Error) =>
        callbacks.closed(error ? `${error} ${cause.message}` : cause.message, 'unconfirmed'),
    );
    return closing;
  }

  function onMessage(event: MessageEvent) {
    try {
      const message: GatewayMessage = JSON.parse(event.data);
      if (message.type === 'closed') {
        acknowledged = true;
        saved = message.saved === true;
        closeResult = saved ? 'saved' : 'unconfirmed';
        socket?.close();
        return;
      }
      if (closed) return;
      if (
        message.type === 'display-synced' &&
        (message as GatewayMessage & { seq?: number }).seq === displaySequence
      ) {
        displayPending = false;
        retainedDisplayOutput = undefined;
        if (deferredCallStudent) {
          send({ type: 'call-on', studentId: deferredCallStudent });
          deferredCallStudent = undefined;
        }
        return;
      }
      if (
        displayPending &&
        message.id !== retainedDisplayOutput &&
        ['response', 'audio', 'student-caption', 'sentence-end', 'response-end', 'resume'].includes(
          message.type,
        )
      )
        return;
      if (options && message.transportEpoch !== undefined) {
        if (transportEpoch !== undefined && transportEpoch !== message.transportEpoch) return;
        transportEpoch = message.transportEpoch;
      }
      if (
        options &&
        [
          'audio',
          'student-caption',
          'response-end',
          'sentence-end',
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
        )
          return;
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
          if (Array.isArray(message.students))
            callbacks.update({
              questionHands: message.students.filter((id): id is string => typeof id === 'string'),
            });
          break;
        case 'hands':
          if (Array.isArray(message.students))
            callbacks.update({
              hands: message.students.filter((id): id is string => typeof id === 'string'),
            });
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
            if (callingPhase && callingPhase !== 'listening' && callingPhase !== 'connecting')
              clearPendingCall(true);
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
          clearPendingCall(true);
          if (firstReady && displayPending) {
            send({ type: 'display-pending', seq: displaySequence });
            if (displayReadyWanted) send({ type: 'display-ready', seq: displaySequence });
          } else if (firstReady && displayReadyWanted) send({ type: 'context' });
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
          if (options) {
            if (
              !message.studentId ||
              !Number.isInteger(message.epoch) ||
              message.epoch! < floorEpoch
            )
              break;
            floorEpoch = message.epoch!;
            if (message.id)
              responseIdentities.set(message.id, {
                studentId: message.studentId,
                epoch: floorEpoch,
              });
          }
          playbackHeld = false;
          clearPendingCall(true);
          if (message.id) playback.start(message.id);
          callbacks.update({
            phase: 'thinking',
            studentCaption: '',
            ...(message.studentId ? { studentId: message.studentId } : {}),
            playback: message.studentId
              ? { studentId: message.studentId, phase: 'preparing' }
              : undefined,
          });
          break;
        case 'audio':
          if (message.id && message.id === playback.id && message.data) {
            playback.enqueue(message.id, message.data);
          }
          break;
        case 'student-caption':
          if (message.id && message.id === playback.id)
            callbacks.update({ studentCaption: message.text ?? '' });
          break;
        case 'response-end':
          if (message.id) playback.finish(message.id);
          break;
        case 'sentence-end':
          if (message.id && Number.isInteger(message.index))
            playback.markSentence(message.id, message.index!);
          break;
        case 'hold':
          if (message.id && message.id === playback.id && message.decisionId) {
            playbackHeld = true;
            void playback.hold(message.id, message.decisionId).catch(() => stop('音频暂缓失败。'));
            updatePlayback(message.id, 'holding');
          }
          break;
        case 'resume':
          if (message.id && message.decisionId) {
            const id = message.id;
            void playback
              .resume(id, message.decisionId)
              .then((resumed) => {
                if (resumed && !closed && playback.id === id) {
                  playbackHeld = false;
                  updatePlayback(id, playback.playing ? 'playing' : 'preparing');
                }
              })
              .catch(() => stop('音频恢复失败。'));
          }
          break;
        case 'cut':
          if (message.id) playback.stop(message.id);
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
    } catch (error) {
      void stop(error instanceof Error ? error.message : '实时音频无法播放。');
    }
  }

  const microphoneRequest = navigator.mediaDevices
    .getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    .then((media) => {
      if (abort.signal.aborted) media.getTracks().forEach((track) => track.stop());
      else {
        stream = media;
        media.getAudioTracks().forEach((track) => {
          track.enabled = !microphoneMuted;
        });
      }
      return media;
    });

  const setup = async () => {
    const [media, grant] = await Promise.all([microphoneRequest, authorize(abort.signal)]);
    abort.signal.throwIfAborted();
    if (grant.transport === 'livekit' && grant.livekit) {
      void inputContext.close().catch(() => {});
      void context.close().catch(() => {});
      const { attachLiveKitTeacherVoice } = await import('./voice-livekit-client');
      abort.signal.throwIfAborted();
      livekitDelegate = attachLiveKitTeacherVoice(
        {
          url: grant.livekit.url,
          token: grant.livekit.token,
          roomName: grant.livekit.roomName,
          ticket: grant.ticket,
        },
        media,
        callbacks,
        {
          microphoneMuted,
          displayPending,
          displaySequence,
          displayReadyWanted,
        },
      );
      return;
    }
    await Promise.all([
      context.resume(),
      inputContext.resume(),
      inputContext.audioWorklet.addModule('/teacher-voice-microphone.js'),
    ]);
    abort.signal.throwIfAborted();
    for (const track of media.getAudioTracks()) {
      track.addEventListener(
        'ended',
        () => {
          if (!closed) void stop('麦克风已断开。');
        },
        { once: true },
      );
    }
    const connection = new WebSocket(grant.url);
    socket = connection;
    connection.addEventListener('open', () => {
      if (closed) return;
      started = true;
      closeResult = 'unconfirmed';
      send({
        type: 'start',
        ticket: grant.ticket,
        ...(options
          ? { protocol: options.protocol, recoverablePlayback: true, sentencePlayback: true }
          : {}),
      });
    });
    connection.addEventListener('message', onMessage);
    connection.addEventListener('error', () => {
      if (!closed) void stop('无法连接实时语音服务。');
    });
    connection.addEventListener('close', () => {
      if (!closed) void stop(acknowledged && saved ? undefined : '实时语音连接已结束。');
    });
    const connectionTimeout = setTimeout(() => {
      if (!ready && !closed) void stop('实时语音连接超时。');
    }, 12_000);
    connection.addEventListener('close', () => clearTimeout(connectionTimeout), { once: true });
    microphone = new AudioWorkletNode(inputContext, 'teacher-voice-microphone', {
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    source = inputContext.createMediaStreamSource(media);
    microphone.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
      if (!ready || closed || connection.readyState !== WebSocket.OPEN) return;
      if (connection.bufferedAmount > 64 * 1024) {
        void stop('麦克风音频上传拥堵，请重新点名。');
        return;
      }
      // Silence lets VAD finalize the last utterance while the room stays connected.
      connection.send(microphoneMuted ? new ArrayBuffer(data.byteLength) : data);
    };
    source.connect(microphone);
    // The worklet emits silence to the audio graph and sends PCM to its port.
    microphone.connect(inputContext.destination);
  };
  void setup().catch((error) => {
    if (closed) return;
    void stop(
      error instanceof Error && error.name === 'NotAllowedError'
        ? '麦克风权限未开启。可以授权后重新点名。'
        : error instanceof Error
          ? error.message
          : '无法开启点名通话。',
    );
  });

  return {
    stop,
    setMicrophoneMuted(muted: boolean) {
      if (livekitDelegate) {
        livekitDelegate.setMicrophoneMuted(muted);
        return;
      }
      if (closed) return;
      microphoneMuted = muted;
      stream?.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
      callbacks.update({ microphoneMuted: muted });
    },
    submitText(
      text: string,
      intent: 'explain' | 'question' | 'check',
      id = crypto.randomUUID(),
      intentSource?: 'teacher' | 'default',
    ) {
      if (livekitDelegate) return livekitDelegate.submitText(text, intent, id, intentSource);
      if (closed || !ready || socket?.readyState !== WebSocket.OPEN)
        return Promise.reject(new Error('语音正在连接，请稍后发送补充文字。'));
      return new Promise<void>((resolve, reject) => {
        if (textRequests.has(id)) {
          reject(new Error('这条补充文字正在保存。'));
          return;
        }
        const timer = setTimeout(() => {
          textRequests.delete(id);
          reject(new Error('补充文字未收到保存确认，请保留文字后重试。'));
        }, 20000);
        textRequests.set(id, { resolve, reject, timer });
        send({ type: 'teacher-text', id, text, intent, ...(intentSource ? { intentSource } : {}) });
      });
    },
    callStudent(studentId: string) {
      if (livekitDelegate) {
        livekitDelegate.callStudent(studentId);
        return;
      }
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
      if (playback.id && responseIdentities.get(playback.id)?.studentId === studentId) {
        send({ type: 'call-on', studentId });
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
      playback.stop();
      send({ type: 'call-on', studentId });
    },
    refresh() {
      if (livekitDelegate) {
        livekitDelegate.refresh();
        return;
      }
      if (!closed && ready) send({ type: 'context' });
    },
    setDisplayPending(pending: boolean, keepSpeaking = false) {
      if (livekitDelegate) {
        livekitDelegate.setDisplayPending(pending, keepSpeaking);
        return;
      }
      if (closed) return;
      displayReadyWanted = !pending;
      if (pending) {
        displayPending = true;
        displaySequence++;
        retainedDisplayOutput = keepSpeaking ? playback.id : undefined;
        if (!retainedDisplayOutput) {
          floorRevoked = true;
          playback.stop();
        }
      }
      if (ready)
        send({
          type: pending ? 'display-pending' : 'display-ready',
          seq: displaySequence,
          keepSpeaking,
        });
    },
    retryStudent(studentId: string) {
      if (livekitDelegate) {
        livekitDelegate.retryStudent(studentId);
        return;
      }
      if (!closed) send({ type: 'retry-student', studentId });
    },
    interrupt() {
      if (livekitDelegate) {
        livekitDelegate.interrupt();
        return;
      }
      if (closed) return;
      clearPendingCall(true);
      floorRevoked = true;
      send({ type: 'interrupt', ...(playback.id ? { id: playback.id } : {}) });
      playback.stop();
    },
  };
}
