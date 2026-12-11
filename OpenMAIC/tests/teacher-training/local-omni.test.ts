import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isLocalOmniCircuitOpen,
  resetLocalOmniCircuitBreaker,
  resolveLocalOmniConfig,
  streamLocalOmniSentences,
} from '@/lib/teacher-training/local-omni-client';

beforeEach(() => {
  resetLocalOmniCircuitBreaker();
});

function ndjsonResponse(chunks: string[], status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  });
}

describe('resolveLocalOmniConfig', () => {
  it('returns null when TEACHER_LOCAL_OMNI_URL is unset', () => {
    expect(resolveLocalOmniConfig({})).toBeNull();
    expect(resolveLocalOmniConfig({ TEACHER_LOCAL_OMNI_URL: '   ' })).toBeNull();
  });

  it('rejects non-http protocols and public URLs without bearer token', () => {
    expect(() =>
      resolveLocalOmniConfig({ TEACHER_LOCAL_OMNI_URL: 'ftp://gpu.example.com/v1/student-speech' }),
    ).toThrow('仅支持 http 或 https');

    expect(() =>
      resolveLocalOmniConfig({ TEACHER_LOCAL_OMNI_URL: 'https://gpu.example.com/v1/student-speech' }),
    ).toThrow('TEACHER_LOCAL_OMNI_TOKEN');
  });

  it('accepts loopback URL without token and parses public HTTPS URL with token', () => {
    const local = resolveLocalOmniConfig({
      TEACHER_LOCAL_OMNI_URL: 'http://127.0.0.1:6006/v1/student-speech',
    });
    expect(local?.url).toBe('http://127.0.0.1:6006/v1/student-speech');
    expect(local?.fallback).toBe(true);
    expect(local?.fallbackMode).toBe('omni');
    expect(local?.voice).toBe('Chelsie');

    const remote = resolveLocalOmniConfig({
      TEACHER_LOCAL_OMNI_URL: 'https://gpu.example.com/v1/student-speech',
      TEACHER_LOCAL_OMNI_TOKEN: 'secret-token-1234567890',
      TEACHER_LOCAL_OMNI_VOICE: 'Ethan',
      TEACHER_LOCAL_OMNI_MAX_TOKENS: '64',
      TEACHER_LOCAL_OMNI_TIMEOUT_MS: '15000',
      TEACHER_LOCAL_OMNI_FALLBACK: 'false',
    });
    expect(remote).toEqual({
      url: 'https://gpu.example.com/v1/student-speech',
      token: 'secret-token-1234567890',
      voice: 'Ethan',
      maxNewTokens: 64,
      timeoutMs: 15000,
      cooldownMs: 20000,
      fallback: false,
      fallbackMode: 'none',
    });

    expect(
      resolveLocalOmniConfig({
        TEACHER_LOCAL_OMNI_URL: 'http://127.0.0.1:6006/v1/student-speech',
        TEACHER_LOCAL_OMNI_FALLBACK: 'omni',
      })?.fallbackMode,
    ).toBe('omni');

    expect(
      resolveLocalOmniConfig({
        TEACHER_LOCAL_OMNI_URL: 'http://127.0.0.1:6006/v1/student-speech',
        TEACHER_LOCAL_OMNI_FALLBACK: 'cloud_tts',
      })?.fallbackMode,
    ).toBe('cloud_tts');
  });
});

describe('streamLocalOmniSentences', () => {
  const samplePcm = Buffer.alloc(4800).toString('base64'); // 100ms at 24kHz mono PCM16

  it('streams multi-sentence NDJSON across split chunks and forwards Bearer auth', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer test-secret-token');
      const sent = JSON.parse(String(init?.body));
      expect(sent).toEqual({
        system: '学生小林画像',
        purpose: '回答导数问题',
        voice: 'Chelsie',
        maxNewTokens: 76,
      });
      const line0 = JSON.stringify({
        type: 'sentence',
        index: 0,
        displayText: '老师，还得看左右导数是否变号。',
        spokenText: '老师，还得看左右导数是否变号。',
        pcm: samplePcm,
      });
      const line1 = JSON.stringify({
        type: 'sentence',
        index: 1,
        displayText: '因为零点左右都为正就不是极值点。',
        pcm: samplePcm,
      });
      const done = JSON.stringify({ type: 'done', sentences: 2 });
      // Intentionally split across chunk boundaries
      return ndjsonResponse([line0.slice(0, 25), `${line0.slice(25)}\n${line1}\n${done}\n`]);
    });

    const config = resolveLocalOmniConfig({
      TEACHER_LOCAL_OMNI_URL: 'https://gpu.example.com/v1/student-speech',
      TEACHER_LOCAL_OMNI_TOKEN: 'test-secret-token',
    })!;

    const out = [];
    for await (const sentence of streamLocalOmniSentences(
      config,
      { system: '学生小林画像', purpose: '回答导数问题' },
      new AbortController().signal,
      fetchMock as unknown as typeof fetch,
    )) {
      out.push(sentence);
    }

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      index: 0,
      displayText: '老师，还得看左右导数是否变号。',
      durationMs: 100,
      pcm: samplePcm,
    });
    expect(out[1]).toMatchObject({
      index: 1,
      spokenText: '因为零点左右都为正就不是极值点。',
      durationMs: 100,
    });
  });

  it('rejects out-of-order sentence indices, invalid PCM alignment, and stream error packets', async () => {
    const config = resolveLocalOmniConfig({
      TEACHER_LOCAL_OMNI_URL: 'http://127.0.0.1:6006/v1/student-speech',
    })!;

    const badOrderFetch = vi.fn(async () =>
      ndjsonResponse([
        `${JSON.stringify({ type: 'sentence', index: 1, displayText: '跳过0', pcm: samplePcm })}\n`,
      ]),
    );
    await expect(async () => {
      for await (const _ of streamLocalOmniSentences(
        config,
        { system: 's', purpose: 'p' },
        new AbortController().signal,
        badOrderFetch as unknown as typeof fetch,
      )) {
        void _;
      }
    }).rejects.toThrow('格式无效');

    const badPcmFetch = vi.fn(async () =>
      ndjsonResponse([
        `${JSON.stringify({
          type: 'sentence',
          index: 0,
          displayText: '奇数字节PCM',
          pcm: Buffer.from([1, 2, 3]).toString('base64'),
        })}\n`,
      ]),
    );
    await expect(async () => {
      for await (const _ of streamLocalOmniSentences(
        config,
        { system: 's', purpose: 'p' },
        new AbortController().signal,
        badPcmFetch as unknown as typeof fetch,
      )) {
        void _;
      }
    }).rejects.toThrow('无效的 24kHz PCM');

    const errorPacketFetch = vi.fn(async () =>
      ndjsonResponse([`${JSON.stringify({ type: 'error', message: 'GPU 显存不足' })}\n`]),
    );
    await expect(async () => {
      for await (const _ of streamLocalOmniSentences(
        config,
        { system: 's', purpose: 'p' },
        new AbortController().signal,
        errorPacketFetch as unknown as typeof fetch,
      )) {
        void _;
      }
    }).rejects.toThrow('GPU 显存不足');
  });

  it('opens a short circuit breaker after 404/network unavailability and recovers after cooldown', async () => {
    const config = resolveLocalOmniConfig({
      TEACHER_LOCAL_OMNI_URL: 'https://offline-gpu.example.com/v1/student-speech',
      TEACHER_LOCAL_OMNI_TOKEN: 'test-secret-token',
      TEACHER_LOCAL_OMNI_COOLDOWN_MS: '5000',
    })!;
    const offlineFetch = vi.fn(async () => new Response('Not Found', { status: 404 }));

    await expect(async () => {
      for await (const _ of streamLocalOmniSentences(
        config,
        { system: 's', purpose: 'p' },
        new AbortController().signal,
        offlineFetch as unknown as typeof fetch,
      )) {
        void _;
      }
    }).rejects.toThrow('404');

    expect(offlineFetch).toHaveBeenCalledTimes(1);
    expect(isLocalOmniCircuitOpen(config.url)).toBe(true);

    // Subsequent call within cooldown fails fast without hitting fetch again
    await expect(async () => {
      for await (const _ of streamLocalOmniSentences(
        config,
        { system: 's', purpose: 'p' },
        new AbortController().signal,
        offlineFetch as unknown as typeof fetch,
      )) {
        void _;
      }
    }).rejects.toThrow('冷却期内');
    expect(offlineFetch).toHaveBeenCalledTimes(1);
  });
});
