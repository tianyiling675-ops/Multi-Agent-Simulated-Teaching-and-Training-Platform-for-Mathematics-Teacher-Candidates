import { randomUUID } from 'node:crypto';
import type { SessionStorageOptions, TrainingStore } from './store';
import type { TrainingState } from './contracts';
import { studentVisibleContext } from './student-context';
import {
  observationSchema,
  type StudentObservation,
  type StudentRuntime,
} from './student-runtime-contracts';
import { studentRuntime, transition } from './student-runtime';
import { taskForStudent } from './classroom-tasks';

export type ObservationContext = ReturnType<typeof observationContext>;
export interface ObservationGenerator {
  (context: ObservationContext, signal: AbortSignal): Promise<unknown>;
  model?: string;
  verify?: (
    context: ObservationContext,
    change: StudentObservation['conceptUpdates'][number],
    signal: AbortSignal,
  ) => Promise<boolean>;
}
function observationContext(
  state: TrainingState,
  sessionId: string,
  studentId: string,
  cutoff: number,
) {
  const student = studentRuntime(state, sessionId).students[studentId];
  const context = studentVisibleContext(state, sessionId, {
    id: 'observation',
    requestId: 'observation',
    triggerId: 'observation',
    studentId,
    epoch: 0,
    cutoff,
    status: 'generating',
    committedLength: 0,
    createdAt: new Date().toISOString(),
  });
  return {
    ...context,
    students: context.students.map((s) => ({ ...s, concepts: student.concepts })),
    pages: context.pages.slice(-3),
    events: context.events.slice(-40),
    visualAssets: context.visualAssets.slice(-2),
    current: structuredClone(student),
    fromSeq: student.processedSeq,
    throughSeq: cutoff,
  };
}
function schedule(runtime: StudentRuntime) {
  const jobs = Object.entries(runtime.jobs).filter(
    ([id, job]) => job.desiredSeq > runtime.students[id].processedSeq && job.attempts < 3,
  );
  runtime.pending = jobs.length > 0;
  runtime.workAt = jobs.length
    ? Math.max(
        Date.now(),
        Math.min(...jobs.map(([, j]) => Math.max(j.retryAt, j.token ? (j.until ?? 0) : 0))),
      )
    : 0;
}
const write = <T>(
  store: TrainingStore,
  owner: string,
  session: string,
  fn: (state: TrainingState) => T,
  options?: SessionStorageOptions,
) =>
  store.updateSession ? store.updateSession(owner, session, fn, options) : store.update(owner, fn);

export class StudentObservationService {
  constructor(
    private store: TrainingStore,
    private owner: string,
  ) {}

  async processOne(sessionId: string, generate: ObservationGenerator, signal: AbortSignal) {
    signal.throwIfAborted();
    const callerSignal = signal;
    signal = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
    const token = randomUUID();
    const claim = await write(this.store, this.owner, sessionId, (state) => {
      if (state.sessions[sessionId]?.status !== 'running') return null;
      const runtime = studentRuntime(state, sessionId),
        now = Date.now();
      const entry = Object.entries(runtime.jobs)
        .sort(([, a], [, b]) => (a.lastStarted ?? 0) - (b.lastStarted ?? 0))
        .find(
          ([id, job]) =>
            job.desiredSeq > runtime.students[id].processedSeq &&
            job.attempts < 3 &&
            job.retryAt <= now &&
            (!job.token || (job.until ?? 0) <= now),
        );
      if (!entry) return null;
      const [id, job] = entry;
      const cutoff = Math.min(job.desiredSeq, runtime.students[id].processedSeq + 24);
      const tasks = state.classroomTasks?.[sessionId];
      if (tasks && tasks.processedSeq < cutoff && tasks.attempts < 3) return null;
      job.token = token;
      job.until = now + 45_000;
      job.lastStarted = now;
      schedule(runtime);
      transition(
        state,
        sessionId,
        id,
        'processing',
        'program',
        cutoff,
        { processing: 'pending' },
        { startedAt: new Date(now).toISOString() },
      );
      const context = observationContext(state, sessionId, id, cutoff);
      const needsVisualAssets =
        context.visualAssets.length === 0 &&
        (context.pages.some((p) => p.elements.some((e) => e.type === 'image')) ||
          (context.currentDisplay?.elements.some((e) => e.type === 'image') ?? false) ||
          context.board.some((e) => e.type === 'image'));
      return {
        id,
        epoch: runtime.epoch,
        revision: runtime.students[id].revision,
        cutoff,
        startedAt: new Date().toISOString(),
        context,
        needsVisualAssets,
      };
    }, { includeAssets: false });
    if (!claim) return false;
    try {
      if (claim.needsVisualAssets && this.store.readSession) {
        const fullState = await this.store.readSession(this.owner, sessionId, {
          includeAssets: true,
          includeMaterial: true,
        });
        claim.context.visualAssets = studentVisibleContext(fullState, sessionId, {
          id: 'observation',
          requestId: 'observation',
          triggerId: 'observation',
          studentId: claim.id,
          epoch: 0,
          cutoff: claim.cutoff,
          status: 'generating',
          committedLength: 0,
          createdAt: claim.startedAt,
        }).visualAssets.slice(-2);
      }
      if (!claim.context.events.some((e) => e.seq > claim.context.fromSeq)) {
        await write(
          this.store,
          this.owner,
          sessionId,
          (state) => {
            const runtime = state.studentRuntimes?.[sessionId],
              job = runtime?.jobs[claim.id];
            if (!runtime || job?.token !== token) return;
            delete job.token;
            delete job.until;
            transition(state, sessionId, claim.id, 'observation', 'program', claim.cutoff, {
              processedSeq: claim.cutoff,
              task:
                runtime.students[claim.id].task === 'paused'
                  ? 'unknown'
                  : runtime.students[claim.id].task,
              processing: job.desiredSeq > claim.cutoff ? 'pending' : 'current',
              taskRecognition: claim.context.classroomTask?.processing ?? 'unavailable',
              taskRef: claim.context.classroomTask?.task ?? null,
            });
            schedule(runtime);
          },
          { includeMaterial: false, includeAssets: false },
        );
        return true;
      }
      const result = observationSchema.parse(await generate(claim.context, signal));
      signal.throwIfAborted();
      const allowed = new Set(claim.context.events.map((e) => e.id));
      const citations = [
        ...result.evidenceIds,
        ...(result.question?.evidenceIds ?? []),
        ...result.conceptUpdates.flatMap((c) => c.evidenceIds),
      ];
      if (citations.some((id) => !allowed.has(id))) throw new Error('Unseen observation evidence');
      // A new observation must cite an event actually in this incremental range.
      if (
        !result.evidenceIds.some((id) =>
          claim.context.events.some((e) => e.id === id && e.seq > claim.context.fromSeq),
        )
      )
        throw new Error('Missing current observation evidence');
      const verified = new Set<string>();
      for (const change of result.conceptUpdates.filter((c) => c.level === 'demonstrated')) {
        const events = claim.context.events.filter((e) => change.evidenceIds.includes(e.id));
        const answer = events.find((e) => e.type === 'student_speech' && e.studentId === claim.id);
        const check = events.find(
          (e) => e.type === 'teacher_text' && e.intent === 'check' && answer && e.seq < answer.seq,
        );
        if (
          check &&
          answer &&
          generate.verify &&
          (await generate.verify(claim.context, change, signal))
        )
          verified.add(change.concept);
      }
      signal.throwIfAborted();
      await write(
        this.store,
        this.owner,
        sessionId,
        (state) => {
          const runtime = state.studentRuntimes?.[sessionId],
            student = runtime?.students[claim.id],
            job = runtime?.jobs[claim.id];
          if (!runtime || !student || job?.token !== token) return;
          delete job.token;
          delete job.until;
          if (state.sessions[sessionId].status !== 'running' || runtime.epoch !== claim.epoch) return;
          // Connection/playback changes may happen while the model runs. Compare the
          // cognitive cursor and concept revisions instead of the transport revision.
          if (
            student.processedSeq !== claim.context.fromSeq ||
            JSON.stringify(taskForStudent(state, sessionId, claim.id, claim.cutoff)) !==
              JSON.stringify(claim.context.classroomTask) ||
            JSON.stringify(student.concepts) !== JSON.stringify(claim.context.current.concepts)
          ) {
            job.retryAt = Date.now();
            schedule(runtime);
            return;
          }
          const concepts = structuredClone(student.concepts);
          for (const change of result.conceptUpdates) {
            const existing = concepts.find((c) => c.concept === change.concept);
            if (
              (existing?.revision ?? 0) !== change.oldRevision ||
              (change.level === 'demonstrated' && !verified.has(change.concept))
            )
              continue;
            const next = {
              concept: change.concept,
              level: change.level,
              revision: change.oldRevision + 1,
              evidenceIds: change.evidenceIds,
            };
            if (existing) Object.assign(existing, next);
            else if (concepts.length < 40) concepts.push(next);
          }
          transition(
            state,
            sessionId,
            claim.id,
            'observation',
            'model',
            claim.cutoff,
            {
              processedSeq: claim.cutoff,
              processing: job.desiredSeq > claim.cutoff ? 'pending' : 'current',
              task:
                !claim.context.classroomTask?.task ||
                claim.context.classroomTask.task.status === 'pending' ||
                (result.task === 'practicing' &&
                  claim.context.classroomTask.task.expectedAction !== 'practice')
                  ? 'unknown'
                  : result.task,
              taskSummary: claim.context.classroomTask?.task?.instruction ?? '',
              taskRef: claim.context.classroomTask?.task ?? null,
              taskRecognition: claim.context.classroomTask?.processing ?? 'unavailable',
              question: result.question,
              concepts,
              evidenceIds: result.evidenceIds,
            },
            { startedAt: claim.startedAt, model: generate.model },
          );
          const run = state.classrooms?.[sessionId];
          if (run)
            Object.defineProperty(run.studentStates, claim.id, {
              value: structuredClone(concepts),
              writable: true,
              configurable: true,
              enumerable: true,
            });
          job.attempts = 0;
          job.retryAt = 0;
          schedule(runtime);
        },
        { includeMaterial: false, includeAssets: false },
      );
    } catch (error) {
      await write(
        this.store,
        this.owner,
        sessionId,
        (state) => {
          const runtime = state.studentRuntimes?.[sessionId],
            job = runtime?.jobs[claim.id];
          if (!runtime || job?.token !== token) return;
          delete job.token;
          delete job.until;
          if (!callerSignal.aborted) {
            job.attempts++;
            transition(
              state,
              sessionId,
              claim.id,
              'failure',
              'program',
              claim.cutoff,
              { processing: 'failed' },
              { startedAt: claim.startedAt },
            );
          }
          job.retryAt =
            Date.now() + (callerSignal.aborted ? 0 : Math.min(30_000, 2000 * 2 ** job.attempts));
          schedule(runtime);
        },
        { includeMaterial: false, includeAssets: false },
      );
      if (callerSignal.aborted) throw error;
    }
    return true;
  }
}
