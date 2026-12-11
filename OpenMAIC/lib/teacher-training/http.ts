import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { TrainingError } from './contracts';
import { trainingOwner } from './identity';
import { trainingOrigin } from './origin';
import { TrainingService } from './service';
import type { TrainingStore } from './store';
import { getTrainingStore, trainingStorageMode } from './server-store';
import {
  trainingVoiceUrl,
  VoiceService,
  voiceBridgeRequest,
  verifyVoiceBridgeSecret,
} from './voice-service';

const MAX_BODY = 600_000;
async function readBody(request: Request, limit = MAX_BODY): Promise<unknown> {
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    throw new TrainingError('INVALID_REQUEST', '请求必须为 JSON。', 415);
  if (Number(request.headers.get('content-length')) > limit)
    throw new TrainingError('REQUEST_TOO_LARGE', '提交内容超过当前限制。', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new TrainingError('INVALID_REQUEST', '请求内容为空。');
  const decoder = new TextDecoder();
  let size = 0;
  let raw = '';
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new TrainingError('REQUEST_TOO_LARGE', '提交内容超过当前限制。', 413);
      }
      raw += decoder.decode(part.value, { stream: true });
    }
    raw += decoder.decode();
    try {
      return JSON.parse(raw);
    } catch {
      throw new TrainingError('INVALID_REQUEST', 'JSON 内容无效。');
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handleTrainingRequest(
  request: Request,
  path: string[],
  resolveStore: () => Promise<TrainingStore> = getTrainingStore,
): Promise<Response> {
  const requestId = randomUUID();
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Cookie' });
  const respond = (data: unknown, status = 200) => {
    const record = data as {
      revision?: number;
      session?: { revision: number };
      draft?: { revision: number };
    } | null;
    const revision =
      record?.revision ?? record?.session?.revision ?? record?.draft?.revision ?? null;
    return Response.json({ data, requestId, revision }, { status, headers });
  };
  try {
    const method = request.method;
    if (method === 'POST' && path.length === 1 && path[0] === 'voice-response-stream') {
      const key = verifyVoiceBridgeSecret(request);
      const { classroomSentenceResponse } = await import('./sentence-response-service');
      return await classroomSentenceResponse(
        request,
        await resolveStore(),
        key,
        await readBody(request, 4096),
      );
    }
    if (method === 'POST' && path.length === 1 && path[0] === 'voice-bridge') {
      return respond(await voiceBridgeRequest(request, await readBody(request), resolveStore));
    }
    const ownerId = trainingOwner(request, headers);
    if (method !== 'GET') {
      const origin = request.headers.get('origin');
      const expectedOrigin = trainingOrigin(request);
      if (
        request.headers.get('sec-fetch-site') === 'cross-site' ||
        (origin && origin !== expectedOrigin)
      ) {
        throw new TrainingError('ORIGIN_REJECTED', '请从当前站点提交操作。', 403);
      }
    }
    if (path.some((part) => !/^[a-zA-Z0-9_-]{1,100}$/.test(part)))
      throw new TrainingError('NOT_FOUND', '接口不存在。', 404);
    if (method === 'GET' && path.join('/') === 'capabilities') {
      await resolveStore(); // Refuse a misleading "ready" if storage failed to initialize.
      const { documentConverterCapability } = await import('./document-converter');
      return respond({
        storage: trainingStorageMode(),
        identity: 'device',
        phase: 'teacher_classroom',
        documentConversion: await documentConverterCapability(),
        available: [
          'text_preparation',
          'immutable_versions',
          'class_configuration',
          'teacher_text',
          'session_control',
          'slide_preparation',
          'whiteboard',
          'student_simulation',
        ],
        pending: ['voice_evidence', 'evaluation', 'revision_proposals', 'rehearsal'],
      });
    }
    const store = await resolveStore();
    const service = new TrainingService(store, ownerId);
    const [resource, id, action] = path;
    if (resource === 'sessions' && path.length === 3 && action === 'tasks') {
      if (method === 'GET') {
        const { readClassroomTaskReview } = await import('./classroom-task-review');
        return respond(
          await readClassroomTaskReview(store, ownerId, id, new URL(request.url).searchParams),
        );
      }
      if (method === 'POST') {
        await readBody(request, 2048);
        const { ClassroomTaskService } = await import('./classroom-task-service');
        const { taskRecognizer } = await import('./classroom-task-generator');
        const { readClassroomTaskReview } = await import('./classroom-task-review');
        let recognize;
        try {
          recognize = await taskRecognizer(request);
        } catch (error) {
          if (error instanceof TrainingError) throw error;
          throw new TrainingError(
            'TASK_ANALYSIS_FAILED',
            '模型尚未配置或暂不可用，请检查“模型与设置”后重试。',
            502,
          );
        }
        await new ClassroomTaskService(store, ownerId).analyzeEnded(id, recognize, request.signal);
        return respond(await readClassroomTaskReview(store, ownerId, id));
      }
    }
    if (
      resource === 'sessions' &&
      path.length === 3 &&
      action === 'task-corrections' &&
      method === 'POST'
    ) {
      const { ClassroomTaskService } = await import('./classroom-task-service');
      return respond(
        await new ClassroomTaskService(store, ownerId).correct(id, await readBody(request, 24000)),
      );
    }
    if (
      method === 'GET' &&
      resource === 'sessions' &&
      action === 'student-history' &&
      path.length === 3
    ) {
      const { readStudentRuntimeReview } = await import('./student-runtime-review');
      return respond(
        await readStudentRuntimeReview(store, ownerId, id, new URL(request.url).searchParams),
      );
    }
    if (
      resource === 'sessions' &&
      action === 'report' &&
      path.length === 3 &&
      ['GET', 'POST'].includes(method)
    ) {
      const { ReviewReportService } = await import('./report-service');
      const reports = new ReviewReportService(store, ownerId);
      if (method === 'GET') return respond(await reports.read(id));
      const input = await readBody(request, 4096);
      return respond(
        await reports.generate(
          id,
          input,
          async (system, prompt, signal) => {
            const { trainingModel } = await import('./model');
            const generate = await trainingModel(request, 'chat-adapter');
            return generate(system, prompt, signal);
          },
          request.signal,
          request.headers.get('x-model') || process.env.DEFAULT_MODEL || 'server-default',
        ),
      );
    }
    if (resource === 'sessions' && action === 'assistant-hints' && path.length === 3) {
      const { AssistantCoachService, assistantCoachGenerator } =
        await import('./assistant-coach-service');
      const coach = new AssistantCoachService(store, ownerId);
      if (method === 'GET') {
        const after = Number(new URL(request.url).searchParams.get('after') ?? '0');
        return respond(await coach.read(id, Number.isFinite(after) ? after : 0));
      }
      if (method === 'PATCH') {
        return respond(await coach.dismiss(id, await readBody(request, 2048)));
      }
      if (method === 'POST') {
        const generator = await assistantCoachGenerator(request);
        await coach.processOne(id, generator, request.signal);
        return respond(await coach.read(id));
      }
    }
    if (resource === 'sessions' && action === 'face-evidence' && path.length === 3) {
      const { FaceEvidenceService } = await import('./face-evidence-service');
      const evidence = new FaceEvidenceService(store, ownerId);
      if (method === 'GET')
        return respond(await evidence.read(id, new URL(request.url).searchParams.has('capture')));
      if (method === 'POST')
        return respond(await evidence.append(id, await readBody(request, 16_384)));
      if (method === 'DELETE') return respond(await evidence.clear(id));
    }
    if (
      method === 'POST' &&
      resource === 'sessions' &&
      action === 'face-feedback' &&
      path.length === 3
    ) {
      const { generateFaceFeedback } = await import('./face-feedback');
      return respond(
        await generateFaceFeedback(store, ownerId, id, await readBody(request, 4096), request),
      );
    }
    if (
      method === 'POST' &&
      resource === 'sessions' &&
      action === 'rehearsals' &&
      path.length === 3
    )
      return respond(await service.createRehearsal(id, await readBody(request, 4096)), 201);
    if (
      method === 'GET' &&
      resource === 'sessions' &&
      action === 'rehearsal-comparison' &&
      path.length === 3
    ) {
      const { compareRehearsal } = await import('./rehearsal-review');
      return respond(await compareRehearsal(store, ownerId, id));
    }
    if (
      method === 'GET' &&
      resource === 'sessions' &&
      action === 'comparison' &&
      path.length === 3
    ) {
      const { compareProjectSessions } = await import('./rehearsal-review');
      return respond(await compareProjectSessions(store, ownerId, id));
    }
    if (method === 'POST' && resource === 'materials' && id === 'extract' && path.length === 2) {
      const { extractTrainingFile } = await import('./extract');
      return respond(await extractTrainingFile(request));
    }
    if (method === 'GET') {
      if (resource === 'voice-status' && path.length === 1)
        return respond({ configured: Boolean(trainingVoiceUrl()) });
      if (resource === 'overview' && path.length === 1) return respond(await service.getOverview());
      if (resource === 'projects' && action === 'class-draft' && path.length === 3)
        return respond(await service.getClassDraft(id));
      if (resource === 'projects' && path.length === 1)
        return respond(await service.listProjects());
      if (resource === 'projects' && path.length === 2)
        return respond(await service.getProject(id));
      if (resource === 'sessions' && path.length === 2)
        return respond(await service.getSession(id));
      if (resource === 'sessions' && action === 'runtime' && path.length === 3)
        return respond(await service.getRuntime(id));
      if (resource === 'rubrics' && path.length === 1) return respond([]);
    }
    const body =
      method === 'GET'
        ? undefined
        : await readBody(request, resource === 'drafts' ? 32 * 1024 * 1024 : MAX_BODY);
    if (method === 'POST') {
      if (resource === 'sessions' && action === 'react-stream' && path.length === 3) {
        const { normalSentenceResponse } = await import('./sentence-response-service');
        return await normalSentenceResponse(request, store, ownerId, id, body, headers);
      }
      if (resource === 'sessions' && action === 'classroom-voice-ticket' && path.length === 3)
        return respond(
          await new VoiceService(store, ownerId).classroomTicket(id, body, trainingOrigin(request)),
        );
      if (resource === 'sessions' && action === 'classroom-voice-release' && path.length === 3)
        return respond(await new VoiceService(store, ownerId).classroomRelease(id, body));
      if (resource === 'sessions' && action === 'voice-ticket' && path.length === 3) {
        const origin = trainingOrigin(request);
        return respond(await new VoiceService(store, ownerId).ticket(id, body, origin));
      }
      if (resource === 'sessions' && action === 'voice-release' && path.length === 3)
        return respond(await new VoiceService(store, ownerId).release(id, body));
      if (resource === 'projects' && action === 'generate' && path.length === 3) {
        const { PreparationService } = await import('./preparation-service');
        return respond(await new PreparationService(store, ownerId).begin(id, body, request));
      }
      if (resource === 'preparations' && action === 'page' && path.length === 3) {
        const { PreparationService } = await import('./preparation-service');
        return respond(await new PreparationService(store, ownerId).page(id, body, request));
      }
      if (resource === 'sessions' && ['react', 'deliver'].includes(action) && path.length === 3) {
        const { ClassroomService } = await import('./classroom-service');
        const classroom = new ClassroomService(store, ownerId);
        if (action === 'deliver') return respond(await classroom.deliver(id, body));
        const { studentGenerator } = await import('./model');
        return respond(await classroom.react(id, body, studentGenerator(request), request.signal));
      }
      if (resource === 'projects' && path.length === 1)
        return respond(await service.createProject(body), 201);
      if (resource === 'class-configs' && path.length === 1)
        return respond(await service.createClass(body), 201);
      if (resource === 'sessions' && path.length === 1)
        return respond(await service.createSession(body), 201);
      if (resource === 'drafts' && action === 'confirm' && path.length === 3)
        return respond(await service.confirmDraft(id, body));
      if (resource === 'sessions' && action === 'commands' && path.length === 3) {
        if ((body as { voice?: unknown } | null)?.voice === true && !trainingVoiceUrl())
          throw new TrainingError('VOICE_NOT_CONFIGURED', '实时语音服务尚未配置。', 503);
        return respond(await service.command(id, body));
      }
      if (resource === 'sessions' && action === 'events' && path.length === 3)
        return respond(await service.submitEvent(id, body));
    }
    if (
      method === 'PATCH' &&
      resource === 'preparations' &&
      action === 'outline' &&
      path.length === 3
    ) {
      const { PreparationService } = await import('./preparation-service');
      return respond(await new PreparationService(store, ownerId).revise(id, body));
    }
    if (method === 'PATCH' && resource === 'drafts' && path.length === 2)
      return respond(await service.saveDraft(id, body));
    if (
      method === 'PATCH' &&
      resource === 'projects' &&
      action === 'class-draft' &&
      path.length === 3
    )
      return respond(await service.saveClassDraft(id, body));
    throw new TrainingError('NOT_FOUND', '接口不存在或尚未接入。', 404);
  } catch (error) {
    const known =
      error instanceof TrainingError
        ? error
        : error instanceof ZodError
          ? new TrainingError(
              'INVALID_REQUEST',
              '提交内容不符合要求。',
              400,
              error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
            )
          : new TrainingError(
              'STORAGE_UNAVAILABLE',
              '记录未能保存或读取，请稍后重试；保留当前输入。',
              503,
            );
    return Response.json(
      {
        code: known.code,
        message: known.message,
        retryable: known.status >= 500,
        details: known.details,
        requestId,
      },
      { status: known.status, headers },
    );
  }
}
