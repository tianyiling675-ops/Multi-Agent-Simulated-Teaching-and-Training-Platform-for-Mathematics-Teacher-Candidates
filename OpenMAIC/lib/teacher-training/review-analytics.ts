import type { SessionDetail } from './contracts';
import { classroomSeconds, reviewEvidence } from './review-model';

export type ReviewIntent = 'explain' | 'question' | 'check';
export interface ReviewClassification {
  eventId: string;
  intent: ReviewIntent;
}

/** A report overlays interpretation; it never rewrites the source event ledger. */
export function buildReviewAnalytics(
  detail: SessionDetail,
  classifications: ReviewClassification[] = [],
) {
  const inferred = new Map(classifications.map((entry) => [entry.eventId, entry.intent]));
  const rows = reviewEvidence(detail).map((row) => ({
    ...row,
    intent:
      (row.intentSource === 'default' ? undefined : row.intent) ??
      (row.type === 'teacher_text' ? inferred.get(row.id) : undefined),
    inferred:
      (!row.intent || row.intentSource === 'default') &&
      row.type === 'teacher_text' &&
      inferred.has(row.id),
  }));
  const events = [...detail.events].sort((a, b) => a.seq - b.seq);
  const start = Date.parse(
    events.find((event) => event.type === 'start')?.receivedAt ?? detail.session.createdAt,
  );
  const end = Math.max(
    start,
    Date.parse(detail.session.endedAt ?? events.at(-1)?.receivedAt ?? detail.session.createdAt),
  );
  const pauses: { from: number; to: number }[] = [];
  let pause: number | undefined;
  for (const event of events) {
    const at = Date.parse(event.receivedAt);
    if (event.type === 'pause' || event.type === 'recover') pause ??= at;
    if ((event.type === 'resume' || event.type === 'end') && pause !== undefined) {
      pauses.push({
        from: Math.max(0, (pause - start) / 1000),
        to: Math.max(0, (at - start) / 1000),
      });
      pause = undefined;
    }
  }
  if (pause !== undefined)
    pauses.push({ from: Math.max(0, (pause - start) / 1000), to: (end - start) / 1000 });
  const answers = rows.filter(
    (row) => row.type === 'student_speech' && !!row.text.trim() && !row.rehearsalSeed,
  );
  const students = detail.classConfig.students.map(({ id, name }) => ({
    id,
    name,
    answers: answers.filter((row) => row.studentId === id).length,
  }));
  const count = (intent: ReviewIntent) => ({
    confirmed: rows.filter(
      (row) => row.type === 'teacher_text' && row.intent === intent && !row.inferred,
    ).length,
    inferred: rows.filter(
      (row) => row.type === 'teacher_text' && row.intent === intent && row.inferred,
    ).length,
  });
  return {
    rows,
    activeSeconds: classroomSeconds(events, end),
    elapsedSeconds: Math.max(0, Math.floor((end - start) / 1000)),
    pauses,
    students,
    participants: students.filter((student) => student.answers > 0).length,
    answers: answers.length,
    interruptions: rows.filter((row) => row.type === 'voice_interrupted').length,
    questions: count('question'),
    checks: count('check'),
    unclassified: rows.filter((row) => row.type === 'teacher_text' && !row.intent).length,
  };
}

export type ReviewAnalytics = ReturnType<typeof buildReviewAnalytics>;
export type ReviewFacts = Omit<ReviewAnalytics, 'rows'>;
export function reviewFacts(analytics: ReviewAnalytics): ReviewFacts {
  const { rows: _rows, ...facts } = analytics;
  return facts;
}
