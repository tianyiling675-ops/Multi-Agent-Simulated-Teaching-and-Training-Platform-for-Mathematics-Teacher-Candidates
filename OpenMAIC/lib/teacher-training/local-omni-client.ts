export type LocalOmniFallbackMode = 'omni' | 'cloud_tts' | 'none';

export interface LocalOmniConfig {
  url: string;
  token?: string;
  voice: string;
  maxNewTokens: number;
  timeoutMs: number;
  cooldownMs: number;
  fallback: boolean;
  fallbackMode: LocalOmniFallbackMode;
}

export interface LocalOmniSentencePacket {
  index: number;
  displayText: string;
  spokenText: string;
  durationMs: number;
  pcm: string;
}

const MAX_BUFFER_CHARS = 3_000_000;
const MAX_PCM_BYTES = 1_440_000; // 30s at 24kHz mono PCM16 (gateway hard limit)

/** Per-URL short cooldown after connectivity/availability failures so an offline GPU skips repeated detours while recovering automatically once started. */
const circuitOpenUntil = new Map<string, number>();

export function isLocalOmniCircuitOpen(url: string, now = Date.now()): boolean {
  const until = circuitOpenUntil.get(url);
  if (!until) return false;
  if (until <= now) {
    circuitOpenUntil.delete(url);
    return false;
  }
  return true;
}

export function markLocalOmniUnavailable(url: string, cooldownMs: number, now = Date.now()) {
  if (cooldownMs > 0) circuitOpenUntil.set(url, now + cooldownMs);
}

export function markLocalOmniAvailable(url: string) {
  circuitOpenUntil.delete(url);
}

export function resetLocalOmniCircuitBreaker() {
  circuitOpenUntil.clear();
}

export class LocalOmniUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalOmniUnavailableError';
  }
}

function isLoopbackHost(hostname: string) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function resolveLocalOmniConfig(
  env: Record<string, string | undefined> = process.env,
): LocalOmniConfig | null {
  const rawUrl = env.TEACHER_LOCAL_OMNI_URL?.trim();
  if (!rawUrl) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('TEACHER_LOCAL_OMNI_URL 不是合法的 URL。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('TEACHER_LOCAL_OMNI_URL 仅支持 http 或 https 协议。');
  }

  const token = env.TEACHER_LOCAL_OMNI_TOKEN?.trim() || undefined;
  if (!token && !isLoopbackHost(parsed.hostname)) {
    throw new Error('非本机自建 Omni 地址必须配置 TEACHER_LOCAL_OMNI_TOKEN。');
  }

  const fallbackRaw = env.TEACHER_LOCAL_OMNI_FALLBACK?.trim().toLowerCase();
  let fallbackMode: LocalOmniFallbackMode = 'omni';
  if (['false', '0', 'none', 'off'].includes(fallbackRaw ?? '')) {
    fallbackMode = 'none';
  } else if (['cloud_tts', 'cloud', 'tts', 'sentence'].includes(fallbackRaw ?? '')) {
    fallbackMode = 'cloud_tts';
  }
  const fallback = fallbackMode !== 'none';

  return {
    url: parsed.toString(),
    token,
    voice: env.TEACHER_LOCAL_OMNI_VOICE?.trim() || 'Chelsie',
    maxNewTokens: clampInt(env.TEACHER_LOCAL_OMNI_MAX_TOKENS, 76, 16, 160),
    timeoutMs: clampInt(env.TEACHER_LOCAL_OMNI_TIMEOUT_MS, 25_000, 3_000, 90_000),
    cooldownMs: clampInt(env.TEACHER_LOCAL_OMNI_COOLDOWN_MS, 20_000, 0, 120_000),
    fallback,
    fallbackMode,
  };
}

export async function* streamLocalOmniSentences(
  config: LocalOmniConfig,
  payload: { system: string; purpose: string },
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): AsyncGenerator<LocalOmniSentencePacket> {
  if (config.fallback && isLocalOmniCircuitOpen(config.url)) {
    throw new LocalOmniUnavailableError('自建微调语音服务冷却期内，快速回退至云端语音。');
  }
  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;

  let response: Response;
  try {
    response = await fetchImpl(config.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        system: payload.system,
        purpose: payload.purpose,
        voice: config.voice,
        maxNewTokens: config.maxNewTokens,
      }),
      signal: combinedSignal,
    });
  } catch (error) {
    if (!signal.aborted && config.fallback) {
      markLocalOmniUnavailable(config.url, config.cooldownMs);
    }
    throw error;
  }

  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => response.statusText);
    if (config.fallback && (response.status === 404 || response.status >= 500)) {
      markLocalOmniUnavailable(config.url, config.cooldownMs);
    }
    throw new LocalOmniUnavailableError(
      `自建微调语音服务暂不可用 (${response.status}): ${detail.slice(0, 120)}`,
    );
  }
  markLocalOmniAvailable(config.url);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let expectedIndex = 0;

  try {
    while (true) {
      const part = await reader.read();
      buffer += part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
      if (buffer.length > MAX_BUFFER_CHARS) {
        throw new Error('自建语音单句输出超过传输限制。');
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;

        let packet: Record<string, unknown>;
        try {
          packet = JSON.parse(line) as Record<string, unknown>;
        } catch {
          throw new Error('自建语音流返回了无效 JSON。');
        }

        if (packet.type === 'error') {
          throw new Error(
            typeof packet.message === 'string' && packet.message.trim()
              ? packet.message.trim()
              : '自建语音生成失败。',
          );
        }
        if (packet.type === 'done') {
          if (expectedIndex === 0) throw new Error('自建语音模型没有返回回答。');
          return;
        }
        if (packet.type !== 'sentence') continue;

        const index = packet.index;
        const displayText = typeof packet.displayText === 'string' ? packet.displayText.trim() : '';
        const spokenText =
          typeof packet.spokenText === 'string' && packet.spokenText.trim()
            ? packet.spokenText.trim()
            : displayText;
        const pcm = typeof packet.pcm === 'string' ? packet.pcm.trim() : '';

        if (index !== expectedIndex || !displayText || !pcm) {
          throw new Error('自建语音流返回了格式无效的句子数据。');
        }
        const decoded = Buffer.from(pcm, 'base64');
        if (!decoded.length || decoded.length % 2 !== 0 || decoded.length > MAX_PCM_BYTES) {
          throw new Error('自建语音流返回了无效的 24kHz PCM 音频。');
        }
        expectedIndex++;
        yield {
          index,
          displayText,
          spokenText,
          durationMs: Math.round(decoded.length / 48),
          pcm,
        };
      }
      if (part.done) {
        if (buffer.trim()) throw new Error('自建语音流未完整结束。');
        if (expectedIndex === 0) throw new Error('自建语音模型没有返回回答。');
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
