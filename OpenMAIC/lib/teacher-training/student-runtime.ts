import type { ClassroomEvent, TrainingState } from './contracts';
import type { StudentConceptState } from './classroom-contracts';
import {
  initialStudentState,
  type StudentRuntime,
  type StudentRuntimeState,
  type StudentTransition,
} from './student-runtime-contracts';

/** Synchronous reducers only. The stores persist the snapshot and queued journal
 * rows in one transaction. These rows never enter the public classroom ledger. */
export function studentRuntime(state: TrainingState, sessionId: string): StudentRuntime {
  state.studentRuntimes ??= {};
  if (state.studentRuntimes[sessionId]) return state.studentRuntimes[sessionId];
  const session = state.sessions[sessionId];
  const roster = state.classes[session.classConfigVersionId]?.students ?? [];
  const runtime: StudentRuntime = {
    version: 1,
    revision: 0,
    epoch: 0,
    pending: false,
    workAt: 0,
    students: Object.create(null),
    jobs: Object.create(null),
    anchors: {},
    playbackReceipts: {},
  };
  state.studentRuntimes[sessionId] = runtime;
  for (const student of roster) {
    const old = state.classrooms?.[sessionId]?.studentStates;
    runtime.students[student.id] = initialStudentState(
      old && Object.hasOwn(old, student.id) ? old[student.id] : [],
    );
    transition(state, sessionId, student.id, 'baseline', 'program', session.seq);
  }
  return runtime;
}

export function transition(
  state: TrainingState,
  sessionId: string,
  studentId: string,
  kind: StudentTransition['kind'],
  source: StudentTransition['source'],
  sourceSeq: number,
  patch: Partial<StudentRuntimeState> = {},
  metadata: { startedAt?: string; model?: string } = {},
) {
  const runtime = state.studentRuntimes?.[sessionId];
  const current = runtime?.students[studentId];
  if (!runtime || !current) return;
  Object.assign(current, patch);
  current.revision++;
  current.updatedAt = new Date().toISOString();
  runtime.revision++;
  (state.studentJournal ??= []).push({
    sessionId,
    revision: runtime.revision,
    studentId,
    kind,
    source,
    sourceSeq,
    recordedAt: current.updatedAt,
    ...metadata,
    state: structuredClone(current),
  });
}

export function queueStudentObservation(state: TrainingState, event: ClassroomEvent) {
  const runtime = studentRuntime(state, event.sessionId);
  // The anchor is the state already committed when this public event appeared.
  runtime.anchors[event.id] = runtime.revision;
  if (['pause', 'recover', 'end'].includes(event.type)) {
    runtime.epoch++;
    runtime.jobs = {};
    runtime.pending = false;
    for (const id of Object.keys(runtime.students))
      transition(state, event.sessionId, id, 'lifecycle', 'program', event.seq, {
        task: event.type === 'end' ? 'completed' : 'paused',
        processing: 'stopped',
        delivery: 'unknown',
      });
    return;
  }
  if (
    ![
      'start',
      'resume',
      'teacher_text',
      'student_speech',
      'call_on',
      'page_exposure',
      'board_visibility',
      'board_operation',
    ].includes(event.type)
  )
    return;
  if (state.sessions[event.sessionId].status !== 'running') return;
  for (const [id, student] of Object.entries(runtime.students)) {
    const job = Object.hasOwn(runtime.jobs, id) ? runtime.jobs[id] : undefined;
    if (job) {
      job.desiredSeq = event.seq;
      if (job.attempts >= 3) {
        job.attempts = 0;
        job.retryAt = 0;
      }
    } else runtime.jobs[id] = { desiredSeq: event.seq, retryAt: 0, attempts: 0 };
    if (student.processing !== 'pending')
      transition(state, event.sessionId, id, 'processing', 'program', event.seq, {
        processing: 'pending',
      });
  }
  runtime.pending = true;
  runtime.workAt = 0;
}

export function recordTransport(
  state: TrainingState,
  sessionId: string,
  studentId: string,
  phase: string,
) {
  const runtime = studentRuntime(state, sessionId);
  const transport =
    phase === 'connecting' ? 'connecting' : phase === 'error' ? 'error' : 'connected';
  if (runtime.students[studentId]?.transport !== transport)
    transition(state, sessionId, studentId, 'transport', 'program', state.sessions[sessionId].seq, {
      transport,
    });
}

export function disconnectStudents(state: TrainingState, sessionId: string) {
  const runtime = state.studentRuntimes?.[sessionId];
  if (!runtime) return;
  for (const [id, student] of Object.entries(runtime.students))
    if (student.transport !== 'disconnected')
      transition(state, sessionId, id, 'transport', 'program', state.sessions[sessionId].seq, {
        transport: 'disconnected',
        delivery: 'unknown',
      });
}

export function recordConcepts(
  state: TrainingState,
  sessionId: string,
  studentId: string,
  concepts: StudentConceptState[],
) {
  const runtime = studentRuntime(state, sessionId);
  if (
    runtime.students[studentId] &&
    JSON.stringify(runtime.students[studentId].concepts) !== JSON.stringify(concepts)
  )
    transition(
      state,
      sessionId,
      studentId,
      'concept',
      'published_response',
      state.sessions[sessionId].seq,
      { concepts: structuredClone(concepts) },
    );
}
