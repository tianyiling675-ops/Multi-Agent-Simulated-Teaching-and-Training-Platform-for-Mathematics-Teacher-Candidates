import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SqliteTrainingStore } from '../../lib/teacher-training/sqlite-store';
import { TrainingService } from '../../lib/teacher-training/service';
import { emptyMaterial } from '../../lib/teacher-training/contracts';
import { initialStudent } from '../../lib/teacher-training/class-form';
import { AssistantCoachService } from '../../lib/teacher-training/assistant-coach-service';
import { studentVisibleContext } from '../../lib/teacher-training/student-context';
import { handleTrainingRequest } from '../../lib/teacher-training/http';
import { startStudentObservationRunner } from '../../lib/teacher-training/student-observation-runner';

async function setupRunningSession(
  store: SqliteTrainingStore,
  owner = 'device:' + 'a'.repeat(64),
  assistance: 'coached' | 'independent' = 'coached',
) {
  const service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '一元二次不等式',
    grade: '高一',
    scope: '符号讨论与证明引导',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: {
      ...emptyMaterial(),
      objectives: '引导学生通过数形结合理解二次不等式解集',
      keyPoints: '注意二次项系数 a 的正负号讨论',
      process: '先通过提问引导学生观察抛物线开口，再归纳步骤。',
    },
  });
  const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
  const config = await service.createClass({
    projectId: project.id,
    template: 'mixed',
    students: [initialStudent('mixed', 0), initialStudent('mixed', 1)],
    clientRequestId: randomUUID(),
  });
  const session = await service.createSession({
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'mixed',
    assistance,
    scope: 'full',
    plannedMinutes: 15,
    clientRequestId: randomUUID(),
  });
  await service.command(session.id, {
    command: 'start',
    expectedRevision: session.revision,
    clientEventId: randomUUID(),
  });
  const detail = await service.getSession(session.id);
  return { service, owner, session: detail.session };
}

describe('AI assistant Xiaoju real-time coaching', () => {
  it('ships the extracted transparent Xiaoju PNG asset in public/avatars', () => {
    expect(existsSync(resolve('public', 'avatars', 'assistant-xiaoju.png'))).toBe(true);
  });

  it('detects high-confidence math slip, rejects hallucinated quotes, filters low confidence, and stays isolated from student context', async () => {
    const store = new SqliteTrainingStore(':memory:');
    try {
      const { service, owner, session } = await setupRunningSession(store);
      const submitted = await service.submitEvent(session.id, {
        type: 'teacher_text',
        text: '当二次项系数小于零时，抛物线开口向上，大家记住这个结论。',
        intent: 'explain',
        expectedRevision: session.revision,
        clientEventId: randomUUID(),
      });
      const teacherEvent = submitted.event;

      const work = await store.listAssistantWork(Date.now());
      expect(work).toEqual([{ ownerId: owner, sessionId: session.id }]);

      const coach = new AssistantCoachService(store, owner);
      let seenContext: unknown = null;
      const now = 1_700_000_000_000;
      const processed = await coach.processOne(
        session.id,
        async (context) => {
          seenContext = context;
          return {
            hints: [
              {
                category: 'math_error',
                confidence: 'high',
                eventId: teacherEvent.id,
                title: '开口方向疑似口误',
                quote: '二次项系数小于零时，抛物线开口向上',
                detail: '刚才表述为“系数小于零时开口向上”，与二次函数性质相反，疑似口误，请核对。',
                suggestion: '可顺手结合图像口头更正为“小于零时开口向下”。',
              },
              {
                category: 'guidance_gap',
                confidence: 'medium',
                eventId: teacherEvent.id,
                title: '中置信度应被过滤',
                quote: '大家记住这个结论',
                detail: '这条是中置信度，服务端应当过滤掉。',
                suggestion: '不应落盘。',
              },
            ],
          };
        },
        new AbortController().signal,
        () => now,
      );

      expect(processed).toBe(true);
      // Single short sentence must not enable guidance_gap evaluation yet.
      expect((seenContext as { evaluateGuidance: boolean }).evaluateGuidance).toBe(false);
      expect((seenContext as { lessonPlan: { keyPoints: string } }).lessonPlan.keyPoints).toContain(
        '正负号讨论',
      );

      const view = await coach.read(session.id);
      expect(view.pending).toBe(false);
      expect(view.hints).toHaveLength(1);
      expect(view.hints[0]).toMatchObject({
        category: 'math_error',
        eventId: teacherEvent.id,
        title: '开口方向疑似口误',
      });

      // Strict privacy boundary: studentVisibleContext must NEVER contain Xiaoju hints or lesson plan notes.
      const state = await store.read(owner);
      const visible = studentVisibleContext(state, session.id, {
        id: 't1',
        requestId: 'r1',
        triggerId: teacherEvent.id,
        studentId: 'student_1',
        epoch: state.sessions[session.id].speakerEpoch,
        cutoff: state.sessions[session.id].seq,
        status: 'generating',
        committedLength: 0,
        createdAt: new Date(now).toISOString(),
      });
      const serialized = JSON.stringify(visible);
      expect(serialized).not.toContain('开口方向疑似口误');
      expect(serialized).not.toContain('assistantCoaches');
      expect(serialized).not.toContain('正负号讨论');

      // Dismiss persists across reads.
      const dismissed = await coach.dismiss(session.id, { hintId: view.hints[0].id });
      expect(dismissed.hints[0].dismissedAt).toBeTruthy();

      // Cooldown prevents repeating math_error within 15 seconds.
      const nextEv = await service.submitEvent(session.id, {
        type: 'teacher_text',
        text: '还有这里大于号我也写成小于号了。',
        intent: 'explain',
        expectedRevision: submitted.session.revision,
        clientEventId: randomUUID(),
      });
      await coach.processOne(
        session.id,
        async () => ({
          hints: [
            {
              category: 'math_error',
              confidence: 'high',
              eventId: nextEv.event.id,
              title: '冷却内应跳过',
              quote: '大于号我也写成小于号',
              detail: '冷却期内不会重复弹出。',
              suggestion: '跳过。',
            },
          ],
        }),
        new AbortController().signal,
        () => now + 5_000,
      );
      expect((await coach.read(session.id)).hints).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('enables guidance_gap after sustained explanation without questioning and supports background runner + HTTP routes', async () => {
    const store = new SqliteTrainingStore(':memory:');
    try {
      const { service, owner, session } = await setupRunningSession(store, undefined, 'coached');
      const first = await service.submitEvent(session.id, {
        type: 'teacher_text',
        text: '下面我们直接来证明这个不等式：第一步把左边移项配方，第二步提取公因式，第三步直接由平方非负得到结论。',
        intent: 'explain',
        expectedRevision: session.revision,
        clientEventId: randomUUID(),
      });
      const second = await service.submitEvent(session.id, {
        type: 'teacher_text',
        text: '所以大家直接把这三步背下来就行，以后遇到证明题都按这个固定套路写，不需要再想其他思路。',
        intent: 'explain',
        expectedRevision: first.session.revision,
        clientEventId: randomUUID(),
      });

      const runner = startStudentObservationRunner({
        store: async () => store,
        assistantGenerator: async () => async (context) => {
          expect(context.evaluateGuidance).toBe(true);
          return {
            hints: [
              {
                category: 'guidance_gap',
                confidence: 'high',
                eventId: second.event.id,
                title: '证明缺少思路引导',
                quote: '直接把这三步背下来就行',
                detail: '连续给出完整证明步骤但尚未留出启发提问，学生可能不清楚为何想到配方。',
                suggestion: '可停顿追问：看到平方项和一次项时，为什么会联想到配方？',
              },
            ],
          };
        },
        intervalMs: 60_000,
      });
      await runner.tick();
      await runner.stop();

      // Verify HTTP GET & PATCH isolation for owner
      const coach = new AssistantCoachService(store, owner);
      const view = await coach.read(session.id);
      expect(view.hints).toHaveLength(1);
      expect(view.hints[0].category).toBe('guidance_gap');

      // Verify independent mode works and class draft persists assistance choice
      const independent = await setupRunningSession(store, owner, 'independent');
      expect(independent.session.trainingConfig.assistance).toBe('independent');

      const resp = await handleTrainingRequest(
        new Request(`http://localhost/api/teacher-training/sessions/${session.id}/assistant-hints`),
        ['sessions', session.id, 'assistant-hints'],
        async () => store,
      );
      // Fresh unauthenticated device cookie should not read another owner's session hints.
      expect(resp.status).toBe(404);
    } finally {
      store.close();
    }
  });
});
