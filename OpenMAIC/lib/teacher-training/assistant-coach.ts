import type { ClassroomEvent, TrainingState } from './contracts';
import type {
  AssistantCoachRuntime,
  AssistantHintCategory,
  AssistantHintsView,
} from './assistant-coach-contracts';

export const ASSISTANT_COOLDOWN_MS: Record<AssistantHintCategory, number> = {
  math_error: 15_000,
  guidance_gap: 45_000,
};

export const MAX_ASSISTANT_HINTS = 60;
const GUIDANCE_MIN_CHARS = 100;
const GUIDANCE_MIN_TURNS = 2;

export function assistantCoach(state: TrainingState, sessionId: string): AssistantCoachRuntime {
  state.assistantCoaches ??= {};
  return (state.assistantCoaches[sessionId] ??= {
    version: 1,
    revision: 0,
    processedSeq: 0,
    desiredSeq: 0,
    epoch: 0,
    pending: false,
    workAt: 0,
    attempts: 0,
    lastHintAtByCategory: {},
    hints: [],
  });
}

export function queueAssistantCoach(state: TrainingState, event: ClassroomEvent) {
  const existing = Boolean(state.assistantCoaches?.[event.sessionId]);
  const runtime = assistantCoach(state, event.sessionId);
  if (!existing) {
    runtime.processedSeq = event.seq - 1;
    runtime.desiredSeq = event.seq - 1;
  }
  if (['pause', 'recover', 'end'].includes(event.type)) {
    runtime.epoch++;
    delete runtime.token;
    delete runtime.until;
    runtime.pending = false;
    return;
  }
  if (event.type === 'resume') {
    runtime.epoch++;
    delete runtime.token;
    delete runtime.until;
    if (runtime.processedSeq < runtime.desiredSeq) {
      runtime.pending = true;
      runtime.workAt = 0;
      runtime.attempts = 0;
    }
    return;
  }
  if (!['teacher_text', 'board_operation'].includes(event.type)) return;
  if (state.sessions[event.sessionId]?.status !== 'running') return;
  runtime.desiredSeq = event.seq;
  runtime.pending = true;
  runtime.workAt = runtime.token && (runtime.until ?? 0) > Date.now() ? runtime.until! : 0;
  if (runtime.attempts >= 3) runtime.attempts = 0;
}

/**
 * Determine whether the recent uninterrupted teacher explanation is long enough
 * to evaluate for missing reasoning guidance (avoiding false positives on a single opening sentence).
 */
export function allowsGuidanceCheck(events: ClassroomEvent[], cutoff: number): boolean {
  let streakTurns = 0;
  let streakChars = 0;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.seq > cutoff) continue;
    if (event.type === 'student_speech' || event.type === 'call_on') break;
    if (event.type === 'page_exposure') break;
    if (event.type !== 'teacher_text') continue;
    if (event.payload.intent === 'question' || event.payload.intent === 'check') break;
    const text = event.payload.text?.trim() ?? '';
    if (!text) continue;
    streakTurns++;
    streakChars += text.length;
    if (streakChars >= GUIDANCE_MIN_CHARS || streakTurns >= GUIDANCE_MIN_TURNS) return true;
  }
  return false;
}

export function isCategoryCooledDown(
  runtime: AssistantCoachRuntime,
  category: AssistantHintCategory,
  now: number,
): boolean {
  const last = runtime.lastHintAtByCategory[category];
  if (last === undefined) return true;
  return now - last >= ASSISTANT_COOLDOWN_MS[category];
}

export function assistantHintsView(
  state: TrainingState,
  sessionId: string,
  afterRevision = 0,
): AssistantHintsView {
  const runtime = state.assistantCoaches?.[sessionId];
  if (!runtime) {
    return {
      revision: 0,
      processedSeq: 0,
      desiredSeq: 0,
      pending: false,
      analyzing: false,
      failed: false,
      hints: [],
    };
  }
  const now = Date.now();
  const analyzing = Boolean(runtime.token && (runtime.until ?? 0) > now);
  return {
    revision: runtime.revision,
    processedSeq: runtime.processedSeq,
    desiredSeq: runtime.desiredSeq,
    pending: runtime.pending,
    analyzing,
    failed: runtime.attempts >= 3,
    ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
    hints: afterRevision > 0 ? runtime.hints : runtime.hints,
  };
}
