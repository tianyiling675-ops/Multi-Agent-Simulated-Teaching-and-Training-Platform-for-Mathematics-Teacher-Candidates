import { readFileSync } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { qwenVoiceAdapter } from './teacher-voice-qwen.mjs';
import {
  connectClassroomVoiceClient,
  createUpstreamBudget,
  verifiedSegmentProbe,
} from './teacher-classroom-voice.mjs';
import { joinLiveKitClassroom } from './teacher-voice-livekit.mjs';

const MAX_BUFFER = 512 * 1024;
const iso = () => new Date().toISOString();

function send(socket, message) {
  if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFER) return false;
  socket.send(JSON.stringify(message));
  return true;
}

// Courseware-backed owner transactions can queue behind the other students'
// status writes. A 3-second deadline could tear down an otherwise healthy room.
export function createVoiceBridge(app, secret) {
  const bridgeUrl = new URL('/api/teacher-training/voice-bridge', app);
  return async (body, signal) => {
    const result = await fetch(bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-training-voice-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.any([
        AbortSignal.timeout(
          ['observe', 'room-plan', 'room-observe', 'room-judge', 'room-warm'].includes(body.action)
            ? 15_000
            : 12_000,
        ),
        ...(signal ? [signal] : []),
      ]),
    });
    const response = await result.json();
    if (!result.ok)
      throw Object.assign(new Error('Voice bridge rejected request'), {
        code: response.code,
        status: result.status,
        action: body.action,
      });
    return response.data;
  };
}

export function createVoiceResponseStream(app, secret) {
  return async function* (body, signal) {
    const response = await fetch(new URL('/api/teacher-training/voice-response-stream', app), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-training-voice-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(125000)]),
    });
    if (!response.ok || !response.body) throw new Error('学生逐句语音服务暂不可用。');
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const part = await reader.read();
        buffer += part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
        if (buffer.length > 3000000) throw new Error('单句音频超过传输限制。');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) yield JSON.parse(line);
        }
        if (part.done) {
          if (buffer.trim()) throw new Error('逐句语音流未完整结束。');
          break;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
}

export function createClassroomResponseOptions(app, secret, env = process.env) {
  // Native Omni is the default even on hosts retaining the retired TTS flag.
  // Sentence speech remains available only through an explicit mode selection.
  const responseMode = env.TEACHER_VOICE_RESPONSE_MODE?.trim() || 'omni';
  if (!['omni', 'sentence'].includes(responseMode))
    throw new Error('TEACHER_VOICE_RESPONSE_MODE must be omni or sentence.');
  return {
    responseMode,
    streamResponse:
      responseMode === 'sentence' ? createVoiceResponseStream(app, secret) : undefined,
  };
}

// The browser reports playback. Only the gateway can write provider transcripts.
export function connectVoiceClient(client, options) {
  const timeout = setTimeout(() => client.close(1008), 10000);
  client.once('close', () => clearTimeout(timeout));
  client.once('message', (data, binary) => {
    clearTimeout(timeout);
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      client.close(1008);
      return;
    }
    if (binary || message?.type !== 'start') {
      client.close(1008);
      return;
    }
    if (message.protocol === 'classroom-v2') connectClassroomVoiceClient(client, options);
    else connectLegacyVoiceClient(client, options);
    client.emit('message', data, false);
  });
}

export function createVoiceWebSocketServer() {
  return new WebSocketServer({
    noServer: true,
    // Teacher supplements allow 10,000 characters, including JSON-escaped text.
    // Binary microphone frames retain their separate 3,200-byte validation.
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
}

function connectLegacyVoiceClient(
  client,
  {
    origin,
    bridge,
    connectProvider,
    voice = 'Tina',
    adapter = qwenVoiceAdapter,
    transcriptionDrainMs = 3_000,
  },
) {
  let ticket;
  let authorization;
  let provider;
  let ready = false;
  let ending = false;
  let draining = false;
  let saveFailed = false;
  let finishPromise;
  let wakeDrain;
  let claimed = false;
  let checking = false;
  let writes = Promise.resolve();
  let response;
  let inputId;
  let pendingInput;
  // Explicitly yielding also revokes a response that has not been created yet.
  let floorRevoked = false;
  let floorAuthority = false;
  let participation = 'reactive';
  let requestedIntent;
  let observation;
  function clearIntent() {
    clearTimeout(requestedIntent?.timer);
    requestedIntent = undefined;
  }
  const suppressedResponses = new Map();
  function configureIntent() {
    if (
      !requestedIntent ||
      requestedIntent.phase !== 'waiting' ||
      !requestedIntent.input.automaticDone
    )
      return;
    requestedIntent.phase = 'configuring';
    if (
      !send(provider, {
        type: 'session.update',
        session: { instructions: requestedIntent.instructions },
      })
    )
      fail('学生发言目的无法更新。');
  }
  let floorWrites = Promise.resolve();
  function floor(operation, inputId, responseId) {
    const task = floorWrites.then(() =>
      bridge({
        action: 'floor',
        ticket,
        operation,
        ...(inputId ? { inputId } : {}),
        ...(responseId ? { responseId } : {}),
      }),
    );
    floorWrites = task.catch(() => {});
    return task;
  }

  async function authorizeOutput(active) {
    try {
      await floor('request', active.input.id, active.id);
      active.leaseReady = true;
      if (active.queued.some((message) => message.type === 'audio')) void startOutput(active);
    } catch {
      cut(active, true);
      if (response === active && !draining && !floorRevoked) send(client, { type: 'ready' });
    }
  }
  async function startOutput(active) {
    if (active.starting || active.authorized || active.cut) return;
    active.starting = true;
    try {
      // Revalidate at the first audible chunk, not merely at response.created.
      await floor('check', active.input.id, active.id);
      if (ending || draining || active.cut || floorRevoked || response !== active) return;
      active.authorized = true;
      if (!send(client, { type: 'response', id: active.id }))
        return fail('语音播放网络拥堵，请重新点名。');
      for (const message of active.queued) {
        if (!send(client, message)) return fail('语音播放网络拥堵，请重新点名。');
      }
      active.queued = [];
      if (active.done) send(client, { type: 'response-end', id: active.id });
    } catch {
      cut(active, true);
      if (response === active && !draining && !floorRevoked) send(client, { type: 'ready' });
    }
  }

  function output(active, message) {
    if (active.authorized) return send(client, message);
    active.queued.push(message);
    active.queuedBytes += JSON.stringify(message).length;
    if (message.type === 'audio' && active.leaseReady) void startOutput(active);
    return active.queuedBytes <= MAX_BUFFER;
  }
  async function observeInput(input) {
    observation?.abort();
    const controller = new AbortController();
    observation = controller;
    const current = () =>
      !controller.signal.aborted &&
      !ending &&
      !draining &&
      !floorRevoked &&
      inputs.get(inputId) === input;
    try {
      await writes;
      await floorWrites;
      if (!current()) return;
      const proposal = await bridge(
        { action: 'observe', ticket, inputId: input.id },
        controller.signal,
      );
      if (!current()) return;
      if (!proposal.intent || typeof proposal.instructions !== 'string') {
        send(client, { type: 'ready' });
        return;
      }
      requestedIntent = {
        input,
        intent: proposal.intent,
        instructions: proposal.instructions,
        phase: 'waiting',
      };
      requestedIntent.timer = setTimeout(() => {
        if (!current()) return;
        clearIntent();
        send(client, { type: 'ready' });
        send(client, { type: 'notice', message: '本次主动发言未及时开始，学生继续听讲。' });
      }, 5_000);
      // Finish cancelling the provider's automatic turn before explicit generation.
      configureIntent();
    } catch {
      if (current()) {
        send(client, {
          type: 'notice',
          message: '本次主动参与判断未完成，学生继续听讲。请检查服务端模型配置。',
        });
        send(client, { type: 'ready' });
      }
    }
  }
  const inputs = new Map();
  const outputs = new Map();
  const setup = setTimeout(() => fail('实时语音连接超时。'), 10_000);
  const limit = setTimeout(() => fail('通话已达 5 分钟，请重新点名继续。'), 300_000);
  const heartbeat = setInterval(() => {
    if (!claimed || ending || draining || checking) return;
    checking = true;
    void bridge({ action: 'check', ticket })
      .catch(() => fail('本次点名通话已结束或连接已中断。'))
      .finally(() => {
        checking = false;
      });
  }, 2_000);

  function finish() {
    if (finishPromise) return finishPromise;
    draining = true;
    clearIntent();
    observation?.abort();
    clearTimeout(setup);
    clearTimeout(limit);
    clearInterval(heartbeat);
    // Keep the provider alive for final ASR, but accept no more microphone data.
    for (const active of outputs.values()) cut(active, true);
    finishPromise = Promise.resolve(authorization)
      .catch(() => {})
      .then(async () => {
        if ([...inputs.values()].some((input) => !input.final)) {
          await new Promise((resolve) => {
            const timeout = setTimeout(() => {
              saveFailed = true;
              resolve();
            }, transcriptionDrainMs);
            wakeDrain = () => {
              if ([...inputs.values()].every((input) => input.final)) {
                clearTimeout(timeout);
                resolve();
              }
            };
            wakeDrain();
          });
        }
        ending = true;
        provider?.close();
        for (const active of outputs.values()) flushPlayback(active, true);
        await writes;
        await floorWrites;
        if (claimed)
          await bridge({ action: 'close', ticket }).catch(() => {
            saveFailed = true;
          });
        send(client, { type: 'closed', saved: !saveFailed });
        client.close(1000);
      });
    return finishPromise;
  }

  function fail(message) {
    send(client, { type: 'error', message });
    finish();
  }

  function record(event) {
    writes = writes
      .then(async () => {
        await bridge({ action: 'record', ticket, event });
        send(client, { type: 'saved' });
      })
      .catch(() => {
        saveFailed = true;
        fail('通话记录未能保存，已结束通话。');
      });
  }

  function cut(active, explicit = false) {
    if (!active || active.cut) return;
    active.cut = true;
    if (!active.authorized) {
      active.queued = [];
      outputs.delete(active.id);
    }
    send(client, { type: 'cut', id: active.id });
    if (explicit && !active.done) send(provider, adapter.cancel());
  }

  function flushPlayback(active, closing = false) {
    if (!active.playback || (!closing && active.input && !active.input.final)) return;
    outputs.delete(active.id);
    record(active.playback);
  }

  function playback(message) {
    const active = outputs.get(message.id);
    if (!active || active.playback || !Number.isInteger(message.playedMs) || message.playedMs < 0)
      return;
    const playedMs = Math.min(message.playedMs, Math.round(active.bytes / 48));
    if (message.interrupted === true && playedMs > 0) {
      active.playback = { kind: 'interrupted', eventId: active.id, playedMs, endedAt: iso() };
    } else if (
      message.interrupted === false &&
      active.done &&
      !active.cut &&
      active.text.trim() &&
      playedMs >= Math.floor(active.bytes / 48) &&
      playedMs > 0
    ) {
      active.playback = {
        kind: 'student',
        eventId: active.id,
        text: active.text,
        playedMs,
        endedAt: iso(),
      };
    }
    if (active.playback) flushPlayback(active);
    else if (active.cut || active.done) outputs.delete(active.id);
  }

  function providerMessage(data) {
    if (ending) return;
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (
      draining &&
      ![
        'conversation.item.input_audio_transcription.completed',
        'conversation.item.input_audio_transcription.failed',
      ].includes(event.type)
    )
      return;
    switch (event.type) {
      case 'session.updated':
        if (!ready) {
          ready = true;
          clearTimeout(setup);
          send(client, { type: 'ready' });
        } else if (requestedIntent?.phase === 'configuring') {
          requestedIntent.phase = 'generating';
          if (!send(provider, adapter.generate())) fail('学生主动发言请求未能发送。');
        }
        break;
      case 'input_audio_buffer.speech_started':
        if (typeof event.item_id !== 'string' || inputs.has(event.item_id)) break;
        // VAD cancels upstream generation. Browser audio may still be buffered.
        for (const active of outputs.values()) cut(active);
        pendingInput = undefined;
        floorRevoked = false;
        observation?.abort();
        clearIntent();
        inputId = event.item_id;
        inputs.set(inputId, { id: randomUUID(), startedAt: iso(), final: false });
        if (floorAuthority)
          void floor('input', inputs.get(inputId).id).catch(() => fail('课堂发言状态无法保存。'));
        if (inputs.size > 32) inputs.delete(inputs.keys().next().value);
        send(client, { type: 'listening' });
        break;
      case 'input_audio_buffer.speech_stopped': {
        const input = inputs.get(event.item_id);
        if (input && event.item_id === inputId && !input.endedAt) {
          input.endedAt = iso();
          pendingInput = input;
          send(client, { type: 'thinking' });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.delta':
        if (event.item_id === inputId)
          send(client, {
            type: 'teacher-caption',
            text: (String(event.text ?? '') + String(event.stash ?? '')).slice(0, 10_000),
          });
        break;
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.failed': {
        const input = inputs.get(event.item_id);
        if (!input || input.final) break;
        const text =
          typeof event.transcript === 'string' ? event.transcript.trim().slice(0, 10_000) : '';
        input.final = true;
        if (event.type.endsWith('.failed')) saveFailed = true;
        if (text)
          record({
            kind: 'teacher',
            eventId: input.id,
            text,
            startedAt: input.startedAt,
            endedAt: input.endedAt ?? iso(),
          });
        if (event.item_id === inputId) send(client, { type: 'teacher-final', text });
        for (const active of outputs.values()) flushPlayback(active);
        wakeDrain?.();
        if (participation === 'proactive' && text && event.item_id === inputId && !draining)
          void observeInput(input);
        break;
      }
      case 'response.created': {
        const providerId = event.response?.id;
        if (floorRevoked) {
          send(provider, adapter.cancel());
          break;
        }
        if (participation === 'proactive') {
          if (
            !requestedIntent ||
            requestedIntent.phase !== 'generating' ||
            requestedIntent.input !== pendingInput
          ) {
            if (typeof providerId === 'string') {
              suppressedResponses.set(providerId, inputs.get(inputId));
              if (suppressedResponses.size > 32) return fail('模型取消回答未完成，请重新连接。');
            }
            send(provider, adapter.cancel());
            break;
          }
          clearIntent();
        }
        if (
          !ready ||
          !pendingInput ||
          typeof providerId !== 'string' ||
          providerId === response?.providerId
        )
          break;
        if (outputs.size >= 16) return fail('实时语音等待播放的记录过多。');
        if (response && outputs.has(response.id)) cut(response);
        response = {
          id: randomUUID(),
          providerId,
          input: pendingInput,
          bytes: 0,
          text: '',
          cut: false,
          done: false,
          authorized: !floorAuthority,
          queued: [],
          queuedBytes: 0,
        };
        pendingInput = undefined;
        outputs.set(response.id, response);
        if (floorAuthority) void authorizeOutput(response);
        else send(client, { type: 'response', id: response.id });
        break;
      }
      case 'response.audio.delta':
      case 'response.audio_transcript.delta':
      case 'response.audio_transcript.done':
        if (!response || response.cut || response.done || event.response_id !== response.providerId)
          break;
        if (event.type === 'response.audio.delta' && typeof event.delta === 'string') {
          const length = Buffer.from(event.delta, 'base64').length;
          if (!length || length % 2) break;
          response.bytes += length;
          if (!output(response, { type: 'audio', id: response.id, data: event.delta }))
            fail('语音播放网络拥堵，请重新点名。');
        } else if (event.type !== 'response.audio.delta') {
          response.text = (
            event.type.endsWith('.done')
              ? String(event.transcript ?? response.text)
              : response.text + String(event.delta ?? '')
          ).slice(0, 10_000);
          if (!output(response, { type: 'student-caption', id: response.id, text: response.text }))
            fail('语音字幕积压，请重新点名。');
        }
        break;
      case 'response.done':
        if (suppressedResponses.has(event.response?.id)) {
          const input = suppressedResponses.get(event.response.id);
          if (input) input.automaticDone = true;
          suppressedResponses.delete(event.response.id);
          configureIntent();
          break;
        }
        if (!response || event.response?.id !== response.providerId || response.cut) break;
        response.done = true;
        if (event.response.status === 'completed' && response.bytes > 0) {
          if (response.authorized) send(client, { type: 'response-end', id: response.id });
        } else {
          cut(response);
          send(client, { type: 'notice', message: '学生回答未完成，请继续提问。' });
        }
        break;
      case 'error':
        if (
          (participation === 'proactive' || floorRevoked || response?.cut) &&
          ['response_cancel_not_active', 'response_not_active'].includes(event.error?.code)
        )
          break;
        fail('百炼实时语音暂不可用，请检查工作空间、模型权限和额度。');
        break;
    }
  }

  async function authorize(message) {
    if (
      message.type !== 'start' ||
      typeof message.ticket !== 'string' ||
      message.ticket.length > 2_048
    )
      return fail('通话凭证无效。');
    ticket = message.ticket;
    try {
      const grant = await bridge({ action: 'claim', origin, ticket });
      claimed = true;
      floorAuthority = grant.floorAuthority === true;
      participation = grant.participation === 'proactive' ? 'proactive' : 'reactive';
      if (participation === 'proactive' && !floorAuthority)
        return fail('主动参与需要更新服务端发言授权协议。');
      if (ending || draining) return;
      provider = connectProvider();
      provider.on('message', providerMessage);
      provider.once('open', () => send(provider, adapter.configure(grant.instructions, voice)));
      provider.on('error', () => {
        if (!ending) fail('无法连接百炼实时语音。');
      });
      provider.once('close', () => {
        if (!ending) fail('百炼实时语音连接已断开。');
      });
    } catch {
      fail('通话凭证无效或点名已变更，请重新点名。');
    }
  }

  client.on('message', (data, binary) => {
    if (ending) return;
    if (binary) {
      if (draining || !ready || !data.length || data.length % 2 || data.length > 3_200) return;
      if (!send(provider, adapter.append(data))) fail('语音上传网络拥堵，请重新点名。');
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (draining && message.type !== 'played') return;
    if (!authorization) {
      authorization = authorize(message);
      return;
    }
    if (message.type === 'played') playback(message);
    if (message.type === 'interrupt' && (!message.id || response?.id === message.id)) {
      floorRevoked = true;
      observation?.abort();
      clearIntent();
      pendingInput = undefined;
      if (floorAuthority)
        void floor('yield', inputs.get(inputId)?.id).catch(() => fail('收回发言未能保存。'));
      cut(response, true);
    }
    if (message.type === 'hangup') finish();
  });
  client.on('error', finish);
  client.once('close', finish);
}

function sameSecret(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJsonBody(request, limit = 16_384) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

export function createGatewayHttpHandler({
  secret,
  sockets,
  livekitRooms,
  livekitInternalUrl,
  joinLiveKit = joinLiveKitClassroom,
  classroomOptions,
}) {
  return async (request, res) => {
    if (request.method === 'GET' && request.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          wsClients: sockets.clients.size,
          livekitRooms: livekitRooms.size,
        }),
      );
      return;
    }
    if (request.method !== 'POST' || request.url !== '/internal/livekit/join') {
      res.writeHead(404).end();
      return;
    }
    const provided = String(request.headers['x-training-voice-secret'] ?? '');
    if (!sameSecret(provided, secret)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'VOICE_BRIDGE_DENIED', message: '网关鉴权失败。' }));
      return;
    }
    if (sockets.clients.size + livekitRooms.size >= 16) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'VOICE_CAPACITY_FULL', message: '当前在线课堂已达上限。' }));
      return;
    }
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      res.writeHead(error.status || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'INVALID_REQUEST', message: '请求参数无效。' }));
      return;
    }
    const roomName = typeof body?.roomName === 'string' ? body.roomName.trim() : '';
    const agentToken = typeof body?.agentToken === 'string' ? body.agentToken.trim() : '';
    const origin = typeof body?.origin === 'string' ? body.origin.trim() : '';
    const livekitUrl =
      (typeof body?.livekitUrl === 'string' && body.livekitUrl.trim()) || livekitInternalUrl;
    if (
      !roomName ||
      !/^[a-zA-Z0-9_-]{1,120}$/.test(roomName) ||
      !agentToken ||
      agentToken.length > 4096 ||
      !origin ||
      !livekitUrl
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'INVALID_REQUEST', message: '缺少 LiveKit 房间参数。' }));
      return;
    }
    if (livekitRooms.has(roomName)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ joined: true, roomName }));
      return;
    }
    try {
      const handle = await joinLiveKit({
        roomName,
        agentToken,
        livekitUrl,
        origin,
        connectClassroom: connectClassroomVoiceClient,
        options: classroomOptions,
        onClosed: () => {
          livekitRooms.delete(roomName);
        },
      });
      livekitRooms.set(roomName, handle);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ joined: true, roomName }));
    } catch (error) {
      livekitRooms.delete(roomName);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'LIVEKIT_JOIN_FAILED',
          message: error instanceof Error ? error.message : 'LiveKit 课堂语音接入失败。',
        }),
      );
    }
  };
}

function startGateway() {
  const key = process.env.TEACHER_VOICE_QWEN_API_KEY?.trim();
  const workspace = process.env.TEACHER_VOICE_QWEN_WORKSPACE?.trim();
  const secret = process.env.TEACHER_VOICE_BRIDGE_SECRET?.trim();
  if (!key || !workspace || !/^[a-z0-9-]+$/i.test(workspace) || !secret || secret.length < 32)
    throw new Error('请配置实时语音工作空间、百炼 API Key 和至少 32 字符的网关密钥。');
  const app = process.env.TEACHER_VOICE_APP_URL || 'http://localhost:3000';
  const port = Number(process.env.TEACHER_VOICE_PORT || 9041);
  const region =
    process.env.TEACHER_VOICE_QWEN_REGION === 'singapore' ? 'ap-southeast-1' : 'cn-beijing';
  const upstream = new URL(`wss://${workspace}.${region}.maas.aliyuncs.com/api-ws/v1/realtime`);
  upstream.searchParams.set('model', 'qwen3.5-omni-flash-realtime');
  const bridge = createVoiceBridge(app, secret);
  const responseOptions = createClassroomResponseOptions(app, secret);
  let segmentedInput = false;
  if (process.env.TEACHER_VOICE_ALLOW_SENTENCE_ENTRY === '1') {
    const path = process.env.TEACHER_VOICE_SEGMENT_PROBE;
    if (!path) throw new Error('句中发言需要指定通过的分段能力探测报告。');
    const report = JSON.parse(readFileSync(path, 'utf8'));
    segmentedInput = verifiedSegmentProbe(report);
    if (!segmentedInput) throw new Error('分段能力探测未通过，不能启用句中发言。');
  }
  const maxUpstreams = Number(process.env.TEACHER_VOICE_MAX_UPSTREAMS || 64);
  if (!Number.isInteger(maxUpstreams) || maxUpstreams < 2)
    throw new Error('TEACHER_VOICE_MAX_UPSTREAMS 必须是大于等于 2 的整数。');
  const budget = createUpstreamBudget(maxUpstreams);
  const sockets = createVoiceWebSocketServer();
  const livekitRooms = new Map();
  const classroomOptions = {
    bridge,
    budget,
    segmentedInput,
    streamResponse: responseOptions.streamResponse,
    connectProvider: () =>
      new WebSocket(upstream, {
        headers: { Authorization: `Bearer ${key}` },
        handshakeTimeout: 8_000,
        maxPayload: 1024 * 1024,
        perMessageDeflate: false,
      }),
    voice: process.env.TEACHER_VOICE_QWEN_VOICE?.trim() || 'Tina',
  };
  const livekitInternalUrl = process.env.LIVEKIT_INTERNAL_URL?.trim() || 'ws://127.0.0.1:7880';
  const server = createServer(
    createGatewayHttpHandler({
      secret,
      sockets,
      livekitRooms,
      livekitInternalUrl,
      classroomOptions,
    }),
  );
  server.on('upgrade', (request, socket, head) => {
    if (
      request.url !== '/voice' ||
      !request.headers.origin ||
      sockets.clients.size + livekitRooms.size >= 16
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      connectVoiceClient(client, {
        origin: request.headers.origin,
        ...classroomOptions,
      });
    });
  });
  server.listen(port, process.env.TEACHER_VOICE_HOST || '127.0.0.1', () => {
    console.log(
      `Teacher voice gateway listening on port ${port} (response mode: ${responseOptions.responseMode})`,
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startGateway();
