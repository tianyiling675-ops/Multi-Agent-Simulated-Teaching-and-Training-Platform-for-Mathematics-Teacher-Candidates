export const LIVEKIT_DATA_TOPIC = 'classroom-v2';
export const MAX_DATA_CHUNK_BYTES = 12_000;
export const MAX_DATA_MESSAGE_BYTES = 64 * 1024;
const MAX_CHUNKS_PER_MESSAGE = 16;
const MAX_INFLIGHT_MESSAGES = 16;
const CHUNK_TTL_MS = 15_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeLiveKitDataChunks(
  message: unknown,
  idFactory: () => string = () => crypto.randomUUID(),
): Uint8Array<ArrayBuffer>[] {
  const raw = JSON.stringify(message);
  const rawBytes = encoder.encode(raw);
  if (rawBytes.byteLength > MAX_DATA_MESSAGE_BYTES) {
    throw new Error('消息超过实时通道传输上限。');
  }
  if (rawBytes.byteLength <= MAX_DATA_CHUNK_BYTES) {
    return [rawBytes];
  }
  const slices: string[] = [];
  const maxBodyBytes = 9_500;
  let start = 0;
  while (start < raw.length) {
    let end = Math.min(raw.length, start + Math.floor(maxBodyBytes / 3));
    if (end === start) end = start + 1;
    while (end < raw.length) {
      const next = Math.min(raw.length, end + 512);
      if (encoder.encode(raw.slice(start, next)).byteLength <= maxBodyBytes) end = next;
      else break;
    }
    while (end > start + 1 && encoder.encode(raw.slice(start, end)).byteLength > maxBodyBytes) {
      end--;
    }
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

export function createLiveKitDataDecoder<T extends Record<string, unknown>>(
  onMessage: (message: T) => void,
  now: () => number = () => Date.now(),
) {
  const inflight = new Map<
    string,
    { total: number; parts: (string | undefined)[]; received: number; updatedAt: number }
  >();

  function prune() {
    const cutoff = now() - CHUNK_TTL_MS;
    for (const [id, entry] of inflight) {
      if (entry.updatedAt < cutoff) inflight.delete(id);
    }
    while (inflight.size > MAX_INFLIGHT_MESSAGES) {
      const oldest = inflight.keys().next().value;
      if (oldest !== undefined) inflight.delete(oldest);
      else break;
    }
  }

  return function push(payload: Uint8Array) {
    if (!payload || payload.byteLength > MAX_DATA_MESSAGE_BYTES) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(decoder.decode(payload));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed._lkChunk !== 1) {
      onMessage(parsed as T);
      return;
    }
    const { id, seq, total, body } = parsed;
    if (
      typeof id !== 'string' ||
      !id ||
      id.length > 64 ||
      typeof total !== 'number' ||
      !Number.isInteger(total) ||
      total < 2 ||
      total > MAX_CHUNKS_PER_MESSAGE ||
      typeof seq !== 'number' ||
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
      if (assembled && typeof assembled === 'object') onMessage(assembled as T);
    } catch {
      // Ignore malformed chunk payloads.
    }
  };
}
