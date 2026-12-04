import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { SqliteTrainingStore } from '../lib/teacher-training/sqlite-store';
import { TrainingService } from '../lib/teacher-training/service';
import { VoiceService, voiceBridgeRequest } from '../lib/teacher-training/voice-service';
import { emptyMaterial } from '../lib/teacher-training/contracts';

// Real backend route, synthetic classroom, in-memory storage. Never print credentials or model text.
export async function runTeacherInteractionProbe() {
  const report: {
    route: string;
    cases: { passed: boolean; elapsedMs: number; fallback: boolean }[];
    error?: string;
    warmup?: { ready: boolean; elapsedMs: number };
    intentFormation?: boolean;
    intentResolution?: boolean;
    autonomousFloorGranted?: boolean;
  } = { route: 'teacher-interaction', cases: [] };
  const store = new SqliteTrainingStore(':memory:');
  const owner = `device:${'b'.repeat(64)}`,
    origin = 'http://localhost:3000';
  try {
    const service = new TrainingService(store, owner);
    const project = await service.createProject({
      title: '语义协议探测',
      grade: '高一',
      scope: '等式',
      clientRequestId: randomUUID(),
    });
    await service.saveDraft(project.id, {
      expectedRevision: 0,
      content: { ...emptyMaterial(), process: '合成课堂协议验证' },
    });
    const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
    const config = await service.createClass({
      projectId: project.id,
      template: 'mixed',
      clientRequestId: randomUUID(),
      students: [
        {
          id: 'lin',
          name: '小林',
          priorKnowledge: '知道除数不能为零，会关注推导的条件',
          expression: 'responsive',
          misconceptions: [],
        },
      ],
    });
    for (const [text, expected] of [
      ['嗯嗯，对的，继续说。', 'acknowledgement'],
      ['等一下，你这一步理解错了。', 'interrupt'],
    ] as const) {
      const session = await service.createSession({
        projectId: project.id,
        materialVersionId: material.id,
        classConfigVersionId: config.id,
        inputMode: 'mixed',
        assistance: 'independent',
        scope: 'full',
        plannedMinutes: 5,
        clientRequestId: randomUUID(),
      });
      await service.command(session.id, {
        command: 'start',
        expectedRevision: 0,
        clientEventId: randomUUID(),
      });
      const { ticket } = await new VoiceService(store, owner).classroomTicket(
        session.id,
        { clientRequestId: randomUUID(), participation: 'reactive' },
        origin,
      );
      const api = (action: string, fields: Record<string, unknown> = {}) =>
        voiceBridgeRequest(
          new Request(origin, {
            method: 'POST',
            headers: { 'x-training-voice-secret': process.env.TEACHER_VOICE_BRIDGE_SECRET ?? '' },
          }),
          { action, ticket, ...fields },
          async () => store,
        ) as Promise<Record<string, unknown>>;
      await api('room-claim', {
        origin,
        capabilities: { recoverablePlayback: true, segmentedInput: false },
      });
      if (!report.warmup) {
        const started = Date.now();
        const warm = await api('room-warm');
        report.warmup = { ready: warm.ready === true, elapsedMs: Date.now() - started };
      }
      await api('room-status', { studentId: 'lin', phase: 'listening' });
      await api('room-select', { studentId: 'lin', commandId: randomUUID() });
      const inputId = randomUUID();
      await api('room-input', { inputId });
      await api('room-record', {
        event: {
          kind: 'teacher',
          eventId: inputId,
          text: '小林，请解释等式两边为什么可以同时除以同一个非零数。',
        },
      });
      const result = await api('room-plan', { inputId, responseId: randomUUID() });
      const output = result.output as { id: string; epoch: number };
      const decisionId = randomUUID();
      await api('room-speech', {
        inputId: randomUUID(),
        decisionId,
        responseId: output.id,
        epoch: output.epoch,
      });
      const started = Date.now();
      const decision = await api('room-judge', { decisionId, revision: 1, text, final: true });
      report.cases.push({
        passed: decision.status === expected && !decision.fallback,
        elapsedMs: Date.now() - started,
        fallback: decision.fallback === true,
      });
      await api('room-close');
    }
    const session = await service.createSession({
      projectId: project.id,
      materialVersionId: material.id,
      classConfigVersionId: config.id,
      inputMode: 'mixed',
      assistance: 'independent',
      scope: 'full',
      plannedMinutes: 5,
      clientRequestId: randomUUID(),
    });
    await service.command(session.id, {
      command: 'start',
      expectedRevision: 0,
      clientEventId: randomUUID(),
    });
    const { ticket } = await new VoiceService(store, owner).classroomTicket(
      session.id,
      { clientRequestId: randomUUID(), participation: 'proactive' },
      origin,
    );
    const api = (action: string, fields: Record<string, unknown> = {}) =>
      voiceBridgeRequest(
        new Request(origin, {
          method: 'POST',
          headers: { 'x-training-voice-secret': process.env.TEACHER_VOICE_BRIDGE_SECRET ?? '' },
        }),
        { action, ticket, ...fields },
        async () => store,
      ) as Promise<Record<string, unknown>>;
    await api('room-claim', { origin });
    await api('room-status', { studentId: 'lin', phase: 'listening' });
    const inputId = randomUUID();
    await api('room-input', { inputId });
    await api('room-draft', {
      inputId,
      revision: 1,
      confirmed: '把等式两边同时除以x，这一步对任意x都成立。',
      tentative: '',
      stopped: false,
      final: false,
    });
    await api('room-observe', { inputId, revision: 1, studentId: 'lin' });
    const firstThought = (await store.read(owner)).classrooms![session.id].voiceRoom!.thoughts?.lin;
    report.intentFormation =
      firstThought?.status === 'tentative' && firstThought.kind === 'question';
    await api('room-draft', {
      inputId,
      revision: 2,
      confirmed: '把等式两边同时除以x，这一步对任意x都成立。',
      tentative: '',
      stopped: true,
      final: true,
    });
    await api('room-observe', { inputId, revision: 2, studentId: 'lin' });
    const spontaneous = await api('room-plan', {
      inputId,
      responseId: randomUUID(),
      streaming: true,
    });
    report.autonomousFloorGranted = Boolean(spontaneous.output);
    await api('room-draft', {
      inputId,
      revision: 3,
      confirmed: '补充说明：这里已经限定x不等于零，刚才说任意x不准确。',
      tentative: '',
      stopped: false,
      final: false,
    });
    await api('room-observe', { inputId, revision: 3, studentId: 'lin' });
    report.intentResolution =
      (await store.read(owner)).classrooms![session.id].voiceRoom!.thoughts?.lin.status ===
      'resolved';
    await api('room-close');
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    report.error = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'probe_failed';
  } finally {
    store.close();
  }
  if (process.env.TEACHER_INTERACTION_PROBE_REPORT)
    await writeFile(process.env.TEACHER_INTERACTION_PROBE_REPORT, JSON.stringify(report, null, 2), {
      flag: 'wx',
    });
  console.log(JSON.stringify(report));
  return report;
}
