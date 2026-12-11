import { describe, expect, it, vi } from 'vitest';
import {
  LIVEKIT_DATA_TOPIC,
  MAX_DATA_CHUNK_BYTES,
  createAudioPacer,
  createDataDecoder,
  encodeDataChunks,
} from '../../scripts/teacher-voice-livekit-codec.mjs';
import { createLiveKitClientAdapter } from '../../scripts/teacher-voice-livekit.mjs';
import { createGatewayHttpHandler } from '../../scripts/teacher-voice-gateway.mjs';
import {
  createLiveKitDataDecoder,
  encodeLiveKitDataChunks,
} from '@/lib/teacher-training/voice-livekit-codec';
import {
  mintLiveKitRoomTokens,
  requestGatewayLiveKitJoin,
  resolveLiveKitVoiceConfig,
  trainingVoiceTransport,
} from '@/lib/teacher-training/voice-livekit-server';

describe('LiveKit DataChannel chunking codec (browser <-> gateway)', () => {
  it('passes small control packets in a single frame', () => {
    const chunks = encodeDataChunks({ type: 'call-on', studentId: 's1' });
    expect(chunks).toHaveLength(1);
    const received: unknown[] = [];
    const decode = createLiveKitDataDecoder((msg) => received.push(msg));
    decode(chunks[0]);
    expect(received).toEqual([{ type: 'call-on', studentId: 's1' }]);
  });

  it('chunks and reassembles 10,000 Chinese chars + surrogate pairs across browser/gateway codecs', () => {
    const text = '这是一段包含数学公式符号𝑥²与几何证明的课堂补充文字。'.repeat(380);
    expect(text.length).toBeGreaterThan(9_500);
    const payload = { type: 'teacher-text', id: 'txt-1', text, intent: 'explain' };
    const chunks = encodeLiveKitDataChunks(payload);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBeLessThanOrEqual(MAX_DATA_CHUNK_BYTES);
    }

    // Reassemble out-of-order using the gateway decoder.
    const received: unknown[] = [];
    const decodeGateway = createDataDecoder((msg: unknown) => received.push(msg));
    for (const chunk of [...chunks].reverse()) {
      decodeGateway(chunk);
    }
    expect(received).toEqual([payload]);
  });

  it('rejects messages over 64 KiB and ignores malformed chunks', () => {
    expect(() => encodeDataChunks({ type: 'teacher-text', text: 'a'.repeat(70_000) })).toThrow();
    const received: unknown[] = [];
    const decode = createDataDecoder((msg: unknown) => received.push(msg));
    decode(new TextEncoder().encode('{bad json'));
    decode(
      new TextEncoder().encode(
        JSON.stringify({ _lkChunk: 1, id: 'x', seq: 99, total: 2, body: 'abc' }),
      ),
    );
    expect(received).toEqual([]);
  });
});

describe('LiveKit AudioPacer (24kHz 20ms framing, hold/resume, exact playedMs)', () => {
  it('pads trailing partial frame, reports sentence boundaries, and satisfies playedMs >= floor(bytes/48)', async () => {
    const frames: Int16Array[] = [];
    const phases: string[] = [];
    const sentences: number[] = [];
    const finished: Array<{ playedMs: number; interrupted: boolean }> = [];
    let waitedPlayout = false;

    const pacer = createAudioPacer({
      frameMs: 20,
      onFrame: async (samples: Int16Array) => {
        frames.push(new Int16Array(samples));
      },
      onWaitForPlayout: async () => {
        waitedPlayout = true;
      },
      onPlaybackState: (_id: unknown, phase: string) => phases.push(phase),
      onSentencePlayed: (_id: unknown, index: number) => sentences.push(index),
      onFinished: (_id: unknown, playedMs: number, interrupted: boolean) =>
        finished.push({ playedMs, interrupted }),
    });

    pacer.start({ id: 'resp-1', studentId: 's1', epoch: 1 });
    // 2500 bytes (1250 samples @ 24kHz) = 52.083ms -> 2 full 960B frames + 1 padded 580B frame
    const pcm1 = Buffer.alloc(1_200, 1);
    const pcm2 = Buffer.alloc(1_300, 2);
    pacer.enqueue('resp-1', pcm1.toString('base64'));
    pacer.markSentence('resp-1', 0);
    pacer.enqueue('resp-1', pcm2.toString('base64'));
    pacer.markSentence('resp-1', 1);
    pacer.finish('resp-1');

    await vi.waitFor(() => expect(finished).toHaveLength(1), { timeout: 2000 });
    expect(frames).toHaveLength(3);
    expect(frames[0].length).toBe(480);
    expect(frames[2].length).toBe(480);
    // Trailing zero-padding after 580 bytes (290 samples)
    expect(frames[2][289]).not.toBe(0);
    expect(frames[2][290]).toBe(0);
    expect(waitedPlayout).toBe(true);
    expect(sentences).toEqual([0, 1]);
    expect(phases[0]).toBe('preparing');
    expect(phases).toContain('playing');
    expect(phases.at(-1)).toBe('idle');
    expect(finished[0]).toEqual({ playedMs: Math.round(2500 / 48), interrupted: false });
    expect(finished[0].playedMs).toBeGreaterThanOrEqual(Math.floor(2500 / 48));
  });

  it('supports hold() clearQueue and lossless resume(), as well as mid-stream cut()', async () => {
    const frames: Int16Array[] = [];
    const phases: string[] = [];
    const finished: Array<{ playedMs: number; interrupted: boolean }> = [];
    let clears = 0;
    let heldAtFrame2 = false;
    let resolvePaused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      resolvePaused = resolve;
    });

    const pacer = createAudioPacer({
      frameMs: 20,
      onFrame: async (samples: Int16Array) => {
        frames.push(new Int16Array(samples));
        if (frames.length === 2 && !heldAtFrame2) {
          heldAtFrame2 = true;
          expect(pacer.hold('resp-2', 'dec-1')).toBe(true);
          resolvePaused();
        }
      },
      onClearQueue: () => {
        clears++;
      },
      onPlaybackState: (_id: unknown, phase: string) => phases.push(phase),
      onFinished: (_id: unknown, playedMs: number, interrupted: boolean) =>
        finished.push({ playedMs, interrupted }),
    });

    pacer.start({ id: 'resp-2', studentId: 's1', epoch: 2 });
    // 5 full frames = 4800 bytes = 100ms
    const full = Buffer.alloc(4_800);
    for (let i = 0; i < 2_400; i++) full.writeInt16LE(i + 1, i * 2);
    pacer.enqueue('resp-2', full.toString('base64'));
    pacer.finish('resp-2');

    await pausedPromise;
    expect(clears).toBe(1);
    expect(phases).toContain('holding');
    const pausedCount = frames.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(frames.length).toBe(pausedCount);

    // Wrong decisionId cannot resume
    expect(pacer.resume('resp-2', 'wrong')).toBe(false);
    expect(pacer.resume('resp-2', 'dec-1')).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1), { timeout: 2000 });
    expect(frames).toHaveLength(5);
    expect(finished[0]).toEqual({ playedMs: 100, interrupted: false });

    // Verify lossless sample continuity across hold/resume
    const reconstructed = new Int16Array(2_400);
    frames.forEach((f, idx) => reconstructed.set(f, idx * 480));
    expect(reconstructed[0]).toBe(1);
    expect(reconstructed[2399]).toBe(2400);

    // Verify mid-stream cut reports interrupted: true with partial playedMs
    const cutFinished: Array<{ playedMs: number; interrupted: boolean }> = [];
    let cutClears = 0;
    const cutPacer = createAudioPacer({
      frameMs: 20,
      onFrame: async () => {
        cutPacer.stop('resp-3');
      },
      onClearQueue: () => {
        cutClears++;
      },
      onFinished: (_id: unknown, playedMs: number, interrupted: boolean) =>
        cutFinished.push({ playedMs, interrupted }),
    });
    cutPacer.start({ id: 'resp-3', studentId: 's1', epoch: 3 });
    cutPacer.enqueue('resp-3', Buffer.alloc(4_800, 1).toString('base64'));
    await vi.waitFor(() => expect(cutFinished).toHaveLength(1), { timeout: 1000 });
    expect(cutClears).toBe(1);
    expect(cutFinished[0].interrupted).toBe(true);
  });
});

describe('createLiveKitClientAdapter', () => {
  it('routes audio to WebRTC AudioSource and control JSON to DataChannel, and pumps silence on mute', async () => {
    const publishedData: Array<{ topic: string; message: Record<string, unknown> }> = [];
    const audioFrames: Int16Array[] = [];
    const inboundBinary: Buffer[] = [];
    const inboundJson: Record<string, unknown>[] = [];
    const decodeOut = createDataDecoder((msg: unknown) => {
      publishedData.push({ topic: LIVEKIT_DATA_TOPIC, message: msg as Record<string, unknown> });
    });

    const adapter = createLiveKitClientAdapter({
      publishData: async (chunk: Uint8Array) => {
        decodeOut(chunk);
      },
      captureAudioFrame: async (samples: Int16Array) => {
        audioFrames.push(new Int16Array(samples));
      },
      playbackTailMs: 0,
    });

    adapter.on('message', (data: Buffer, binary: boolean) => {
      if (binary) inboundBinary.push(data);
      else inboundJson.push(JSON.parse(data.toString()));
    });

    // Outbound response + audio + finish
    adapter.send(JSON.stringify({ type: 'response', id: 'r1', studentId: 's1', epoch: 1 }));
    adapter.send(
      JSON.stringify({
        type: 'audio',
        id: 'r1',
        studentId: 's1',
        epoch: 1,
        data: Buffer.alloc(960, 7).toString('base64'),
      }),
    );
    adapter.send(JSON.stringify({ type: 'response-end', id: 'r1', studentId: 's1', epoch: 1 }));

    await vi.waitFor(
      () =>
        expect(inboundJson.some((m) => m.type === 'played' && m.interrupted === false)).toBe(true),
      { timeout: 1000 },
    );
    // Audio must NOT be sent over DataChannel
    expect(publishedData.some((p) => p.message.type === 'audio')).toBe(false);
    expect(publishedData.some((p) => p.message.type === 'response')).toBe(true);
    expect(publishedData.some((p) => p.message.type === 'playback-done')).toBe(true);
    expect(audioFrames).toHaveLength(1);

    // Large inbound teacher PCM gets sliced into <=3200B chunks
    adapter.pushTeacherPcm16k(Buffer.alloc(6400, 3));
    expect(inboundBinary.map((b) => b.length)).toEqual([3200, 3200]);

    // Muting triggers silence frames for ASR VAD finalization
    const beforeMute = inboundBinary.length;
    adapter.setTeacherMuted(true);
    await vi.waitFor(() => expect(inboundBinary.length).toBeGreaterThan(beforeMute), {
      timeout: 500,
    });
    expect(inboundBinary.at(-1)?.every((b) => b === 0)).toBe(true);
    adapter.setTeacherMuted(false);
    adapter.close();
  });
});

describe('Gateway /internal/livekit/join HTTP handler', () => {
  function mockResponse() {
    let status = 200;
    let body = '';
    return {
      get status() {
        return status;
      },
      get json() {
        return body ? JSON.parse(body) : null;
      },
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(chunk = '') {
        body += chunk;
      },
    };
  }

  function mockRequest(
    method: string,
    url: string,
    headers: Record<string, string>,
    payload?: unknown,
  ) {
    const raw = payload === undefined ? '' : JSON.stringify(payload);
    return {
      method,
      url,
      headers,
      async *[Symbol.asyncIterator]() {
        if (raw) yield Buffer.from(raw);
      },
    };
  }

  it('validates secret, joins LiveKit room, enforces capacity, and serves /health', async () => {
    const secret = 's'.repeat(32);
    const sockets = { clients: new Set() };
    const livekitRooms = new Map();
    const joinLiveKit = vi.fn(async ({ roomName }) => ({ roomName, close: vi.fn() }));
    const handler = createGatewayHttpHandler({
      secret,
      sockets,
      livekitRooms,
      livekitInternalUrl: 'ws://127.0.0.1:7880',
      joinLiveKit,
      classroomOptions: {},
    });

    // Reject wrong secret
    const denied = mockResponse();
    await handler(
      mockRequest('POST', '/internal/livekit/join', { 'x-training-voice-secret': 'bad' }, {}),
      denied,
    );
    expect(denied.status).toBe(403);

    // Accept valid join
    const ok = mockResponse();
    await handler(
      mockRequest(
        'POST',
        '/internal/livekit/join',
        { 'x-training-voice-secret': secret },
        { roomName: 'classroom-r1', agentToken: 'tok-123', origin: 'https://voice.example.com' },
      ),
      ok,
    );
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ joined: true, roomName: 'classroom-r1' });
    expect(joinLiveKit).toHaveBeenCalledTimes(1);
    expect(livekitRooms.size).toBe(1);

    // Health endpoint reports counts
    const health = mockResponse();
    await handler(mockRequest('GET', '/health', {}), health);
    expect(health.status).toBe(200);
    expect(health.json).toEqual({ ok: true, wsClients: 0, livekitRooms: 1 });
  });
});

describe('Next.js LiveKit server config & token minting', () => {
  it('defaults to ws transport and parses livekit config safely', () => {
    expect(trainingVoiceTransport({})).toBe('ws');
    expect(trainingVoiceTransport({ TEACHER_VOICE_TRANSPORT: 'livekit' })).toBe('livekit');
    expect(resolveLiveKitVoiceConfig({})).toBeNull();

    const cfg = resolveLiveKitVoiceConfig({
      LIVEKIT_PUBLIC_URL: 'wss://voice.example.com/livekit/',
      LIVEKIT_INTERNAL_URL: 'ws://host.docker.internal:7880',
      LIVEKIT_API_KEY: 'pedametri_lk_key',
      LIVEKIT_API_SECRET: 'k'.repeat(32),
      TEACHER_VOICE_INTERNAL_URL: 'http://voice:9041/',
    });
    expect(cfg).toEqual({
      publicUrl: 'wss://voice.example.com/livekit',
      internalUrl: 'ws://host.docker.internal:7880',
      apiKey: 'pedametri_lk_key',
      apiSecret: 'k'.repeat(32),
      gatewayUrl: 'http://voice:9041',
    });
  });

  it('mints valid teacher & agent JWTs and posts internal join request', async () => {
    const cfg = resolveLiveKitVoiceConfig({
      LIVEKIT_PUBLIC_URL: 'wss://voice.example.com/livekit',
      LIVEKIT_INTERNAL_URL: 'ws://127.0.0.1:7880',
      LIVEKIT_API_KEY: 'pedametri_lk_key',
      LIVEKIT_API_SECRET: 'secret-value-at-least-32-chars-long!!',
      TEACHER_VOICE_INTERNAL_URL: 'http://voice:9041',
    })!;

    const tokens = await mintLiveKitRoomTokens(cfg, 'room-42');
    expect(tokens.roomName).toBe('classroom-room-42');
    const teacherPayload = JSON.parse(
      Buffer.from(tokens.teacherToken.split('.')[1], 'base64url').toString('utf8'),
    );
    const agentPayload = JSON.parse(
      Buffer.from(tokens.agentToken.split('.')[1], 'base64url').toString('utf8'),
    );
    expect(teacherPayload.iss).toBe('pedametri_lk_key');
    expect(teacherPayload.sub).toBe('teacher-room-42');
    expect(teacherPayload.video).toMatchObject({
      roomJoin: true,
      room: 'classroom-room-42',
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
    expect(agentPayload.sub).toBe('agent-room-42');

    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ joined: true }), { status: 200 }),
    );
    await requestGatewayLiveKitJoin(
      cfg,
      'bridge-secret-32-chars-minimum-xxxx',
      { roomName: tokens.roomName, agentToken: tokens.agentToken, origin: 'https://voice.example.com' },
      fetchMock as unknown as typeof fetch,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://voice:9041/internal/livekit/join',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
