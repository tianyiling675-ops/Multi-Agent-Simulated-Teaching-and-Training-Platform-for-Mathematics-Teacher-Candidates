'use client';
import { getCurrentModelConfig } from '@/lib/utils/model-config';

export type SentencePacket = {
  type: string;
  index?: number;
  displayText?: string;
  spokenText?: string;
  studentId?: string;
  hands?: string[];
  message?: string;
};
export async function* trainingSentenceStream(
  path: string,
  body: unknown,
  signal: AbortSignal,
): AsyncGenerator<SentencePacket> {
  const config = getCurrentModelConfig();
  const response = await fetch(`/api/teacher-training/${path}`, {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]),
    headers: {
      'Content-Type': 'application/json',
      ...(config
        ? {
            'x-model': config.modelString,
            'x-api-key': config.apiKey,
            'x-base-url': config.baseUrl,
            'x-provider-type': config.providerType ?? '',
          }
        : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({}));
    throw Object.assign(new Error(error.message || '学生回应未能开始。'), { code: error.code });
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = '';
  try {
    let finished = false;
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 64000) throw new Error('学生回应片段过长。');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const packet = JSON.parse(line) as SentencePacket;
        if (packet.type === 'error') throw new Error(packet.message || '学生回应未完成。');
        if (packet.type === 'done') finished = true;
        yield packet;
      }
      if (chunk.done) {
        if (!finished || buffer.trim()) throw new Error('学生回应流尚未完整结束。');
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function trainingApi<T>(
  path: string,
  body?: unknown,
  options: {
    method?: string;
    signal?: AbortSignal;
    model?: boolean;
    timeoutMs?: number;
    keepalive?: boolean;
  } = {},
): Promise<T> {
  const config = options.model ? getCurrentModelConfig() : null;
  const response = await fetch(`/api/teacher-training/${path}`, {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    cache: 'no-store',
    keepalive: options.keepalive,
    signal: AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(options.timeoutMs ?? (options.model ? 240_000 : 45_000)),
    ]),
    headers: {
      'Content-Type': 'application/json',
      ...(config
        ? {
            'x-model': config.modelString,
            'x-api-key': config.apiKey,
            'x-base-url': config.baseUrl,
            'x-provider-type': config.providerType ?? '',
          }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw Object.assign(new Error(result.message || '请求失败，请保留输入后重试。'), {
      code: result.code,
      status: response.status,
    });
  return result.data as T;
}
export const classroomHref = (sessionId: string) =>
  `/teacher-training/sessions/${encodeURIComponent(sessionId)}/classroom`;
export const recordsHref = (projectId: string, sessionId: string) =>
  `/teacher-training?project=${encodeURIComponent(projectId)}&tab=records&session=${encodeURIComponent(sessionId)}`;
