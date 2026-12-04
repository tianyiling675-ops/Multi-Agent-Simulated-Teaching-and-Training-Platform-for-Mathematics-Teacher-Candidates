import { TrainingError, type SessionDetail } from './contracts';
import type { FaceWindow } from './face-evidence';
import { faceReviewClips, nextInteraction } from './face-review';
import { buildReviewAnalytics } from './review-analytics';
import {
  buildQuestionAnalysis,
  buildSTAnalysis,
  type STPattern,
} from './review-insights';
import { reviewEvidence } from './review-model';
import { TrainingService } from './service';
import type { TrainingStore } from './store';

type RehearsalKind = NonNullable<SessionDetail['session']['rehearsal']>['kind'];

function summarize(
  detail: SessionDetail,
  windows: FaceWindow[],
  kind: RehearsalKind,
  anchorId?: string,
) {
  const rows = reviewEvidence(detail);
  const index = rows.findIndex((row) =>
    anchorId
      ? row.id === anchorId
      : kind === 'response'
        ? row.rehearsalSeed
        : row.type === 'teacher_text' && (row.intent === 'question' || row.intent === 'check'),
  );
  if (index === -1) return null;
  const anchor = rows[index];
  const next = nextInteraction(rows, index, kind);
  const followUp =
    next?.type === (kind === 'response' ? 'teacher_text' : 'student_speech') ? next : undefined;
  const face = faceReviewClips(detail, rows, windows).find(
    (clip) => clip.anchor?.id === anchor.id && clip.kind === kind,
  );
  return {
    before: anchor.text,
    after: followUp?.text,
    observation: face?.evidence.usable ? face.evidence.actions : undefined,
    durationMs: face?.durationMs,
    timing: face?.timing,
  };
}

export type RehearsalComparison = {
  original: ReturnType<typeof summarize>;
  current: ReturnType<typeof summarize>;
};

export async function compareRehearsal(
  store: TrainingStore,
  owner: string,
  sessionId: string,
): Promise<RehearsalComparison> {
  const service = new TrainingService(store, owner);
  const current = await service.getSession(sessionId);
  const rehearsal = current.session.rehearsal;
  if (!rehearsal) throw new TrainingError('NOT_FOUND', '该轮次没有重练记录。', 404);
  const [original, originalFace, currentFace] = await Promise.all([
    service.getSession(rehearsal.sourceSessionId),
    store.readFaceEvidence(owner, rehearsal.sourceSessionId),
    store.readFaceEvidence(owner, sessionId),
  ]);
  return {
    original: summarize(original, originalFace.windows, rehearsal.kind, rehearsal.anchorEventId),
    current: summarize(current, currentFace.windows, rehearsal.kind),
  };
}

export interface RoundComparisonRow {
  sessionId: string;
  roundNumber: number;
  createdAt: string;
  endedAt?: string;
  status: SessionDetail['session']['status'];
  isRehearsal: boolean;
  materialNumber: number;
  studentCount: number;
  activeSeconds: number;
  elapsedSeconds: number;
  questions: number;
  checks: number;
  answers: number;
  participants: number;
  interruptions: number;
  st: {
    available: boolean;
    rt: number | null;
    ch: number | null;
    pattern: STPattern;
  };
  followUpRate: number | null;
  avgWaitSeconds: number | null;
  taskCount: number;
  taskByKind: Partial<Record<'explanation' | 'question' | 'exercise' | 'check' | 'unknown', number>>;
}

export interface ProjectComparisonView {
  currentSessionId: string;
  rounds: RoundComparisonRow[];
  rehearsal: RehearsalComparison | null;
}

/** Safe multi-round comparison within the same owner & project (no private notes/memories). */
export async function compareProjectSessions(
  store: TrainingStore,
  owner: string,
  sessionId: string,
): Promise<ProjectComparisonView> {
  const service = new TrainingService(store, owner);
  const current = await service.getSession(sessionId);
  const state = await store.read(owner);
  const siblings = Object.values(state.sessions)
    .filter((entry) => entry.projectId === current.session.projectId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  const rounds: RoundComparisonRow[] = [];
  for (let i = 0; i < siblings.length; i++) {
    const entry = siblings[i];
    const detail = entry.id === sessionId ? current : await service.getSession(entry.id);
    const report = state.reviewReports?.[entry.id]?.latest;
    const analytics = buildReviewAnalytics(detail, report?.analysis.classifications);
    const st = buildSTAnalysis(detail, analytics);
    const q = buildQuestionAnalysis(detail, analytics, null, report?.analysis.questionLevels);
    const taskRuntime = (
      state as {
        classroomTasks?: Record<
          string,
          { tasks?: Record<string, { kind: 'explanation' | 'question' | 'exercise' | 'check' | 'unknown' }> }
        >;
      }
    ).classroomTasks?.[entry.id];
    const tasks = Object.values(taskRuntime?.tasks ?? {});
    const taskByKind: RoundComparisonRow['taskByKind'] = {};
    for (const task of tasks) {
      taskByKind[task.kind] = (taskByKind[task.kind] ?? 0) + 1;
    }
    rounds.push({
      sessionId: entry.id,
      roundNumber: i + 1,
      createdAt: entry.createdAt,
      endedAt: entry.endedAt,
      status: entry.status,
      isRehearsal: Boolean(entry.rehearsal),
      materialNumber: detail.material.number,
      studentCount: detail.classConfig.students.length,
      activeSeconds: analytics.activeSeconds,
      elapsedSeconds: analytics.elapsedSeconds,
      questions: analytics.questions.confirmed + analytics.questions.inferred,
      checks: analytics.checks.confirmed + analytics.checks.inferred,
      answers: analytics.answers,
      participants: analytics.participants,
      interruptions: analytics.interruptions,
      st: { available: st.available, rt: st.rt, ch: st.ch, pattern: st.pattern },
      followUpRate: q.followUpRate,
      avgWaitSeconds: q.avgWaitSeconds,
      taskCount: tasks.length,
      taskByKind,
    });
  }

  const rehearsal = current.session.rehearsal
    ? await compareRehearsal(store, owner, sessionId).catch(() => null)
    : null;

  return { currentSessionId: sessionId, rounds, rehearsal };
}
