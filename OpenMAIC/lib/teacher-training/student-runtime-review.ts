import { z } from 'zod';
import { TrainingError } from './contracts';
import type { TrainingStore } from './store';
import type { StudentRuntimeState } from './student-runtime-contracts';

const cursorSchema = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A teacher projection, not the student's private memory or model input. */
export function studentStateView(state: StudentRuntimeState) {
  return {
    revision: state.revision,
    processedSeq: state.processedSeq,
    transport: state.transport,
    delivery: state.delivery,
    processing: state.processing,
    task: state.task,
    taskRef: state.taskRef ?? null,
    taskRecognition: state.taskRecognition ?? 'unavailable',
    evidenceIds: state.evidenceIds,
    updatedAt: state.updatedAt,
  };
}
export async function readStudentRuntimeReview(
  store: TrainingStore,
  owner: string,
  sessionId: string,
  query: URLSearchParams,
) {
  const state = await store.read(owner);
  if (!Object.hasOwn(state.sessions, sessionId))
    throw new TrainingError('NOT_FOUND', '课堂不存在或不属于当前使用者。', 404);
  const runtime = state.studentRuntimes?.[sessionId];
  const after = cursorSchema.parse(query.get('after') ?? 0);
  const watermark = Math.min(
    cursorSchema.parse(query.get('through') ?? runtime?.revision ?? 0),
    runtime?.revision ?? 0,
  );
  const entries = await store.readStudentHistory(owner, sessionId, after, 200, watermark);
  const { getStageRoute } = await import('@/lib/server/model-routes');
  return {
    available: Boolean(runtime),
    watermark,
    configured: Boolean(process.env.DEFAULT_MODEL || getStageRoute('student-observation')),
    next: entries.at(-1)?.revision ?? after,
    more: (entries.at(-1)?.revision ?? after) < watermark,
    students: Object.fromEntries(
      Object.entries(runtime?.students ?? {}).map(([id, value]) => [id, studentStateView(value)]),
    ),
    entries: entries.map(
      ({
        studentId,
        revision,
        kind,
        source,
        sourceSeq,
        recordedAt,
        startedAt,
        model,
        state: snapshot,
      }) => ({
        studentId,
        revision,
        kind,
        source,
        sourceSeq,
        recordedAt,
        startedAt,
        model,
        state: studentStateView(snapshot),
      }),
    ),
  };
}
