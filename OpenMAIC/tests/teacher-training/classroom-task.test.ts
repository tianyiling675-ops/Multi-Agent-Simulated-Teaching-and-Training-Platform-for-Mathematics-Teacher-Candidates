import { afterEach, describe, expect, it, vi } from 'vitest';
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
  ClassroomTaskService,
  type TaskRecognizer,
  type TaskRecognitionContext,
} from '@/lib/teacher-training/classroom-task-service';
import { taskAt, taskEntries, taskForStudent } from '@/lib/teacher-training/classroom-tasks';
import { readClassroomTaskReview } from '@/lib/teacher-training/classroom-task-review';
import { StudentObservationService } from '@/lib/teacher-training/student-observation-service';
import { reportSourceHash } from '@/lib/teacher-training/report-service';

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});
const signal = () => new AbortController().signal;
function recognizer(action: 'start' | 'update' = 'start'): TaskRecognizer {
  return Object.assign(
    async (context: TaskRecognitionContext) => ({
      changes: context.events
        .filter((e) => e.seq > context.fromSeq && e.type === 'teacher_text')
        .map((e) => ({
          action,
          eventId: e.id,
          kind: 'question',
          instruction: e.text!,
          assignments: { lin: 'think', zhou: 'think' },
          evidence: [{ eventId: e.id, quote: e.text! }],
        })),
      responses: [],
    }),
    { verify: async () => true },
  );
}
async function fixture(backend: string, start = true) {
  let store: TrainingStore;
  if (backend === 'postgres') {
    const pg = new PGlite();
    await ensureTrainingSchema(pg as TrainingQueryable);
    store = new PgTrainingStore(pg as TrainingQueryable, (work) =>
      pg.transaction((tx) => work(tx as TrainingQueryable)),
    );
    closes.push(() => pg.close());
  } else {
    const sqlite = new SqliteTrainingStore(':memory:');
    store = sqlite;
    closes.push(() => sqlite.close());
  }
  const owner = 'task-owner',
    service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '一次函数',
    grade: '初二',
    scope: '任务验证',
    clientRequestId: randomUUID(),
  });
  const content = {
    ...emptyMaterial(),
    process: 'PRIVATE_PLAN_ANSWER',
    notes: 'PRIVATE_NOTE',
    segments: [{ id: 'plan_exercise', title: '课堂练习', goal: '计划练习，不证明已经布置' }],
  };
  await service.saveDraft(project.id, { expectedRevision: 0, content });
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
    plannedMinutes: 5,
    clientRequestId: randomUUID(),
  });
  const tasks = new ClassroomTaskService(store, owner);
  async function command(command: string, extra: Record<string, unknown> = {}) {
    const detail = await service.getSession(session.id);
    return service.command(session.id, {
      command,
      confirmed: true,
      expectedRevision: detail.session.revision,
      clientEventId: randomUUID(),
      ...extra,
    });
  }
  async function say(text = '比较两条直线并说明理由。') {
    const detail = await service.getSession(session.id);
    return service.submitEvent(session.id, {
      type: 'teacher_text',
      text,
      intent: 'question',
      expectedRevision: detail.session.revision,
      clientEventId: randomUUID(),
    });
  }
  async function process(generate = recognizer()) {
    return tasks.processOne(session.id, generate, signal());
  }
  if (start) await command('start');
  return { store, owner, service, session, tasks, command, say, process };
}

describe.each(['sqlite', 'postgres'])('shared classroom tasks (%s)', (backend) => {
  it('starts observing a legacy classroom at the next event without inventing its missing history', async () => {
    const f = await fixture(backend, false);
    await f.store.update(f.owner, (state) => {
      const session = state.sessions[f.session.id];
      session.status = 'running';
      session.seq = 10;
      state.events[session.id] = Array.from({ length: 10 }, (_, index) => ({
        id: 'legacy_' + index,
        sessionId: session.id,
        seq: index + 1,
        type: index ? 'teacher_text' : 'start',
        clientEventId: 'legacy_' + index,
        actorType: 'teacher',
        occurredAt: session.createdAt,
        receivedAt: session.createdAt,
        materialVersionId: session.materialVersionId,
        payload: index ? { text: '此前未观测的发言' } : {},
        visibility: 'classroom',
        schemaVersion: 1,
      }));
    });
    const fresh = await f.say('现在比较两条直线。');
    const before = await f.store.read(f.owner);
    expect(before.classroomTasks![f.session.id]).toMatchObject({
      processedSeq: 10,
      observedFromSeq: 11,
    });
    await f.process();
    const state = await f.store.read(f.owner);
    expect(taskAt(state, f.session.id, 5)).toBeNull();
    expect(taskAt(state, f.session.id, fresh.event.seq)?.instruction).toBe('现在比较两条直线。');
  });
  it('shares a stable task, updates named roles and preserves the public event ledger', async () => {
    const f = await fixture(backend),
      source = await f.say();
    const before = await f.service.getSession(f.session.id);
    const generate = recognizer();
    const capture = Object.assign(vi.fn(generate), { verify: generate.verify });
    await f.process(capture);
    const state = await f.store.read(f.owner);
    const task = taskAt(state, f.session.id, source.event.seq)!;
    expect(task).toMatchObject({
      kind: 'question',
      status: 'inferred',
      assignments: { lin: 'think', zhou: 'think' },
    });
    expect(JSON.stringify(capture.mock.calls[0][0])).not.toMatch(/PRIVATE_/);
    const after = await f.service.getSession(f.session.id);
    expect(after.events).toEqual(before.events);
    expect(after.session).toEqual(before.session);
    await f.command('call_on', { studentId: 'lin' });
    await f.process();
    const latest = await f.store.read(f.owner);
    expect(
      taskForStudent(latest, f.session.id, 'lin', latest.sessions[f.session.id].seq).task,
    ).toMatchObject({ id: task.id, expectedAction: 'answer' });
    expect(
      taskForStudent(latest, f.session.id, 'zhou', latest.sessions[f.session.id].seq).task,
    ).toMatchObject({ id: task.id, expectedAction: 'think' });
    expect(latest.studentRuntimes![f.session.id].jobs.lin.desiredSeq).toBe(
      latest.sessions[f.session.id].seq,
    );
    expect(Object.keys(latest.classroomTasks![f.session.id].tasks)).toHaveLength(1);
  });
  it('requires semantic support for an exercise even when its quote and planned segment exist', async () => {
    const f = await fixture(backend);
    await f.say('这两条直线的斜率相同。');
    const generate: TaskRecognizer = async (context) => {
      const event = context.events.at(-1)!;
      return {
        changes: [
          {
            action: 'start',
            eventId: event.id,
            kind: 'exercise',
            instruction: '完成教案里的练习',
            assignments: { lin: 'practice' },
            evidence: [{ eventId: event.id, quote: event.text! }],
            planSegmentId: 'plan_exercise',
          },
        ],
        responses: [],
      };
    };
    generate.verify = async (context) => {
      expect(context).not.toHaveProperty('planSegments');
      return false;
    };
    await f.process(generate);
    const state = await f.store.read(f.owner),
      task = Object.values(state.classroomTasks![f.session.id].tasks)[0];
    expect(task).toMatchObject({
      kind: 'unknown',
      status: 'pending',
      instruction: '任务要求待确认',
    });
    const observer = new StudentObservationService(f.store, f.owner);
    await observer.processOne(
      f.session.id,
      async (context) => ({
        task: 'practicing',
        taskSummary: '擅自练习',
        question: null,
        evidenceIds: [context.events.at(-1)!.id],
        conceptUpdates: [],
      }),
      signal(),
    );
    expect((await f.store.read(f.owner)).studentRuntimes![f.session.id].students.lin.task).toBe(
      'unknown',
    );
  });
  it('keeps an omitted student role unknown rather than declaring the student untargeted', async () => {
    const f = await fixture(backend);
    const source = await f.say();
    const generate: TaskRecognizer = Object.assign(
      async () => ({
        changes: [
          {
            action: 'start',
            eventId: source.event.id,
            kind: 'question',
            instruction: source.event.payload.text!,
            assignments: { lin: 'think' },
            evidence: [{ eventId: source.event.id, quote: source.event.payload.text! }],
          },
        ],
        responses: [],
      }),
      { verify: async () => true },
    );
    await f.process(generate);
    expect(
      taskForStudent(await f.store.read(f.owner), f.session.id, 'zhou', source.event.seq).task
        ?.expectedAction,
    ).toBe('unknown');
    expect(
      (
        await readClassroomTaskReview(f.store, f.owner, f.session.id)
      ).feedback[0].unknownStudents.map((s) => s.id),
    ).toContain('zhou');
  });
  it('keeps prefix versions, distinguishes clarification from a new task and rejects future quotes', async () => {
    const f = await fixture(backend),
      first = await f.say();
    await f.process();
    const firstTask = taskAt(await f.store.read(f.owner), f.session.id, first.event.seq)!;
    const second = await f.say('只比较倾斜程度，不比较上下位置。');
    await f.process(recognizer('update'));
    const state = await f.store.read(f.owner);
    expect(taskAt(state, f.session.id, first.event.seq)).toMatchObject({
      id: firstTask.id,
      instruction: first.event.payload.text,
    });
    expect(taskAt(state, f.session.id, second.event.seq)).toMatchObject({
      id: firstTask.id,
      instruction: second.event.payload.text,
    });
    const third = await f.say('接下来解释截距的含义。');
    await f.process();
    expect(taskAt(await f.store.read(f.owner), f.session.id, third.event.seq)?.id).not.toBe(
      firstTask.id,
    );
    await f.say('第四句');
    const forged: TaskRecognizer = async (context) => ({
      changes: [
        {
          ...((await recognizer()(context, signal())) as { changes: object[] }).changes[0],
          evidence: [{ eventId: context.events.at(-1)!.id, quote: '不存在的引文' }],
        },
      ],
      responses: [],
    });
    await f.process(forged);
    expect((await f.store.read(f.owner)).classroomTasks![f.session.id].attempts).toBe(1);
  });
  it('does not accept a late task result after pause and recovers the paused task on resume', async () => {
    const f = await fixture(backend);
    await f.say();
    await f.process();
    const original = taskAt(await f.store.read(f.owner), f.session.id, 2)!;
    await f.say('补充条件。');
    let release!: (value: unknown) => void, captured!: TaskRecognitionContext;
    const pending = f.process(
      Object.assign(
        async (context: TaskRecognitionContext) => {
          captured = context;
          return new Promise((resolve) => {
            release = resolve;
          });
        },
        { verify: async () => true },
      ),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await f.command('pause');
    const revision = (await f.store.read(f.owner)).classroomTasks![f.session.id].revision;
    release(await recognizer('update')(captured, signal()));
    await pending;
    expect((await f.store.read(f.owner)).classroomTasks![f.session.id].revision).toBe(revision);
    await f.command('resume');
    await f.process(recognizer('update'));
    const state = await f.store.read(f.owner);
    expect(taskAt(state, f.session.id, state.sessions[f.session.id].seq)).toMatchObject({
      id: original.id,
      phase: 'active',
      instruction: '补充条件。',
    });
  });
  it('records one public response across sentences and leaves silent listeners eligible for simulation', async () => {
    const f = await fixture(backend),
      question = await f.say();
    await f.process();
    await f.store.update(f.owner, (state) => {
      for (const text of ['倾斜程度相同。', '因为斜率相同。'])
        appendEvent(
          state,
          state.sessions[f.session.id],
          randomUUID(),
          'student_speech',
          { studentId: 'lin', turnId: 'response_one', text },
          'student',
        );
    });
    const generate: TaskRecognizer = async (context) => ({
      changes: [],
      responses: [
        {
          eventIds: context.events.filter((e) => e.type === 'student_speech').map((e) => e.id),
          verdict: 'responds',
          evidenceIds: context.events.map((e) => e.id),
        },
      ],
    });
    await f.process(generate);
    const view = await readClassroomTaskReview(f.store, f.owner, f.session.id);
    expect(view.feedback[0].responses).toHaveLength(1);
    expect(view.feedback[0].responses[0]).toMatchObject({ studentId: 'lin', verdict: 'responds' });
    expect(view.feedback[0].assignedStudents).toHaveLength(2);
    expect(view.feedback[0].unknownStudents).toHaveLength(2);
    expect(view.feedback[0].task.evidence[0].eventId).toBe(question.event.id);
    await f.say('再解释一下改变截距的影响。');
    await f.process(recognizer('update'));
    const updated = await readClassroomTaskReview(f.store, f.owner, f.session.id);
    expect(updated.feedback[0].responses[0].instructionAtResponse).toBe(
      question.event.payload.text,
    );
    expect(updated.feedback[0].responses[0].verdict).toBe('responds');
  });
  it('keeps teacher corrections separate, invalidates reports and preserves idempotency and ownership', async () => {
    const f = await fixture(backend),
      first = await f.say();
    await f.process();
    await f.command('end');
    const before = await f.service.getSession(f.session.id),
      state = await f.store.read(f.owner),
      runtime = state.classroomTasks![f.session.id],
      task = Object.values(runtime.tasks)[0];
    const body = {
      clientRequestId: randomUUID(),
      expectedRevision: runtime.revision,
      taskId: task.id,
      kind: 'check',
      instruction: '复核比较理由',
      assignments: { lin: 'answer', zhou: 'listen' },
      startEventId: first.event.id,
      endEventId: before.events.at(-1)!.id,
      evidence: [{ eventId: first.event.id, quote: first.event.payload.text! }],
    };
    const saved = await f.tasks.correct(f.session.id, body);
    expect(await f.tasks.correct(f.session.id, body)).toEqual(saved);
    const after = await f.service.getSession(f.session.id);
    expect(after.events).toEqual(before.events);
    expect(reportSourceHash(after)).not.toBe(reportSourceHash(before));
    expect(taskAt(await f.store.read(f.owner), f.session.id, first.event.seq)?.instruction).toBe(
      first.event.payload.text,
    );
    const view = await readClassroomTaskReview(f.store, f.owner, f.session.id);
    expect(view.feedback[0].task.status).toBe('corrected');
    await expect(
      readClassroomTaskReview(f.store, 'another-owner', f.session.id),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      f.tasks.correct(f.session.id, { ...body, clientRequestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT' });
  });
  it('leases shared work, recovers expiry and keeps failed recognition unknown', async () => {
    const f = await fixture(backend);
    await f.say();
    let release!: (value: unknown) => void, captured!: TaskRecognitionContext;
    const generate: TaskRecognizer = Object.assign(
      async (context: TaskRecognitionContext) => {
        captured = context;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      { verify: async () => true },
    );
    const pending = f.process(generate);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await f.process()).toBe(false);
    release(await recognizer()(captured, signal()));
    await pending;
    await f.say('新的任务要求。');
    await f.store.update(f.owner, (state) => {
      const runtime = state.classroomTasks![f.session.id];
      runtime.token = 'dead-worker';
      runtime.until = Date.now() - 1;
      runtime.workAt = 0;
    });
    expect(await f.process()).toBe(true);
    await f.say('无法完成的识别');
    for (let attempt = 0; attempt < 3; attempt++) {
      await f.store.update(f.owner, (state) => {
        state.classroomTasks![f.session.id].workAt = 0;
      });
      await f.process(async () => {
        throw new Error('provider unavailable');
      });
    }
    const observer = new StudentObservationService(f.store, f.owner);
    await observer.processOne(
      f.session.id,
      async (context) => ({
        task: 'thinking',
        taskSummary: '不能确认',
        question: null,
        evidenceIds: [context.events.at(-1)!.id],
        conceptUpdates: [],
      }),
      signal(),
    );
    const state = await f.store.read(f.owner);
    expect(state.studentRuntimes![f.session.id].students.lin).toMatchObject({
      task: 'unknown',
      taskRecognition: 'failed',
      taskRef: null,
    });
    await f.say('下一条明确要求。');
    expect((await f.store.read(f.owner)).classroomTasks![f.session.id].attempts).toBe(0);
  });
  it('allows a manual task when automatic recognition was missing', async () => {
    const f = await fixture(backend),
      first = await f.say();
    await f.command('end');
    const end = (await f.service.getSession(f.session.id)).events.at(-1)!;
    const task = await f.tasks.correct(f.session.id, {
      clientRequestId: randomUUID(),
      expectedRevision: 0,
      kind: 'question',
      instruction: first.event.payload.text,
      assignments: { lin: 'think', zhou: 'listen' },
      startEventId: first.event.id,
      endEventId: end.id,
      evidence: [{ eventId: first.event.id, quote: first.event.payload.text! }],
    });
    const view = await readClassroomTaskReview(f.store, f.owner, f.session.id);
    expect(view.feedback[0].task.id).toBe(task.id);
    expect(view.feedback[0].task.status).toBe('corrected');
    expect(taskAt(await f.store.read(f.owner), f.session.id, first.event.seq)).toBeNull();
  });
  it('restores only task knowledge committed at the rehearsal anchor', async () => {
    const f = await fixture(backend);
    await f.say();
    await f.process();
    const anchor = await f.say('原任务中的追问');
    await f.process(recognizer('update'));
    await f.say('未来任务');
    await f.process();
    await f.command('end');
    const rehearsal = await f.service.createRehearsal(f.session.id, {
      anchorEventId: anchor.event.id,
      clientRequestId: randomUUID(),
    });
    const entries = taskEntries(await f.store.read(f.owner), rehearsal.id);
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toMatch(/未来任务|原任务中的追问/);
    expect(entries[0].kind === 'task' && entries[0].task.instruction).toBe(
      '比较两条直线并说明理由。',
    );
  });
});
