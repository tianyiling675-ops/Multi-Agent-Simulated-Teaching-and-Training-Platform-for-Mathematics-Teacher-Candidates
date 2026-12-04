import type { TrainingStore } from './store';
import { TrainingError } from './contracts';
import type { StudentRuntimeState } from './student-runtime-contracts';

/** Rehearsal restores what was committed at the anchor, never a later learning
 * result merely because it happened to cite an earlier public event. */
export async function studentCheckpoint(
  store: TrainingStore,
  owner: string,
  sessionId: string,
  anchorId: string,
) {
  const state = await store.read(owner);
  if (!Object.hasOwn(state.sessions, sessionId))
    throw new TrainingError('NOT_FOUND', '课堂不存在。', 404);
  const through = state.studentRuntimes?.[sessionId]?.anchors[anchorId];
  if (through === undefined) return null;
  const students: Record<string, StudentRuntimeState> = {};
  let after = 0;
  while (after < through) {
    const entries = await store.readStudentHistory(owner, sessionId, after, 500, through);
    if (!entries.length)
      throw new TrainingError('STUDENT_HISTORY_MISSING', '学生状态历史不完整，请检查存储。', 503);
    for (const entry of entries) students[entry.studentId] = entry.state;
    after = entries.at(-1)!.revision;
  }
  return students;
}
