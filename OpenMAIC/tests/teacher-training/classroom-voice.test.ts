import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
const { connectVoiceClient, createClassroomResponseOptions } = await import(
  process.env.TEACHER_VOICE_TEST_GATEWAY ?? '../../scripts/teacher-voice-gateway.mjs'
);
import {
  createUpstreamBudget,
  verifiedSegmentProbe,
} from '../../scripts/teacher-classroom-voice.mjs';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import { TrainingService } from '@/lib/teacher-training/service';
import { VoiceService, voiceBridgeRequest } from '@/lib/teacher-training/voice-service';
import { emptyMaterial } from '@/lib/teacher-training/contracts';
import { blankSlide } from '@/lib/teacher-training/slides';
import { trainingModel, studentTextStream } from '@/lib/teacher-training/model';
import { generateTTS } from '@/lib/audio/tts-providers';
import { readStudentRuntimeReview } from '@/lib/teacher-training/student-runtime-review';

vi.mock('@/lib/teacher-training/model', () => ({
  trainingModel: vi.fn(),
  studentTextStream: vi.fn(),
}));
vi.mock('@/lib/audio/tts-providers', () => ({ generateTTS: vi.fn() }));
const stores: SqliteTrainingStore[] = [];
const clients: Socket[] = [];
const origin = 'http://localhost:3000';
const secret = 'classroom-secret-with-more-than-32-characters';
const owner = `device:${'a'.repeat(64)}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Fake transport handles untyped upstream JSON packets.
type Packet = Record<string, any>;
class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Packet[] = [];
  send(data: string, callback?: (error?: Error) => void) {
    this.sent.push(JSON.parse(data));
    if (callback) queueMicrotask(() => callback());
  }
  receive(message: Packet) {
    this.emit('message', Buffer.from(JSON.stringify(message)), false);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}
class Provider extends Socket {
  deferTextItems = false;
  constructor(
    readonly role: string,
    readonly studentId?: string,
  ) {
    super();
  }
  override send(data: string) {
    super.send(data);
    const message = JSON.parse(data);
    if (message.type === 'session.update')
      queueMicrotask(() => this.receive({ type: 'session.updated' }));
    if (message.type === 'conversation.item.create' && !this.deferTextItems)
      queueMicrotask(() => this.receive({ type: 'conversation.item.created', item: message.item }));
    if (message.type === 'input_audio_buffer.commit')
      queueMicrotask(() =>
        this.receive({ type: 'input_audio_buffer.committed', item_id: randomUUID() }),
      );
  }
  answer(text: string, ms = 100, completed = true) {
    const id = randomUUID();
    this.receive({ type: 'response.created', response: { id } });
    this.receive({ type: 'response.audio_transcript.done', response_id: id, transcript: text });
    this.receive({
      type: 'response.audio.delta',
      response_id: id,
      delta: Buffer.alloc(ms * 48).toString('base64'),
    });
    if (completed) this.receive({ type: 'response.done', response: { id, status: 'completed' } });
    return id;
  }
}
afterEach(async () => {
  for (const client of clients.splice(0))
    if (client.readyState === 1) client.receive({ type: 'hangup' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const store of stores.splice(0)) store.close();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
async function fixture(count = 2, participation = 'reactive') {
  vi.stubEnv('TEACHER_VOICE_WS_URL', 'ws://localhost:9041/voice');
  vi.stubEnv('TEACHER_VOICE_BRIDGE_SECRET', secret);
  const store = new SqliteTrainingStore(':memory:');
  stores.push(store);
  const service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '多人课堂',
    grade: '高一',
    scope: '方程',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: { ...emptyMaterial(), process: '私有教案不可外泄', notes: '私有评分答案' },
  });
  const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
  const config = await service.createClass({
    projectId: project.id,
    template: 'mixed',
    clientRequestId: randomUUID(),
    students: Array.from({ length: count }, (_, i) => ({
      id: `s${i}`,
      name: `学生${i}`,
      priorKnowledge: '基础',
      expression: 'responsive',
      misconceptions: [`私有误解_${i}_END`],
    })),
  });
  const session = await service.createSession({
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'mixed',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 15,
    clientRequestId: randomUUID(),
  });
  await service.command(session.id, {
    command: 'start',
    clientEventId: randomUUID(),
    expectedRevision: 0,
  });
  const voices = new VoiceService(store, owner);
  const getTicket = (mode = participation) =>
    voices.classroomTicket(
      session.id,
      { clientRequestId: randomUUID(), participation: mode },
      origin,
    );
  const { ticket } = await getTicket();
  const bridge = (body: Packet, signal?: AbortSignal) =>
    voiceBridgeRequest(
      new Request(`${origin}/api/teacher-training/voice-bridge`, {
        method: 'POST',
        headers: { 'x-training-voice-secret': secret },
        signal,
      }),
      body,
      async () => store,
    ) as Promise<Packet>;
  const api = (action: string, body: Packet = {}) => bridge({ action, ticket, ...body });
  const runtime = () => service.getRuntime(session.id);
  const input = async (text = '谁能解释为什么分母不能为零？') => {
    const inputId = randomUUID();
    await api('room-input', { inputId });
    await api('room-record', { event: { kind: 'teacher', eventId: inputId, text } });
    return inputId;
  };
  return { store, service, voices, session, ticket, bridge, api, runtime, input, getTicket };
}
async function gateway(
  count = 2,
  options: {
    bridgeDelayMs?: number;
    failRecord?: boolean;
    transcriptionDrainMs?: number;
    participation?: string;
    recoverablePlayback?: boolean;
    segmentedInput?: boolean;
    interventionTimeoutMs?: number;
    heartbeatMs?: number;
    syncErrors?: Error[];
    streamResponse?: (body: Packet, signal: AbortSignal) => AsyncIterable<Packet>;
    sentencePlayback?: boolean;
  } = {},
) {
  const f = await fixture(count, options.participation);
  const providers: Provider[] = [];
  const client = new Socket();
  clients.push(client);
  const budget = createUpstreamBudget(20);
  connectVoiceClient(client, {
    origin,
    bridge: async (body: Packet, signal?: AbortSignal) => {
      if (options.bridgeDelayMs)
        await new Promise((resolve) => setTimeout(resolve, options.bridgeDelayMs));
      if (options.failRecord && body.action === 'room-record')
        throw new Error('storage unavailable');
      if (body.action === 'room-sync' && options.syncErrors?.length)
        throw options.syncErrors.shift();
      return f.bridge(body, signal);
    },
    budget,
    heartbeatMs: options.heartbeatMs ?? 60000,
    streamResponse: options.streamResponse,
    segmentedInput: options.segmentedInput ?? false,
    interventionTimeoutMs: options.interventionTimeoutMs ?? 2400,
    transcriptionDrainMs: options.transcriptionDrainMs ?? 20,
    connectProvider: ({ role, studentId }: { role: string; studentId?: string }) => {
      const provider = new Provider(role, studentId);
      providers.push(provider);
      queueMicrotask(() => provider.emit('open'));
      return provider;
    },
  });
  client.receive({
    type: 'start',
    protocol: 'classroom-v2',
    ticket: f.ticket,
    recoverablePlayback: options.recoverablePlayback ?? false,
    sentencePlayback: options.sentencePlayback ?? false,
  });
  await vi.waitFor(() => expect(client.sent.some((p) => p.type === 'ready')).toBe(true));
  const listener = providers.find((p) => p.role === 'teacher-asr')!;
  const worker = (id: string) => providers.filter((p) => p.studentId === id).at(-1)!;
  const say = (text = '老师公开提问') => {
    client.emit('message', Buffer.alloc(640), true);
    const nativeId = randomUUID();
    listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
    client.emit('message', Buffer.alloc(640), true);
    listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
    listener.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: nativeId,
      transcript: text,
    });
    return nativeId;
  };
  const select = async (id: string) => {
    const before = client.sent.filter((p) => p.type === 'selected').length;
    client.receive({ type: 'call-on', studentId: id });
    await vi.waitFor(() =>
      expect(client.sent.filter((p) => p.type === 'selected').length).toBe(before + 1),
    );
  };
  const generated = (id: string) =>
    worker(id).sent.filter((p) => p.type === 'response.create').length;
  const close = async () => {
    client.receive({ type: 'hangup' });
    await vi.waitFor(() => expect(client.sent.some((p) => p.type === 'closed')).toBe(true));
  };
  return { ...f, providers, client, listener, worker, say, select, generated, close, budget };
}

it('defaults to native Omni even when the retired sentence flag remains configured', async () => {
  const options = createClassroomResponseOptions(origin, secret, {
    TEACHER_SENTENCE_SPEECH: '1',
  });
  expect(options.responseMode).toBe('omni');
  expect(options.streamResponse).toBeUndefined();
  const f = await gateway(2, { ...options, sentencePlayback: true });
  await f.select('s0');
  f.say('请读出a的平方，并用一句话解释。');
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const responseId = f.worker('s0').answer('a的平方就是a乘以a。', 100, false);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'audio')).toBe(true));
  expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(false);
  expect(studentTextStream).not.toHaveBeenCalled();
  expect(generateTTS).not.toHaveBeenCalled();
  f.worker('s0').receive({
    type: 'response.done',
    response: { id: responseId, status: 'completed' },
  });
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: response.studentId,
    epoch: response.epoch,
    playedMs: 100,
    interrupted: false,
  });
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.filter((e) => e.type === 'student_speech')).toHaveLength(1),
  );
  f.client.emit('message', Buffer.alloc(640), true);
  expect(f.listener.sent.at(-1)?.type).toBe('input_audio_buffer.append');
  await f.close();
});

it('requires explicit sentence mode for the LLM and TTS fallback and rejects invalid modes', () => {
  expect(createClassroomResponseOptions(origin, secret, {}).responseMode).toBe('omni');
  expect(
    createClassroomResponseOptions(origin, secret, {
      TEACHER_VOICE_RESPONSE_MODE: 'omni',
      TEACHER_SENTENCE_SPEECH: '1',
    }).streamResponse,
  ).toBeUndefined();
  const sentence = createClassroomResponseOptions(origin, secret, {
    TEACHER_VOICE_RESPONSE_MODE: 'sentence',
  });
  expect(sentence.responseMode).toBe('sentence');
  expect(sentence.streamResponse).toBeTypeOf('function');
  expect(() =>
    createClassroomResponseOptions(origin, secret, { TEACHER_VOICE_RESPONSE_MODE: 'duplex' }),
  ).toThrow('TEACHER_VOICE_RESPONSE_MODE');
});

it.each([1, 2, 5, 8])(
  'joins the actual %i-student roster, fans out audio, and saves ASR exactly once',
  async (count) => {
    const f = await gateway(count);
    expect(f.providers).toHaveLength(count + 1);
    expect(f.budget.used).toBe(count + 1);
    for (let i = 0; i < count; i++) {
      const session = f.worker(`s${i}`).sent[0].session;
      expect(session.turn_detection).toBeNull();
      expect(session.instructions).toContain(`私有误解_${i}_END`);
      expect(session.instructions).not.toContain('私有教案不可外泄');
      for (let j = 0; j < count; j++)
        if (j !== i) expect(session.instructions).not.toContain(`私有误解_${j}_END`);
    }
    const nativeId = f.say();
    f.listener.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: nativeId,
      transcript: '重复转写',
    });
    for (let i = 0; i < count; i++)
      f.worker(`s${i}`).receive({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: nativeId,
        transcript: '子学生重复转写',
      });
    await vi.waitFor(async () =>
      expect((await f.runtime()).events.filter((e) => e.type === 'teacher_text')).toHaveLength(1),
    );
    for (const provider of f.providers)
      expect(provider.sent.some((p) => p.type === 'input_audio_buffer.append')).toBe(true);
    expect(f.client.sent.some((p) => p.type === 'response')).toBe(false);
    await f.close();
    expect(f.budget.used).toBe(0);
  },
);

it('supplies all voice students only the revealed slide fragments', async () => {
  const f = await fixture(3);
  await f.store.update(owner, (state) => {
    state.materials[f.session.materialVersionId].content.pages = [
      {
        id: 'p',
        title: 'Page',
        source: 'uploaded',
        canvas: {
          ...blankSlide('p'),
          elements: [
            {
              id: 'answer',
              type: 'text',
              left: 0,
              top: 0,
              width: 100,
              height: 30,
              rotate: 0,
              content: '<p>VOICE_HIDDEN_628193</p>',
              defaultFontName: 'Arial',
              defaultColor: '#000',
            },
          ],
          pptxPlayback: {
            version: 1,
            initial: [],
            steps: [
              [
                {
                  elementId: 'answer',
                  action: 'show',
                  filter: 'fade',
                  delayMs: 0,
                  durationMs: 100,
                },
              ],
            ],
            warnings: [],
          },
        } as never,
      },
    ];
  });
  let rt = await f.runtime();
  await f.service.submitEvent(f.session.id, {
    type: 'page_exposure',
    pageId: 'p',
    step: 0,
    expectedRevision: rt.session.revision,
    clientEventId: randomUUID(),
  });
  const claim = await f.api('room-claim', { origin });
  expect(claim.students).toHaveLength(3);
  for (const student of claim.students)
    expect(student.instructions).not.toContain('VOICE_HIDDEN_628193');
  rt = await f.runtime();
  await f.service.submitEvent(f.session.id, {
    type: 'page_exposure',
    pageId: 'p',
    step: 1,
    expectedRevision: rt.session.revision,
    clientEventId: randomUUID(),
  });
  const shown = await f.api('room-sync');
  for (const student of shown.students)
    expect(student.instructions).toContain('VOICE_HIDDEN_628193');
});

it('waits for the newest display acknowledgement before allowing a new student answer', async () => {
  const f = await gateway(2);
  f.client.receive({ type: 'display-pending', seq: 1 });
  f.client.receive({ type: 'display-pending', seq: 2 });
  f.say();
  f.client.receive({ type: 'display-ready', seq: 1 });
  f.client.receive({ type: 'call-on', studentId: 's0' });
  await new Promise((done) => setTimeout(done, 100));
  expect(f.client.sent.some((p) => p.type === 'display-synced')).toBe(false);
  expect(f.generated('s0')).toBe(0);
  expect((await f.runtime()).events.filter((e) => e.type === 'call_on')).toHaveLength(0);
  f.client.receive({ type: 'display-ready', seq: 2 });
  await vi.waitFor(() =>
    expect(f.client.sent.some((p) => p.type === 'display-synced' && p.seq === 2)).toBe(true),
  );
  await f.select('s0');
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  await f.close();
});

it('switches speakers on one classroom connection and shares only confirmed audible speech', async () => {
  const f = await gateway();
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  expect(f.generated('s1')).toBe(0);
  f.worker('s0').answer('只有播放完后才公开的回答');
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  expect(
    f.worker('s1').sent.some((p) => JSON.stringify(p).includes('只有播放完后才公开的回答')),
  ).toBe(false);
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 100,
    interrupted: false,
  });
  await vi.waitFor(() =>
    expect(
      f.worker('s1').sent.some((p) => JSON.stringify(p).includes('只有播放完后才公开的回答')),
    ).toBe(true),
  );
  await f.select('s1');
  await vi.waitFor(() => expect(f.generated('s1')).toBe(1));
  expect(f.providers).toHaveLength(3);
  f.client.emit('message', Buffer.alloc(640), true);
  expect(f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append')).toHaveLength(3);
  await f.close();
});

it('isolates a failed child and reconnects only that student', async () => {
  const f = await gateway(5);
  f.worker('s2').emit('error', new Error('upstream failed'));
  await vi.waitFor(() =>
    expect(
      f.client.sent
        .filter((p) => p.type === 'roster')
        .at(-1)
        ?.students.find((s: Packet) => s.id === 's2').phase,
    ).toBe('error'),
  );
  const before = f.worker('s0').sent.length;
  f.client.emit('message', Buffer.alloc(640), true);
  expect(f.worker('s0').sent.length).toBeGreaterThan(before);
  expect(f.client.readyState).toBe(1);
  f.client.receive({ type: 'retry-student', studentId: 's2' });
  await vi.waitFor(() => expect(f.providers).toHaveLength(7));
  expect(f.providers.filter((p) => p.studentId === 's0')).toHaveLength(1);
  expect(f.budget.used).toBe(6);
  await f.close();
});

it('reconnects a failed student on ordinary roll call without rebuilding the classroom', async () => {
  const f = await gateway(3);
  f.say();
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'teacher-final')).toBe(true));
  f.worker('s1').emit('error', new Error('upstream failed'));
  await f.select('s1');
  await vi.waitFor(() => expect(f.generated('s1')).toBe(1));
  expect(f.providers.filter((p) => p.studentId === 's1')).toHaveLength(2);
  expect(f.providers.filter((p) => p.studentId === 's0')).toHaveLength(1);
  expect(f.providers.filter((p) => p.studentId === 's2')).toHaveLength(1);
  expect(f.client.readyState).toBe(1);
  await f.close();
});

it('does not cancel a pending answer when the teacher repeats the same roll call', async () => {
  const f = await gateway();
  await f.select('s1');
  f.say();
  await vi.waitFor(() => expect(f.generated('s1')).toBe(1));
  const count = f.providers.length;
  await f.select('s1');
  expect(f.providers).toHaveLength(count);
  expect(f.generated('s1')).toBe(1);
  expect(f.client.sent.some((p) => p.message?.includes('无需重复点名'))).toBe(true);
  await f.close();
});

it.each([false, true])(
  'keeps native Omni audio on repeated roll call until playback is acknowledged (generation complete: %s)',
  async (completed) => {
    const f = await gateway(2, { sentencePlayback: true });
    await f.select('s0');
    f.say();
    await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
    const worker = f.worker('s0');
    const responseId = worker.answer('保持当前学生的原生语音回答。', 100, completed);
    await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'audio')).toBe(true));
    const connections = f.providers.length;
    const cuts = f.client.sent.filter((p) => p.type === 'cut').length;
    await f.select('s0');
    expect(f.providers).toHaveLength(connections);
    expect(f.worker('s0')).toBe(worker);
    expect(f.generated('s0')).toBe(1);
    expect(f.client.sent.filter((p) => p.type === 'cut')).toHaveLength(cuts);
    f.client.emit('message', Buffer.alloc(640), true);
    expect(f.listener.sent.at(-1)?.type).toBe('input_audio_buffer.append');
    expect(worker.sent.at(-1)?.type).toBe('input_audio_buffer.append');
    if (!completed)
      worker.receive({ type: 'response.done', response: { id: responseId, status: 'completed' } });
    const response = f.client.sent.find((p) => p.type === 'response')!;
    f.client.receive({
      type: 'played',
      id: response.id,
      studentId: response.studentId,
      epoch: response.epoch,
      playedMs: 100,
      interrupted: false,
    });
    await f.close();
  },
);

it('keeps a native response authorized beyond 30 seconds and revokes it at the bounded deadline', async () => {
  const f = await fixture();
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input();
  const grantedAt = Date.now();
  const { output } = await f.api('room-plan', { inputId, responseId: randomUUID() });
  const clock = vi.spyOn(Date, 'now');
  try {
    clock.mockReturnValue(grantedAt + 45_000);
    expect(
      await f.api('room-check-output', { responseId: output.id, epoch: output.epoch }),
    ).toEqual({ active: true });
    expect(output.expiresAt).toBeLessThanOrEqual(grantedAt + 125_000);
    clock.mockReturnValue(output.expiresAt + 1);
    await expect(
      f.api('room-check-output', { responseId: output.id, epoch: output.epoch }),
    ).rejects.toMatchObject({ code: 'FLOOR_REVOKED' });
  } finally {
    clock.mockRestore();
  }
});

it('explains why a new voice connection cannot answer a question it has not received', async () => {
  const f = await gateway();
  await f.select('s1');
  expect(f.client.sent.some((p) => p.message?.includes('尚未收到问题'))).toBe(true);
  expect(f.generated('s1')).toBe(0);
  await f.close();
});

it('drops late audio after interruption and removes unheard history by rebuilding that child', async () => {
  const f = await gateway();
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const oldWorker = f.worker('s0');
  const nativeResponse = oldWorker.answer('未播完的秘密后半句', 1000);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 50,
    interrupted: true,
  });
  f.client.receive({ type: 'interrupt' });
  await vi.waitFor(() => expect(f.providers.filter((p) => p.studentId === 's0')).toHaveLength(2));
  const audioCount = f.client.sent.filter((p) => p.type === 'audio').length;
  oldWorker.receive({
    type: 'response.audio.delta',
    response_id: nativeResponse,
    delta: Buffer.alloc(4800).toString('base64'),
  });
  expect(f.client.sent.filter((p) => p.type === 'audio')).toHaveLength(audioCount);
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((e) => e.type === 'voice_interrupted')).toBe(true),
  );
  for (const id of ['s0', 's1'])
    expect(
      f
        .worker(id)
        .sent.filter((p) => p.type === 'session.update')
        .every((p) => !JSON.stringify(p).includes('未播完的秘密后半句')),
    ).toBe(true);
  expect(f.providers.filter((p) => p.studentId === 's1')).toHaveLength(1);
  await f.close();
});

it('grants one of simultaneous proactive requests fairly, rejecting stale classroom versions', async () => {
  const f = await fixture(5, 'proactive');
  const claimed = await f.api('room-claim', { origin });
  await Promise.all(
    claimed.students.map((s: Packet) =>
      f.api('room-status', { studentId: s.id, phase: 'listening' }),
    ),
  );
  const inputId = await f.input();
  const evidence = (await f.runtime()).events.at(-1)!.id;
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'answer', reason: '回答老师', evidenceIds: [evidence] }),
  );
  const proposals = await Promise.all([
    f.api('room-plan', { inputId, responseId: randomUUID() }),
    f.api('room-plan', { inputId, responseId: randomUUID() }),
  ]);
  expect(proposals.filter((p) => p.output)).toHaveLength(1);
  const output = proposals.find((p) => p.output)!.output;
  expect(output.studentId).toBe('s0');
  await f.api('room-record', {
    event: {
      kind: 'student',
      eventId: output.id,
      studentId: 's0',
      text: '公开回答',
      playedMs: 100,
    },
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 9000);
  try {
    const nextInput = await f.input();
    const nextEvidence = (await f.runtime()).events.at(-1)!.id;
    vi.mocked(trainingModel).mockResolvedValue(async () =>
      JSON.stringify({ kind: 'answer', reason: '回答老师', evidenceIds: [nextEvidence] }),
    );
    expect(
      (await f.api('room-plan', { inputId: nextInput, responseId: randomUUID() })).output.studentId,
    ).toBe('s1');
  } finally {
    clock.mockRestore();
  }
  await f.api('room-input', { inputId: randomUUID() });
  const slowInput = await f.input();
  let release!: (value: string) => void;
  vi.mocked(trainingModel).mockResolvedValue(
    async () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );
  // One student for a deterministic barrier; the other children report local errors.
  for (const s of claimed.students.slice(1))
    await f.api('room-status', { studentId: s.id, phase: 'error' });
  const pending = f.api('room-plan', { inputId: slowInput, responseId: randomUUID() });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const before = await f.runtime();
  await f.service.submitEvent(f.session.id, {
    type: 'board_visibility',
    open: true,
    expectedRevision: before.session.revision,
    clientEventId: randomUUID(),
  });
  release(
    JSON.stringify({
      kind: 'question',
      reason: '过时意图',
      evidenceIds: [before.events.at(-1)!.id],
    }),
  );
  expect((await pending).output).toBeNull();
  expect((await f.api('room-sync')).roomId).toBe(claimed.roomId);
  await f.api('room-close');
});

it('fences superseded classroom connections and rejects reused claims', async () => {
  const f = await fixture();
  await f.api('room-claim', { origin });
  await expect(f.api('room-claim', { origin })).rejects.toMatchObject({ code: 'VOICE_CALL_ENDED' });
  const next = await f.getTicket();
  await f.bridge({ action: 'room-claim', ticket: next.ticket, origin });
  await expect(f.api('room-sync')).rejects.toMatchObject({ code: 'VOICE_CALL_ENDED' });
  await expect(f.api('room-close')).rejects.toMatchObject({ code: 'VOICE_CALL_ENDED' });
  expect((await f.bridge({ action: 'room-sync', ticket: next.ticket })).students).toHaveLength(2);
  await f.bridge({ action: 'room-close', ticket: next.ticket });
});

it('reserves all upstream connections atomically instead of silently reducing the class roster', () => {
  const budget = createUpstreamBudget(9);
  const release = budget.reserve(9);
  expect(() => budget.reserve(2)).toThrow('全班加入');
  expect(budget.used).toBe(9);
  release();
  release();
  expect(budget.used).toBe(0);
});

it('coalesces point-naming and final ASR into a single plan even when bridge requests overlap', async () => {
  const f = await gateway(2, { bridgeDelayMs: 15 });
  f.client.receive({ type: 'call-on', studentId: 's0' });
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  expect(f.generated('s1')).toBe(0);
  const room = await f.api('room-sync');
  expect(room.outputId).toBeTruthy();
  await f.close();
});

it('revokes a prepared response after a board update while retaining the classroom transport', async () => {
  const f = await gateway();
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const before = await f.runtime();
  await f.service.submitEvent(f.session.id, {
    type: 'board_visibility',
    open: true,
    expectedRevision: before.session.revision,
    clientEventId: randomUUID(),
  });
  f.worker('s0').answer('过时板书的回答');
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'cut')).toBe(true));
  expect(f.client.sent.some((p) => p.type === 'audio')).toBe(false);
  expect(f.client.readyState).toBe(1);
  expect((await f.api('room-sync')).students).toHaveLength(2);
  await f.close();
});

it('keeps hearing and saving speech after a temporary heartbeat failure', async () => {
  const syncErrors: Error[] = [];
  const f = await gateway(2, { heartbeatMs: 20, syncErrors });
  syncErrors.push(new DOMException('Timed out', 'TimeoutError'));
  await vi.waitFor(() =>
    expect(f.client.sent).toContainEqual({
      type: 'notice',
      message: '课堂状态同步已恢复，麦克风持续收听。',
    }),
  );
  f.say('网络抖动后继续讲解');
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((e) => e.payload.text === '网络抖动后继续讲解')).toBe(
      true,
    ),
  );
  expect(f.client.sent.some((p) => p.type === 'error')).toBe(false);
  expect(f.client.readyState).toBe(1);
  await f.close();
});

it.each([408, 409, 429, 503])(
  'closes a revoked room or repeatedly failing heartbeat (%s)',
  async (status) => {
    const syncErrors: Error[] = [];
    const f = await gateway(2, { heartbeatMs: 20, syncErrors });
    const count = status === 409 ? 1 : 3;
    for (let i = 0; i < count; i++)
      syncErrors.push(Object.assign(new Error('rejected'), { status, action: 'room-sync' }));
    await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'closed')).toBe(true));
    expect(syncErrors).toHaveLength(0);
    expect(f.client.sent).toContainEqual({ type: 'error', message: '课堂连接已失效。' });
    expect(f.client.sent.filter((p) => p.type === 'notice')).toHaveLength(count - 1);
    expect(f.budget.used).toBe(0);
  },
);

it('reports a failed utterance and continues recognizing the next one', async () => {
  const f = await gateway();
  const nativeId = randomUUID();
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.failed',
    item_id: nativeId,
  });
  expect(f.client.sent).toContainEqual({
    type: 'notice',
    message: '这句话未能完成识别，请再说一遍；麦克风仍在收听，未识别内容尚未保存。',
  });
  expect(f.client.readyState).toBe(1);
  f.say('重新说的完整问题');
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((e) => e.payload.text === '重新说的完整问题')).toBe(
      true,
    ),
  );
  await f.close();
  expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(false);
});

it('drains a late teacher transcription before acknowledging classroom closure', async () => {
  const f = await gateway(2, { transcriptionDrainMs: 500 });
  const nativeId = randomUUID();
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.client.receive({ type: 'hangup' });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '关闭前最后一句',
  });
  await vi.waitFor(() => expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(true));
  expect(
    (await f.runtime()).events.filter((e) => e.payload.text === '关闭前最后一句'),
  ).toHaveLength(1);
  expect(f.budget.used).toBe(0);
});

it.each(['transcription', 'storage'])(
  'does not acknowledge complete saving after %s failure',
  async (failure) => {
    const f = await gateway(2, { failRecord: failure === 'storage' });
    if (failure === 'storage') f.say();
    else {
      f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: randomUUID() });
      f.client.receive({ type: 'hangup' });
    }
    await vi.waitFor(() =>
      expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(false),
    );
    expect(f.budget.used).toBe(0);
  },
);

async function streamingFixture(count = 2, segmentedInput = false) {
  const f = await fixture(count, 'proactive');
  await f.api('room-claim', {
    origin,
    capabilities: { recoverablePlayback: true, segmentedInput },
  });
  for (let i = 0; i < count; i++)
    await f.api('room-status', { studentId: `s${i}`, phase: 'listening' });
  const inputId = randomUUID();
  await f.api('room-input', { inputId });
  const draft = (revision: number, text: string, stopped = false) =>
    f.api('room-draft', {
      inputId,
      revision,
      confirmed: text,
      tentative: '',
      stopped,
      final: stopped,
    });
  const observe = (revision: number, studentId = 's0') =>
    f.api('room-observe', { inputId, revision, studentId });
  const thought = async (id = 's0') =>
    (await f.store.read(owner)).classrooms![f.session.id].voiceRoom!.thoughts?.[id];
  const modelResult = (decision = 'keep') =>
    JSON.stringify({
      decision,
      kind: 'question',
      reason: '是否需要分母非零条件',
      evidenceIds: [inputId],
    });
  vi.mocked(trainingModel).mockResolvedValue(async () => modelResult());
  return { ...f, inputId, draft, observe, thought, modelResult };
}

it('forms a private hypothesis before final ASR and resolves it when the teacher supplies the condition', async () => {
  const f = await streamingFixture();
  await f.draft(1, '两边除以x');
  const result = await f.observe(1);
  expect(result.accepted).toBe(true);
  expect(result.questionHands.students).toEqual(['s0']);
  expect(JSON.stringify(result)).not.toContain('分母非零');
  expect((await f.thought())?.status).toBe('tentative');
  expect((await f.runtime()).events.some((e) => e.type === 'teacher_text')).toBe(false);
  expect(
    (await f.api('room-plan', { inputId: f.inputId, responseId: randomUUID(), streaming: true }))
      .output,
  ).toBeNull();
  await f.draft(2, '两边除以x，这里已经假设x不为零');
  expect((await f.api('room-sync')).questionHands.students).toEqual(['s0']);
  vi.mocked(trainingModel).mockResolvedValue(async () => f.modelResult('resolve'));
  await f.observe(2);
  expect((await f.thought())?.status).toBe('resolved');
  expect((await f.api('room-sync')).hands).toEqual([]);
  expect((await f.api('room-sync')).questionHands.students).toEqual([]);
});

it('does not resurrect a resolved question when an older model result arrives late', async () => {
  const f = await streamingFixture();
  await f.draft(1, '除以x');
  let release!: (value: string) => void;
  vi.mocked(trainingModel).mockResolvedValue(
    async () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );
  const old = f.observe(1);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.draft(2, 'x不等于零');
  vi.mocked(trainingModel).mockResolvedValue(async () => f.modelResult('resolve'));
  await f.observe(2);
  release(f.modelResult());
  expect((await old).accepted).toBe(false);
  expect((await f.thought())?.revision).toBe(2);
  expect((await f.thought())?.status).toBe('resolved');
});

it('grants one revalidated question at a pause and revokes it when the transcript changes', async () => {
  const f = await streamingFixture(5);
  await f.draft(1, '除以x', true);
  await Promise.all(Array.from({ length: 5 }, (_, i) => f.observe(1, `s${i}`)));
  const grants = await Promise.all(
    [1, 2].map(() =>
      f.api('room-plan', { inputId: f.inputId, responseId: randomUUID(), streaming: true }),
    ),
  );
  expect(grants.filter((g) => g.output)).toHaveLength(1);
  const output = grants.find((g) => g.output)!.output;
  await f.api('room-check-output', { responseId: output.id, epoch: output.epoch });
  await f.draft(2, '不能直接除以x', true);
  await expect(
    f.api('room-check-output', { responseId: output.id, epoch: output.epoch }),
  ).rejects.toMatchObject({ code: 'FLOOR_REVOKED' });
  expect((await f.api('room-sync')).hands).toEqual([]);
});

it('keeps an unresolved doubt across teacher utterances and requires fresh evidence before speaking', async () => {
  const f = await streamingFixture(1);
  await f.draft(1, '除以x');
  await f.observe(1);
  const id = (await f.thought())?.id;
  const next = randomUUID();
  await f.api('room-input', { inputId: next });
  expect((await f.thought())?.id).toBe(id);
  expect((await f.api('room-sync')).questionHands.students).toEqual(['s0']);
  await f.api('room-draft', {
    inputId: next,
    revision: 1,
    confirmed: '继续进行推导',
    tentative: '',
    stopped: true,
    final: true,
  });
  expect(
    (await f.api('room-plan', { inputId: next, responseId: randomUUID(), streaming: true })).output,
  ).toBeNull();
  vi.mocked(trainingModel).mockResolvedValue(async () => f.modelResult('quiet'));
  await f.api('room-observe', { inputId: next, revision: 1, studentId: 's0' });
  expect((await f.api('room-sync')).questionHands.students).toEqual(['s0']);
});

it('lets a called-on student voice their question, keeps it visible, and avoids an automatic repeat', async () => {
  const f = await streamingFixture(1);
  await f.draft(1, '两边除以 x', true);
  await f.observe(1);
  const plan = () =>
    f.api('room-plan', { inputId: f.inputId, responseId: randomUUID(), streaming: true });
  await f.api('room-record', {
    event: { kind: 'teacher', eventId: f.inputId, text: '等式两边除以 x' },
  });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const { output, instructions } = await f.api('room-plan', {
    inputId: f.inputId,
    responseId: randomUUID(),
  });
  expect(instructions).toContain('是否需要分母非零条件');
  await f.api('room-record', {
    event: {
      kind: 'student',
      studentId: 's0',
      eventId: output.id,
      text: 'x 能是零吗？',
      playedMs: 1200,
    },
  });
  await f.draft(2, '两边除以 x，再继续化简', true);
  await f.observe(2);
  const asked = await f.thought();
  expect(asked?.asked).toBe(true);
  expect((await f.api('room-sync')).questionHands.students).toEqual(['s0']);
  // Remove the normal cooldown so this checks the already-spoken question itself.
  await f.store.update(owner, (state) => {
    const room = state.classrooms![f.session.id].voiceRoom!;
    room.lastSpokenAt = 0;
    room.students.s0.lastSpokenAt = 0;
  });
  expect((await plan()).output).toBeNull();
});

it('reports observation failures explicitly instead of treating them as normal quiet behavior', async () => {
  const f = await streamingFixture();
  await f.draft(1, '除以x', true);
  vi.mocked(trainingModel).mockResolvedValue(async () => {
    throw new Error('provider unavailable');
  });
  expect((await f.observe(1)).failed).toBe(true);
  expect(
    (await f.api('room-plan', { inputId: f.inputId, responseId: randomUUID(), streaming: true }))
      .output,
  ).toBeNull();
});

it('feeds partial ASR into all students while the teacher is still speaking', async () => {
  const f = await gateway(2, { participation: 'proactive' });
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: data.confirmed.includes('假设') ? 'resolve' : 'keep',
      kind: 'question',
      reason: '确认非零条件',
      evidenceIds: [data.inputId],
    });
  });
  const nativeId = randomUUID();
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '两边除以x',
    stash: '',
  });
  await vi.waitFor(async () =>
    expect(
      Object.keys((await f.store.read(owner)).classrooms![f.session.id].voiceRoom!.thoughts ?? {}),
    ).toHaveLength(2),
  );
  expect(f.generated('s0') + f.generated('s1')).toBe(0);
  await vi.waitFor(() =>
    expect(f.client.sent.filter((p) => p.type === 'question-hands').at(-1)?.students).toEqual([
      's0',
      's1',
    ]),
  );
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '两边除以x，这里假设x不为零',
    stash: '',
  });
  await vi.waitFor(async () =>
    expect(
      Object.values(
        (await f.store.read(owner)).classrooms![f.session.id].voiceRoom!.thoughts ?? {},
      ).every((t) => t.status === 'resolved'),
    ).toBe(true),
  );
  await vi.waitFor(() =>
    expect(f.client.sent.filter((p) => p.type === 'question-hands').at(-1)?.students).toEqual([]),
  );
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '两边除以x，这里假设x不为零',
  });
  await f.close();
});

it('observes continuously arriving ASR without waiting for a quiet gap', async () => {
  const f = await gateway(1, { participation: 'proactive' });
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '尚有疑问',
      evidenceIds: [data.inputId],
    });
  });
  const nativeId = randomUUID();
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  for (let i = 0; i < 6; i++) {
    f.listener.receive({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: nativeId,
      text: `老师连续讲解第${i}段`,
      stash: '',
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  expect(vi.mocked(trainingModel).mock.calls.length).toBeGreaterThan(0);
  expect(f.generated('s0')).toBe(0);
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '老师连续讲解',
  });
  await f.close();
});

it('can request speech at a pause before final ASR and cuts it when corrected final ASR resolves the question', async () => {
  const f = await gateway(1, { participation: 'proactive' });
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: data.confirmed.includes('假设') ? 'resolve' : 'keep',
      kind: 'question',
      reason: '确认非零条件',
      evidenceIds: [data.inputId],
    });
  });
  const nativeId = randomUUID();
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '除以x',
    stash: '',
  });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1), { timeout: 4000 });
  expect((await f.runtime()).events.some((e) => e.type === 'teacher_text')).toBe(false);
  f.worker('s0').answer('x能为零吗？', 1000);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '这里假设x不等于零',
  });
  await vi.waitFor(() =>
    expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(true),
  );
  await vi.waitFor(async () =>
    expect(
      (await f.store.read(owner)).classrooms![f.session.id].voiceRoom!.thoughts?.s0.status,
    ).toBe('resolved'),
  );
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 100,
    interrupted: true,
  });
  await f.close();
});

it('archives final teacher text before an early fully played student reply', async () => {
  const f = await gateway(1, { participation: 'proactive' });
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '确认非零条件',
      evidenceIds: [data.inputId],
    });
  });
  const nativeId = randomUUID();
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '除以x',
    stash: '',
  });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1), { timeout: 4000 });
  f.worker('s0').answer('请解释非零条件', 100);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 100,
    interrupted: false,
  });
  expect((await f.runtime()).events.some((e) => e.type === 'student_speech')).toBe(false);
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '除以x',
  });
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((e) => e.type === 'student_speech')).toBe(true),
  );
  const events = (await f.runtime()).events;
  expect(events.find((e) => e.type === 'teacher_text')!.seq).toBeLessThan(
    events.find((e) => e.type === 'student_speech')!.seq,
  );
  await f.close();
});

async function heldRoom() {
  const f = await fixture();
  await f.api('room-claim', {
    origin,
    capabilities: { recoverablePlayback: true, segmentedInput: false },
  });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input();
  const { output } = await f.api('room-plan', { inputId, responseId: randomUUID() });
  const next = randomUUID(),
    decisionId = randomUUID();
  await f.api('room-speech', {
    inputId: next,
    decisionId,
    responseId: output.id,
    epoch: output.epoch,
  });
  const judge = (revision: number, final = true) =>
    f.api('room-judge', { decisionId, revision, text: '嗯，对，继续', final });
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'acknowledgement' }),
  );
  return { ...f, output, next, decisionId, judge };
}
it('preserves the same floor across an acknowledged backchannel, including its archived transcript', async () => {
  const f = await heldRoom();
  await expect(
    f.api('room-check-output', { responseId: f.output.id, epoch: f.output.epoch }),
  ).rejects.toMatchObject({ code: 'FLOOR_REVOKED' });
  expect((await f.judge(1)).status).toBe('acknowledgement');
  await f.api('room-record', { event: { kind: 'teacher', eventId: f.next, text: '嗯，对，继续' } });
  expect(
    (await f.api('room-check-output', { responseId: f.output.id, epoch: f.output.epoch })).active,
  ).toBe(true);
});
it('does not resume on a partial acknowledgement and cancels on a subsequent correction', async () => {
  const f = await heldRoom();
  expect((await f.judge(1, false)).status).toBe('pending');
  vi.mocked(trainingModel).mockResolvedValue(async () => JSON.stringify({ kind: 'interrupt' }));
  expect((await f.judge(2)).status).toBe('interrupt');
  expect((await f.api('room-sync')).outputId).toBeNull();
});
it('rejects a delayed resume after a newer interruption decision', async () => {
  const f = await heldRoom();
  let release!: (value: string) => void;
  vi.mocked(trainingModel).mockResolvedValue(
    async () =>
      new Promise<string>((r) => {
        release = r;
      }),
  );
  const old = f.judge(1);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  vi.mocked(trainingModel).mockResolvedValue(async () => JSON.stringify({ kind: 'interrupt' }));
  await f.judge(2);
  release(JSON.stringify({ kind: 'acknowledgement' }));
  expect((await old).accepted).toBe(false);
  expect((await f.api('room-sync')).outputId).toBeNull();
});
it('never revives the old output after an explicit teacher yield', async () => {
  const f = await heldRoom();
  await f.api('room-yield');
  expect((await f.judge(1)).accepted).toBe(false);
  expect((await f.api('room-sync')).outputId).toBeNull();
});
it('holds and resumes one student without reconnecting that student or stopping microphone forwarding', async () => {
  const f = await gateway(2, { recoverablePlayback: true });
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'acknowledgement' }),
  );
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const old = f.worker('s0');
  old.answer('继续解释这一步', 1000);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  const before = f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append').length;
  f.say('嗯，对，继续');
  await vi.waitFor(() =>
    expect(f.client.sent.some((p) => p.type === 'resume' && p.id === response.id)).toBe(true),
  );
  expect(f.client.sent.some((p) => p.type === 'hold' && p.id === response.id)).toBe(true);
  expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(false);
  expect(f.worker('s0')).toBe(old);
  expect(f.providers).toHaveLength(3);
  expect(
    f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append').length,
  ).toBeGreaterThan(before);
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 1000,
    interrupted: false,
  });
  await f.close();
});

it('requires both a verified segment capability and an explicit semantic opportunity for sentence entry', async () => {
  const f = await streamingFixture(1, true);
  await f.draft(1, '这个条件暂时还没有说明');
  await f.observe(1);
  expect(
    (await f.api('room-plan', { inputId: f.inputId, responseId: randomUUID(), streaming: true }))
      .output,
  ).toBeNull();
  await f.draft(2, '老师已经完成一个短语并邀请同学说说');
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '确认遗漏条件',
      evidenceIds: [f.inputId],
      opportunity: 'brief_question',
    }),
  );
  await f.observe(2);
  const { output } = await f.api('room-plan', {
    inputId: f.inputId,
    responseId: randomUUID(),
    streaming: true,
  });
  expect(output.overlap).toBe(true);
  expect(
    (await f.api('room-check-output', { responseId: output.id, epoch: output.epoch })).active,
  ).toBe(true);
});
it('commits a segment before requesting early speech while the teacher input remains open', async () => {
  const f = await gateway(1, {
    participation: 'proactive',
    segmentedInput: true,
    recoverablePlayback: true,
  });
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: data.confirmed.includes('限定') ? 'resolve' : 'keep',
      kind: 'question',
      reason: '确认条件',
      evidenceIds: [data.inputId],
      opportunity: 'brief_question',
    });
  });
  const nativeId = randomUUID();
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '老师完成一个短语，现在谁想说说',
    stash: '',
  });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1), { timeout: 4000 });
  const sent = f.worker('s0').sent;
  expect(sent.findIndex((p) => p.type === 'input_audio_buffer.commit')).toBeLessThan(
    sent.findIndex((p) => p.type === 'response.create'),
  );
  expect((await f.runtime()).events.some((e) => e.type === 'teacher_text')).toBe(false);
  f.worker('s0').answer('这里需要什么条件？', 1000);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '这里已经限定了非零条件',
    stash: '',
  });
  await vi.waitFor(
    () => expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(true),
    { timeout: 4000 },
  );
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 0,
    interrupted: true,
  });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '这里已经限定了非零条件',
  });
  await f.close();
});

it('does not treat transport-only or legacy probe reports as permission for sentence entry', () => {
  const report = {
    schemaVersion: 2,
    strictCodewordPrefix: true,
    model: 'qwen3.5-omni-flash-realtime',
    configured: true,
    overlapObserved: true,
    commitDuringGeneration: true,
    firstCodewordMatched: true,
    secondCodewordMatched: true,
    errors: [],
  };
  expect(verifiedSegmentProbe(report)).toBe(true);
  for (const field of [
    'strictCodewordPrefix',
    'configured',
    'overlapObserved',
    'commitDuringGeneration',
    'firstCodewordMatched',
    'secondCodewordMatched',
  ])
    expect(verifiedSegmentProbe({ ...report, [field]: false })).toBe(false);
  expect(verifiedSegmentProbe({ ...report, schemaVersion: 1 })).toBe(false);
  expect(verifiedSegmentProbe({ ...report, errors: ['transport_error'] })).toBe(false);
});

it('a timed-out intervention cancels the old answer without blocking the teachers new question', async () => {
  const f = await gateway(1, { recoverablePlayback: true, interventionTimeoutMs: 60 });
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  f.worker('s0').answer('旧的回答', 1000);
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  const next = randomUUID();
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: next });
  await vi.waitFor(() =>
    expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(true),
  );
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 100,
    interrupted: true,
  });
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: next });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: next,
    transcript: '请解释下一个问题',
  });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  expect(f.providers.filter((p) => p.studentId === 's0')).toHaveLength(2);
  await f.close();
});
it('defaults newly requested classroom tickets to proactive participation', async () => {
  const f = await fixture(1);
  const { ticket } = await f.voices.classroomTicket(
    f.session.id,
    { clientRequestId: randomUUID() },
    origin,
  );
  const room = await f.bridge({ action: 'room-claim', ticket, origin });
  expect(room.participation).toBe('proactive');
});

it('keeps a running classroom connected beyond the former 30-minute cutoff', async () => {
  vi.useFakeTimers();
  try {
    const f = await gateway(1);
    await vi.advanceTimersByTimeAsync(1800001);
    expect(f.client.readyState).toBe(1);
    expect(f.client.sent.some((packet) => packet.type === 'error')).toBe(false);
    await f.close();
  } finally {
    vi.useRealTimers();
  }
});

it('asks an evidence-based question after final ASR without any roll call', async () => {
  vi.mocked(trainingModel).mockResolvedValue(async (system, prompt) => {
    if (system.includes('ready')) return '{"ready":true}';
    const data = JSON.parse(prompt);
    return JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: 'x为零时可以直接除吗？',
      evidenceIds: [data.inputId],
    });
  });
  const f = await gateway(2, { participation: 'proactive' });
  f.say('不讨论x是否为零，直接在等式两边同时除以x。');
  await vi.waitFor(() => expect(f.generated('s0') + f.generated('s1')).toBe(1), { timeout: 4000 });
  expect(f.client.sent.some((packet) => packet.type === 'selected')).toBe(false);
  const id = f.generated('s0') ? 's0' : 's1';
  f.worker(id).answer('老师，如果x是零，还能这样除吗？');
  await vi.waitFor(() =>
    expect(
      f.client.sent.some((packet) => packet.type === 'response' && packet.studentId === id),
    ).toBe(true),
  );
  const response = f.client.sent.find(
    (packet) => packet.type === 'response' && packet.studentId === id,
  )!;
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: id,
    epoch: response.epoch,
    playedMs: 100,
    interrupted: false,
  });
  await f.close();
});

it('reports failed understanding even when newer ASR has superseded that observation', async () => {
  let release!: () => void;
  let observed = false;
  vi.mocked(trainingModel).mockResolvedValue(async (system, prompt) => {
    if (system.includes('ready')) return '{"ready":true}';
    const data = JSON.parse(prompt);
    if (data.confirmed === '先除以x') {
      observed = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error('model unavailable');
    }
    return JSON.stringify({
      decision: 'quiet',
      kind: 'question',
      reason: '没有新疑问',
      evidenceIds: [],
    });
  });
  const f = await gateway(1, { participation: 'proactive' });
  const nativeId = randomUUID();
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '先除以x',
  });
  await vi.waitFor(() => expect(observed).toBe(true));
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '先除以x，再进行下一步',
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await vi.waitFor(() =>
    expect(f.client.sent.some((packet) => packet.message?.includes('主动提问判断失败'))).toBe(true),
  );
  expect(f.client.sent).toContainEqual({ type: 'understanding', state: 'unavailable' });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '先除以x，再进行下一步',
  });
  await f.close();
});

it('delivers supplementary text within the existing room and generates without an audio commit', async () => {
  const f = await gateway(1);
  const id = randomUUID();
  const message = { type: 'teacher-text', id, text: '补充条件：x不能等于零。', intent: 'explain' };
  f.client.receive(message);
  await vi.waitFor(() => expect(f.client.sent).toContainEqual({ type: 'teacher-text-saved', id }));
  await f.select('s0');
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const configuration = f
    .worker('s0')
    .sent.filter((packet) => packet.type === 'session.update')
    .at(-1);
  expect(configuration?.session.instructions).toContain(message.text);
  const sent = f.worker('s0').sent;
  const textIndex = sent.findIndex((p) => p.type === 'conversation.item.create');
  expect(sent[textIndex].item.content).toEqual([{ type: 'input_text', text: message.text }]);
  expect(sent.findIndex((p) => p.type === 'response.create')).toBeGreaterThan(textIndex);
  f.client.receive(message);
  await vi.waitFor(() =>
    expect(f.client.sent.filter((packet) => packet.type === 'teacher-text-saved')).toHaveLength(2),
  );
  expect(
    (await f.runtime()).events.filter((event) => event.payload.text === message.text),
  ).toHaveLength(1);
  expect(
    (await f.runtime()).events.find((event) => event.payload.text === message.text)?.payload.input,
  ).toBe('text');
  expect(f.worker('s0').sent.some((packet) => packet.type === 'input_audio_buffer.commit')).toBe(
    false,
  );
  expect(f.client.readyState).toBe(1);
  await f.close();
});

it('waits for the matching native text item acknowledgement before generating', async () => {
  const f = await gateway(1);
  const worker = f.worker('s0');
  worker.deferTextItems = true;
  const id = randomUUID();
  f.client.receive({
    type: 'teacher-text',
    id,
    text: '请只说长方形的对角线等长。',
    intent: 'question',
  });
  await vi.waitFor(() => expect(f.client.sent).toContainEqual({ type: 'teacher-text-saved', id }));
  await f.select('s0');
  await vi.waitFor(() =>
    expect(worker.sent.some((p) => p.type === 'conversation.item.create')).toBe(true),
  );
  const item = worker.sent.find((p) => p.type === 'conversation.item.create')!.item;
  expect(f.generated('s0')).toBe(0);
  worker.receive({
    type: 'conversation.item.created',
    item: { ...item, id: 'stale_item', content: [{ type: 'input_text', text: '这是上一条输入' }] },
  });
  expect(f.generated('s0')).toBe(0);
  worker.receive({
    type: 'conversation.item.created',
    item: { ...item, id: 'provider_assigned_item' },
  });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  await f.close();
});

it('finishes a pending supplementary text write before acknowledging hangup', async () => {
  const f = await gateway(1, { bridgeDelayMs: 15 });
  f.client.receive({
    type: 'teacher-text',
    id: randomUUID(),
    text: '结束前补充的条件',
    intent: 'explain',
  });
  await f.close();
  expect(
    (await f.runtime()).events.some((event) => event.payload.text === '结束前补充的条件'),
  ).toBe(true);
  expect(f.client.sent.find((packet) => packet.type === 'closed')?.saved).toBe(true);
});

it('clears a pending intervention when a late complete-playback receipt finishes the old response', async () => {
  const f = await heldRoom();
  await f.api('room-record', {
    event: {
      kind: 'student',
      eventId: f.output.id,
      studentId: 's0',
      text: '完整回答已播完',
      playedMs: 100,
    },
  });
  const room = (await f.store.read(owner)).classrooms![f.session.id].voiceRoom!;
  expect(room.intervention).toBeUndefined();
  expect(room.output).toBeUndefined();
});

it('streams the first normalized sentence before generation ends and archives completed sentences once', async () => {
  let release!: () => void;
  const streamResponse = async function* () {
    yield {
      type: 'sentence',
      index: 0,
      displayText: 'a²。',
      spokenText: '字母a的平方。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    yield {
      type: 'sentence',
      index: 1,
      displayText: 'b²。',
      spokenText: '字母b的平方。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    yield { type: 'done' };
  };
  const f = await gateway(2, { streamResponse, sentencePlayback: true });
  await f.select('s0');
  f.say('请解释平方');
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'sentence-end')).toBe(true));
  expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(false);
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.client.receive({ type: 'call-on', studentId: 's0' });
  expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(false);
  const receipt = {
    type: 'sentence-played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    index: 0,
  };
  f.client.receive(receipt);
  f.client.receive(receipt);
  release();
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(true));
  f.client.receive({ ...receipt, index: 1 });
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 200,
    interrupted: false,
  });
  await vi.waitFor(async () =>
    expect(
      (await f.runtime()).events
        .filter((e) => e.type === 'student_speech')
        .map((e) => e.payload.text),
    ).toEqual(['a²。', 'b²。']),
  );
  expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(false);
  await f.close();
  expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(true);
});

it('aborts queued sentence generation on interruption without stopping microphone forwarding', async () => {
  let release!: () => void;
  let signal: AbortSignal | undefined;
  const streamResponse = async function* (_body: Packet, incoming: AbortSignal) {
    signal = incoming;
    yield {
      type: 'sentence',
      index: 0,
      displayText: '第一句。',
      spokenText: '第一句。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    yield {
      type: 'sentence',
      index: 1,
      displayText: '不应播放。',
      spokenText: '不应播放。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    yield { type: 'done' };
  };
  const f = await gateway(2, { streamResponse, sentencePlayback: true });
  await f.select('s0');
  f.say();
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'sentence-end')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  f.client.receive({
    type: 'sentence-played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    index: 0,
  });
  f.client.receive({ type: 'interrupt' });
  expect(signal?.aborted).toBe(true);
  const count = f.client.sent.filter((p) => p.type === 'audio').length;
  const heard = f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append').length;
  f.client.emit('message', Buffer.alloc(640), true);
  expect(f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append')).toHaveLength(
    heard + 1,
  );
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(f.client.sent.filter((p) => p.type === 'audio')).toHaveLength(count);
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 100,
    interrupted: true,
  });
  await f.close();
  expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(true);
  expect(
    (await f.runtime()).events
      .filter((e) => e.type === 'student_speech')
      .map((e) => e.payload.text),
  ).toEqual(['第一句。']);
});

it('resumes prefetched sentence speech after a teacher acknowledgement without reconnecting or muting capture', async () => {
  let release!: () => void;
  let signal: AbortSignal | undefined;
  const streamResponse = async function* (_body: Packet, incoming: AbortSignal) {
    signal = incoming;
    yield {
      type: 'sentence',
      index: 0,
      displayText: '第一句。',
      spokenText: '第一句。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    yield {
      type: 'sentence',
      index: 1,
      displayText: '第二句。',
      spokenText: '第二句。',
      pcm: Buffer.alloc(4800).toString('base64'),
    };
    yield { type: 'done' };
  };
  const f = await gateway(2, { recoverablePlayback: true, streamResponse, sentencePlayback: true });
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'acknowledgement' }),
  );
  await f.select('s0');
  f.say('请解释平方');
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'sentence-end')).toBe(true));
  const response = f.client.sent.find((p) => p.type === 'response')!;
  const worker = f.worker('s0');
  const before = f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append').length;
  const commitsBefore = worker.sent.filter((p) => p.type === 'input_audio_buffer.commit').length;
  f.say('嗯，对，继续');
  await vi.waitFor(() =>
    expect(f.client.sent.some((p) => p.type === 'resume' && p.id === response.id)).toBe(true),
  );
  expect(signal?.aborted).toBe(false);
  expect(f.client.sent.some((p) => p.type === 'cut' && p.id === response.id)).toBe(false);
  expect(f.worker('s0')).toBe(worker);
  expect(worker.sent.filter((p) => p.type === 'input_audio_buffer.commit').length).toBeGreaterThan(
    commitsBefore,
  );
  expect(
    f.listener.sent.filter((p) => p.type === 'input_audio_buffer.append').length,
  ).toBeGreaterThan(before);
  release();
  await vi.waitFor(() => expect(f.client.sent.some((p) => p.type === 'response-end')).toBe(true));
  for (const index of [0, 1])
    f.client.receive({
      type: 'sentence-played',
      id: response.id,
      studentId: 's0',
      epoch: response.epoch,
      index,
    });
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: 's0',
    epoch: response.epoch,
    playedMs: 200,
    interrupted: false,
  });
  await f.close();
  expect(f.client.sent.find((p) => p.type === 'closed')?.saved).toBe(true);
});

it('resumes NDJSON production after a slow reader releases backpressure', async () => {
  const { sentenceNDJSON } = await import('@/lib/teacher-training/sentence-response-service');
  let sent = 0;
  const response = sentenceNDJSON(new Request(origin), {}, async (send) => {
    for (let index = 0; index < 4; index++) {
      await send({ index });
      sent++;
    }
  });
  await vi.waitFor(() => expect(sent).toBe(1));
  const reader = response.body!.getReader();
  const result = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    result.push(JSON.parse(new TextDecoder().decode(value)).index);
  }
  expect(result).toEqual([0, 1, 2, 3]);
});

it('synthesizes an authorized first sentence before model completion, preserving its floor after a sentence receipt', async () => {
  vi.stubEnv('TTS_QWEN_API_KEY', 'test-tts-key');
  const f = await fixture();
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-status', { studentId: 's1', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input('请解释平方');
  const plan = await f.api('room-plan', { inputId, responseId: randomUUID() });
  let release!: () => void;
  let modelDone = false;
  vi.mocked(studentTextStream).mockImplementation(async function* () {
    yield '老师，$a^2$是平方。';
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    yield '第二句。';
    modelDone = true;
  });
  const wav = Buffer.alloc(44 + 4800);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(4800, 40);
  vi.mocked(generateTTS).mockResolvedValue({ audio: new Uint8Array(wav), format: 'wav' });
  const { classroomSentenceResponse } =
    await import('@/lib/teacher-training/sentence-response-service');
  const input = { ticket: f.ticket, responseId: plan.output.id, epoch: plan.output.epoch };
  const response = await classroomSentenceResponse(new Request(origin), f.store, secret, input);
  const reader = response.body!.getReader();
  const first = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  expect(first.type).toBe('sentence');
  expect(first.spokenText).toContain('平方');
  expect(first.spokenText).not.toContain('^');
  expect(modelDone).toBe(false);
  expect(vi.mocked(generateTTS).mock.calls[0][1]).toBe(first.spokenText);
  await f.api('room-record', {
    event: {
      kind: 'student',
      eventId: `${plan.output.id}_s0`,
      responseId: plan.output.id,
      sentenceIndex: 0,
      studentId: 's0',
      text: first.displayText,
      playedMs: first.durationMs,
    },
  });
  release();
  const second = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  expect(second.type).toBe('sentence');
  expect(second.index).toBe(1);
  const end = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  expect(end.type).toBe('done');
  await reader.cancel();
  await f.api('room-close');
});

it('journals validated playback transitions independently and rejects revoked or replaced receipts', async () => {
  const f = await fixture(2, 'reactive');
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input();
  const plan = await f.api('room-plan', { inputId, responseId: randomUUID() });
  const output = plan.output;
  expect(output.studentId).toBe('s0');
  const packet = { responseId: output.id, studentId: 's0', epoch: output.epoch };
  const before = await f.runtime();
  await f.api('room-playback', { ...packet, sequence: 1, phase: 'preparing' });
  await f.api('room-playback', { ...packet, sequence: 2, phase: 'playing' });
  expect(await f.api('room-playback', { ...packet, sequence: 2, phase: 'playing' })).toEqual({
    accepted: false,
  });
  await f.api('room-yield');
  expect(await f.api('room-playback', { ...packet, sequence: 3, phase: 'playing' })).toEqual({
    accepted: false,
  });
  await f.api('room-playback', { ...packet, sequence: 4, phase: 'idle' });
  const review = await readStudentRuntimeReview(
    f.store,
    owner,
    f.session.id,
    new URLSearchParams(),
  );
  expect(review.entries.filter((e) => e.kind === 'delivery').map((e) => e.state.delivery)).toEqual([
    'preparing',
    'playing',
    'idle',
  ]);
  expect((await f.runtime()).session.seq).toBe(before.session.seq);
  await f.getTicket();
  await expect(
    f.api('room-playback', { ...packet, sequence: 5, phase: 'idle' }),
  ).rejects.toMatchObject({ code: 'VOICE_CALL_ENDED' });
  expect(
    (await readStudentRuntimeReview(f.store, owner, f.session.id, new URLSearchParams())).entries
      .length,
  ).toBeGreaterThan(review.entries.length);
});

it('maps the saved teacher event id to the active draft inputId and avoids duplicating it in publicEvidence', async () => {
  const f = await streamingFixture(1);
  const saved = await f.api('room-record', {
    event: { kind: 'teacher', eventId: f.inputId, text: '两边同时除以 x，不需要讨论条件。' },
  });
  await f.draft(1, '两边同时除以 x，不需要讨论条件。', true);
  let seenPublicIds: string[] = [];
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    const payload = JSON.parse(prompt) as { publicEvidence: { id: string }[] };
    seenPublicIds = payload.publicEvidence.map((entry) => entry.id);
    return JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '如果 x 等于零，还能同时除以 x 吗？',
      evidenceIds: [saved.id],
    });
  });
  const result = await f.observe(1);
  expect(seenPublicIds).not.toContain(saved.id);
  expect(result.accepted).toBe(true);
  expect(result.failed).toBeUndefined();
  const current = await f.thought();
  expect(current?.status).toBe('waiting');
  expect(current?.evidenceIds).toEqual([f.inputId]);
});

it('accepts sparse quiet/resolve payloads and extra keys while still rejecting invalid keep outputs', async () => {
  const f = await streamingFixture(2);
  await f.draft(1, '请用两句话说明长方形的对角线性质。', true);
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({
      decision: 'quiet',
      kind: null,
      opportunity: null,
      reason: '',
      evidenceIds: [''],
      note: '模型附带说明',
    }),
  );
  const quiet = await f.observe(1, 's0');
  expect(quiet.accepted).toBe(true);
  expect(quiet.failed).toBeUndefined();

  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '需要确认条件',
      evidenceIds: ['nonexistent-event-id'],
    }),
  );
  const badEvidence = await f.observe(1, 's1');
  expect(badEvidence.failed).toBe(true);
  expect(badEvidence.failureReason).toBe('invalid_intent_evidence');
});

it('retries once when observation output fails format validation and succeeds on the retry', async () => {
  const f = await streamingFixture(1);
  await f.draft(1, '等式两边同时除以 x', true);
  let calls = 0;
  vi.mocked(trainingModel).mockResolvedValue(async () => {
    calls++;
    if (calls === 1) return 'not valid json';
    return f.modelResult('keep');
  });
  const result = await f.observe(1);
  expect(calls).toBe(2);
  expect(result.accepted).toBe(true);
  expect(result.failed).toBeUndefined();
  expect((await f.thought())?.status).toBe('waiting');
});

it('keeps class understanding ready when one student observation fails but siblings succeed', async () => {
  vi.mocked(trainingModel).mockResolvedValue(async (system, prompt) => {
    if (system.includes('ready')) return '{"ready":true}';
    const data = JSON.parse(prompt) as { self: string; inputId: string };
    if (data.self.includes('"id":"s0"')) throw new Error('single student hiccup');
    return JSON.stringify({
      decision: 'quiet',
      kind: 'question',
      reason: '暂无疑问',
      evidenceIds: [],
    });
  });
  const f = await gateway(3, { participation: 'proactive' });
  const before = f.client.sent.length;
  const id = randomUUID();
  f.client.receive({ type: 'teacher-text', id, text: '先观察长方形的对角线。', intent: 'explain' });
  await vi.waitFor(() =>
    expect(
      f.client.sent
        .slice(before)
        .filter((packet) => packet.type === 'understanding' && packet.state === 'ready').length,
    ).toBeGreaterThanOrEqual(2),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const afterText = f.client.sent.slice(before);
  expect(afterText.some((packet) => packet.message?.includes('主动提问判断失败'))).toBe(false);
  expect(
    afterText.some((packet) => packet.type === 'understanding' && packet.state === 'unavailable'),
  ).toBe(false);
  const room = (await f.store.read(owner)).classrooms![f.session.id].voiceRoom;
  expect(room?.observationErrors?.s0).toBe('llm_error');
  await f.close();
});

it('reports unavailable once when every active student fails observation', async () => {
  vi.mocked(trainingModel).mockResolvedValue(async (system) => {
    if (system.includes('ready')) return '{"ready":true}';
    throw new Error('upstream down');
  });
  const f = await gateway(3, { participation: 'proactive' });
  const id = randomUUID();
  f.client.receive({ type: 'teacher-text', id, text: '这里直接两边除以 x。', intent: 'explain' });
  await vi.waitFor(() =>
    expect(f.client.sent.some((packet) => packet.message?.includes('主动提问判断失败'))).toBe(true),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(
    f.client.sent.filter((packet) => packet.message?.includes('主动提问判断失败')),
  ).toHaveLength(1);
  expect(f.client.sent).toContainEqual({ type: 'understanding', state: 'unavailable' });
  await f.close();
});

it('falls back seamlessly from unavailable fine-tuned local Omni stream to untuned native Omni worker', async () => {
  let streamCalls = 0;
  const f = await gateway(2, {
    sentencePlayback: true,
    streamResponse: async function* () {
      streamCalls++;
      yield { type: 'fallback', target: 'omni' };
    },
  });
  await f.select('s0');
  f.say('为什么分母不能为零？');
  await vi.waitFor(() => expect(streamCalls).toBe(1));
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  f.worker('s0').answer('因为除以零没有意义。', 120);
  await vi.waitFor(() =>
    expect(
      f.client.sent.some(
        (packet) =>
          packet.type === 'student-caption' &&
          packet.studentId === 's0' &&
          packet.text === '因为除以零没有意义。',
      ),
    ).toBe(true),
  );
  const response = f.client.sent.find(
    (packet) => packet.type === 'response' && packet.studentId === 's0',
  )!;
  f.client.receive({
    type: 'played',
    id: response.id,
    studentId: response.studentId,
    epoch: response.epoch,
    playedMs: 120,
    interrupted: false,
  });
  await vi.waitFor(async () =>
    expect(
      (await f.runtime()).events.some(
        (event) => event.type === 'student_speech' && event.payload.text === '因为除以零没有意义。',
      ),
    ).toBe(true),
  );
  expect(studentTextStream).not.toHaveBeenCalled();
  expect(generateTTS).not.toHaveBeenCalled();
  expect(f.client.sent.some((packet) => packet.type === 'sentence-end')).toBe(false);
  await f.close();
});

it('emits an omni fallback packet instead of traditional LLM+TTS when local fine-tuned Omni is unreachable', async () => {
  const f = await fixture(1, 'reactive');
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input('解释均值不等式。');
  const plan = await f.api('room-plan', { inputId, responseId: randomUUID() });
  vi.stubEnv('TEACHER_LOCAL_OMNI_URL', 'http://127.0.0.1:6006/v1/student-speech');
  vi.stubEnv('TEACHER_LOCAL_OMNI_FALLBACK', 'true');
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('404 Not Found', { status: 404 }));
  try {
    const { classroomSentenceResponse } =
      await import('@/lib/teacher-training/sentence-response-service');
    const response = await classroomSentenceResponse(new Request(origin), f.store, secret, {
      ticket: f.ticket,
      responseId: plan.output.id,
      epoch: plan.output.epoch,
    });
    const text = await response.text();
    const packets = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(packets).toEqual([{ type: 'fallback', target: 'omni' }]);
    expect(studentTextStream).not.toHaveBeenCalled();
    expect(generateTTS).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
  await f.api('room-close');
});

it('deduplicates repeated roll calls while room-select is in flight and preserves generation', async () => {
  const f = await gateway(3, { participation: 'proactive', bridgeDelayMs: 60 });
  f.say('不等式呢？');
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((event) => event.type === 'teacher_text')).toBe(true),
  );
  for (let i = 0; i < 5; i++) {
    f.client.receive({ type: 'call-on', studentId: 's0' });
  }
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  const events = (await f.runtime()).events.filter((event) => event.type === 'call_on');
  expect(events).toHaveLength(1);
  expect(events[0].payload.studentId).toBe('s0');
  expect(f.client.sent.some((packet) => packet.message?.includes('无需重复点名'))).toBe(true);
  await f.close();
});

it('coalesces rapid student switches while room-select is in flight to only the latest target', async () => {
  const f = await gateway(3, { participation: 'proactive', bridgeDelayMs: 60 });
  f.say('这题怎么证明？');
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((event) => event.type === 'teacher_text')).toBe(true),
  );
  f.client.receive({ type: 'call-on', studentId: 's0' });
  f.client.receive({ type: 'call-on', studentId: 's1' });
  f.client.receive({ type: 'call-on', studentId: 's2' });
  await vi.waitFor(() => expect(f.generated('s2')).toBe(1));
  const calledIds = (await f.runtime()).events
    .filter((event) => event.type === 'call_on')
    .map((event) => event.payload.studentId);
  expect(calledIds).toEqual(['s0', 's2']);
  expect(f.generated('s1')).toBe(0);
  await f.close();
});

it('waits for a reconnecting student worker on proactive roll call instead of silently dropping it', async () => {
  const f = await gateway(2, { participation: 'proactive' });
  f.say('请说明等号成立条件。');
  await vi.waitFor(async () =>
    expect((await f.runtime()).events.some((event) => event.type === 'teacher_text')).toBe(true),
  );
  f.worker('s0').emit('error', new Error('transient disconnect'));
  await vi.waitFor(() =>
    expect(f.client.sent.some((packet) => packet.message?.includes('连接中断'))).toBe(true),
  );
  f.client.receive({ type: 'call-on', studentId: 's0' });
  await vi.waitFor(() => expect(f.generated('s0')).toBe(1));
  await f.close();
});

it('handles room-sync and room-check-output via readSession without acquiring owner write locks', async () => {
  const f = await fixture(2, 'reactive');
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  await f.api('room-select', { studentId: 's0', commandId: randomUUID() });
  const inputId = await f.input('什么是均值不等式？');
  const plan = await f.api('room-plan', { inputId, responseId: randomUUID() });
  const updateSpy = vi.spyOn(f.store, 'update');
  const updateSessionSpy = vi.spyOn(f.store, 'updateSession');
  const readSessionSpy = vi.spyOn(f.store, 'readSession');
  try {
    await f.api('room-sync');
    await f.api('room-check-output', {
      responseId: plan.output.id,
      epoch: plan.output.epoch,
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(updateSessionSpy).not.toHaveBeenCalled();
    expect(readSessionSpy).toHaveBeenCalledTimes(2);
  } finally {
    updateSpy.mockRestore();
    updateSessionSpy.mockRestore();
    readSessionSpy.mockRestore();
  }
  await f.api('room-close');
});

it('strips layout geometry from voice instructions and avoids duplicating publicEvents in room-observe', async () => {
  let observedPayload = '';
  vi.mocked(trainingModel).mockResolvedValue(async (_system, prompt) => {
    observedPayload = prompt;
    return JSON.stringify({
      decision: 'quiet',
      kind: 'question',
      reason: '暂无疑问',
      evidenceIds: [],
    });
  });
  const f = await fixture(2, 'proactive');
  const claim = await f.api('room-claim', { origin });
  const instr = claim.students[0].instructions as string;
  expect(instr).not.toContain('"left":');
  expect(instr).not.toContain('"top":');
  expect(instr).not.toContain('"viewBox":');
  expect(instr).not.toContain('"learning":');
  const inputId = randomUUID();
  await f.api('room-input', { inputId });
  await f.api('room-draft', {
    inputId,
    revision: 1,
    confirmed: '我们先看这步变形。',
    tentative: '',
    stopped: true,
    final: false,
  });
  await f.api('room-observe', { inputId, revision: 1, studentId: 's0' });
  const parsed = JSON.parse(observedPayload) as { self: string; publicEvidence: unknown[] };
  expect(typeof parsed.self).toBe('string');
  expect(parsed.self).not.toContain('"publicEvents"');
  expect(parsed.self).not.toContain('"left":');
  expect(Array.isArray(parsed.publicEvidence)).toBe(true);
  await f.api('room-close');
});

it('skips duplicate room-observe rounds when final ASR matches the already observed streaming draft', async () => {
  let observeCalls = 0;
  vi.mocked(trainingModel).mockResolvedValue(async (system, prompt) => {
    if (system.includes('ready')) return '{"ready":true}';
    observeCalls++;
    const data = JSON.parse(prompt) as { inputId: string };
    return JSON.stringify({
      decision: 'keep',
      kind: 'question',
      reason: '为什么要除以 x？',
      evidenceIds: [data.inputId],
      opportunity: 'wait',
    });
  });
  const f = await gateway(2, { participation: 'proactive' });
  const nativeId = 'item_dedup_observe';
  f.listener.receive({ type: 'input_audio_buffer.speech_started', item_id: nativeId });
  f.client.emit('message', Buffer.alloc(640), true);
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: nativeId,
    text: '两边直接除以x吗？',
    stash: '',
  });
  f.listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: nativeId });
  await vi.waitFor(() => expect(observeCalls).toBe(2));
  f.listener.receive({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: nativeId,
    transcript: '两边直接除以x吗',
  });
  await vi.waitFor(() => expect(f.generated('s0') + f.generated('s1')).toBe(1), { timeout: 3000 });
  expect(observeCalls).toBe(2);
  await f.close();
});

it('completes roll-call in one atomic room-select round-trip when a saved teacher input is ready', async () => {
  const f = await fixture(3, 'proactive');
  await f.api('room-claim', { origin });
  await f.api('room-status', { studentId: 's0', phase: 'listening' });
  const inputId = await f.input('这道题第一步怎么做？');
  const responseId = randomUUID();
  const selected = await f.api('room-select', {
    studentId: 's0',
    commandId: randomUUID(),
    compact: true,
    planInputId: inputId,
    planResponseId: responseId,
  });
  expect(selected.plan?.output?.id).toBe(responseId);
  expect(selected.plan?.output?.studentId).toBe('s0');
  expect(selected.plan?.instructions).toContain('老师点名');
  expect(
    selected.students.every((s: { instructions?: string }) => s.instructions === undefined),
  ).toBe(true);
  expect(
    (await f.api('room-check-output', { responseId, epoch: selected.plan.output.epoch })).active,
  ).toBe(true);
  await f.api('room-close');
});

it('caches immutable frozen material across room-sync calls after room-claim', async () => {
  const f = await fixture(2, 'reactive');
  await f.api('room-claim', { origin });
  const readSessionSpy = vi.spyOn(f.store, 'readSession');
  try {
    await f.api('room-sync');
    await f.api('room-sync');
    expect(readSessionSpy).toHaveBeenCalledTimes(2);
    for (const call of readSessionSpy.mock.calls) {
      expect(call[2]?.includeMaterial).toBe(false);
    }
  } finally {
    readSessionSpy.mockRestore();
  }
  await f.api('room-close');
});
