import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { trainingOrigin } from '@/lib/teacher-training/origin';
import { trainingOwner } from '@/lib/teacher-training/identity';
import { handleTrainingRequest } from '@/lib/teacher-training/http';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';

afterEach(() => vi.unstubAllEnvs());

const request = (headers: Record<string, string> = {}) =>
  new Request('http://localhost:3000/api/teacher-training/projects', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'training.example.com',
      origin: 'https://training.example.com',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    body: JSON.stringify({
      title: '反向代理',
      grade: '高中',
      scope: '椭圆',
      clientRequestId: randomUUID(),
    }),
  });

it('accepts TLS termination with a configured public origin and renews a Secure identity', async () => {
  vi.stubEnv('TEACHER_TRAINING_PUBLIC_URL', 'https://training.example.com');
  vi.stubEnv('TRUST_PROXY_HEADERS', 'false');
  const store = new SqliteTrainingStore(':memory:');
  try {
    const response = await handleTrainingRequest(request(), ['projects'], async () => store);
    expect(response.status).toBe(201);
    expect(response.headers.get('set-cookie')).toContain('; Secure');
    const cookie = response.headers.get('set-cookie')!.split(';')[0];
    const headers = new Headers();
    const owner = trainingOwner(request({ cookie }), headers);
    expect(headers.get('set-cookie')).toContain(cookie + ';');
    expect(headers.get('set-cookie')).toContain('Max-Age=2592000');
    expect(trainingOwner(request({ cookie }), new Headers())).toBe(owner);
    const crossSite = await handleTrainingRequest(
      request({ origin: 'https://attacker.example' }),
      ['projects'],
      async () => store,
    );
    expect(crossSite.status).toBe(403);
  } finally {
    store.close();
  }
});

it('honors forwarding headers only with explicit proxy trust', () => {
  vi.stubEnv('TEACHER_TRAINING_PUBLIC_URL', '');
  const forwarded = request({
    'x-forwarded-host': 'training.example.com',
    'x-forwarded-proto': 'https',
  });
  vi.stubEnv('TRUST_PROXY_HEADERS', 'false');
  expect(trainingOrigin(forwarded)).toBe('http://training.example.com');
  vi.stubEnv('TRUST_PROXY_HEADERS', 'true');
  expect(trainingOrigin(forwarded)).toBe('https://training.example.com');
  expect(() =>
    trainingOrigin(request({ 'x-forwarded-host': 'trusted.example,attacker.example' })),
  ).toThrow();
});

it.each(['https://example.com/path', 'https://user:secret@example.com', 'file:///tmp', 'invalid'])(
  'rejects malformed public configuration %s',
  (value) => {
    vi.stubEnv('TEACHER_TRAINING_PUBLIC_URL', value);
    expect(() => trainingOrigin(request())).toThrow();
  },
);
