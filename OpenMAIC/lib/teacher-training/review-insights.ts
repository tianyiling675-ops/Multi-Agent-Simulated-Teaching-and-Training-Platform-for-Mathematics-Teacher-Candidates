import type { ClassroomEvent, SessionDetail } from './contracts';
import type { ClassroomTask } from './classroom-task-contracts';
import type { FaceWindow } from './face-evidence';
import type { ReviewAnalytics } from './review-analytics';
import type { EvidenceRow } from './review-model';
import type { StudentRuntimeState } from './student-runtime-contracts';

export type QuestionLevel = 'remember' | 'understand' | 'analyze' | 'transfer';

export const questionLevelLabels: Record<QuestionLevel, string> = {
  remember: '记忆识记',
  understand: '概念理解',
  analyze: '推理辨析',
  transfer: '迁移应用',
};

export interface QuestionLevelTag {
  eventId: string;
  level: QuestionLevel;
}

export type STPattern = 'lecture' | 'dialogue' | 'practice' | 'mixed' | 'insufficient';

export const stPatternLabels: Record<STPattern, string> = {
  lecture: '讲授型',
  dialogue: '对话型',
  practice: '练习型',
  mixed: '混合型',
  insufficient: '样本不足',
};

export interface STStepPoint {
  t: number;
  s: number;
  second: number;
  actor: 'T' | 'S';
}

export interface STAnalysis {
  available: boolean;
  teacherSeconds: number;
  studentSeconds: number;
  totalSeconds: number;
  rt: number | null;
  ch: number | null;
  transitions: number;
  sampleCount: number;
  pattern: STPattern;
  timingBasis: 'voice-mixed' | 'event-interval';
  steps: STStepPoint[];
}

export interface ClassroomTaskReviewSnapshot {
  available: boolean;
  revision: number;
  processing: 'current' | 'pending' | 'failed' | 'unavailable';
  processedSeq: number;
  observedFromSeq: number;
  desiredSeq: number;
  feedback: {
    task: ClassroomTask;
    assignedStudents: { id: string; name: string }[];
    simulatedStudents: { id: string; name: string }[];
    unknownStudents: { id: string; name: string }[];
    publicStudents: { id: string; name: string }[];
    responses: {
      studentId: string;
      taskVersion: number | null;
      instructionAtResponse: string | null;
      eventIds: string[];
      verdict: 'responds' | 'partial' | 'off_topic' | 'unknown';
      evidenceIds: string[];
      followUpEventIds: string[];
    }[];
  }[];
}

export interface StudentRuntimeReviewSnapshot {
  available: boolean;
  configured: boolean;
  students: Record<
    string,
    Pick<
      StudentRuntimeState,
      | 'revision'
      | 'processedSeq'
      | 'transport'
      | 'delivery'
      | 'processing'
      | 'task'
      | 'evidenceIds'
      | 'updatedAt'
    > & {
      taskRef?: unknown;
      taskRecognition?: string;
    }
  >;
  entries: {
    studentId: string;
    revision: number;
    kind: string;
    source: string;
    sourceSeq: number;
    recordedAt: string;
    startedAt?: string;
    state: Pick<
      StudentRuntimeState,
      'processedSeq' | 'task' | 'delivery' | 'transport'
    > & {
      taskRef?: unknown;
      taskRecognition?: string;
    };
  }[];
}

export type FollowUpKind =
  | 'check_follow_up'
  | 'question_follow_up'
  | 'explain_follow_up'
  | 'interrupted'
  | 'no_response'
  | 'no_follow_up';

export const followUpLabels: Record<FollowUpKind, string> = {
  check_follow_up: '以理解检查跟进',
  question_follow_up: '继续追问深化',
  explain_follow_up: '点评或讲解跟进',
  interrupted: '学生语音中断',
  no_response: '暂无公开回答',
  no_follow_up: '回答后暂无教师跟进',
};

export interface IRFChain {
  id: string;
  question: EvidenceRow;
  responses: EvidenceRow[];
  followUp?: EvidenceRow;
  followUpKind: FollowUpKind;
  waitSeconds: number | null;
  waitTiming: 'voice' | 'estimated' | 'unavailable';
  cognitiveLevel?: QuestionLevel;
  verdict?: 'responds' | 'partial' | 'off_topic' | 'unknown';
}

export interface QuestionAnalysis {
  chains: IRFChain[];
  totalQuestions: number;
  totalChecks: number;
  answeredCount: number;
  followUpCount: number;
  followUpRate: number | null;
  avgWaitSeconds: number | null;
  waitSampleCount: number;
  hasCognitiveLevels: boolean;
  cognitiveCounts: Record<QuestionLevel, number>;
}

export type RibbonKind = 'explanation' | 'question' | 'exercise' | 'check' | 'pause' | 'unknown';

export const ribbonKindLabels: Record<RibbonKind, string> = {
  explanation: '知识讲解',
  question: '师生问答',
  exercise: '课堂练习',
  check: '理解检查',
  pause: '课堂暂停',
  unknown: '待确认',
};

export interface TimelineRibbonSegment {
  id: string;
  kind: RibbonKind;
  label: string;
  title: string;
  start: number;
  end: number;
  taskId?: string;
  taskNumber?: number;
  status?: ClassroomTask['status'];
}

export type TrackStudentState =
  | 'answering'
  | 'listening'
  | 'thinking'
  | 'practicing'
  | 'waiting'
  | 'unknown';

export interface StackedDistribution {
  answering: number;
  listening: number;
  thinking: number;
  practicing: number;
  waiting: number;
  unknown: number;
}

export interface TimelineSamplePoint {
  t: number;
  inPause: boolean;
  speechDensity: number | null;
  interactionActivity: number | null;
  taskConsistency: number | null;
  rawTaskConsistency: number | null;
  faceActivityRate: number | null;
  studentStates: Record<string, TrackStudentState>;
  stacked: StackedDistribution;
}

export interface ThreeTrackTimeline {
  duration: number;
  step: number;
  samples: TimelineSamplePoint[];
  ribbon: TimelineRibbonSegment[];
  ribbonSource: 'classroom-tasks' | 'events-fallback' | 'empty';
  availability: {
    events: boolean;
    tasks: boolean;
    studentHistory: boolean;
    face: boolean;
  };
}

export interface TaskCrossRow {
  kind: 'overall' | ClassroomTask['kind'];
  label: string;
  count: number;
  seconds: number;
  assignedTotal: number;
  simulatedRate: number | null;
  publicRate: number | null;
  unknownRate: number | null;
}

export interface TaskCrossSummary {
  available: boolean;
  totalTasks: number;
  totalSeconds: number;
  overall: TaskCrossRow;
  byKind: TaskCrossRow[];
}

const TASK_COMPATIBLE: Record<string, string[]> = {
  listen: ['listening', 'thinking'],
  think: ['thinking', 'answering'],
  answer: ['answering'],
  practice: ['practicing'],
};

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

function sessionStartMs(detail: Pick<SessionDetail, 'session' | 'events'>) {
  const ordered = [...detail.events].sort((a, b) => a.seq - b.seq);
  return Date.parse(
    ordered.find((event) => event.type === 'start')?.receivedAt ?? detail.session.createdAt,
  );
}

function eventSecond(event: ClassroomEvent, startMs: number) {
  const voice = event.payload.voice;
  if (voice?.startedAt && Number.isFinite(Date.parse(voice.startedAt))) {
    return Math.max(0, (Date.parse(voice.startedAt) - startMs) / 1000);
  }
  if (
    voice?.endedAt &&
    Number.isFinite(Date.parse(voice.endedAt)) &&
    voice.playedMs !== undefined
  ) {
    return Math.max(0, (Date.parse(voice.endedAt) - voice.playedMs - startMs) / 1000);
  }
  return Math.max(0, (Date.parse(event.receivedAt) - startMs) / 1000);
}

function activeIntervalSeconds(
  from: number,
  to: number,
  pauses: { from: number; to: number }[],
) {
  if (to <= from) return 0;
  let total = to - from;
  for (const pause of pauses) {
    const overlapStart = Math.max(from, pause.from);
    const overlapEnd = Math.min(to, pause.to);
    if (overlapEnd > overlapStart) total -= overlapEnd - overlapStart;
  }
  return Math.max(0, total);
}

function isInPause(second: number, pauses: { from: number; to: number }[]) {
  return pauses.some((pause) => second >= pause.from && second < pause.to);
}

/** Deterministic Fujita-Yoshimoto S-T analysis derived purely from the event ledger. */
export function buildSTAnalysis(
  detail: SessionDetail,
  analytics: ReviewAnalytics,
): STAnalysis {
  const behaviorRows = analytics.rows.filter(
    (row) =>
      !row.rehearsalSeed &&
      [
        'teacher_text',
        'student_speech',
        'voice_interrupted',
        'page_exposure',
        'board_operation',
        'board_visibility',
        'call_on',
      ].includes(row.type),
  );

  const hasVoice = behaviorRows.some((row) => Boolean(row.voice));
  const timingBasis: STAnalysis['timingBasis'] = hasVoice ? 'voice-mixed' : 'event-interval';

  if (!behaviorRows.length) {
    return {
      available: false,
      teacherSeconds: 0,
      studentSeconds: 0,
      totalSeconds: 0,
      rt: null,
      ch: null,
      transitions: 0,
      sampleCount: 0,
      pattern: 'insufficient',
      timingBasis,
      steps: [],
    };
  }

  const durationEnd = Math.max(
    analytics.elapsedSeconds,
    ...behaviorRows.map((row) => row.seconds + 2),
  );

  interface Segment {
    actor: 'T' | 'S';
    start: number;
    duration: number;
  }

  const segments: Segment[] = [];
  for (let i = 0; i < behaviorRows.length; i++) {
    const row = behaviorRows[i];
    const actor: 'T' | 'S' =
      row.type === 'student_speech' || row.type === 'voice_interrupted' ? 'S' : 'T';
    const nextStart = i + 1 < behaviorRows.length ? behaviorRows[i + 1].seconds : durationEnd;
    let duration: number;
    if (actor === 'S' && row.voice?.playedMs !== undefined && row.voice.playedMs > 0) {
      duration = Math.max(1, Math.min(120, row.voice.playedMs / 1000));
    } else {
      const gap = activeIntervalSeconds(row.seconds, nextStart, analytics.pauses);
      const fallback = row.text
        ? Math.max(2, Math.min(25, Math.ceil(row.text.length / 8)))
        : 2;
      duration = gap > 0 ? Math.max(1, Math.min(45, gap)) : fallback;
    }
    segments.push({ actor, start: row.seconds, duration });
  }

  const totalSeconds = segments.reduce((sum, seg) => sum + seg.duration, 0);
  if (totalSeconds <= 0) {
    return {
      available: false,
      teacherSeconds: 0,
      studentSeconds: 0,
      totalSeconds: 0,
      rt: null,
      ch: null,
      transitions: 0,
      sampleCount: 0,
      pattern: 'insufficient',
      timingBasis,
      steps: [],
    };
  }

  // Uniform active-time grid guarantees 0 <= Ch <= min(2*Rt, 2*(1-Rt)) mathematically.
  const targetSamples = Math.max(12, Math.min(240, Math.round(totalSeconds / 4)));
  const unit = totalSeconds / targetSamples;
  const labels: ('T' | 'S')[] = [];
  let cursor = 0;
  let segIndex = 0;
  let segEnd = segments[0].duration;
  for (let i = 0; i < targetSamples; i++) {
    const mid = (i + 0.5) * unit;
    while (segIndex < segments.length - 1 && mid > segEnd) {
      segIndex++;
      segEnd += segments[segIndex].duration;
    }
    labels.push(segments[segIndex].actor);
    cursor = mid;
  }
  void cursor;

  let tCount = 0;
  let transitions = 0;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] === 'T') tCount++;
    if (i > 0 && labels[i] !== labels[i - 1]) transitions++;
  }

  const rt = Number((tCount / labels.length).toFixed(4));
  const ch = Number((transitions / labels.length).toFixed(4));
  const teacherSeconds = Math.round(
    segments.filter((seg) => seg.actor === 'T').reduce((sum, seg) => sum + seg.duration, 0),
  );
  const studentSeconds = Math.round(
    segments.filter((seg) => seg.actor === 'S').reduce((sum, seg) => sum + seg.duration, 0),
  );

  let pattern: STPattern = 'mixed';
  if (labels.length < 4 || behaviorRows.length < 2) {
    pattern = 'insufficient';
  } else if (rt <= 0.3) {
    pattern = 'practice';
  } else if (rt >= 0.7) {
    pattern = 'lecture';
  } else if (ch >= 0.4) {
    pattern = 'dialogue';
  } else {
    pattern = 'mixed';
  }

  let accT = 0;
  let accS = 0;
  const steps: STStepPoint[] = [{ t: 0, s: 0, second: segments[0].start, actor: segments[0].actor }];
  for (const seg of segments) {
    if (seg.actor === 'T') accT += seg.duration;
    else accS += seg.duration;
    steps.push({
      t: Number(accT.toFixed(1)),
      s: Number(accS.toFixed(1)),
      second: seg.start,
      actor: seg.actor,
    });
  }

  return {
    available: true,
    teacherSeconds,
    studentSeconds,
    totalSeconds: Math.round(totalSeconds),
    rt,
    ch,
    transitions,
    sampleCount: labels.length,
    pattern,
    timingBasis,
    steps,
  };
}

/** Deterministic IRF (Initiation-Response-Feedback) chain builder + optional AI cognitive tags. */
export function buildQuestionAnalysis(
  detail: SessionDetail,
  analytics: ReviewAnalytics,
  taskReview?: ClassroomTaskReviewSnapshot | null,
  questionLevels?: QuestionLevelTag[],
): QuestionAnalysis {
  const eventsById = new Map(detail.events.map((event) => [event.id, event]));
  const levelMap = new Map((questionLevels ?? []).map((entry) => [entry.eventId, entry.level]));
  const verdictByEventId = new Map<string, 'responds' | 'partial' | 'off_topic' | 'unknown'>();
  for (const item of taskReview?.feedback ?? []) {
    for (const response of item.responses) {
      for (const id of response.eventIds) verdictByEventId.set(id, response.verdict);
    }
  }

  const rows = analytics.rows;
  const chains: IRFChain[] = [];
  let totalQuestions = 0;
  let totalChecks = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== 'teacher_text' || (row.intent !== 'question' && row.intent !== 'check')) {
      continue;
    }
    if (row.intent === 'question') totalQuestions++;
    if (row.intent === 'check') totalChecks++;

    const responses: EvidenceRow[] = [];
    let followUp: EvidenceRow | undefined;

    for (let j = i + 1; j < rows.length; j++) {
      const candidate = rows[j];
      if (['pause', 'recover', 'end'].includes(candidate.type)) break;
      if (
        candidate.type === 'teacher_text' &&
        (candidate.intent === 'question' || candidate.intent === 'check')
      ) {
        if (responses.length > 0 && !followUp) {
          followUp = candidate;
        }
        break;
      }
      if (
        (candidate.type === 'student_speech' && !candidate.rehearsalSeed && candidate.text.trim()) ||
        candidate.type === 'voice_interrupted'
      ) {
        if (!followUp) responses.push(candidate);
        else break;
      } else if (candidate.type === 'teacher_text' && responses.length > 0 && !followUp) {
        followUp = candidate;
        break;
      }
    }

    const firstSpeech = responses.find((entry) => entry.type === 'student_speech');
    const firstResponse = responses[0];

    let waitSeconds: number | null = null;
    let waitTiming: IRFChain['waitTiming'] = 'unavailable';
    if (firstResponse) {
      const qEvent = eventsById.get(row.eventIds.at(-1) ?? row.id);
      const rEvent = eventsById.get(firstResponse.eventIds[0] ?? firstResponse.id);
      if (qEvent && rEvent) {
        const qEnd = Date.parse(qEvent.payload.voice?.endedAt ?? qEvent.receivedAt);
        const rStart =
          rEvent.payload.voice?.startedAt && Number.isFinite(Date.parse(rEvent.payload.voice.startedAt))
            ? Date.parse(rEvent.payload.voice.startedAt)
            : rEvent.payload.voice?.endedAt && rEvent.payload.voice.playedMs !== undefined
              ? Date.parse(rEvent.payload.voice.endedAt) - rEvent.payload.voice.playedMs
              : Date.parse(rEvent.receivedAt);
        const delta = (rStart - qEnd) / 1000;
        if (Number.isFinite(delta) && delta >= 0 && delta <= 120) {
          waitSeconds = Number(delta.toFixed(1));
          waitTiming =
            qEvent.payload.voice?.endedAt || rEvent.payload.voice?.startedAt
              ? 'voice'
              : 'estimated';
        }
      }
    }

    let followUpKind: FollowUpKind;
    if (!responses.length) {
      followUpKind = 'no_response';
    } else if (!firstSpeech && responses.some((entry) => entry.type === 'voice_interrupted')) {
      followUpKind = 'interrupted';
    } else if (!followUp) {
      followUpKind = 'no_follow_up';
    } else if (followUp.intent === 'check') {
      followUpKind = 'check_follow_up';
    } else if (followUp.intent === 'question') {
      followUpKind = 'question_follow_up';
    } else {
      followUpKind = 'explain_follow_up';
    }

    const cognitiveLevel = row.eventIds.map((id) => levelMap.get(id)).find(Boolean);
    const verdict = firstSpeech?.eventIds.map((id) => verdictByEventId.get(id)).find(Boolean);

    chains.push({
      id: row.id,
      question: row,
      responses,
      followUp,
      followUpKind,
      waitSeconds,
      waitTiming,
      ...(cognitiveLevel ? { cognitiveLevel } : {}),
      ...(verdict ? { verdict } : {}),
    });
  }

  const cognitiveCounts: Record<QuestionLevel, number> = {
    remember: 0,
    understand: 0,
    analyze: 0,
    transfer: 0,
  };
  let hasCognitiveLevels = false;
  for (const chain of chains) {
    if (chain.cognitiveLevel) {
      cognitiveCounts[chain.cognitiveLevel]++;
      hasCognitiveLevels = true;
    }
  }

  const answered = chains.filter((chain) =>
    chain.responses.some((entry) => entry.type === 'student_speech'),
  );
  const followed = answered.filter((chain) => Boolean(chain.followUp));
  const waits = chains
    .map((chain) => chain.waitSeconds)
    .filter((value): value is number => value !== null);

  return {
    chains,
    totalQuestions,
    totalChecks,
    answeredCount: answered.length,
    followUpCount: followed.length,
    followUpRate: answered.length ? Number((followed.length / answered.length).toFixed(3)) : null,
    avgWaitSeconds: waits.length
      ? Number((waits.reduce((sum, value) => sum + value, 0) / waits.length).toFixed(1))
      : null,
    waitSampleCount: waits.length,
    hasCognitiveLevels,
    cognitiveCounts,
  };
}

function normalizeStudentTrackState(task: StudentRuntimeState['task'] | undefined): TrackStudentState {
  if (!task || task === 'unknown' || task === 'paused' || task === 'completed') return 'unknown';
  if (task === 'answering') return 'answering';
  if (task === 'listening') return 'listening';
  if (task === 'thinking') return 'thinking';
  if (task === 'practicing') return 'practicing';
  return 'waiting';
}

function buildRibbon(
  detail: SessionDetail,
  analytics: ReviewAnalytics,
  duration: number,
  taskReview?: ClassroomTaskReviewSnapshot | null,
): { ribbon: TimelineRibbonSegment[]; source: ThreeTrackTimeline['ribbonSource'] } {
  const startMs = sessionStartMs(detail);
  const eventsBySeq = new Map(detail.events.map((event) => [event.seq, event]));
  const seqSecond = (seq: number | null) => {
    if (seq === null) return duration;
    const event = eventsBySeq.get(seq);
    return event ? Math.min(duration, eventSecond(event, startMs)) : duration;
  };

  const baseSegments: TimelineRibbonSegment[] = [];
  let source: ThreeTrackTimeline['ribbonSource'] = 'empty';

  if (taskReview?.feedback.length) {
    source = 'classroom-tasks';
    for (const item of taskReview.feedback) {
      const start = Math.max(0, Math.min(duration, seqSecond(item.task.startSeq)));
      const end = Math.max(start + 1, Math.min(duration, seqSecond(item.task.endSeq)));
      baseSegments.push({
        id: item.task.id,
        kind: item.task.kind,
        label: ribbonKindLabels[item.task.kind],
        title: item.task.instruction,
        start,
        end,
        taskId: item.task.id,
        taskNumber: item.task.number,
        status: item.task.status,
      });
    }
  } else {
    const speechRows = analytics.rows.filter(
      (row) => !row.rehearsalSeed && (row.type === 'teacher_text' || row.type === 'student_speech'),
    );
    if (speechRows.length) {
      source = 'events-fallback';
      for (let i = 0; i < speechRows.length; i++) {
        const row = speechRows[i];
        const start = Math.max(0, Math.min(duration, row.seconds));
        const nextStart =
          i + 1 < speechRows.length ? Math.min(duration, speechRows[i + 1].seconds) : duration;
        const end = Math.max(start + 1, nextStart);
        const kind: RibbonKind =
          row.type === 'student_speech'
            ? 'question'
            : row.intent === 'check'
              ? 'check'
              : row.intent === 'question'
                ? 'question'
                : row.intent === 'explain'
                  ? 'explanation'
                  : 'unknown';
        const prev = baseSegments.at(-1);
        if (prev && prev.kind === kind && start - prev.end <= 2) {
          prev.end = end;
        } else {
          baseSegments.push({
            id: `seg_${row.id}`,
            kind,
            label: ribbonKindLabels[kind],
            title: row.text.slice(0, 80) || row.title,
            start,
            end,
          });
        }
      }
    }
  }

  // Merge pauses as high-priority cut overlays & fill uncovered gaps as 'unknown'
  const boundaries = new Set<number>([0, duration]);
  for (const seg of baseSegments) {
    boundaries.add(Math.max(0, Math.min(duration, seg.start)));
    boundaries.add(Math.max(0, Math.min(duration, seg.end)));
  }
  for (const pause of analytics.pauses) {
    boundaries.add(Math.max(0, Math.min(duration, pause.from)));
    boundaries.add(Math.max(0, Math.min(duration, pause.to)));
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  const result: TimelineRibbonSegment[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (end - start < 0.25) continue;
    const mid = (start + end) / 2;
    let next: TimelineRibbonSegment;
    if (isInPause(mid, analytics.pauses)) {
      next = {
        id: `pause_${i}`,
        kind: 'pause',
        label: '课堂暂停',
        title: '暂停区间（不计入有效试讲时长）',
        start,
        end,
      };
    } else {
      const match = baseSegments.find((seg) => mid >= seg.start && mid <= seg.end);
      next = match
        ? { ...match, id: `${match.id}_${i}`, start, end }
        : {
            id: `gap_${i}`,
            kind: 'unknown',
            label: '待确认',
            title: '该时段未识别到明确任务',
            start,
            end,
          };
    }
    const prev = result.at(-1);
    if (
      prev &&
      prev.kind === next.kind &&
      prev.taskId === next.taskId &&
      Math.abs(prev.end - next.start) < 0.5
    ) {
      prev.end = next.end;
    } else {
      result.push(next);
    }
  }

  return { ribbon: result, source };
}

/** High-resolution sliding-window 3-track timeline with honest availability flags. */
export function buildThreeTrackTimeline(
  detail: SessionDetail,
  analytics: ReviewAnalytics,
  taskReview?: ClassroomTaskReviewSnapshot | null,
  studentHistory?: StudentRuntimeReviewSnapshot | null,
  faceWindows: FaceWindow[] = [],
): ThreeTrackTimeline {
  const duration = Math.max(
    1,
    analytics.elapsedSeconds,
    ...analytics.rows.map((row) => row.seconds),
  );
  const startMs = sessionStartMs(detail);
  const hasEvents = analytics.rows.some(
    (row) =>
      !row.rehearsalSeed &&
      (Boolean(row.text.trim()) ||
        row.type === 'voice_interrupted' ||
        row.type === 'board_operation'),
  );
  const hasTasks = Boolean(taskReview?.feedback.length);
  const hasStudentHistory = Boolean(
    studentHistory?.available &&
      (studentHistory.entries.some((entry) => normalizeStudentTrackState(entry.state.task) !== 'unknown') ||
        (studentHistory.entries.length === 0 &&
          Object.values(studentHistory.students).some(
            (student) => normalizeStudentTrackState(student.task) !== 'unknown',
          ))),
  );
  const hasFace = faceWindows.length > 0;

  const { ribbon, source: ribbonSource } = buildRibbon(detail, analytics, duration, taskReview);

  // Adaptive fine sampling grid (40..150 points for smooth curves without bloat)
  const targetPoints = Math.max(30, Math.min(140, Math.round(duration / 4)));
  const step = duration / targetPoints;
  const sigmaSpeech = Math.max(6, Math.min(24, duration / 22));
  const sigmaInteraction = Math.max(6, Math.min(22, duration / 24));

  const speechSources = analytics.rows
    .filter(
      (row) =>
        !row.rehearsalSeed &&
        (Boolean(row.text.trim()) || row.type === 'board_operation' || row.type === 'page_exposure'),
    )
    .map((row) => ({
      t: row.seconds,
      weight: row.text.trim()
        ? Math.max(0.35, Math.min(2.2, row.text.trim().length / 45))
        : row.type === 'board_operation'
          ? 0.55
          : 0.25,
    }));

  const interactionSources: { t: number; weight: number }[] = [];
  let prevActor: 'teacher' | 'student' | null = null;
  for (const row of analytics.rows) {
    if (row.rehearsalSeed) continue;
    if (row.type === 'student_speech') {
      interactionSources.push({ t: row.seconds, weight: prevActor === 'teacher' ? 1.45 : 1.0 });
      prevActor = 'student';
    } else if (row.type === 'voice_interrupted') {
      interactionSources.push({ t: row.seconds, weight: 0.75 });
      prevActor = 'student';
    } else if (row.type === 'call_on') {
      interactionSources.push({ t: row.seconds, weight: 0.9 });
      prevActor = 'teacher';
    } else if (row.type === 'teacher_text') {
      if (row.intent === 'question' || row.intent === 'check') {
        interactionSources.push({ t: row.seconds, weight: 1.25 });
      } else if (prevActor === 'student') {
        interactionSources.push({ t: row.seconds, weight: 0.95 });
      }
      prevActor = 'teacher';
    }
  }

  // Pre-sort student transitions by relative second
  const studentIds = detail.classConfig.students.map((student) => student.id);
  const eventsBySeq = new Map(detail.events.map((event) => [event.seq, event]));
  const transitionsByStudent = new Map<
    string,
    { second: number; state: StudentRuntimeReviewSnapshot['entries'][number]['state'] }[]
  >();
  if (hasStudentHistory && studentHistory) {
    for (const id of studentIds) transitionsByStudent.set(id, []);
    for (const entry of studentHistory.entries) {
      const list = transitionsByStudent.get(entry.studentId);
      if (!list) continue;
      const sourceEvent = eventsBySeq.get(entry.sourceSeq);
      const sec = sourceEvent
        ? eventSecond(sourceEvent, startMs)
        : Math.max(0, (Date.parse(entry.recordedAt) - startMs) / 1000);
      list.push({ second: Math.max(0, Math.min(duration, sec)), state: entry.state });
    }
    for (const list of transitionsByStudent.values()) {
      list.sort((a, b) => a.second - b.second);
    }
  }

  // Pre-compute task ranges in seconds
  const taskRanges = (taskReview?.feedback ?? []).map((item) => {
    const startEv = eventsBySeq.get(item.task.startSeq);
    const endEv = item.task.endSeq !== null ? eventsBySeq.get(item.task.endSeq) : undefined;
    return {
      task: item.task,
      start: startEv ? eventSecond(startEv, startMs) : 0,
      end: endEv ? eventSecond(endEv, startMs) : duration,
    };
  });

  // Pre-map face windows to relative seconds
  const mappedFace = faceWindows
    .map((w) => ({
      start: (w.startedAt - startMs) / 1000,
      end: (w.endedAt - startMs) / 1000,
      visible: w.visible,
      actions: w.smile + w.browDown + w.browUp,
    }))
    .filter((w) => w.end >= 0 && w.start <= duration + 2);

  // First pass: compute raw sample series
  const rawSamples: {
    t: number;
    inPause: boolean;
    speechDensity: number | null;
    interactionActivity: number | null;
    rawTaskConsistency: number | null;
    faceActivityRate: number | null;
    studentStates: Record<string, TrackStudentState>;
    rawDist: StackedDistribution;
  }[] = [];

  for (let i = 0; i <= targetPoints; i++) {
    const t = Math.min(duration, i * step);
    const paused = isInPause(t, analytics.pauses);

    let speechDensity: number | null = null;
    let interactionActivity: number | null = null;
    if (hasEvents) {
      if (paused) {
        speechDensity = 0;
        interactionActivity = 0;
      } else {
        let sSum = 0;
        for (const src of speechSources) {
          const dt = t - src.t;
          if (Math.abs(dt) <= sigmaSpeech * 3.2) {
            sSum += src.weight * Math.exp(-(dt * dt) / (2 * sigmaSpeech * sigmaSpeech));
          }
        }
        let iSum = 0;
        for (const src of interactionSources) {
          const dt = t - src.t;
          if (Math.abs(dt) <= sigmaInteraction * 3.2) {
            iSum += src.weight * Math.exp(-(dt * dt) / (2 * sigmaInteraction * sigmaInteraction));
          }
        }
        speechDensity = Number(clamp01(Math.tanh(sSum * 0.72)).toFixed(3));
        interactionActivity = Number(clamp01(Math.tanh(iSum * 0.68)).toFixed(3));
      }
    }

    const studentStates: Record<string, TrackStudentState> = {};
    const counts: StackedDistribution = {
      answering: 0,
      listening: 0,
      thinking: 0,
      practicing: 0,
      waiting: 0,
      unknown: 0,
    };

    let rawTaskConsistency: number | null = null;
    if (hasStudentHistory && studentIds.length > 0) {
      const latestMap = new Map<
        string,
        StudentRuntimeReviewSnapshot['entries'][number]['state'] | undefined
      >();
      for (const id of studentIds) {
        const list = transitionsByStudent.get(id) ?? [];
        let latest: StudentRuntimeReviewSnapshot['entries'][number]['state'] | undefined;
        for (const entry of list) {
          if (entry.second <= t + 0.5) latest = entry.state;
          else break;
        }
        if (!latest && studentHistory?.students[id] && studentHistory.entries.length === 0) {
          latest = studentHistory.students[id];
        }
        latestMap.set(id, latest);
        const normalized: TrackStudentState = paused
          ? 'unknown'
          : normalizeStudentTrackState(latest?.task);
        studentStates[id] = normalized;
        counts[normalized] += 1 / studentIds.length;
      }

      if (hasTasks) {
        if (paused) {
          rawTaskConsistency = 0;
        } else {
          const activeTask = taskRanges.find((range) => t >= range.start && t <= range.end)?.task;
          if (activeTask) {
            const assignedIds = studentIds.filter((id) => {
              const action = activeTask.assignments[id];
              return action && action !== 'none' && action !== 'unknown';
            });
            if (assignedIds.length > 0) {
              let matched = 0;
              for (const id of assignedIds) {
                const action = activeTask.assignments[id];
                const state = latestMap.get(id);
                if (state && TASK_COMPATIBLE[action]?.includes(state.task)) matched++;
              }
              rawTaskConsistency = Number((matched / assignedIds.length).toFixed(3));
            }
          }
        }
      }
    }

    let faceActivityRate: number | null = null;
    if (hasFace) {
      if (paused) {
        faceActivityRate = 0;
      } else {
        const winHalf = 5;
        let vis = 0;
        let act = 0;
        for (const w of mappedFace) {
          if (w.end >= t - winHalf && w.start <= t + winHalf) {
            vis += w.visible;
            act += w.actions;
          }
        }
        faceActivityRate = vis >= 2 ? Number(clamp01(act / (vis * 2)).toFixed(3)) : 0;
      }
    }

    rawSamples.push({
      t: Number(t.toFixed(1)),
      inPause: paused,
      speechDensity,
      interactionActivity,
      rawTaskConsistency,
      faceActivityRate,
      studentStates,
      rawDist: counts,
    });
  }

  // Second pass: light 3-point kernel smoothing on taskConsistency & stacked area for fluid transitions
  const radius = Math.max(1, Math.min(3, Math.round(rawSamples.length / 35)));
  const samples: TimelineSamplePoint[] = rawSamples.map((sample, index) => {
    let taskConsistency: number | null = sample.rawTaskConsistency;
    if (hasTasks && hasStudentHistory && !sample.inPause) {
      let weightedSum = 0;
      let weightTotal = 0;
      for (let k = Math.max(0, index - radius); k <= Math.min(rawSamples.length - 1, index + radius); k++) {
        const val = rawSamples[k].rawTaskConsistency;
        if (val === null || rawSamples[k].inPause) continue;
        const w = Math.exp(-((k - index) * (k - index)) / (2 * radius * radius));
        weightedSum += val * w;
        weightTotal += w;
      }
      if (weightTotal > 0) taskConsistency = Number((weightedSum / weightTotal).toFixed(3));
    }

    const stacked: StackedDistribution = {
      answering: 0,
      listening: 0,
      thinking: 0,
      practicing: 0,
      waiting: 0,
      unknown: 0,
    };
    if (hasStudentHistory) {
      let weightTotal = 0;
      for (let k = Math.max(0, index - radius); k <= Math.min(rawSamples.length - 1, index + radius); k++) {
        const w = Math.exp(-((k - index) * (k - index)) / (2 * radius * radius));
        const d = rawSamples[k].rawDist;
        stacked.answering += d.answering * w;
        stacked.listening += d.listening * w;
        stacked.thinking += d.thinking * w;
        stacked.practicing += d.practicing * w;
        stacked.waiting += d.waiting * w;
        stacked.unknown += d.unknown * w;
        weightTotal += w;
      }
      if (weightTotal > 0) {
        stacked.answering /= weightTotal;
        stacked.listening /= weightTotal;
        stacked.thinking /= weightTotal;
        stacked.practicing /= weightTotal;
        stacked.waiting /= weightTotal;
        stacked.unknown /= weightTotal;
      }
    }

    return {
      t: sample.t,
      inPause: sample.inPause,
      speechDensity: sample.speechDensity,
      interactionActivity: sample.interactionActivity,
      taskConsistency,
      rawTaskConsistency: sample.rawTaskConsistency,
      faceActivityRate: sample.faceActivityRate,
      studentStates: sample.studentStates,
      stacked,
    };
  });

  return {
    duration,
    step,
    samples,
    ribbon,
    ribbonSource,
    availability: {
      events: hasEvents,
      tasks: hasTasks,
      studentHistory: hasStudentHistory,
      face: hasFace,
    },
  };
}

/** Cross-tabulation of ClassroomTask types for the Rose/Donut, Radar, and Cross Table. */
export function buildTaskCrossSummary(
  detail: SessionDetail,
  analytics: ReviewAnalytics,
  taskReview?: ClassroomTaskReviewSnapshot | null,
): TaskCrossSummary {
  const feedback = taskReview?.feedback ?? [];
  if (!feedback.length) {
    return {
      available: false,
      totalTasks: 0,
      totalSeconds: 0,
      overall: {
        kind: 'overall',
        label: '总体',
        count: 0,
        seconds: 0,
        assignedTotal: 0,
        simulatedRate: null,
        publicRate: null,
        unknownRate: null,
      },
      byKind: [],
    };
  }

  const startMs = sessionStartMs(detail);
  const duration = Math.max(1, analytics.elapsedSeconds);
  const eventsBySeq = new Map(detail.events.map((event) => [event.seq, event]));
  const rosterSize = Math.max(1, detail.classConfig.students.length);

  type Bucket = {
    kind: ClassroomTask['kind'];
    count: number;
    seconds: number;
    assigned: number;
    simulated: number;
    publicCount: number;
    unknown: number;
  };
  const order: ClassroomTask['kind'][] = ['explanation', 'question', 'exercise', 'check', 'unknown'];
  const buckets = new Map<ClassroomTask['kind'], Bucket>();

  for (const item of feedback) {
    const startEv = eventsBySeq.get(item.task.startSeq);
    const endEv = item.task.endSeq !== null ? eventsBySeq.get(item.task.endSeq) : undefined;
    const start = startEv ? eventSecond(startEv, startMs) : 0;
    const end = endEv ? eventSecond(endEv, startMs) : duration;
    const secs = Math.max(1, Math.round(activeIntervalSeconds(start, end, analytics.pauses)));
    const bucket = buckets.get(item.task.kind) ?? {
      kind: item.task.kind,
      count: 0,
      seconds: 0,
      assigned: 0,
      simulated: 0,
      publicCount: 0,
      unknown: 0,
    };
    bucket.count++;
    bucket.seconds += secs;
    bucket.assigned += item.assignedStudents.length;
    bucket.simulated += item.simulatedStudents.length;
    bucket.publicCount += item.publicStudents.length;
    bucket.unknown += item.unknownStudents.length;
    buckets.set(item.task.kind, bucket);
  }

  const toRow = (kind: TaskCrossRow['kind'], label: string, b: Omit<Bucket, 'kind'>): TaskCrossRow => {
    const denomSim = b.assigned;
    const denomPub = b.count * rosterSize;
    return {
      kind,
      label,
      count: b.count,
      seconds: b.seconds,
      assignedTotal: b.assigned,
      simulatedRate: denomSim > 0 ? Number((b.simulated / denomSim).toFixed(3)) : null,
      publicRate: denomPub > 0 ? Number(Math.min(1, b.publicCount / denomPub).toFixed(3)) : null,
      unknownRate: denomPub > 0 ? Number(Math.min(1, b.unknown / denomPub).toFixed(3)) : null,
    };
  };

  const byKind = order
    .filter((kind) => buckets.has(kind))
    .map((kind) => toRow(kind, ribbonKindLabels[kind], buckets.get(kind)!));

  const totals = [...buckets.values()].reduce(
    (acc, b) => ({
      count: acc.count + b.count,
      seconds: acc.seconds + b.seconds,
      assigned: acc.assigned + b.assigned,
      simulated: acc.simulated + b.simulated,
      publicCount: acc.publicCount + b.publicCount,
      unknown: acc.unknown + b.unknown,
    }),
    { count: 0, seconds: 0, assigned: 0, simulated: 0, publicCount: 0, unknown: 0 },
  );

  return {
    available: true,
    totalTasks: totals.count,
    totalSeconds: totals.seconds,
    overall: toRow('overall', '总体', totals),
    byKind,
  };
}
