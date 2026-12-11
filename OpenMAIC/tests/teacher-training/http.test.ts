import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { handleTrainingRequest } from '@/lib/teacher-training/http';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';

const store = new SqliteTrainingStore(':memory:');
afterAll(() => store.close());
const url = 'http://localhost:3002/api/teacher-training/';
function send(path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return handleTrainingRequest(
    new Request(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    path.split('/'),
    async () => store,
  );
}

describe('training HTTP boundary', () => {
  it('routes overview and private class drafts through the same owner boundary', async () => {
    const boot = await send('capabilities');
    const cookie = boot.headers.get('set-cookie')!.split(';')[0];
    const project = (
      await (
        await send(
          'projects',
          { title: '班级草稿', grade: '高二', scope: '配置', clientRequestId: randomUUID() },
          cookie,
        )
      ).json()
    ).data;
    const path = `projects/${project.id}/class-draft`;
    const body = {
      expectedRevision: 0,
      template: 'mixed',
      plannedMinutes: 15,
      materialVersionId: null,
      students: [
        {
          id: 'lin',
          name: '小林',
          expression: 'responsive',
          priorKnowledge: '',
          misconceptions: ['配置私有内容'],
        },
      ],
    };
    const response = await handleTrainingRequest(
      new Request(url + path, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      path.split('/'),
      async () => store,
    );
    expect(response.status).toBe(200);
    expect(
      (await (await send(path, undefined, cookie)).json()).data.students[0].misconceptions,
    ).toEqual(['配置私有内容']);
    expect((await send(path)).status).toBe(404);
    const overview = await send('overview', undefined, cookie);
    expect(overview.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(await overview.json())).not.toContain('配置私有内容');
  });

  it('issues a private device credential, persists on retry, and rejects another device', async () => {
    const boot = await send('capabilities');
    const setCookie = boot.headers.get('set-cookie')!;
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0];
    const create = await send(
      'projects',
      { title: '代数', grade: '初中', scope: '方程', clientRequestId: randomUUID() },
      cookie,
    );
    expect(create.status).toBe(201);
    const project = (await create.json()).data;
    expect((await send(`projects/${project.id}`, undefined, cookie)).status).toBe(200);
    expect((await send(`projects/${project.id}`)).status).toBe(404);
    expect(
      (await send(`projects/${project.id}`, undefined, undefined, { 'x-learner-key': cookie }))
        .status,
    ).toBe(404);
    expect(create.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(project)).not.toContain('device:');
  });

  it('rejects owner injection and cross-origin mutation', async () => {
    const body = { title: '代数', grade: '初中', scope: '方程', clientRequestId: randomUUID() };
    expect((await send('projects', { ...body, ownerId: 'victim' })).status).toBe(400);
    expect(
      (await send('projects', body, undefined, { origin: 'https://elsewhere.example' })).status,
    ).toBe(403);
    expect(
      (await send('projects', body, undefined, { 'sec-fetch-site': 'cross-site' })).status,
    ).toBe(403);
  });

  it('accepts the browser Host when Next.js normalizes the internal URL to localhost', async () => {
    const response = await send(
      'projects',
      { title: '椭圆', grade: '高中', scope: '概念', clientRequestId: randomUUID() },
      undefined,
      {
        host: '127.0.0.1:3002',
        origin: 'http://127.0.0.1:3002',
        'sec-fetch-site': 'same-origin',
      },
    );
    expect(response.status).toBe(201);
  });

  it.each<Record<string, string>>([
    { origin: 'http://localhost:3002' },
    { origin: 'http://127.0.0.1:3003' },
    { origin: 'https://127.0.0.1:3002' },
    { origin: 'null' },
    { origin: 'http://127.0.0.1:3002', 'sec-fetch-site': 'cross-site' },
    {
      origin: 'https://elsewhere.example',
      'x-forwarded-host': 'elsewhere.example',
      'x-forwarded-proto': 'https',
    },
  ])('rejects a different browser origin or cross-site request: %j', async (headers) => {
    const response = await send(
      'projects',
      { title: '椭圆', grade: '高中', scope: '概念', clientRequestId: randomUUID() },
      undefined,
      { host: '127.0.0.1:3002', ...headers },
    );
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('ORIGIN_REJECTED');
  });

  it('fails closed when storage is unavailable and still retains identity on the error response', async () => {
    const response = await handleTrainingRequest(
      new Request(url + 'projects'),
      ['projects'],
      async () => {
        throw new Error('private connection string');
      },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('set-cookie')).toContain('training_identity');
    const body = await response.json();
    expect(body.retryable).toBe(true);
    expect(JSON.stringify(body)).not.toContain('private connection');
  });

  it('does not offer a candidate rubric as a published scoring standard', async () => {
    expect((await (await send('rubrics')).json()).data).toEqual([]);
    expect((await send('sessions/invalid/analyses', {})).status).toBe(404);
    expect((await send('projects', { title: 'a'.repeat(600_100) })).status).toBe(413);
  });

  it('exposes GET and POST /sessions/:id/tasks within the owner boundary', async () => {
    const boot = await send('capabilities');
    const cookie = boot.headers.get('set-cookie')!.split(';')[0];
    expect((await send('sessions/missing/tasks', undefined, cookie)).status).toBe(404);
    const project = (
      await (
        await send(
          'projects',
          { title: '任务接口', grade: '初二', scope: '测试', clientRequestId: randomUUID() },
          cookie,
        )
      ).json()
    ).data;
    await handleTrainingRequest(
      new Request(url + `drafts/${project.id}`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          content: {
            objectives: '',
            priorKnowledge: '',
            keyPoints: '',
            process: '讲解一次函数',
            exercises: '',
            notes: '',
            segments: [],
            sources: [],
          },
        }),
      }),
      ['drafts', project.id],
      async () => store,
    );
    const material = (
      await (await send(`drafts/${project.id}/confirm`, { expectedRevision: 1 }, cookie)).json()
    ).data;
    const cls = (
      await (
        await send(
          'class-configs',
          {
            projectId: project.id,
            template: 'mixed',
            clientRequestId: randomUUID(),
            students: [
              {
                id: 'lin',
                name: '小林',
                priorKnowledge: '',
                expression: 'responsive',
                misconceptions: [],
              },
            ],
          },
          cookie,
        )
      ).json()
    ).data;
    const session = (
      await (
        await send(
          'sessions',
          {
            projectId: project.id,
            materialVersionId: material.id,
            classConfigVersionId: cls.id,
            inputMode: 'mixed',
            assistance: 'independent',
            scope: 'full',
            plannedMinutes: 5,
            clientRequestId: randomUUID(),
          },
          cookie,
        )
      ).json()
    ).data;
    const getRes = await send(`sessions/${session.id}/tasks`, undefined, cookie);
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).data).toMatchObject({ available: false, feedback: [] });
    // Another device cannot access this session's tasks.
    expect((await send(`sessions/${session.id}/tasks`)).status).toBe(404);
  });
});
