import { z } from 'zod';
import { TrainingError, type TrainingState } from './contracts';
import type { TrainingStore } from './store';
import type { StudentTransition } from './student-runtime-contracts';
import { taskEntries, taskAt } from './classroom-tasks';

export function taskFeedback(
  state: TrainingState,
  sessionId: string,
  history: StudentTransition[],
) {
  const runtime = state.classroomTasks?.[sessionId];
  const events = state.events[sessionId] ?? [];
  const entries = taskEntries(state, sessionId);
  const roster = state.classes[state.sessions[sessionId].classConfigVersionId].students;
  return Object.values(runtime?.tasks ?? {})
    .sort((a, b) => a.number - b.number)
    .map((task) => {
      const versions = entries.filter((e) => e.kind === 'task' && e.task.id === task.id);
      const assignments =
        task.status === 'corrected'
          ? [task]
          : versions.flatMap((e) => (e.kind === 'task' ? [e.task] : []));
      const targetIds = new Set(
        assignments.flatMap((t) =>
          Object.entries(t.assignments)
            .filter(([, action]) => action !== 'none' && action !== 'unknown')
            .map(([id]) => id),
        ),
      );
      const compatible: Record<string, string[]> = {
        listen: ['listening', 'thinking'],
        think: ['thinking', 'answering'],
        answer: ['answering'],
        practice: ['practicing'],
      };
      const simulated = new Set(
        history
          .filter(
            (e) =>
              e.source === 'model' &&
              e.kind === 'observation' &&
              e.state.taskRecognition === 'current' &&
              e.state.taskRef?.id === task.id &&
              e.state.processedSeq >= task.startSeq &&
              (task.endSeq === null || e.state.processedSeq < task.endSeq) &&
              compatible[e.state.taskRef.expectedAction]?.includes(e.state.task),
          )
          .map((e) => e.studentId),
      );
      const published = events.filter(
        (e) =>
          e.type === 'student_speech' &&
          !e.payload.rehearsalSeed &&
          e.seq >= task.startSeq &&
          (task.endSeq === null || e.seq < task.endSeq),
      );
      const groups = [...new Set(published.map((e) => e.payload.turnId ?? e.id))];
      const responses = groups.map((key) => {
        const speech = published.filter((e) => (e.payload.turnId ?? e.id) === key);
        const assessment = runtime?.responses[key];
        const originalTask = taskAt(state, sessionId, speech[0].seq);
        const supported =
          task.status !== 'pending' &&
          task.status !== 'corrected' &&
          assessment?.taskId === task.id &&
          speech.every((e) => assessment.eventIds.includes(e.id)) &&
          assessment.eventIds.every((id) => speech.some((e) => e.id === id));
        const followUp = events.find(
          (e) =>
            e.seq > speech.at(-1)!.seq &&
            (task.endSeq === null || e.seq < task.endSeq) &&
            ['teacher_text', 'student_speech'].includes(e.type),
        );
        return {
          studentId: speech[0].payload.studentId!,
          taskVersion: originalTask?.version ?? null,
          instructionAtResponse: originalTask?.instruction ?? null,
          eventIds: speech.map((e) => e.id),
          verdict: supported ? assessment.verdict : ('unknown' as const),
          evidenceIds: supported ? assessment.evidenceIds : speech.map((e) => e.id),
          followUpEventIds: followUp?.type === 'teacher_text' ? [followUp.id] : [],
        };
      });
      return {
        task,
        assignedStudents: roster
          .filter((s) => targetIds.has(s.id))
          .map((s) => ({ id: s.id, name: s.name })),
        simulatedStudents:
          task.status === 'corrected'
            ? []
            : roster
                .filter((s) => targetIds.has(s.id) && simulated.has(s.id))
                .map((s) => ({ id: s.id, name: s.name })),
        unknownStudents: roster
          .filter(
            (s) =>
              (Object.hasOwn(task.assignments, s.id) && task.assignments[s.id] === 'unknown') ||
              (targetIds.has(s.id) && (task.status === 'corrected' || !simulated.has(s.id))),
          )
          .map((s) => ({ id: s.id, name: s.name })),
        publicStudents: roster
          .filter((s) => published.some((e) => e.payload.studentId === s.id))
          .map((s) => ({ id: s.id, name: s.name })),
        responses,
      };
    });
}
export async function readClassroomTaskReview(
  store: TrainingStore,
  owner: string,
  sessionId: string,
  query = new URLSearchParams(),
) {
  const state = store.readSession
    ? await store.readSession(owner, sessionId, {
        includeMaterial: false,
        includeAssets: false,
      })
    : await store.read(owner);
  if (!Object.hasOwn(state.sessions, sessionId))
    throw new TrainingError('NOT_FOUND', '课堂不存在或不属于当前使用者。', 404);
  const runtime = state.classroomTasks?.[sessionId];
  const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
  const after = cursor.parse(query.get('after') ?? 0);
  const watermark = Math.min(
    cursor.parse(query.get('through') ?? runtime?.revision ?? 0),
    runtime?.revision ?? 0,
  );
  const entries = taskEntries(state, sessionId)
    .filter((e) => e.revision > after && e.revision <= watermark)
    .slice(0, 200);
  const history: StudentTransition[] = [];
  const through = state.studentRuntimes?.[sessionId]?.revision ?? 0;
  let position = 0;
  while (position < through) {
    const batch = await store.readStudentHistory(owner, sessionId, position, 500, through);
    if (!batch.length)
      throw new TrainingError('STUDENT_HISTORY_MISSING', '学生历史不完整，暂时无法汇总。', 503);
    history.push(...batch);
    position = batch.at(-1)!.revision;
  }
  return {
    available: Boolean(runtime),
    watermark,
    revision: runtime?.revision ?? 0,
    next: entries.at(-1)?.revision ?? after,
    more: (entries.at(-1)?.revision ?? after) < watermark,
    processing: (runtime
      ? runtime.attempts >= 3
        ? 'failed'
        : runtime.processedSeq < runtime.desiredSeq
          ? 'pending'
          : 'current'
      : 'unavailable') as 'failed' | 'pending' | 'current' | 'unavailable',
    processedSeq: runtime?.processedSeq ?? 0,
    observedFromSeq: runtime?.observedFromSeq ?? 0,
    desiredSeq: runtime?.desiredSeq ?? 0,
    feedback: taskFeedback(state, sessionId, history),
    entries,
  };
}
/** Safe projection for reports: no student memories, teacher notes or credentials. */
export function taskReportContext(view: Awaited<ReturnType<typeof readClassroomTaskReview>>) {
  const candidates = view.feedback.map((row) => ({
    id: row.task.id,
    number: row.task.number,
    kind: row.task.kind,
    instruction: row.task.instruction,
    status: row.task.status,
    startSeq: row.task.startSeq,
    endSeq: row.task.endSeq,
    evidenceIds: row.task.evidence.map((e) => e.eventId),
    assignedStudents: row.assignedStudents,
    simulatedStudents: row.simulatedStudents,
    unknownStudents: row.unknownStudents,
    publicStudents: row.publicStudents,
    responses: row.responses.slice(0, 20),
    responsesExcerpted: row.responses.length > 20,
  }));
  const tasks: typeof candidates = [];
  let size = 0;
  for (const candidate of candidates) {
    const length = JSON.stringify(candidate).length;
    if (size + length > 24_000) break;
    tasks.push(candidate);
    size += length;
  }
  return {
    revision: view.revision,
    processing: view.processing,
    processedSeq: view.processedSeq,
    observedFromSeq: view.observedFromSeq,
    desiredSeq: view.desiredSeq,
    total: candidates.length,
    analyzed: tasks.length,
    partial: tasks.length < candidates.length || tasks.some((t) => t.responsesExcerpted),
    tasks,
  };
}
