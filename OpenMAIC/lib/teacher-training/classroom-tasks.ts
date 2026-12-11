import { randomUUID } from 'node:crypto';
import type { ClassroomEvent, TrainingState } from './contracts';
import type {
  ClassroomTask,
  ClassroomTaskEntry,
  ClassroomTaskRuntime,
} from './classroom-task-contracts';

export function classroomTasks(state: TrainingState, sessionId: string): ClassroomTaskRuntime {
  state.classroomTasks ??= {};
  return (state.classroomTasks[sessionId] ??= {
    version: 1,
    revision: 0,
    processedSeq: 0,
    desiredSeq: 0,
    epoch: 0,
    pending: false,
    workAt: 0,
    attempts: 0,
    tasks: {},
    responses: {},
    anchors: {},
  });
}
export function taskEntries(state: TrainingState, sessionId: string) {
  return Object.values(state.taskHistory ?? {})
    .filter((e) => e.sessionId === sessionId)
    .sort((a, b) => a.revision - b.revision);
}
export function appendTaskEntry(
  state: TrainingState,
  sessionId: string,
  entry: Omit<ClassroomTaskEntry, 'sessionId' | 'revision' | 'recordedAt'> &
    (
      | { kind: 'task'; task: ClassroomTask }
      | { kind: 'response'; response: import('./classroom-task-contracts').TaskResponseAssessment }
    ),
) {
  const runtime = classroomTasks(state, sessionId);
  if (entry.kind === 'task')
    entry = {
      ...entry,
      task: {
        ...entry.task,
        version: Math.max(runtime.tasks[entry.task.id]?.version ?? 0, entry.task.version - 1) + 1,
      },
    };
  const saved = {
    ...entry,
    sessionId,
    revision: ++runtime.revision,
    recordedAt: new Date().toISOString(),
  } as ClassroomTaskEntry;
  (state.taskHistory ??= {})[sessionId + ':' + saved.revision.toString().padStart(10, '0')] =
    structuredClone(saved);
  if (saved.kind === 'task') {
    runtime.tasks[saved.task.id] = structuredClone(saved.task);
    if (saved.task.phase === 'active') runtime.activeId = saved.task.id;
    else if (runtime.activeId === saved.task.id) delete runtime.activeId;
  } else
    Object.defineProperty(runtime.responses, saved.response.key, {
      value: structuredClone(saved.response),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return saved;
}
export function refreshTaskSnapshots(state: TrainingState, sessionId: string) {
  const runtime = classroomTasks(state, sessionId);
  const ordered = taskEntries(state, sessionId)
    .filter((e) => e.kind === 'task')
    .sort((a, b) => a.effectiveSeq - b.effectiveSeq || a.revision - b.revision);
  for (const entry of ordered) {
    if (entry.kind !== 'task') continue;
    const existing = runtime.tasks[entry.task.id];
    // Prevent an earlier premature program close (e.g. session end before tail analysis)
    // from overwriting a newer revision that closed the task at an earlier boundary.
    if (
      existing &&
      entry.source === 'program' &&
      existing.phase === 'closed' &&
      existing.endSeq !== null &&
      entry.task.endSeq !== null &&
      entry.task.endSeq > existing.endSeq &&
      existing.version > entry.task.version
    )
      continue;
    runtime.tasks[entry.task.id] = structuredClone(entry.task);
  }
  for (const entry of taskEntries(state, sessionId))
    if (entry.kind === 'task' && entry.source === 'teacher')
      runtime.tasks[entry.task.id] = structuredClone(entry.task);
}
/** Read what the classroom evidence supported at this prefix. Teacher review
 * annotations never change the simulated students' historical knowledge. */
export function taskAt(
  state: TrainingState,
  sessionId: string,
  cutoff: number,
  through = Number.MAX_SAFE_INTEGER,
  includePaused = false,
) {
  const latest = new Map<string, { task: ClassroomTask; seq: number; revision: number }>();
  for (const entry of taskEntries(state, sessionId)) {
    if (
      entry.kind !== 'task' ||
      entry.source === 'teacher' ||
      entry.revision > through ||
      entry.effectiveSeq > cutoff
    )
      continue;
    const old = latest.get(entry.task.id);
    if (
      !old ||
      entry.effectiveSeq > old.seq ||
      (entry.effectiveSeq === old.seq && entry.revision > old.revision)
    )
      latest.set(entry.task.id, {
        task: entry.task,
        seq: entry.effectiveSeq,
        revision: entry.revision,
      });
  }
  return (
    [...latest.values()]
      .filter(
        ({ task }) =>
          (task.phase === 'active' || (includePaused && task.phase === 'paused')) &&
          task.startSeq <= cutoff &&
          (task.endSeq === null || cutoff < task.endSeq),
      )
      .sort((a, b) => b.task.startSeq - a.task.startSeq || b.revision - a.revision)[0]?.task ?? null
  );
}
export function taskForStudent(
  state: TrainingState,
  sessionId: string,
  studentId: string,
  cutoff: number,
) {
  const runtime = state.classroomTasks?.[sessionId];
  const processing: 'unavailable' | 'current' | 'failed' | 'pending' = !runtime
    ? 'unavailable'
    : runtime.processedSeq >= cutoff
      ? 'current'
      : runtime.attempts >= 3
        ? 'failed'
        : 'pending';
  const task = processing === 'current' ? taskAt(state, sessionId, cutoff) : null;
  return {
    processing,
    task: task
      ? {
          id: task.id,
          version: task.version,
          number: task.number,
          instruction: task.instruction,
          kind: task.kind,
          status: task.status,
          expectedAction:
            task.status === 'pending'
              ? ('unknown' as const)
              : Object.hasOwn(task.assignments, studentId)
                ? task.assignments[studentId]
                : ('unknown' as const),
          evidenceIds: task.evidence.map((e) => e.eventId),
        }
      : null,
  };
}
export function newClassroomTask(
  state: TrainingState,
  sessionId: string,
  input: Omit<ClassroomTask, 'id' | 'number' | 'version'>,
) {
  const runtime = classroomTasks(state, sessionId);
  return {
    ...input,
    id: 'task_' + randomUUID(),
    number: Object.keys(runtime.tasks).length + 1,
    version: 1,
  };
}
export function queueClassroomTask(state: TrainingState, event: ClassroomEvent) {
  const existing = Boolean(state.classroomTasks?.[event.sessionId]);
  const runtime = classroomTasks(state, event.sessionId);
  if (!existing) {
    runtime.processedSeq = event.seq - 1;
    runtime.desiredSeq = event.seq - 1;
    runtime.observedFromSeq = event.seq;
  }
  runtime.anchors[event.id] = runtime.revision;
  const lifecycle = ['pause', 'recover', 'resume', 'end'].includes(event.type);
  if (lifecycle) {
    runtime.epoch++;
    delete runtime.token;
    delete runtime.until;
    const active = taskAt(state, event.sessionId, event.seq - 1, Number.MAX_SAFE_INTEGER, true);
    if (active)
      appendTaskEntry(state, event.sessionId, {
        kind: 'task',
        source: 'program',
        effectiveSeq: event.seq,
        task: {
          ...active,
          version: active.version + 1,
          phase: event.type === 'resume' ? 'active' : event.type === 'end' ? 'closed' : 'paused',
          ...(event.type === 'end' ? { endSeq: event.seq } : {}),
        },
      });
  }
  if (['pause', 'recover', 'end'].includes(event.type)) {
    runtime.pending = false;
    return;
  }
  if (
    ![
      'start',
      'resume',
      'teacher_text',
      'student_speech',
      'page_exposure',
      'board_operation',
      'board_visibility',
      'call_on',
    ].includes(event.type)
  )
    return;
  if (state.sessions[event.sessionId].status !== 'running') return;
  runtime.desiredSeq = event.seq;
  runtime.pending = true;
  runtime.workAt = runtime.token && (runtime.until ?? 0) > Date.now() ? runtime.until! : 0;
  if (runtime.attempts >= 3) runtime.attempts = 0;
}
export function seedRehearsalTask(
  state: TrainingState,
  sourceId: string,
  targetId: string,
  anchorId: string,
) {
  const revision = state.classroomTasks?.[sourceId]?.anchors[anchorId];
  const anchor = state.events[sourceId]?.find((e) => e.id === anchorId);
  if (revision === undefined || !anchor) return;
  const old = taskAt(state, sourceId, anchor.seq, revision);
  if (!old) return;
  const task = newClassroomTask(state, targetId, {
    ...old,
    startSeq: 0,
    endSeq: null,
    phase: 'active',
    evidence: [],
    restoredFrom: { sessionId: sourceId, taskId: old.id },
  });
  appendTaskEntry(state, targetId, { kind: 'task', task, source: 'program', effectiveSeq: 0 });
}
