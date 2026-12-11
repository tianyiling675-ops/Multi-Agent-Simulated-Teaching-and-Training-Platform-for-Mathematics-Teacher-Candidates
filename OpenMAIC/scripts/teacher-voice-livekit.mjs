import { EventEmitter } from 'node:events';
import {
  LIVEKIT_DATA_TOPIC,
  createAudioPacer,
  createDataDecoder,
  encodeDataChunks,
} from './teacher-voice-livekit-codec.mjs';

const WS_OPEN = 1;
const WS_CLOSED = 3;
const SILENCE_FRAME_16K_20MS = Buffer.alloc(640); // 16kHz * 20ms * 2 bytes

/**
 * Adapts a LiveKit Room + AudioSource into the EventEmitter socket interface
 * expected by `connectClassroomVoiceClient`.
 *
 * Audio packets (`type: 'audio'`) are intercepted and paced into WebRTC
 * `AudioSource` (24kHz mono PCM16) instead of being sent over DataChannel.
 * Control/caption JSON messages travel over reliable DataChannel with chunking.
 *
 * @param {{
 *   publishData: (chunk: Uint8Array, topic: string) => void | Promise<void>;
 *   captureAudioFrame: (samples: Int16Array, sampleRate: number, channels: number, samplesPerFrame: number) => void | Promise<void>;
 *   clearAudioQueue?: () => void;
 *   waitForAudioPlayout?: () => void | Promise<void>;
 *   disconnect?: () => void | Promise<void>;
 *   playbackTailMs?: number;
 * }} options
 */
export function createLiveKitClientAdapter({
  publishData,
  captureAudioFrame,
  clearAudioQueue,
  waitForAudioPlayout,
  disconnect,
  playbackTailMs = 120,
}) {
  const emitter = new EventEmitter();
  let readyState = WS_OPEN;
  let closed = false;
  let dataQueue = Promise.resolve();
  let pendingDataBytes = 0;
  let playbackSequences = new Map();
  let activeSilenceTimer;
  let teacherMuted = false;

  function sendData(message) {
    if (readyState !== WS_OPEN || closed) return false;
    let chunks;
    try {
      chunks = encodeDataChunks(message);
    } catch {
      return false;
    }
    const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (pendingDataBytes + totalBytes > 512 * 1024) return false;
    pendingDataBytes += totalBytes;
    dataQueue = dataQueue
      .then(async () => {
        for (const chunk of chunks) {
          await publishData(chunk, LIVEKIT_DATA_TOPIC);
        }
      })
      .catch(() => {})
      .finally(() => {
        pendingDataBytes = Math.max(0, pendingDataBytes - totalBytes);
      });
    return true;
  }

  function emitClientJson(message) {
    if (closed) return;
    emitter.emit('message', Buffer.from(JSON.stringify(message)), false);
  }

  const pacer = createAudioPacer({
    sampleRate: 24_000,
    channels: 1,
    frameMs: 20,
    onFrame: captureAudioFrame,
    onClearQueue: clearAudioQueue,
    onWaitForPlayout: async () => {
      await waitForAudioPlayout?.();
      if (playbackTailMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, playbackTailMs));
      }
    },
    onPlaybackState: (identity, phase) => {
      const sequence = (playbackSequences.get(identity.id) ?? 0) + 1;
      playbackSequences.set(identity.id, sequence);
      emitClientJson({
        type: 'playback-state',
        id: identity.id,
        studentId: identity.studentId,
        epoch: identity.epoch,
        sequence,
        phase,
      });
      if (phase === 'idle') playbackSequences.delete(identity.id);
    },
    onSentencePlayed: (identity, index) => {
      emitClientJson({
        type: 'sentence-played',
        id: identity.id,
        studentId: identity.studentId,
        epoch: identity.epoch,
        index,
      });
    },
    onFinished: (identity, playedMs, interrupted) => {
      emitClientJson({
        type: 'played',
        id: identity.id,
        studentId: identity.studentId,
        epoch: identity.epoch,
        playedMs,
        interrupted,
      });
      sendData({
        type: 'playback-done',
        id: identity.id,
        studentId: identity.studentId,
        epoch: identity.epoch,
        interrupted,
      });
    },
  });

  function stopSilencePump() {
    if (activeSilenceTimer) {
      clearInterval(activeSilenceTimer);
      activeSilenceTimer = undefined;
    }
  }

  function setTeacherMuted(muted) {
    teacherMuted = Boolean(muted);
    if (!teacherMuted || closed) {
      stopSilencePump();
      return;
    }
    if (!activeSilenceTimer) {
      // Keep upstream ASR VAD moving so muted teachers still finalize their last utterance.
      activeSilenceTimer = setInterval(() => {
        if (closed || !teacherMuted) {
          stopSilencePump();
          return;
        }
        emitter.emit('message', SILENCE_FRAME_16K_20MS, true);
      }, 20);
    }
  }

  const decodeData = createDataDecoder((message) => {
    if (closed) return;
    if (message.type === 'mic-muted') {
      setTeacherMuted(Boolean(message.muted));
      return;
    }
    if (message.type === 'interrupt' || message.type === 'call-on' || message.type === 'hangup') {
      if (pacer.id) pacer.stop(pacer.id);
    }
    emitClientJson(message);
  });

  const adapter = Object.assign(emitter, {
    get readyState() {
      return readyState;
    },
    get bufferedAmount() {
      return pendingDataBytes;
    },
    send(raw) {
      if (readyState !== WS_OPEN || closed) return;
      let message;
      try {
        message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      switch (message.type) {
        case 'response':
          if (message.id && message.studentId && Number.isInteger(message.epoch)) {
            pacer.start({
              id: message.id,
              studentId: message.studentId,
              epoch: message.epoch,
            });
          }
          sendData(message);
          return;
        case 'audio':
          if (message.id && typeof message.data === 'string') {
            pacer.enqueue(message.id, message.data);
          }
          return;
        case 'sentence-end':
          if (message.id && Number.isInteger(message.index)) {
            pacer.markSentence(message.id, message.index);
          }
          sendData(message);
          return;
        case 'response-end':
          if (message.id) pacer.finish(message.id);
          sendData(message);
          return;
        case 'hold':
          if (message.id && message.decisionId) pacer.hold(message.id, message.decisionId);
          sendData(message);
          return;
        case 'resume':
          if (message.id && message.decisionId) pacer.resume(message.id, message.decisionId);
          sendData(message);
          return;
        case 'cut':
          if (message.id) pacer.stop(message.id);
          sendData(message);
          return;
        default:
          sendData(message);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      readyState = WS_CLOSED;
      stopSilencePump();
      if (pacer.id) pacer.stop(pacer.id);
      const flush = dataQueue.catch(() => {});
      void flush
        .then(() => new Promise((resolve) => setTimeout(resolve, 120)))
        .finally(() => {
          void Promise.resolve(disconnect?.()).catch(() => {});
          emitter.emit('close');
        });
    },
    // Hooks driven by the LiveKit Room runtime:
    pushDataPacket(payload) {
      decodeData(payload);
    },
    pushTeacherPcm16k(buffer) {
      if (closed || teacherMuted || !buffer?.length) return;
      // Split into <=3200-byte slices to match classroom-voice's frame contract.
      for (let offset = 0; offset < buffer.length; offset += 3200) {
        const slice = buffer.subarray(offset, Math.min(buffer.length, offset + 3200));
        if (slice.length && slice.length % 2 === 0) emitter.emit('message', slice, true);
      }
    },
    setTeacherMuted,
    handleRemoteDisconnect() {
      if (closed) return;
      stopSilencePump();
      if (pacer.id) pacer.stop(pacer.id);
      readyState = WS_CLOSED;
      emitter.emit('close');
    },
  });

  return adapter;
}

/**
 * Joins a self-hosted LiveKit Room as the classroom audio agent using
 * `@livekit/rtc-node` and binds it to `connectClassroomVoiceClient`.
 */
export async function joinLiveKitClassroom({
  roomName,
  agentToken,
  livekitUrl,
  origin,
  connectClassroom,
  options,
  teacherJoinTimeoutMs = 20_000,
  onClosed,
}) {
  const rtc = await import('@livekit/rtc-node');
  const {
    Room,
    RoomEvent,
    AudioSource,
    AudioStream,
    AudioFrame,
    LocalAudioTrack,
    TrackKind,
    TrackPublishOptions,
    TrackSource,
  } = rtc;

  const room = new Room();
  const audioSource = new AudioSource(24_000, 1, 1000);
  const localTrack = LocalAudioTrack.createAudioTrack('student-voice', audioSource);
  let disconnected = false;
  let teacherIdentity;
  let activeStreamAbort;

  async function cleanupRoom() {
    if (disconnected) return;
    disconnected = true;
    activeStreamAbort?.abort();
    await audioSource.close().catch(() => {});
    await room.disconnect().catch(() => {});
    onClosed?.();
  }

  const adapter = createLiveKitClientAdapter({
    publishData: async (chunk, topic) => {
      if (!room.localParticipant || disconnected) return;
      await room.localParticipant.publishData(chunk, { reliable: true, topic });
    },
    captureAudioFrame: async (samples, sampleRate, channels, samplesPerChannel) => {
      if (disconnected) return;
      await audioSource.captureFrame(
        new AudioFrame(samples, sampleRate, channels, samplesPerChannel),
      );
    },
    clearAudioQueue: () => {
      if (!disconnected) audioSource.clearQueue();
    },
    waitForAudioPlayout: async () => {
      if (!disconnected) await audioSource.waitForPlayout();
    },
    disconnect: cleanupRoom,
  });

  let teacherJoined = false;
  const joinTimer = setTimeout(() => {
    if (!teacherJoined && !disconnected) {
      adapter.handleRemoteDisconnect();
      void cleanupRoom();
    }
  }, teacherJoinTimeoutMs);

  function consumeTeacherTrack(track, participant) {
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    teacherJoined = true;
    teacherIdentity = participant?.identity ?? teacherIdentity;
    clearTimeout(joinTimer);
    activeStreamAbort?.abort();
    const controller = new AbortController();
    activeStreamAbort = controller;
    const stream = new AudioStream(track, {
      sampleRate: 16_000,
      numChannels: 1,
      frameSizeMs: 20,
    });
    void (async () => {
      try {
        for await (const frame of stream) {
          if (controller.signal.aborted || disconnected) break;
          const bytes = Buffer.from(
            frame.data.buffer,
            frame.data.byteOffset,
            frame.data.byteLength,
          );
          adapter.pushTeacherPcm16k(bytes);
        }
      } catch {
        // Track ended or room closed.
      }
    })();
  }

  room.on(RoomEvent.ParticipantConnected, (participant) => {
    if (participant.identity.startsWith('teacher-')) {
      teacherJoined = true;
      teacherIdentity = participant.identity;
      clearTimeout(joinTimer);
    }
  });

  room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
    consumeTeacherTrack(track, participant);
  });

  room.on(RoomEvent.TrackMuted, (publication, participant) => {
    if (
      publication.kind === TrackKind.KIND_AUDIO &&
      (!teacherIdentity || participant.identity === teacherIdentity)
    ) {
      adapter.setTeacherMuted(true);
    }
  });

  room.on(RoomEvent.TrackUnmuted, (publication, participant) => {
    if (
      publication.kind === TrackKind.KIND_AUDIO &&
      (!teacherIdentity || participant.identity === teacherIdentity)
    ) {
      adapter.setTeacherMuted(false);
    }
  });

  room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
    if (topic && topic !== LIVEKIT_DATA_TOPIC) return;
    teacherJoined = true;
    clearTimeout(joinTimer);
    adapter.pushDataPacket(payload);
  });

  room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (teacherIdentity && participant.identity === teacherIdentity) {
      clearTimeout(joinTimer);
      adapter.handleRemoteDisconnect();
      void cleanupRoom();
    }
  });

  room.on(RoomEvent.Disconnected, () => {
    clearTimeout(joinTimer);
    adapter.handleRemoteDisconnect();
    void cleanupRoom();
  });

  try {
    await room.connect(livekitUrl, agentToken, {
      autoSubscribe: true,
      dynacast: false,
    });
    const publishOptions = new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
    });
    await room.localParticipant.publishTrack(localTrack, publishOptions);
  } catch (error) {
    clearTimeout(joinTimer);
    await cleanupRoom();
    throw error;
  }

  // Bind classroom voice state machine and wait for the browser's `start` message
  // over DataChannel once the teacher has joined and subscribed to the room.
  connectClassroom(adapter, { ...options, origin });

  return {
    roomName,
    close: () => {
      clearTimeout(joinTimer);
      adapter.close();
    },
  };
}
