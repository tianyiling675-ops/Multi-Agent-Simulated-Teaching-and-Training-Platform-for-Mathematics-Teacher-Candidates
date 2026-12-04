import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import {
  PgTrainingStore,
  ensureTrainingSchema,
  type TrainingQueryable,
} from '@/lib/teacher-training/pg-store';
import { TrainingService } from '@/lib/teacher-training/service';
import { emptyMaterial, type ClassroomEvent } from '@/lib/teacher-training/contracts';
import type { TrainingStore } from '@/lib/teacher-training/store';
import { buildReviewAnalytics } from '@/lib/teacher-training/review-analytics';
import { ReviewReportService } from '@/lib/teacher-training/report-service';
import { reportExportSections } from '@/lib/teacher-training/report-export';
import { handleTrainingRequest } from '@/lib/teacher-training/http';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture(backend = 'sqlite') {
  let store: TrainingStore;
  if (backend === 'postgres') {
    const pg = new PGlite();
    await ensureTrainingSchema(pg as TrainingQueryable);
    store = new PgTrainingStore(pg as TrainingQueryable, (work) =>
      pg.transaction((tx) => work(tx as TrainingQueryable)),
    );
    cleanup.push(() => pg.close());
  } else {
    const db = new SqliteTrainingStore(':memory:');
    store = db;
    cleanup.push(() => db.close());
  }
  const owner = 'owner-review';
  const service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '一次函数',
    grade: '初二',
    scope: '定义',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: {
      ...emptyMaterial(),
      objectives: '判断函数',
      process: '教学过程',
      notes: 'PRIVATE_NOTES',
      sources: [{ name: '原件', format: 'txt', originalText: 'PRIVATE_SOURCE' }],
    },
  });
  const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
  const config = await service.createClass({
    projectId: project.id,
    template: 'mixed',
    clientRequestId: randomUUID(),
    students: [
      {
        id: 'lin',
        name: '小林',
        priorKnowledge: '',
        expression: 'responsive',
        misconceptions: ['HIDDEN_STATE'],
      },
      { id: 'zhou', name: '小周', priorKnowledge: '', expression: 'reserved', misconceptions: [] },
    ],
  });
  const session = await service.createSession({
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'mixed',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 15,
    clientRequestId: randomUUID(),
  });
  const base = Date.parse('2026-11-23T00:00:00Z');
  const event = (
    seq: number,
    seconds: number,
    type: string,
    payload: ClassroomEvent['payload'] = {},
  ): ClassroomEvent => ({
    id: `evt_${seq}`,
    sessionId: session.id,
    seq,
    type,
    payload,
    clientEventId: randomUUID(),
    actorType: type === 'student_speech' ? 'student' : 'teacher',
    occurredAt: new Date(base + seconds * 1000).toISOString(),
    receivedAt: new Date(base + seconds * 1000).toISOString(),
    materialVersionId: material.id,
    visibility: 'classroom',
    schemaVersion: 1,
  });
  const events = [
    event(1, 0, 'start'),
    event(2, 10, 'teacher_text', { text: '为什么？', intent: 'question' }),
    event(3, 20, 'student_speech', { studentId: 'lin', turnId: 'answer1', text: '因为' }),
    event(4, 21, 'board_visibility', { open: true }),
    event(5, 22, 'student_speech', { studentId: 'lin', turnId: 'answer1', text: '次数是一次。' }),
    event(6, 60, 'pause'),
    event(7, 120, 'resume'),
    event(8, 135, 'teacher_text', {
      text: '举个新例子？',
      input: 'asr',
      voice: { callId: 'call', startedAt: new Date(base + 130000).toISOString() },
    }),
    event(9, 151, 'voice_interrupted', {
      studentId: 'zhou',
      voice: { callId: 'call', endedAt: new Date(base + 150000).toISOString(), playedMs: 3000 },
    }),
    event(10, 160, 'student_speech', {
      studentId: 'zhou',
      rehearsalSeed: true,
      text: '原来的回答',
    }),
    event(11, 180, 'end'),
  ];
  await store.update(owner, (state) => {
    state.events[session.id] = events;
    Object.assign(state.sessions[session.id], {
      status: 'ended',
      seq: 11,
      endedAt: events.at(-1)!.receivedAt,
    });
  });
  const reports = new ReviewReportService(store, owner);
  const analysis = {
    summary: '本轮有提问和回答记录。',
    dimensions: ['content', 'method', 'performance', 'effect'].map((id) => ({
      id,
      status: id === 'performance' ? 'insufficient' : 'review',
      note: '请结合原始片段复核。',
      eventIds: id === 'performance' ? [] : ['evt_2'],
    })),
    findings: [
      {
        kind: 'improvement',
        title: '追问理由',
        note: '继续检查判断依据。',
        eventIds: ['evt_3'],
        practice: '请学生解释判断依据。',
      },
    ],
    classifications: [{ eventId: 'evt_8', intent: 'check' }],
  };
  return {
    store,
    owner,
    service,
    session,
    reports,
    analysis,
    read: () => service.getSession(session.id),
  };
}

describe('single rehearsal dashboard facts', () => {
  it('keeps elapsed and active time separate, merges non-adjacent fragments, excludes seeds and interruptions', async () => {
    const f = await fixture();
    const detail = await f.read();
    const before = JSON.stringify(detail);
    const facts = buildReviewAnalytics(detail);
    expect(facts.activeSeconds).toBe(120);
    expect(facts.elapsedSeconds).toBe(180);
    expect(facts.pauses).toEqual([{ from: 60, to: 120 }]);
    expect(facts.answers).toBe(1);
    expect(facts.participants).toBe(1);
    expect(facts.interruptions).toBe(1);
    expect(facts.students.map((student) => student.answers)).toEqual([1, 0]);
    expect(facts.rows.find((row) => row.id === 'evt_3')).toMatchObject({
      text: '因为次数是一次。',
      lastSeq: 5,
      eventIds: ['evt_3', 'evt_5'],
    });
    expect(facts.unclassified).toBe(1);
    expect(facts.rows.find((row) => row.id === 'evt_8')).toMatchObject({
      seconds: 130,
      timing: 'voice',
    });
    expect(facts.rows.find((row) => row.id === 'evt_9')).toMatchObject({
      seconds: 147,
      timing: 'estimated-playback',
    });
    const overlay = buildReviewAnalytics(detail, [{ eventId: 'evt_8', intent: 'check' }]);
    expect(overlay.checks).toEqual({ confirmed: 0, inferred: 1 });
    expect(overlay.unclassified).toBe(0);
    expect(JSON.stringify(detail)).toBe(before);
  });
  it('uses write time with an explicit label when voice timing is unavailable', async () => {
    const f = await fixture();
    const detail = await f.read();
    detail.events[7].payload.voice = { callId: 'call' };
    expect(buildReviewAnalytics(detail).rows.find((row) => row.id === 'evt_8')).toMatchObject({
      seconds: 135,
      timing: 'recorded',
    });
  });
});

for (const backend of ['sqlite', 'postgres'])
  describe(`saved review report: ${backend}`, () => {
    it('persists reports independently, keeps retries idempotent, exports the same snapshot and isolates owners', async () => {
      const f = await fixture(backend);
      const before = await f.read();
      const generate = vi.fn(async (_system, prompt: string) => {
        expect(prompt).not.toMatch(/PRIVATE_NOTES|PRIVATE_SOURCE|HIDDEN_STATE/);
        return JSON.stringify(f.analysis);
      });
      const key = { clientRequestId: randomUUID() };
      const report = await f.reports.generate(
        f.session.id,
        key,
        generate,
        new AbortController().signal,
        'controlled-model',
      );
      expect(await f.reports.read(f.session.id)).toMatchObject({
        report,
        generating: false,
        stale: false,
      });
      expect(
        await f.reports.generate(
          f.session.id,
          key,
          generate,
          new AbortController().signal,
          'controlled-model',
        ),
      ).toEqual(report);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(await f.read()).toEqual(before);
      expect(report.facts.checks.inferred).toBe(1);
      expect(
        reportExportSections(await f.read(), report)
          .flatMap((section) => section.lines)
          .join('\n'),
      ).toContain(report.id);
      await expect(
        new ReviewReportService(f.store, 'other-owner').read(f.session.id),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    it('rejects invented citations and preserves the last good report after a failed regeneration', async () => {
      const f = await fixture(backend);
      const first = await f.reports.generate(
        f.session.id,
        { clientRequestId: randomUUID() },
        async () => JSON.stringify(f.analysis),
        new AbortController().signal,
        'test',
      );
      const invalid = structuredClone(f.analysis);
      invalid.findings[0].eventIds = ['foreign-event'];
      await expect(
        f.reports.generate(
          f.session.id,
          { clientRequestId: randomUUID() },
          async () => JSON.stringify(invalid),
          new AbortController().signal,
          'test',
        ),
      ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
      expect(await f.reports.read(f.session.id)).toMatchObject({
        report: first,
        generating: false,
        error: expect.any(String),
      });
    });
  });

it('prevents concurrent model calls and releases an aborted generation lease', async () => {
  const f = await fixture();
  let release!: (value: string) => void;
  const abort = new AbortController();
  const running = f.reports.generate(
    f.session.id,
    { clientRequestId: randomUUID() },
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    abort.signal,
    'test',
  );
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await expect(
    f.reports.generate(
      f.session.id,
      { clientRequestId: randomUUID() },
      async () => '',
      abort.signal,
      'test',
    ),
  ).rejects.toMatchObject({ code: 'REPORT_BUSY' });
  abort.abort();
  release(JSON.stringify(f.analysis));
  await expect(running).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  expect((await f.reports.read(f.session.id)).generating).toBe(false);
});

it('reports bounded, partial coverage for long transcripts and merges all analyzed batches', async () => {
  const f = await fixture();
  await f.store.update(f.owner, (state) => {
    const source = state.events[f.session.id][1];
    state.events[f.session.id] = Array.from({ length: 120 }, (_, index) => ({
      ...source,
      id: `long_${index}`,
      seq: index + 1,
      payload: { text: '长发言'.repeat(1000) },
    }));
    state.sessions[f.session.id].seq = 120;
  });
  const output = {
    ...f.analysis,
    dimensions: f.analysis.dimensions.map((entry) => ({
      ...entry,
      status: 'insufficient',
      eventIds: [],
    })),
    findings: [],
    classifications: [],
  };
  const generate = vi.fn(async () => JSON.stringify(output));
  const report = await f.reports.generate(
    f.session.id,
    { clientRequestId: randomUUID() },
    generate,
    new AbortController().signal,
    'test',
  );
  expect(generate.mock.calls.length).toBeGreaterThan(1);
  expect(report.coverage).toMatchObject({ total: 120, partial: true });
  expect(report.coverage.analyzed).toBeLessThan(120);
  expect(report.coverage.excerpted).toBeGreaterThan(0);
});

it('reports stale sources, refuses running sessions, and rejects cross-origin report creation', async () => {
  const f = await fixture();
  await f.reports.generate(
    f.session.id,
    { clientRequestId: randomUUID() },
    async () => JSON.stringify(f.analysis),
    new AbortController().signal,
    'test',
  );
  await f.store.update(f.owner, (state) => {
    state.sessions[f.session.id].status = 'running';
  });
  expect((await f.reports.read(f.session.id)).stale).toBe(true);
  await expect(
    f.reports.generate(
      f.session.id,
      { clientRequestId: randomUUID() },
      async () => '',
      new AbortController().signal,
      'test',
    ),
  ).rejects.toMatchObject({ code: 'REPORT_SESSION_RUNNING' });
  const response = await handleTrainingRequest(
    new Request(`http://localhost/api/teacher-training/sessions/${f.session.id}/report`, {
      method: 'POST',
      headers: { origin: 'https://foreign.example', 'content-type': 'application/json' },
      body: JSON.stringify({ clientRequestId: randomUUID() }),
    }),
    ['sessions', f.session.id, 'report'],
    async () => f.store,
  );
  expect(response.status).toBe(403);
});

it('reads reports through the owner-bound HTTP endpoint without generating or changing classroom events', async () => {
  const f = await fixture();
  const report = await f.reports.generate(
    f.session.id,
    { clientRequestId: randomUUID() },
    async () => JSON.stringify(f.analysis),
    new AbortController().signal,
    'test',
  );
  const token = 'a'.repeat(64);
  const identity = `device:${createHash('sha256').update(token).digest('hex')}`;
  const snapshot = await f.store.read(f.owner);
  await f.store.update(identity, (state) => Object.assign(state, snapshot));
  const path = ['sessions', f.session.id, 'report'];
  const own = await handleTrainingRequest(
    new Request(`http://localhost/api/teacher-training/${path.join('/')}`, {
      headers: { cookie: `training_identity=${token}` },
    }),
    path,
    async () => f.store,
  );
  expect(own.status).toBe(200);
  expect((await own.json()).data.report.id).toBe(report.id);
  const foreign = await handleTrainingRequest(
    new Request(`http://localhost/api/teacher-training/${path.join('/')}`),
    path,
    async () => f.store,
  );
  expect(foreign.status).toBe(404);
  expect((await f.store.read(identity)).events).toEqual(snapshot.events);
});
