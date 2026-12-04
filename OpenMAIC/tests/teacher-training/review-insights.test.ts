import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { emptyMaterial, type ClassroomEvent } from '@/lib/teacher-training/contracts';
import { handleTrainingRequest } from '@/lib/teacher-training/http';
import { compareProjectSessions } from '@/lib/teacher-training/rehearsal-review';
import { reportExportSections } from '@/lib/teacher-training/report-export';
import { ReviewReportService } from '@/lib/teacher-training/report-service';
import { buildReviewAnalytics } from '@/lib/teacher-training/review-analytics';
import {
  buildQuestionAnalysis,
  buildSTAnalysis,
  buildTaskCrossSummary,
  buildThreeTrackTimeline,
  type ClassroomTaskReviewSnapshot,
  type StudentRuntimeReviewSnapshot,
} from '@/lib/teacher-training/review-insights';
import { TrainingService } from '@/lib/teacher-training/service';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

async function makeFixture() {
  const store = new SqliteTrainingStore(':memory:');
  cleanup.push(() => store.close());
  const owner = 'owner-insights';
  const service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '椭圆的标准方程',
    grade: '高二',
    scope: '定义与标准方程推导',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: {
      ...emptyMaterial(),
      objectives: '掌握椭圆定义与标准方程',
      process: '引入、推导、检查',
    },
  });
  const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
  const cls = await service.createClass({
    projectId: project.id,
    template: 'mixed',
    clientRequestId: randomUUID(),
    students: [
      { id: 'lin', name: '小林', priorKnowledge: '', expression: 'active', misconceptions: [] },
      { id: 'zhou', name: '小周', priorKnowledge: '', expression: 'responsive', misconceptions: [] },
      { id: 'chen', name: '小陈', priorKnowledge: '', expression: 'reserved', misconceptions: [] },
    ],
  });
  const session = await service.createSession({
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: cls.id,
    inputMode: 'mixed',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 15,
    clientRequestId: randomUUID(),
  });
  const base = Date.parse('2026-12-01T00:00:00Z');
  const mk = (
    seq: number,
    sec: number,
    type: string,
    payload: ClassroomEvent['payload'] = {},
  ): ClassroomEvent => ({
    id: `evt_${seq}`,
    sessionId: session.id,
    seq,
    type,
    payload,
    clientEventId: randomUUID(),
    actorType: type === 'student_speech' || type === 'voice_interrupted' ? 'student' : 'teacher',
    occurredAt: new Date(base + sec * 1000).toISOString(),
    receivedAt: new Date(base + sec * 1000).toISOString(),
    materialVersionId: material.id,
    visibility: 'classroom',
    schemaVersion: 1,
  });

  const events: ClassroomEvent[] = [
    mk(1, 0, 'start'),
    mk(2, 10, 'teacher_text', { text: '平面内到两定点距离之和为定长的轨迹叫椭圆。', intent: 'explain' }),
    mk(3, 40, 'teacher_text', {
      text: '如果 2a 等于 2c，轨迹还是椭圆吗？',
      intent: 'question',
      intentSource: 'teacher',
      voice: { callId: 'c1', startedAt: new Date(base + 38000).toISOString(), endedAt: new Date(base + 42000).toISOString() },
    }),
    mk(4, 52, 'student_speech', {
      studentId: 'lin',
      turnId: 'turn1',
      text: '会变成线段。',
      voice: { callId: 'c1', startedAt: new Date(base + 46000).toISOString(), endedAt: new Date(base + 52000).toISOString(), playedMs: 6000 },
    }),
    mk(5, 65, 'teacher_text', { text: '为什么是线段？再检查一下 2a 小于 2c 呢？', intent: 'check', intentSource: 'teacher' }),
    mk(6, 80, 'student_speech', { studentId: 'zhou', turnId: 'turn2', text: '小于 2c 就无轨迹。' }),
    mk(7, 100, 'pause'),
    mk(8, 140, 'resume'),
    mk(9, 155, 'teacher_text', { text: '大家总结一下焦点位置的判断规则。', intent: 'question' }),
    mk(10, 170, 'voice_interrupted', {
      studentId: 'chen',
      voice: { callId: 'c1', endedAt: new Date(base + 170000).toISOString(), playedMs: 2000 },
    }),
    mk(11, 190, 'end'),
  ];

  await store.update(owner, (state) => {
    state.events[session.id] = events;
    Object.assign(state.sessions[session.id], {
      status: 'ended',
      seq: 11,
      endedAt: events.at(-1)!.receivedAt,
    });
  });

  return { store, owner, service, project, material, cls, session, base };
}

describe('review insights engine', () => {
  it('computes mathematically valid S-T metrics inside the textbook Rt-Ch triangle', async () => {
    const f = await makeFixture();
    const detail = await f.service.getSession(f.session.id);
    const analytics = buildReviewAnalytics(detail);
    const st = buildSTAnalysis(detail, analytics);

    expect(st.available).toBe(true);
    expect(st.rt).not.toBeNull();
    expect(st.ch).not.toBeNull();
    expect(st.rt!).toBeGreaterThan(0);
    expect(st.rt!).toBeLessThan(1);
    // Textbook Fujita-Yoshimoto triangle invariant: 0 <= Ch <= min(2*Rt, 2*(1-Rt))
    expect(st.ch!).toBeGreaterThanOrEqual(0);
    expect(st.ch!).toBeLessThanOrEqual(Math.min(2 * st.rt!, 2 * (1 - st.rt!)) + 1e-6);
    expect(st.transitions).toBeGreaterThan(0);
    expect(st.steps.length).toBeGreaterThan(2);
    expect(st.timingBasis).toBe('voice-mixed');
  });

  it('handles empty sessions honestly without fabricating S-T or timeline curves', async () => {
    const f = await makeFixture();
    const emptySession = await f.service.createSession({
      projectId: f.project.id,
      materialVersionId: f.material.id,
      classConfigVersionId: f.cls.id,
      inputMode: 'text',
      assistance: 'independent',
      scope: 'full',
      plannedMinutes: 10,
      clientRequestId: randomUUID(),
    });
    const detail = await f.service.getSession(emptySession.id);
    const analytics = buildReviewAnalytics(detail);
    const st = buildSTAnalysis(detail, analytics);
    const timeline = buildThreeTrackTimeline(detail, analytics);

    expect(st.available).toBe(false);
    expect(st.pattern).toBe('insufficient');
    expect(timeline.availability).toEqual({
      events: false,
      tasks: false,
      studentHistory: false,
      face: false,
    });
    expect(timeline.samples.every((s) => s.speechDensity === null && s.taskConsistency === null)).toBe(true);

    // Immediate start -> end lifecycle transitions (unknown -> completed) must NOT fabricate waiting area
    const lifecycleOnly: StudentRuntimeReviewSnapshot = {
      available: true,
      configured: true,
      students: {},
      entries: [
        {
          studentId: 'lin',
          revision: 1,
          kind: 'baseline',
          source: 'program',
          sourceSeq: 0,
          recordedAt: new Date(f.base).toISOString(),
          state: { processedSeq: 0, task: 'unknown', delivery: 'unknown', transport: 'unknown' },
        },
        {
          studentId: 'lin',
          revision: 2,
          kind: 'lifecycle',
          source: 'program',
          sourceSeq: 2,
          recordedAt: new Date(f.base + 2000).toISOString(),
          state: { processedSeq: 2, task: 'completed', delivery: 'idle', transport: 'disconnected' },
        },
      ],
    };
    const emptyWithLifecycle = buildThreeTrackTimeline(detail, analytics, null, lifecycleOnly);
    expect(emptyWithLifecycle.availability.studentHistory).toBe(false);
  });

  it('builds IRF questioning chains with wait time, follow-up kinds, and optional AI cognitive levels', async () => {
    const f = await makeFixture();
    const detail = await f.service.getSession(f.session.id);
    const analytics = buildReviewAnalytics(detail);
    const q = buildQuestionAnalysis(detail, analytics, null, [
      { eventId: 'evt_3', level: 'analyze' },
      { eventId: 'evt_5', level: 'transfer' },
    ]);

    expect(q.totalQuestions).toBe(2);
    expect(q.totalChecks).toBe(1);
    expect(q.chains).toHaveLength(3);
    expect(q.chains[0]).toMatchObject({
      followUpKind: 'check_follow_up',
      waitSeconds: 4,
      waitTiming: 'voice',
      cognitiveLevel: 'analyze',
    });
    expect(q.chains[1]).toMatchObject({
      followUpKind: 'no_follow_up',
      cognitiveLevel: 'transfer',
    });
    expect(q.chains[2]).toMatchObject({
      followUpKind: 'interrupted',
    });
    expect(q.hasCognitiveLevels).toBe(true);
    expect(q.cognitiveCounts).toEqual({ remember: 0, understand: 0, analyze: 1, transfer: 1 });
  });

  it('produces honest 3-track timeline with pauses, stacked student states, task consistency, and face activity', async () => {
    const f = await makeFixture();
    const detail = await f.service.getSession(f.session.id);
    const analytics = buildReviewAnalytics(detail);

    const taskReview: ClassroomTaskReviewSnapshot = {
      available: true,
      revision: 1,
      processing: 'current',
      processedSeq: 11,
      observedFromSeq: 1,
      desiredSeq: 11,
      feedback: [
        {
          task: {
            id: 'task_1',
            version: 1,
            number: 1,
            kind: 'question',
            instruction: '判断 2a = 2c 时的轨迹',
            assignments: { lin: 'answer', zhou: 'think', chen: 'think' },
            status: 'inferred',
            phase: 'closed',
            startSeq: 3,
            endSeq: 7,
            evidence: [{ eventId: 'evt_3', quote: '如果 2a 等于 2c' }],
          },
          assignedStudents: [
            { id: 'lin', name: '小林' },
            { id: 'zhou', name: '小周' },
            { id: 'chen', name: '小陈' },
          ],
          simulatedStudents: [
            { id: 'lin', name: '小林' },
            { id: 'zhou', name: '小周' },
          ],
          unknownStudents: [{ id: 'chen', name: '小陈' }],
          publicStudents: [{ id: 'lin', name: '小林' }],
          responses: [],
        },
      ],
    };

    const studentHistory: StudentRuntimeReviewSnapshot = {
      available: true,
      configured: true,
      students: {},
      entries: [
        {
          studentId: 'lin',
          revision: 1,
          kind: 'observation',
          source: 'model',
          sourceSeq: 3,
          recordedAt: new Date(f.base + 42000).toISOString(),
          state: { processedSeq: 3, task: 'answering', delivery: 'idle', transport: 'connected' },
        },
        {
          studentId: 'zhou',
          revision: 2,
          kind: 'observation',
          source: 'model',
          sourceSeq: 3,
          recordedAt: new Date(f.base + 43000).toISOString(),
          state: { processedSeq: 3, task: 'thinking', delivery: 'idle', transport: 'connected' },
        },
      ],
    };

    const faceWindows = [
      {
        id: randomUUID(),
        startedAt: f.base + 40000,
        endedAt: f.base + 42000,
        samples: 8,
        visible: 8,
        smile: 4,
        browDown: 0,
        browUp: 2,
      },
    ];

    const timeline = buildThreeTrackTimeline(
      detail,
      analytics,
      taskReview,
      studentHistory,
      faceWindows,
    );
    expect(timeline.availability).toEqual({
      events: true,
      tasks: true,
      studentHistory: true,
      face: true,
    });
    expect(timeline.ribbonSource).toBe('classroom-tasks');
    expect(timeline.ribbon.some((seg) => seg.kind === 'pause')).toBe(true);
    const inPauseSample = timeline.samples.find((s) => s.t >= 110 && s.t <= 130);
    expect(inPauseSample?.inPause).toBe(true);
    expect(inPauseSample?.speechDensity).toBe(0);

    const activeSample = timeline.samples.find((s) => s.t >= 48 && s.t <= 56);
    expect(activeSample?.taskConsistency).toBeGreaterThan(0.4);
    const sumDist =
      (activeSample?.stacked.answering ?? 0) +
      (activeSample?.stacked.listening ?? 0) +
      (activeSample?.stacked.thinking ?? 0) +
      (activeSample?.stacked.practicing ?? 0) +
      (activeSample?.stacked.waiting ?? 0) +
      (activeSample?.stacked.unknown ?? 0);
    expect(sumDist).toBeCloseTo(1, 2);

    const cross = buildTaskCrossSummary(detail, analytics, taskReview);
    expect(cross.available).toBe(true);
    expect(cross.totalTasks).toBe(1);
    expect(cross.overall.simulatedRate).toBeCloseTo(2 / 3, 2);
  });

  it('validates optional questionLevels in ReviewReportService and exports S-T and IRF sections', async () => {
    const f = await makeFixture();
    const reports = new ReviewReportService(f.store, f.owner);
    const validOutput = {
      summary: '包含提问与理解检查。',
      dimensions: ['content', 'method', 'performance', 'effect'].map((id) => ({
        id,
        status: id === 'performance' ? 'insufficient' : 'review',
        note: '请复核原片段。',
        eventIds: id === 'performance' ? [] : ['evt_3'],
      })),
      findings: [],
      classifications: [],
      questionLevels: [{ eventId: 'evt_3', level: 'analyze' }],
    };

    const report = await reports.generate(
      f.session.id,
      { clientRequestId: randomUUID() },
      async () => JSON.stringify(validOutput),
      new AbortController().signal,
      'test-model',
    );
    expect(report.analysis.questionLevels).toEqual([{ eventId: 'evt_3', level: 'analyze' }]);

    const sections = reportExportSections(await f.service.getSession(f.session.id), report);
    expect(sections.some((s) => s.title === 'S-T 教学结构分析')).toBe(true);
    expect(sections.some((s) => s.title === '提问、候答与 IRF 追问链')).toBe(true);

    // Reject questionLevels pointing to a student event
    const invalidOutput = {
      ...validOutput,
      questionLevels: [{ eventId: 'evt_4', level: 'analyze' }],
    };
    await expect(
      reports.generate(
        f.session.id,
        { clientRequestId: randomUUID() },
        async () => JSON.stringify(invalidOutput),
        new AbortController().signal,
        'test-model',
      ),
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  });

  it('compares multiple rounds of the same project and enforces owner isolation over HTTP', async () => {
    const f = await makeFixture();
    const second = await f.service.createSession({
      projectId: f.project.id,
      materialVersionId: f.material.id,
      classConfigVersionId: f.cls.id,
      inputMode: 'text',
      assistance: 'independent',
      scope: 'full',
      plannedMinutes: 10,
      clientRequestId: randomUUID(),
    });
    const view = await compareProjectSessions(f.store, f.owner, second.id);
    expect(view.rounds).toHaveLength(2);
    expect(view.rounds[0].sessionId).toBe(f.session.id);
    expect(view.rounds[1].sessionId).toBe(second.id);
    expect(view.rounds[0].st.available).toBe(true);

    const token = 'b'.repeat(64);
    const identity = `device:${createHash('sha256').update(token).digest('hex')}`;
    const snap = await f.store.read(f.owner);
    await f.store.update(identity, (state) => Object.assign(state, snap));

    const okRes = await handleTrainingRequest(
      new Request(`http://localhost/api/teacher-training/sessions/${second.id}/comparison`, {
        headers: { cookie: `training_identity=${token}` },
      }),
      ['sessions', second.id, 'comparison'],
      async () => f.store,
    );
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).data.rounds).toHaveLength(2);

    const denied = await handleTrainingRequest(
      new Request(`http://localhost/api/teacher-training/sessions/${second.id}/comparison`),
      ['sessions', second.id, 'comparison'],
      async () => f.store,
    );
    expect(denied.status).toBe(404);
  });
});
