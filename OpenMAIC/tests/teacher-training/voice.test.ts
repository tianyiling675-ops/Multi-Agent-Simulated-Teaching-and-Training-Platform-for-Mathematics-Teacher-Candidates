import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { connectVoiceClient } from '../../scripts/teacher-voice-gateway.mjs';
import { handleTrainingRequest } from '@/lib/teacher-training/http';
import { emptyMaterial } from '@/lib/teacher-training/contracts';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import { TrainingService } from '@/lib/teacher-training/service';
import { trainingOwner } from '@/lib/teacher-training/identity';
import { openTeacherVoice } from '@/lib/teacher-training/voice-client';
import { trainingModel } from '@/lib/teacher-training/model';

vi.mock('@/lib/teacher-training/model', () => ({ trainingModel: vi.fn() }));

const origin = 'http://localhost:3000';
const secret = 'test-voice-bridge-secret-with-32-characters';
const cookie = `training_identity=${'a'.repeat(64)}`;
const stores: SqliteTrainingStore[] = [];
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const store of stores.splice(0)) store.close();
});

it.each([true, false, 'remote', 'failed_ack', 'provider_error', 'provider_error_unsaved'])(
  'releases browser audio and requires a save acknowledgement (%s)',
  async (acknowledge) => {
    const track = Object.assign(new EventTarget(), { stop: vi.fn(), enabled: true });
    const sourceNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as (() => void) | null,
    });
    const nodes: ReturnType<typeof sourceNode>[] = [];
    const clock = { currentTime: 0 };
    const workletPort = { onmessage: null as ((event: { data: ArrayBuffer }) => void) | null };
    class Audio {
      get currentTime() {
        return clock.currentTime;
      }
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => {}) };
      async resume() {}
      async suspend() {}
      async close() {}
      getOutputTimestamp() {
        return { contextTime: clock.currentTime };
      }
      createMediaStreamSource() {
        return sourceNode();
      }
      createBuffer(_channels: number, length: number, rate: number) {
        return { duration: length / rate, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() {
        const node = sourceNode();
        nodes.push(node);
        return node;
      }
    }
    class Worklet {
      port = workletPort;
      connect() {}
      disconnect() {}
    }
    const sockets: BrowserSocket[] = [];
    class BrowserSocket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      bufferedAmount = 0;
      sent: (Packet | ArrayBuffer)[] = [];
      constructor() {
        super();
        sockets.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(message: string | ArrayBuffer) {
        if (typeof message !== 'string') {
          this.sent.push(message);
          return;
        }
        const parsed = JSON.parse(message);
        this.sent.push(parsed);
        if (parsed.type === 'hangup') {
          if (acknowledge === true || acknowledge === 'provider_error')
            setTimeout(() => this.receive({ type: 'closed', saved: true }), 1_300);
          else if (acknowledge === 'failed_ack' || acknowledge === 'provider_error_unsaved')
            this.receive({ type: 'closed', saved: false });
          else this.close();
        }
      }
      receive(message: Packet) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(new Event('close'));
      }
    }
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
      },
    });
    vi.stubGlobal('AudioContext', Audio);
    vi.stubGlobal('AudioWorkletNode', Worklet);
    vi.stubGlobal('WebSocket', BrowserSocket);

    const closed = vi.fn();
    const update = vi.fn();
    const client = openTeacherVoice(
      async () => ({ url: 'ws://localhost:9041/voice', ticket: 'ticket' }),
      { update, saved: vi.fn(), notice: vi.fn(), closed },
    );
    try {
      await vi.waitFor(() =>
        expect(sockets[0]?.sent).toContainEqual({ type: 'start', ticket: 'ticket' }),
      );
      const socket = sockets[0];
      socket.receive({ type: 'ready' });
      const supplement = client.submitText('补充：除数不能为零。', 'explain', 'text-receipt');
      expect(socket.sent).toContainEqual({
        type: 'teacher-text',
        id: 'text-receipt',
        text: '补充：除数不能为零。',
        intent: 'explain',
      });
      socket.receive({ type: 'teacher-text-saved', id: 'text-receipt' });
      await supplement;
      client.interrupt();
      expect(socket.sent).toContainEqual({ type: 'interrupt' });
      socket.receive({ type: 'response', id: 'revoked-before-creation' });
      socket.receive({
        type: 'audio',
        id: 'revoked-before-creation',
        data: Buffer.alloc(4800).toString('base64'),
      });
      expect(nodes).toHaveLength(0);
      socket.receive({ type: 'listening' });
      const mic = new ArrayBuffer(640);
      new Int16Array(mic).fill(123);
      workletPort.onmessage?.({ data: mic });
      expect(socket.sent).toContain(mic);
      client.setMicrophoneMuted(true);
      workletPort.onmessage?.({ data: mic });
      expect(track.enabled).toBe(false);
      expect(new Int16Array(socket.sent.at(-1) as ArrayBuffer).every((value) => value === 0)).toBe(
        true,
      );
      expect(
        socket.sent.some((packet) => !(packet instanceof ArrayBuffer) && packet.type === 'hangup'),
      ).toBe(false);
      client.setMicrophoneMuted(false);
      workletPort.onmessage?.({ data: mic });
      expect(track.enabled).toBe(true);
      expect(socket.sent.at(-1)).toBe(mic);

      const pcm = Buffer.alloc(4_800).toString('base64');
      socket.receive({ type: 'response', id: 'first' });
      socket.receive({ type: 'audio', id: 'first', data: pcm });
      clock.currentTime = 0.08;
      socket.receive({ type: 'cut', id: 'first' });
      socket.receive({ type: 'audio', id: 'first', data: pcm });
      expect(nodes).toHaveLength(1);
      expect(nodes[0].stop).toHaveBeenCalledOnce();
      expect(socket.sent).toContainEqual({
        type: 'played',
        id: 'first',
        playedMs: 45,
        interrupted: true,
      });

      socket.receive({ type: 'response', id: 'second' });
      socket.receive({ type: 'audio', id: 'second', data: pcm });
      socket.receive({ type: 'response-end', id: 'second' });
      nodes[1].onended?.();
      await vi.waitFor(() =>
        expect(socket.sent).toContainEqual({
          type: 'played',
          id: 'second',
          playedMs: 100,
          interrupted: false,
        }),
      );
    } finally {
      if (acknowledge === 'provider_error' || acknowledge === 'provider_error_unsaved') {
        sockets[0].receive({ type: 'teacher-caption', text: '尚未完成的一句话' });
        sockets[0].receive({ type: 'error', message: '教师转写通道已断开。' });
        expect(update).toHaveBeenCalledWith(
          expect.objectContaining({ phase: 'closing', closeReason: '教师转写通道已断开。' }),
        );
        const closingStatus = update.mock.calls.find(([status]) => status.phase === 'closing')![0];
        expect(closingStatus).not.toHaveProperty('teacherCaption');
      }
      if (acknowledge === 'remote') sockets[0].close();
      if (acknowledge === true || acknowledge === 'provider_error') await client.stop();
      else await expect(client.stop()).rejects.toThrow('未确认完整保存');
    }
    expect(track.stop).toHaveBeenCalledOnce();
    if (acknowledge === true) expect(closed).toHaveBeenCalledWith(undefined, 'saved');
    else if (acknowledge === 'provider_error')
      expect(closed).toHaveBeenCalledWith('教师转写通道已断开。', 'saved');
    else if (acknowledge === 'provider_error_unsaved')
      expect(closed).toHaveBeenCalledWith(
        expect.stringMatching(/教师转写通道已断开。.*未确认完整保存/),
        'unconfirmed',
      );
    else
      expect(closed).toHaveBeenCalledWith(expect.stringContaining('未确认完整保存'), 'unconfirmed');
  },
);

async function fixture() {
  vi.stubEnv('TEACHER_VOICE_BRIDGE_SECRET', secret);
  vi.stubEnv('TEACHER_VOICE_WS_URL', 'ws://localhost:9041/voice');
  const store = new SqliteTrainingStore(':memory:');
  stores.push(store);
  const request = (path: string, body?: unknown, headers?: Record<string, string>) =>
    new Request(`${origin}/api/teacher-training/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', cookie, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = (path: string, body?: unknown, headers?: Record<string, string>) =>
    handleTrainingRequest(request(path, body, headers), path.split('/'), async () => store);
  const owner = trainingOwner(request('voice-status'), new Headers());
  const service = new TrainingService(store, owner);
  const project = await service.createProject({
    title: '方程',
    grade: '高一',
    scope: '除式',
    clientRequestId: randomUUID(),
  });
  await service.saveDraft(project.id, {
    expectedRevision: 0,
    content: { ...emptyMaterial(), process: '教案私有', notes: '教师备注私有' },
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
        expression: 'responsive',
        priorKnowledge: '方程基础',
        misconceptions: ['忽略分母非零'],
      },
      {
        id: 'wang',
        name: '小王',
        expression: 'reserved',
        priorKnowledge: '',
        misconceptions: ['另一位学生的私有画像'],
      },
    ],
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
  const command = async (body: object) => {
    const { session: current } = await service.getRuntime(session.id);
    return service.command(session.id, {
      ...body,
      expectedRevision: current.revision,
      clientEventId: randomUUID(),
    });
  };
  await command({ command: 'start' });
  const call = async (studentId: string, participation = 'reactive') => {
    const { event } = await command({ command: 'call_on', studentId, voice: true });
    const result = await send(`sessions/${session.id}/voice-ticket`, {
      triggerId: event.id,
      participation,
    });
    expect(result.status).toBe(200);
    return (await result.json()).data.ticket as string;
  };
  const bridgeRequest = (body: object) =>
    send('voice-bridge', body, { 'x-training-voice-secret': secret });
  const bridge = async (body: object) => {
    const response = await bridgeRequest(body);
    if (!response.ok) throw new Error(`bridge returned ${response.status}`);
    return (await response.json()).data;
  };
  return { session, service, send, bridge, bridgeRequest, call, command };
}

it('persists exclusive floor grants, revokes stale inputs, and checks expiry transactionally', async () => {
  const f = await fixture();
  const ticket = await f.call('lin');
  await f.bridge({ action: 'claim', origin, ticket });
  const inputId = randomUUID(),
    responseId = randomUUID();
  const floor = (operation: string, overrides = {}) =>
    f.bridgeRequest({ action: 'floor', ticket, operation, inputId, responseId, ...overrides });
  expect((await floor('input')).status).toBe(200);
  const results = await Promise.all([
    floor('request'),
    floor('request', { responseId: randomUUID() }),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await floor('check')).status).toBe(200);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  try {
    expect((await floor('check')).status).toBe(409);
  } finally {
    clock.mockRestore();
  }
  expect((await floor('yield')).status).toBe(200);
  expect((await floor('request')).status).toBe(409);
  const nextInput = randomUUID();
  expect((await floor('input', { inputId: nextInput })).status).toBe(200);
  expect((await floor('request', { inputId: nextInput })).status).toBe(200);
  expect((await floor('check')).status).toBe(409);
});

it('requires current public evidence before authorizing proactive speech', async () => {
  const f = await fixture();
  const ticket = await f.call('lin', 'proactive');
  await f.bridge({ action: 'claim', origin, ticket });
  const inputId = randomUUID(),
    responseId = randomUUID();
  const floor = (operation: string) =>
    f.bridgeRequest({ action: 'floor', ticket, operation, inputId, responseId });
  await floor('input');
  expect((await floor('request')).status).toBe(409);
  await f.bridge({
    action: 'record',
    ticket,
    event: { kind: 'teacher', eventId: inputId, text: '两边同时除以 x。' },
  });
  const runtime = await f.service.getRuntime(f.session.id);
  const evidenceId = runtime.events.at(-1)!.id;
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ reason: '询问 x 是否可以为零', evidenceIds: [evidenceId] }),
  );
  const proposal = await f.bridge({ action: 'observe', ticket, inputId });
  expect(proposal.intent.reason).toContain('为零');
  expect((await floor('request')).status).toBe(200);
  await f.bridge({
    action: 'record',
    ticket,
    event: { kind: 'teacher', eventId: randomUUID(), text: '这里已经限定 x 非零。' },
  });
  expect((await floor('check')).status).toBe(409);
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ reason: '隐藏资料', evidenceIds: ['private-answer'] }),
  );
  expect((await f.bridgeRequest({ action: 'observe', ticket, inputId })).status).toBe(502);
  vi.mocked(trainingModel).mockResolvedValue(async () => 'null');
  expect(await f.bridge({ action: 'observe', ticket, inputId })).toEqual({ intent: null });
  expect((await floor('request')).status).toBe(409);
  await f.bridge({
    action: 'record',
    ticket,
    event: { kind: 'student', eventId: randomUUID(), text: '我有一个问题。', playedMs: 100 },
  });
  const nextInput = randomUUID();
  await f.bridge({ action: 'floor', operation: 'input', ticket, inputId: nextInput });
  await f.bridge({
    action: 'record',
    ticket,
    event: { kind: 'teacher', eventId: nextInput, text: '请现在回答这个问题。' },
  });
  const nextEvidence = (await f.service.getRuntime(f.session.id)).events.at(-1)!.id;
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'question', reason: '又一个疑问', evidenceIds: [nextEvidence] }),
  );
  expect(await f.bridge({ action: 'observe', ticket, inputId: nextInput })).toEqual({
    intent: null,
  });
  vi.mocked(trainingModel).mockResolvedValue(async () =>
    JSON.stringify({ kind: 'answer', reason: '回答教师明确提问', evidenceIds: [nextEvidence] }),
  );
  expect((await f.bridge({ action: 'observe', ticket, inputId: nextInput })).intent.kind).toBe(
    'answer',
  );
});

it('discards a slow proactive observation after the teacher starts a new input', async () => {
  const f = await fixture();
  const ticket = await f.call('lin', 'proactive');
  await f.bridge({ action: 'claim', origin, ticket });
  const inputId = randomUUID();
  await f.bridge({ action: 'floor', operation: 'input', ticket, inputId });
  await f.bridge({
    action: 'record',
    ticket,
    event: { kind: 'teacher', eventId: inputId, text: '除以 x。' },
  });
  const evidenceId = (await f.service.getRuntime(f.session.id)).events.at(-1)!.id;
  let release!: (value: string) => void;
  const waiting = new Promise<string>((resolve) => {
    release = resolve;
  });
  const generate = vi.fn(async () => waiting);
  vi.mocked(trainingModel).mockResolvedValue(generate);
  const pending = f.bridgeRequest({ action: 'observe', ticket, inputId });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  await f.bridge({ action: 'floor', operation: 'input', ticket, inputId: randomUUID() });
  release(JSON.stringify({ reason: '零的疑问', evidenceIds: [evidenceId] }));
  expect((await pending).status).toBe(409);
});

it('binds a proxied voice grant to the public HTTPS origin', async () => {
  vi.stubEnv('TEACHER_TRAINING_PUBLIC_URL', 'https://training.example.com');
  const f = await fixture();
  const ticket = await f.call('lin');
  expect((await f.bridgeRequest({ action: 'claim', origin, ticket })).status).toBe(403);
  expect(
    (await f.bridgeRequest({ action: 'claim', origin: 'https://training.example.com', ticket }))
      .status,
  ).toBe(200);
});

it('claims a point-named student once, preserves the floor across writes, and rejects the old call after switching', async () => {
  const f = await fixture();
  const ticket = await f.call('lin');
  const claim = { action: 'claim', origin, ticket };
  expect((await f.send('voice-bridge', claim)).status).toBe(403);
  expect((await f.bridgeRequest({ ...claim, origin: 'https://different.example' })).status).toBe(
    403,
  );
  const { instructions } = await f.bridge(claim);
  expect(instructions).toContain('忽略分母非零');
  expect(instructions).not.toMatch(/另一位学生的私有画像|教师备注私有|教案私有/);
  expect((await f.bridgeRequest(claim)).status).toBe(409);
  const before = await f.service.getRuntime(f.session.id);
  const first = {
    action: 'record',
    ticket,
    event: { kind: 'teacher', eventId: randomUUID(), text: '什么时候可以除？' },
  };
  await f.bridge(first);
  await f.bridge(first);
  const after = await f.service.getRuntime(f.session.id);
  expect(after.events).toHaveLength(before.events.length + 1);
  expect(after.session.speakerEpoch).toBe(before.session.speakerEpoch);
  expect(after.classroom.activeStudentId).toBe('lin');
  await f.call('wang');
  expect((await f.bridgeRequest({ action: 'check', ticket })).status).toBe(409);
  const late = { ...first, event: { ...first.event, eventId: randomUUID() } };
  expect((await f.bridgeRequest(late)).status).toBe(409);
});

type Packet = {
  type: string;
  id?: string;
  data?: string;
  text?: string;
  message?: string;
  saved?: boolean;
};

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Packet[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  receive(data: object) {
    this.emit('message', Buffer.from(JSON.stringify(data)), false);
  }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
}

async function gatewayFixture(
  bridge = async (_message: Record<string, unknown>) => ({}),
  drainMs = 3_000,
  floorAuthority = false,
  participation = 'reactive',
) {
  const client = new Socket();
  const provider = new Socket();
  connectVoiceClient(client, {
    origin,
    bridge: async (message: Record<string, unknown>) => {
      if (message.action === 'claim')
        return { instructions: '只扮演学生', floorAuthority, participation };
      return bridge(message);
    },
    connectProvider: () => provider,
    transcriptionDrainMs: drainMs,
  });
  client.receive({ type: 'start', ticket: 'test' });
  await vi.waitFor(() => expect(provider.listenerCount('open')).toBe(1));
  provider.emit('open');
  provider.receive({ type: 'session.updated' });
  return { client, provider };
}

it('speaks proactively only after an evidence-backed intent and explicit generation', async () => {
  const f = await gatewayFixture(
    async (message) =>
      message.action === 'observe'
        ? { intent: { id: 'intent', reason: '具体困惑' }, instructions: '只问一个具体问题' }
        : {},
    3000,
    true,
    'proactive',
  );
  try {
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'lecture' });
    f.provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'lecture' });
    f.provider.receive({ type: 'response.created', response: { id: 'automatic' } });
    f.provider.receive({
      type: 'response.done',
      response: { id: 'automatic', status: 'cancelled' },
    });
    expect(f.provider.sent).toContainEqual({ type: 'response.cancel' });
    expect(f.client.sent.some((packet) => packet.type === 'response')).toBe(false);
    f.provider.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'lecture',
      transcript: '两边除以 x。',
    });
    await vi.waitFor(() =>
      expect(f.provider.sent.filter((packet) => packet.type === 'session.update')).toHaveLength(2),
    );
    f.provider.receive({ type: 'session.updated' });
    expect(f.provider.sent).toContainEqual({ type: 'response.create' });
    f.provider.receive({ type: 'response.created', response: { id: 'question' } });
    f.provider.receive({
      type: 'response.audio.delta',
      response_id: 'question',
      delta: Buffer.alloc(4800).toString('base64'),
    });
    f.provider.receive({
      type: 'response.done',
      response: { id: 'question', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(f.client.sent.some((packet) => packet.type === 'audio')).toBe(true),
    );
    f.client.receive({ type: 'hangup' });
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
  } finally {
    f.client.close();
  }
});

it('does not play buffered audio if a pending server grant is revoked', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await gatewayFixture(
    async (message) => {
      if (message.operation === 'request') await waiting;
      return {};
    },
    3000,
    true,
  );
  try {
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'slow' });
    f.provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'slow' });
    f.provider.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'slow',
      transcript: '请解释。',
    });
    f.provider.receive({ type: 'response.created', response: { id: 'slow-answer' } });
    f.provider.receive({
      type: 'response.audio.delta',
      response_id: 'slow-answer',
      delta: Buffer.alloc(4800).toString('base64'),
    });
    expect(f.client.sent.some((packet) => packet.type === 'audio')).toBe(false);
    f.client.receive({ type: 'interrupt' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      f.client.sent.some((packet) => packet.type === 'audio' || packet.type === 'response'),
    ).toBe(false);
    f.client.receive({ type: 'hangup' });
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
  } finally {
    release();
    f.client.close();
  }
});

it('revokes a pending response before creation and resumes only on a new teacher utterance', async () => {
  const f = await gatewayFixture();
  try {
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'old' });
    f.provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'old' });
    f.provider.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'old',
      transcript: '先解释。',
    });
    f.client.receive({ type: 'interrupt' });
    f.provider.receive({ type: 'response.created', response: { id: 'revoked' } });
    f.provider.receive({
      type: 'response.audio.delta',
      response_id: 'revoked',
      delta: Buffer.alloc(4800).toString('base64'),
    });
    expect(f.provider.sent).toContainEqual({ type: 'response.cancel' });
    expect(f.client.sent.some((packet) => packet.type === 'response')).toBe(false);
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'new' });
    f.provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'new' });
    f.provider.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'new',
      transcript: '现在可以回答。',
    });
    f.provider.receive({ type: 'response.created', response: { id: 'allowed' } });
    expect(f.client.sent.at(-1)?.type).toBe('response');
    f.client.receive({ type: 'hangup' });
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
  } finally {
    f.client.close();
  }
});

it('does not open a provider when hangup races a pending claim', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = new Socket();
  const connectProvider = vi.fn();
  const actions: string[] = [];
  connectVoiceClient(client, {
    origin,
    connectProvider,
    bridge: async (message: { action: string }) => {
      actions.push(message.action);
      if (message.action === 'claim') await waiting;
      return { instructions: 'student' };
    },
  });
  try {
    client.receive({ type: 'start', ticket: 'test' });
    client.receive({ type: 'hangup' });
    release();
    await vi.waitFor(() => expect(client.readyState).toBe(3));
    expect(connectProvider).not.toHaveBeenCalled();
    expect(actions).toEqual(['claim', 'close']);
    expect(client.sent).toContainEqual({ type: 'closed', saved: true });
  } finally {
    release();
    client.close();
  }
});

it('drains late teacher ASR after hangup while refusing new microphone data', async () => {
  const records: unknown[] = [];
  const f = await gatewayFixture(async (message) => {
    if (message.action === 'record') records.push(message.event);
    return {};
  });
  try {
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'late' });
    f.provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: 'late' });
    f.client.receive({ type: 'hangup' });
    const before = f.provider.sent.length;
    f.client.emit('message', Buffer.alloc(640), true);
    expect(f.provider.sent).toHaveLength(before);
    expect(f.provider.readyState).toBe(1);
    f.provider.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'late',
      transcript: '先看分母。',
    });
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(records).toContainEqual(
      expect.objectContaining({ kind: 'teacher', text: '先看分母。' }),
    );
    expect(f.client.sent).toContainEqual({ type: 'closed', saved: true });
  } finally {
    f.client.close();
  }
});

it('reports incomplete saving when final transcription never arrives', async () => {
  const f = await gatewayFixture(undefined, 10);
  try {
    f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'missing' });
    f.client.receive({ type: 'hangup' });
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(f.client.sent).toContainEqual({ type: 'closed', saved: false });
  } finally {
    f.client.close();
  }
});

it.each([true, false])(
  'waits for queued writes before acknowledging closure (success %s)',
  async (success) => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const f = await gatewayFixture(async (message) => {
      if (message.action === 'record') {
        started = true;
        await waiting;
        if (!success) throw new Error('storage failure');
      }
      return {};
    });
    try {
      f.provider.receive({ type: 'input_audio_buffer.speech_started', item_id: 'write' });
      f.provider.receive({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'write',
        transcript: '什么时候可以除？',
      });
      f.client.receive({ type: 'hangup' });
      await vi.waitFor(() => expect(started).toBe(true));
      expect(f.client.sent.some((packet) => packet.type === 'closed')).toBe(false);
      expect(f.client.readyState).toBe(1);
      release();
      await vi.waitFor(() => expect(f.client.readyState).toBe(3));
      expect(f.client.sent).toContainEqual({ type: 'closed', saved: success });
    } finally {
      release();
      f.client.close();
    }
  },
);

it('runs consecutive voice turns, excludes late audio after interruption, and stores only played replies', async () => {
  const f = await fixture();
  const ticket = await f.call('lin');
  const client = new Socket();
  const provider = new Socket();
  const pcm = Buffer.alloc(4_800).toString('base64');
  connectVoiceClient(client, { origin, bridge: f.bridge, connectProvider: () => provider });
  try {
    client.receive({ type: 'start', ticket });
    await vi.waitFor(() => expect(provider.listenerCount('open')).toBe(1));
    provider.emit('open');
    expect(provider.sent[0].type).toBe('session.update');
    provider.receive({ type: 'session.updated' });
    expect(client.sent.at(-1)?.type).toBe('ready');
    client.emit('message', Buffer.alloc(640), true);
    expect(provider.sent.at(-1)?.type).toBe('input_audio_buffer.append');

    const speak = (item: string) =>
      provider.receive({
        type: 'input_audio_buffer.speech_started',
        item_id: item,
      });
    const answer = async (item: string, id: string, question: string) => {
      provider.receive({ type: 'input_audio_buffer.speech_stopped', item_id: item });
      provider.receive({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: item,
        transcript: question,
      });
      const previousCount = client.sent.filter((packet) => packet.type === 'response').length;
      provider.receive({ type: 'response.created', response: { id } });
      provider.receive({ type: 'response.audio.delta', response_id: id, delta: pcm });
      await vi.waitFor(() =>
        expect(client.sent.filter((packet) => packet.type === 'response')).toHaveLength(
          previousCount + 1,
        ),
      );
      const localId = client.sent.filter((packet) => packet.type === 'response').at(-1)?.id;
      provider.receive({
        type: 'response.audio_transcript.done',
        response_id: id,
        transcript: `学生回答 ${id}`,
      });
      return localId;
    };
    speak('question-1');
    const first = await answer('question-1', 'first', '可以直接除吗？');
    const audioCount = client.sent.filter((packet) => packet.type === 'audio').length;
    speak('question-2');
    expect(client.sent).toContainEqual({ type: 'cut', id: first });
    provider.receive({ type: 'response.audio.delta', response_id: 'first', delta: pcm });
    provider.receive({ type: 'response.done', response: { id: 'first', status: 'completed' } });
    expect(client.sent.filter((packet) => packet.type === 'audio')).toHaveLength(audioCount);
    client.receive({ type: 'played', id: first, interrupted: true, playedMs: 40 });

    const second = await answer('question-2', 'second', '等等，先看分母。');
    provider.receive({ type: 'response.done', response: { id: 'second', status: 'completed' } });
    client.receive({ type: 'played', id: second, interrupted: false, playedMs: 100 });
    client.receive({ type: 'played', id: second, interrupted: false, playedMs: 100 });
    speak('question-3');
    const third = await answer('question-3', 'third', '请再解释一次。');
    provider.receive({ type: 'response.done', response: { id: 'third', status: 'completed' } });
    client.receive({ type: 'played', id: third, interrupted: false, playedMs: 100 });
    client.receive({ type: 'hangup' });

    await vi.waitFor(() => expect(client.readyState).toBe(3));
    const detail = await f.service.getRuntime(f.session.id);
    expect(detail.classroom.activeStudentId).toBeNull();
    const events = detail.events.filter((event) => event.payload.voice);
    expect(events.map(({ type }) => type)).toEqual([
      'teacher_text',
      'voice_interrupted',
      'teacher_text',
      'student_speech',
      'teacher_text',
      'student_speech',
    ]);
    expect(events[1].payload.voice?.playedMs).toBe(40);
    expect(events[1].payload.text).toBeUndefined();
    expect(events[3].payload).toMatchObject({ studentId: 'lin', text: '学生回答 second' });
  } finally {
    client.close();
  }
});
