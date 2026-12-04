import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import { TrainingService } from '@/lib/teacher-training/service';
import { emptyMaterial } from '@/lib/teacher-training/contracts';
import { ClassroomTaskService } from '@/lib/teacher-training/classroom-task-service';
import { taskRecognizer } from '@/lib/teacher-training/classroom-task-generator';
import { StudentObservationService } from '@/lib/teacher-training/student-observation-service';
import { observationGenerator } from '@/lib/teacher-training/student-observation-runner';

it.skipIf(process.env.TEACHER_TASK_LIVE !== '1')(
  'recognizes a real task without executing a planned exercise, then updates both silent students',
  async () => {
    const store = new SqliteTrainingStore(':memory:');
    try {
      const routes = JSON.parse(process.env.MODEL_ROUTES || '{}');
      if (!routes['student-observation'] && process.env.DEFAULT_MODEL)
        routes['student-observation'] = {
          model: process.env.DEFAULT_MODEL,
          thinking: { mode: 'disabled' },
        };
      process.env.MODEL_ROUTES = JSON.stringify(routes);
      const owner = 'isolated-live-task',
        service = new TrainingService(store, owner);
      const project = await service.createProject({
        title: '合成任务验收',
        grade: '初二',
        scope: '独立内存数据库',
        clientRequestId: randomUUID(),
      });
      await service.saveDraft(project.id, {
        expectedRevision: 0,
        content: {
          ...emptyMaterial(),
          process: '计划稍后练习，答案 PRIVATE_PLAN_CANARY',
          segments: [{ id: 'planned_exercise', title: '稍后练习', goal: '尚未布置' }],
        },
      });
      const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
      const config = await service.createClass({
        projectId: project.id,
        template: 'mixed',
        clientRequestId: randomUUID(),
        students: ['lin', 'zhou'].map((id, index) => ({
          id,
          name: index ? '小周' : '小林',
          priorKnowledge: '知道一次函数形式',
          expression: 'reserved',
          misconceptions: [],
        })),
      });
      let session = await service.createSession({
        projectId: project.id,
        materialVersionId: material.id,
        classConfigVersionId: config.id,
        inputMode: 'text',
        assistance: 'independent',
        scope: 'full',
        plannedMinutes: 5,
        clientRequestId: randomUUID(),
      });
      session = (
        await service.command(session.id, {
          command: 'start',
          expectedRevision: session.revision,
          clientEventId: randomUUID(),
        })
      ).session;
      session = (
        await service.submitEvent(session.id, {
          type: 'teacher_text',
          text: '请所有同学先思考：y=2x+1和y=2x+4这两条直线的倾斜程度是否相同？请准备说明理由。',
          intent: 'question',
          expectedRevision: session.revision,
          clientEventId: randomUUID(),
        })
      ).session;
      const tasks = new ClassroomTaskService(store, owner);
      await tasks.processOne(session.id, await taskRecognizer(), new AbortController().signal);
      const task = Object.values((await store.read(owner)).classroomTasks![session.id].tasks)[0];
      expect(task).toMatchObject({ kind: 'question', status: 'inferred' });
      expect(JSON.stringify(task)).not.toContain('PRIVATE_PLAN_CANARY');
      const observer = new StudentObservationService(store, owner),
        generate = await observationGenerator();
      await observer.processOne(session.id, generate, new AbortController().signal);
      await observer.processOne(session.id, generate, new AbortController().signal);
      const state = await store.read(owner);
      expect(
        Object.values(state.studentRuntimes![session.id].students).every(
          (s) =>
            s.processedSeq === session.seq && s.taskRef?.id === task.id && s.task !== 'practicing',
        ),
      ).toBe(true);
      expect(state.sessions[session.id].seq).toBe(session.seq);
    } finally {
      store.close();
    }
  },
  100_000,
);
