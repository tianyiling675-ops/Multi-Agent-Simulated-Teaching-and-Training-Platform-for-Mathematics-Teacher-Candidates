import { afterEach, expect, it, vi } from 'vitest';
const { createVoiceBridge } = await import(
  process.env.TEACHER_VOICE_TEST_GATEWAY ?? '../../scripts/teacher-voice-gateway.mjs'
);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('allows a queued classroom transaction to finish after the former three-second deadline', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url, options) =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          });
          setTimeout(() => resolve(Response.json({ data: { accepted: true } })), 4000);
        }),
    ),
  );
  const result = createVoiceBridge('http://app:3000', 'test-secret')({ action: 'room-status' });
  const passed = expect(result).resolves.toEqual({ accepted: true });
  await vi.advanceTimersByTimeAsync(4000);
  await passed;
});

it('preserves server rejection codes so revoked rooms remain diagnosable', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ code: 'VOICE_CALL_ENDED' }, { status: 409 })),
  );
  await expect(
    createVoiceBridge('http://app:3000', 'test-secret')({ action: 'room-sync' }),
  ).rejects.toMatchObject({ code: 'VOICE_CALL_ENDED', status: 409, action: 'room-sync' });
});

it('still propagates cancellation when the teacher changes the floor', async () => {
  const controller = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          });
        }),
    ),
  );
  const result = createVoiceBridge('http://app:3000', 'test-secret')(
    { action: 'room-plan' },
    controller.signal,
  );
  const cancelled = expect(result).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await cancelled;
});
