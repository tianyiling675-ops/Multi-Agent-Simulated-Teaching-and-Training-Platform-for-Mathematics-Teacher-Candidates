import { randomUUID } from 'node:crypto';

export const LIVEKIT_DATA_TOPIC = 'classroom-v2';
export const MAX_DATA_CHUNK_BYTES = 12_000;
export const MAX_DATA_MESSAGE_BYTES = 64 * 1024;
const MAX_CHUNKS_PER_MESSAGE = 16;
const MAX_INFLIGHT_MESSAGES = 16;
const CHUNK_TTL_MS = 15_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeDataChunks(message, idFactory = randomUUID) {
  const raw = JSON.stringify(message);
  const rawBytes = encoder.encode(raw);
  if (rawBytes.byteLength > MAX_DATA_MESSAGE_BYTES) {
    throw new Error('消息超过实时通道传输上限。');
  }
  if (rawBytes.byteLength <= MAX_DATA_CHUNK_BYTES) {
    return [rawBytes];
  }
  const slices = [];
  const maxBodyBytes = 9_500;
  let start = 0;
  while (start < raw.length) {
    // Estimate safe upper bound in UTF-16 code units, then shrink if UTF-8 bytes exceed budget.
    let end = Math.min(raw.length, start + Math.floor(maxBodyBytes / 3));
    if (end === start) end = start + 1;
    // Grow greedily while still under budget so ASCII/JSON payloads aren't over-fragmented.
    while (end < raw.length) {
      const next = Math.min(raw.length, end + 512);
      if (encoder.encode(raw.slice(start, next)).byteLength <= maxBodyBytes) end = next;
      else break;
    }
    while (end > start + 1 && encoder.encode(raw.slice(start, end)).byteLength > maxBodyBytes) {
      end--;
    }
    // Avoid splitting a UTF-16 surrogate pair across chunk boundaries.
    if (end < raw.length) {
      const code = raw.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    slices.push(raw.slice(start, end));
    start = end;
  }
  if (slices.length > MAX_CHUNKS_PER_MESSAGE) {
    throw new Error('消息分片过多，超过传输限制。');
  }
  const id = idFactory();
  return slices.map((body, seq) =>
    encoder.encode(JSON.stringify({ _lkChunk: 1, id, seq, total: slices.length, body })),
  );
}

export function createDataDecoder(onMessage, now = () => Date.now()) {
  const inflight = new Map();

  function prune() {
    const cutoff = now() - CHUNK_TTL_MS;
    for (const [id, entry] of inflight) {
      if (entry.updatedAt < cutoff) inflight.delete(id);
    }
    while (inflight.size > MAX_INFLIGHT_MESSAGES) {
      inflight.delete(inflight.keys().next().value);
    }
  }

  return function push(payload) {
    if (!payload || payload.byteLength > MAX_DATA_MESSAGE_BYTES) return;
    let parsed;
    try {
      parsed = JSON.parse(decoder.decode(payload));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed._lkChunk !== 1) {
      onMessage(parsed);
      return;
    }
    const { id, seq, total, body } = parsed;
    if (
      typeof id !== 'string' ||
      !id ||
      id.length > 64 ||
      !Number.isInteger(total) ||
      total < 2 ||
      total > MAX_CHUNKS_PER_MESSAGE ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total ||
      typeof body !== 'string' ||
      body.length > MAX_DATA_CHUNK_BYTES
    ) {
      return;
    }
    prune();
    let entry = inflight.get(id);
    if (!entry) {
      entry = { total, parts: new Array(total), received: 0, updatedAt: now() };
      inflight.set(id, entry);
    }
    if (entry.total !== total) {
      inflight.delete(id);
      return;
    }
    entry.updatedAt = now();
    if (entry.parts[seq] === undefined) {
      entry.parts[seq] = body;
      entry.received++;
    }
    if (entry.received < entry.total) return;
    inflight.delete(id);
    const full = entry.parts.join('');
    if (encoder.encode(full).byteLength > MAX_DATA_MESSAGE_BYTES) return;
    try {
      const assembled = JSON.parse(full);
      if (assembled && typeof assembled === 'object') onMessage(assembled);
    } catch {
      // Ignore malformed chunk payloads.
    }
  };
}

/**
 * @param {{
 *   sampleRate?: number;
 *   channels?: number;
 *   frameMs?: number;
 *   onFrame: (samples: Int16Array, sampleRate: number, channels: number, samplesPerFrame: number) => void | Promise<void>;
 *   onClearQueue?: () => void;
 *   onWaitForPlayout?: () => void | Promise<void>;
 *   onSentencePlayed?: (identity: { id: string; studentId: string; epoch: number }, index: number) => void;
 *   onPlaybackState?: (identity: { id: string; studentId: string; epoch: number }, phase: string) => void;
 *   onFinished?: (identity: { id: string; studentId: string; epoch: number }, playedMs: number, interrupted: boolean) => void;
 * }} options
 */
export function createAudioPacer({
  sampleRate = 24_000,
  channels = 1,
  frameMs = 20,
  onFrame,
  onClearQueue,
  onWaitForPlayout,
  onSentencePlayed,
  onPlaybackState,
  onFinished,
}) {
  const samplesPerFrame = Math.round((sampleRate * frameMs) / 1000);
  const frameBytes = samplesPerFrame * channels * 2;
  const bytesPerMs = (sampleRate * channels * 2) / 1000;
  let active;

  function clearTimer(state) {
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  function emitPhase(state, phase) {
    if (state.phase === phase) return;
    state.phase = phase;
    onPlaybackState?.(state.identity, phase);
  }

  function flushSentences(state) {
    for (const sentence of state.sentences) {
      if (sentence.reported) continue;
      if (state.pushedBytes < sentence.endByte) break;
      sentence.reported = true;
      onSentencePlayed?.(state.identity, sentence.index);
    }
  }

  function pullBytes(state, count) {
    const out = Buffer.alloc(frameBytes);
    let written = 0;
    while (written < count && state.chunks.length > 0) {
      const head = state.chunks[0];
      const available = head.length - state.offset;
      const take = Math.min(available, count - written);
      head.copy(out, written, state.offset, state.offset + take);
      written += take;
      state.offset += take;
      state.queuedBytes -= take;
      if (state.offset >= head.length) {
        state.chunks.shift();
        state.offset = 0;
      }
    }
    return out;
  }

  function schedule(state, delayMs = 0) {
    if (active !== state || state.stopped || state.held || state.pumping || state.timer) return;
    state.timer = setTimeout(
      () => {
        state.timer = undefined;
        void pump(state);
      },
      Math.max(0, delayMs),
    );
  }

  async function pump(state) {
    if (active !== state || state.stopped || state.held || state.pumping) return;
    state.pumping = true;
    try {
      while (active === state && !state.stopped && !state.held) {
        if (state.queuedBytes >= frameBytes) {
          const frameBuf = pullBytes(state, frameBytes);
          const samples = new Int16Array(
            frameBuf.buffer,
            frameBuf.byteOffset,
            frameBuf.byteLength / 2,
          );
          if (!state.playing) {
            state.playing = true;
            emitPhase(state, 'playing');
          }
          await onFrame(samples, sampleRate, channels, samplesPerFrame);
          if (active !== state || state.stopped || state.held) return;
          state.pushedBytes += frameBytes;
          flushSentences(state);
          // Pace approximately real-time when feeding an async AudioSource queue.
          const now = Date.now();
          if (!state.nextTickAt || state.nextTickAt < now - frameMs * 4) state.nextTickAt = now;
          state.nextTickAt += frameMs;
          const wait = state.nextTickAt - Date.now();
          if (wait > 1) {
            schedule(state, wait);
            return;
          }
          continue;
        }
        if (state.done) {
          if (state.queuedBytes > 0) {
            const rem = state.queuedBytes;
            const frameBuf = pullBytes(state, rem);
            const samples = new Int16Array(
              frameBuf.buffer,
              frameBuf.byteOffset,
              frameBuf.byteLength / 2,
            );
            if (!state.playing) {
              state.playing = true;
              emitPhase(state, 'playing');
            }
            await onFrame(samples, sampleRate, channels, samplesPerFrame);
            if (active !== state || state.stopped || state.held) return;
            state.pushedBytes += rem;
            flushSentences(state);
          }
          await onWaitForPlayout?.();
          if (active !== state || state.stopped || state.held) return;
          flushSentences(state);
          state.stopped = true;
          active = undefined;
          emitPhase(state, 'idle');
          onFinished?.(state.identity, Math.round(state.totalBytes / bytesPerMs), false);
          return;
        }
        // Waiting for more upstream audio chunks.
        return;
      }
    } finally {
      state.pumping = false;
      if (
        active === state &&
        !state.stopped &&
        !state.held &&
        !state.timer &&
        (state.queuedBytes >= frameBytes || state.done)
      ) {
        schedule(state, 0);
      }
    }
  }

  return {
    get id() {
      return active?.identity.id;
    },
    get playing() {
      return Boolean(active?.playing && !active?.held && !active?.stopped);
    },
    start(identity) {
      if (active) this.stop(active.identity.id);
      active = {
        identity: { id: identity.id, studentId: identity.studentId, epoch: identity.epoch },
        chunks: [],
        offset: 0,
        queuedBytes: 0,
        totalBytes: 0,
        pushedBytes: 0,
        done: false,
        held: false,
        holdDecisionId: undefined,
        stopped: false,
        playing: false,
        pumping: false,
        phase: undefined,
        nextTickAt: 0,
        timer: undefined,
        sentences: [],
      };
      emitPhase(active, 'preparing');
    },
    enqueue(id, base64Pcm) {
      if (!active || active.identity.id !== id || active.stopped || active.done) return;
      const buf = Buffer.from(base64Pcm, 'base64');
      if (!buf.length || buf.length % 2) return;
      active.chunks.push(buf);
      active.queuedBytes += buf.length;
      active.totalBytes += buf.length;
      if (!active.held) schedule(active, 0);
    },
    markSentence(id, index) {
      if (!active || active.identity.id !== id || active.stopped) return;
      if (active.sentences.some((s) => s.index === index)) return;
      active.sentences.push({ index, endByte: active.totalBytes, reported: false });
      flushSentences(active);
    },
    finish(id) {
      if (!active || active.identity.id !== id || active.stopped) return;
      active.done = true;
      if (!active.held) schedule(active, 0);
    },
    hold(id, decisionId) {
      if (!active || active.identity.id !== id || active.stopped) return false;
      active.held = true;
      active.holdDecisionId = decisionId;
      clearTimer(active);
      onClearQueue?.();
      emitPhase(active, 'holding');
      return true;
    },
    resume(id, decisionId) {
      if (
        !active ||
        active.identity.id !== id ||
        active.stopped ||
        !active.held ||
        active.holdDecisionId !== decisionId
      )
        return false;
      active.held = false;
      active.holdDecisionId = undefined;
      active.nextTickAt = 0;
      emitPhase(active, active.playing ? 'playing' : 'preparing');
      schedule(active, 0);
      return true;
    },
    stop(id = active?.identity.id) {
      const current = active;
      if (!current || current.identity.id !== id || current.stopped) return;
      current.stopped = true;
      active = undefined;
      clearTimer(current);
      onClearQueue?.();
      flushSentences(current);
      emitPhase(current, 'idle');
      const playedMs = Math.min(
        Math.round(current.pushedBytes / bytesPerMs),
        Math.round(current.totalBytes / bytesPerMs),
      );
      onFinished?.(current.identity, playedMs, true);
    },
  };
}
