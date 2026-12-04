import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import {
  PgTrainingStore,
  ensureTrainingSchema,
  type TrainingQueryable,
} from '@/lib/teacher-training/pg-store';
import type { TrainingStore } from '@/lib/teacher-training/store';
import { TrainingService, appendEvent } from '@/lib/teacher-training/service';
import { emptyMaterial } from '@/lib/teacher-training/contracts';
import {
  StudentObservationService,
  type ObservationGenerator,
  type ObservationContext,
} from '@/lib/teacher-training/student-observation-service';
import { recordTransport, transition } from '@/lib/teacher-training/student-runtime';
import { readStudentRuntimeReview } from '@/lib/teacher-training/student-runtime-review';
import { studentCheckpoint } from '@/lib/teacher-training/student-runtime-checkpoint';
import { reportSourceHash } from '@/lib/teacher-training/report-service';
import { startStudentObservationRunner } from '@/lib/teacher-training/student-observation-runner';
import {
  ClassroomTaskService,
  type TaskRecognizer,
} from '@/lib/teacher-training/classroom-task-service';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture(backend: string) {
  let store: TrainingStore;
  if (backend === 'postgres') {
    const pg = new PGlite();
    await ensureTrainingSchema(pg as TrainingQueryable);
    store = new PgTrainingStore(pg as TrainingQueryable, (work) =>
      pg.transaction((tx) => work(tx as TrainingQueryable)),
    );
    cleanup.push(() => pg.close());
  } else {
    const sqlite = new SqliteTrainingStore(':memory:');
    store = sqlite;
    cleanup.push(() => sqlite.close());
  }
  const owner = 'owner-runtime',
    service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '一次函数',
    grade: '初二',
    scope: '斜率',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: {
      ...emptyMaterial(),
      objectives: '区分k与b',
      process: '比较例子、解释理由、变式检查。',
      notes: 'PRIVATE_TEACHER_NOTES',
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
        misconceptions: ['PRIVATE_LIN'],
      },
      {
        id: 'zhou',
        name: '小周',
        priorKnowledge: '',
        expression: 'reserved',
        misconceptions: ['PRIVATE_ZHOU'],
      },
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
  async function command(command: string) {
    const detail = await service.getSession(session.id);
    return service.command(session.id, {
      command,
      confirmed: true,
      expectedRevision: detail.session.revision,
      clientEventId: randomUUID(),
    });
  }
  async function say(text = '比较两条直线的倾斜程度。', intent = 'question') {
    const detail = await service.getSession(session.id);
    const result = await service.submitEvent(session.id, {
      type: 'teacher_text',
      text,
      intent,
      expectedRevision: detail.session.revision,
      clientEventId: randomUUID(),
    });
    const recognize: TaskRecognizer = async (context) => ({
      changes: context.events
        .filter((e) => e.seq > context.fromSeq && e.type === 'teacher_text')
        .map((e) => ({
          action: 'start',
          eventId: e.id,
          kind: 'question',
          instruction: e.text!,
          assignments: { lin: 'think', zhou: 'think' },
          evidence: [{ eventId: e.id, quote: e.text! }],
        })),
      responses: [],
    });
    recognize.verify = async () => true;
    const tasks = new ClassroomTaskService(store, owner);
    for (let i = 0; i < 10 && (await tasks.processOne(session.id, recognize, signal())); i++) {
      /* drain the shared task prerequisite */
    }
    return result;
  }
  await command('start');
  const first = await say();
  return {
    store,
    owner,
    service,
    session,
    command,
    say,
    first,
    observer: new StudentObservationService(store, owner),
  };
}
function proposal(context: ObservationContext) {
  const evidenceIds = [context.events.at(-1)!.id];
  return {
    task: 'thinking',
    taskSummary: '比较两条直线',
    question: { text: '截距会影响倾斜程度吗？', evidenceIds },
    evidenceIds,
    conceptUpdates: [],
  };
}
const signal = () => new AbortController().signal;

describe.each(['sqlite', 'postgres'])('student runtime (%s)', (backend) => {
  it('records silent students without changing public seq/revision and commits history atomically', async () => {
    const f = await fixture(backend),
      before = await f.service.getSession(f.session.id);
    await f.observer.processOne(
      f.session.id,
      async (context) => {
        const ownId = context.students[0].id;
        expect(context.students).toHaveLength(1);
        expect(JSON.stringify(context)).not.toContain(
          ownId === 'lin' ? 'PRIVATE_ZHOU' : 'PRIVATE_LIN',
        );
        expect(JSON.stringify(context)).not.toContain('PRIVATE_TEACHER_NOTES');
        return proposal(context);
      },
      signal(),
    );
    await f.observer.processOne(f.session.id, async (context) => proposal(context), signal());
    const after = await f.service.getSession(f.session.id);
    expect(after.session.seq).toBe(before.session.seq);
    expect(after.session.revision).toBe(before.session.revision);
    expect(after.events).toEqual(before.events);
    const state = await f.store.read(f.owner),
      runtime = state.studentRuntimes![f.session.id];
    expect(Object.values(runtime.students).every((s) => s.task === 'thinking')).toBe(true);
    expect(runtime.pending).toBe(false);
    const history = await f.store.readStudentHistory(f.owner, f.session.id);
    expect(history.filter((e) => e.kind === 'observation')).toHaveLength(2);
    expect(history.every((e, index) => e.revision === index + 1)).toBe(true);
    expect(await f.store.readStudentHistory('other-owner', f.session.id)).toEqual([]);
    const watermark = runtime.revision;
    await expect(
      f.store.update(f.owner, (current) => {
        transition(current, f.session.id, 'lin', 'transport', 'program', 2, { transport: 'error' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await f.store.read(f.owner)).studentRuntimes![f.session.id].revision).toBe(watermark);
    expect((await f.store.readStudentHistory(f.owner, f.session.id)).at(-1)!.revision).toBe(
      watermark,
    );
    expect(reportSourceHash(after)).not.toBe(reportSourceHash(before));
  });

  it('keeps a valid prefix while new teacher input and transport updates arrive', async () => {
    const f = await fixture(backend);
    let resolve!: (value: unknown) => void, captured!: ObservationContext;
    const running = f.observer.processOne(
      f.session.id,
      (context) => {
        captured = context;
        return new Promise((r) => {
          resolve = r;
        });
      },
      signal(),
    );
    while (!resolve) await new Promise((r) => setTimeout(r, 5));
    await f.say('再比较截距相同的图像。');
    await f.store.update(f.owner, (state) => recordTransport(state, f.session.id, 'lin', 'error'));
    resolve(proposal(captured));
    await running;
    const runtime = (await f.store.read(f.owner)).studentRuntimes![f.session.id];
    expect(runtime.students.lin.processedSeq).toBe(captured.throughSeq);
    expect(runtime.students.lin.transport).toBe('error');
    expect(runtime.students.lin.processing).toBe('pending');
    expect(runtime.pending).toBe(true);
    // A new service instance continues durable jobs rather than starting over.
    await new StudentObservationService(f.store, f.owner).processOne(
      f.session.id,
      async (context) => proposal(context),
      signal(),
    );
    expect((await f.store.read(f.owner)).studentRuntimes![f.session.id].students.zhou.task).toBe(
      'thinking',
    );
  });

  it('marks invalid model output as failure and never advances the cognitive cursor', async () => {
    const f = await fixture(backend);
    await f.observer.processOne(
      f.session.id,
      async () => ({
        task: 'listening',
        taskSummary: '',
        question: null,
        evidenceIds: ['invented'],
        conceptUpdates: [],
      }),
      signal(),
    );
    const runtime = (await f.store.read(f.owner)).studentRuntimes![f.session.id];
    expect(runtime.students.lin.processing).toBe('failed');
    expect(runtime.students.lin.task).toBe('unknown');
    expect(runtime.students.lin.processedSeq).toBe(0);
    expect(runtime.jobs.lin.attempts).toBe(1);
  });

  it('rejects late updates after pause/end and restores only the anchor checkpoint for rehearsal', async () => {
    const f = await fixture(backend);
    await f.observer.processOne(f.session.id, async (context) => proposal(context), signal());
    const anchor = await f.say('请说明理由。', 'check');
    const checkpoint = await studentCheckpoint(f.store, f.owner, f.session.id, anchor.event.id);
    await f.store.update(f.owner, (state) =>
      transition(state, f.session.id, 'lin', 'concept', 'model', anchor.event.seq, {
        question: { text: 'FUTURE_QUESTION', evidenceIds: [anchor.event.id] },
      }),
    );
    let resolve!: (value: unknown) => void, captured!: ObservationContext;
    const running = f.observer.processOne(
      f.session.id,
      (context) => {
        captured = context;
        return new Promise((r) => {
          resolve = r;
        });
      },
      signal(),
    );
    while (!resolve) await new Promise((r) => setTimeout(r, 5));
    await f.command('pause');
    resolve(proposal(captured));
    await running;
    expect((await f.store.read(f.owner)).studentRuntimes![f.session.id].students.lin.task).toBe(
      'paused',
    );
    await f.command('end');
    const created = await f.service.createRehearsal(f.session.id, {
      anchorEventId: anchor.event.id,
      clientRequestId: randomUUID(),
    });
    const restored = (await f.store.read(f.owner)).studentRuntimes![created.id];
    expect(restored.students.lin.question).toEqual(checkpoint!.lin.question);
    expect(JSON.stringify(restored)).not.toContain('FUTURE_QUESTION');
    expect(restored.students.lin.transport).toBe('unknown');
  });

  it('paginates an owner-bound, redacted history and preserves old missing data', async () => {
    const f = await fixture(backend);
    await f.observer.processOne(f.session.id, async (context) => proposal(context), signal());
    const view = await readStudentRuntimeReview(
      f.store,
      f.owner,
      f.session.id,
      new URLSearchParams(),
    );
    expect(view.available).toBe(true);
    expect(JSON.stringify(view)).not.toContain('截距会影响');
    expect(JSON.stringify(view)).not.toContain('PRIVATE');
    expect(view.entries.some((e) => e.source === 'model')).toBe(true);
    expect(await f.store.readStudentHistory(f.owner, f.session.id, 0, 1)).toHaveLength(1);
    expect((await f.store.readStudentHistory(f.owner, f.session.id, 1, 1))[0].revision).toBe(2);
    await expect(
      readStudentRuntimeReview(f.store, 'other-owner', f.session.id, new URLSearchParams()),
    ).rejects.toMatchObject({ status: 404 });
    await f.store.update(f.owner, (state) => {
      delete state.studentRuntimes;
    });
    // Legacy absence is checked on a store snapshot, not filled with listening states.
    const legacyStore = {
      ...f.store,
      read: async () => {
        const state = await f.store.read(f.owner);
        delete state.studentRuntimes;
        return state;
      },
      readStudentHistory: async () => [],
    } as unknown as TrainingStore;
    expect(
      (await readStudentRuntimeReview(legacyStore, f.owner, f.session.id, new URLSearchParams()))
        .available,
    ).toBe(false);
  });

  it('requires independent evidence verification for demonstrated understanding', async () => {
    const f = await fixture(backend);
    const check = await f.say('用一个新例子解释k的作用。', 'check');
    await f.store.update(f.owner, (state) =>
      appendEvent(
        state,
        state.sessions[f.session.id],
        randomUUID(),
        'student_speech',
        { studentId: 'lin', text: '比较y等于2x与y等于3x，后者在x同样增加时y增加得更多。' },
        'student',
      ),
    );
    const generator: ObservationGenerator = async (context) => ({
      ...proposal(context),
      conceptUpdates: [
        {
          concept: '斜率',
          oldRevision: 0,
          level: 'demonstrated',
          evidenceIds: [
            check.event.id,
            context.events.find((e) => e.type === 'student_speech')!.id,
          ],
        },
      ],
    });
    generator.verify = async () => false;
    await f.observer.processOne(f.session.id, generator, signal());
    expect(
      (await f.store.read(f.owner)).studentRuntimes![f.session.id].students.lin.concepts,
    ).toEqual([]);
    await f.say('请继续比较。', 'check');
    generator.verify = async () => true;
    await f.observer.processOne(f.session.id, generator, signal()); // Other student cannot use Lin's answer.
    await f.observer.processOne(f.session.id, generator, signal());
    const students = (await f.store.read(f.owner)).studentRuntimes![f.session.id].students;
    expect(students.lin.concepts[0]?.level).toBe('demonstrated');
    expect(students.zhou.concepts).toEqual([]);
  });

  it('leases jobs across instances, recovers expired work and deduplicates a repeated public write', async () => {
    const f = await fixture(backend);
    await f.store.update(f.owner, (state) => {
      delete state.studentRuntimes![f.session.id].jobs.zhou;
    });
    let release!: (value: unknown) => void, input!: ObservationContext;
    const first = f.observer.processOne(
      f.session.id,
      (context) => {
        input = context;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      signal(),
    );
    while (!release) await new Promise((r) => setTimeout(r, 5));
    expect(
      await new StudentObservationService(f.store, f.owner).processOne(
        f.session.id,
        async (context) => proposal(context),
        signal(),
      ),
    ).toBe(false);
    release(proposal(input));
    await first;
    const detail = await f.service.getSession(f.session.id),
      clientEventId = randomUUID();
    const body = {
      type: 'teacher_text',
      text: '新的讲解',
      expectedRevision: detail.session.revision,
      clientEventId,
    };
    await f.service.submitEvent(f.session.id, body);
    const before = (await f.store.read(f.owner)).studentRuntimes![f.session.id].revision;
    await f.service.submitEvent(f.session.id, body);
    expect((await f.store.read(f.owner)).studentRuntimes![f.session.id].revision).toBe(before);
    await new ClassroomTaskService(f.store, f.owner).processOne(
      f.session.id,
      async () => ({ changes: [], responses: [] }),
      signal(),
    );
    await f.store.update(f.owner, (state) => {
      const job = state.studentRuntimes![f.session.id].jobs.lin;
      job.token = 'crashed-process';
      job.until = Date.now() - 1;
    });
    expect(
      await new StudentObservationService(f.store, f.owner).processOne(
        f.session.id,
        async (context) => proposal(context),
        signal(),
      ),
    ).toBe(true);
  });
});

it('runs durable jobs with bounded scheduling and drains on shutdown', async () => {
  const f = await fixture('sqlite');
  const runner = startStudentObservationRunner({
    store: async () => f.store,
    generator: async () => async (context) => proposal(context),
    intervalMs: 60000,
  });
  await runner.tick();
  await runner.stop();
  const snapshot = await f.store.read(f.owner);
  expect(snapshot.studentRuntimes![f.session.id].students.lin.task).toBe('thinking');
  expect((await f.store.listStudentWork(Date.now())).length).toBeGreaterThan(0);
});
