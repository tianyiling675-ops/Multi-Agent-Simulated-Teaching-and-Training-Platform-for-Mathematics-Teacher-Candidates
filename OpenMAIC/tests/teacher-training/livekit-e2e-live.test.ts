import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  dispose,
} from '@livekit/rtc-node';
import { emptyMaterial } from '@/lib/teacher-training/contracts';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';
import { TrainingService } from '@/lib/teacher-training/service';
import { VoiceService, voiceBridgeRequest } from '@/lib/teacher-training/voice-service';
import {
  createGatewayHttpHandler,
  createVoiceWebSocketServer,
} from '../../scripts/teacher-voice-gateway.mjs';
import { createUpstreamBudget } from '../../scripts/teacher-classroom-voice.mjs';
import {
  LIVEKIT_DATA_TOPIC,
  createDataDecoder,
  encodeDataChunks,
} from '../../scripts/teacher-voice-livekit-codec.mjs';

const RUN = process.env.TEACHER_LIVEKIT_E2E === '1';

class FakeQwenSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  audioChunks = 0;
  audioBytes = 0;
  private itemSeq = 0;
  private respSeq = 0;
  private emittedAsr = false;

  constructor(private readonly role: 'listener' | 'student') {
    super();
    queueMicrotask(() => this.emit('open'));
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(msg);
    if (msg.type === 'session.update') {
      queueMicrotask(() =>
        this.emit('message', Buffer.from(JSON.stringify({ type: 'session.updated' }))),
      );
      return;
    }
    if (msg.type === 'input_audio_buffer.append' && typeof msg.audio === 'string') {
      const buf = Buffer.from(msg.audio, 'base64');
      this.audioChunks++;
      this.audioBytes += buf.length;
      if (this.role === 'listener' && !this.emittedAsr && this.audioChunks >= 10) {
        this.emittedAsr = true;
        const itemId = `item_${++this.itemSeq}`;
        queueMicrotask(() => {
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: itemId }),
            ),
          );
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: itemId }),
            ),
          );
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                item_id: itemId,
                transcript: '请举例说明为什么分母不能为零。',
              }),
            ),
          );
        });
      }
      return;
    }
    if (msg.type === 'input_audio_buffer.commit') {
      queueMicrotask(() => {
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'input_audio_buffer.committed',
              item_id: `commit_${++this.itemSeq}`,
            }),
          ),
        );
      });
      return;
    }
    if (msg.type === 'conversation.item.create') {
      const text = (msg.item as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? '';
      const itemId = `txt_${++this.itemSeq}`;
      queueMicrotask(() => {
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'conversation.item.created',
              item: { id: itemId, role: 'user', content: [{ type: 'input_text', text }] },
            }),
          ),
        );
      });
      return;
    }
    if (msg.type === 'response.create') {
      const responseId = `qwen_resp_${++this.respSeq}`;
      // Emit 200ms of 24kHz mono 16-bit sine wave (9600 bytes)
      const pcm = Buffer.alloc(9_600);
      for (let i = 0; i < 4_800; i++) {
        pcm.writeInt16LE(Math.round(Math.sin((i / 24_000) * 440 * Math.PI * 2) * 12_000), i * 2);
      }
      queueMicrotask(() => {
        this.emit(
          'message',
          Buffer.from(JSON.stringify({ type: 'response.created', response: { id: responseId } })),
        );
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'response.audio_transcript.done',
              response_id: responseId,
              transcript: '因为零不能作除数，不然商就不唯一了。',
            }),
          ),
        );
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'response.audio.delta',
              response_id: responseId,
              delta: pcm.toString('base64'),
            }),
          ),
        );
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'response.done',
              response: { id: responseId, status: 'completed' },
            }),
          ),
        );
      });
    }
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
  terminate() {
    this.close();
  }
}

describe.skipIf(!RUN)('Self-hosted LiveKit real WebRTC + Caddy subpath E2E', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lk-e2e-'));
  const savedEnv = { ...process.env };

  afterAll(async () => {
    process.env = savedEnv;
    await dispose().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it('connects through Caddy /livekit subpath, streams bidirectional WebRTC audio, chunks 10k text, and archives transcripts', async () => {
    const bridgeSecret = 'bridge-secret-for-real-livekit-e2e-test-32chars!!';
    const lkPublicUrl = process.env.LIVEKIT_E2E_PUBLIC_URL || 'ws://127.0.0.1:18080/livekit';
    const lkInternalUrl = process.env.LIVEKIT_E2E_INTERNAL_URL || 'ws://127.0.0.1:7880';
    const lkKey = process.env.LIVEKIT_E2E_API_KEY || 'pedametri_lk_key';
    const lkSecret = process.env.LIVEKIT_E2E_API_SECRET || '0123456789abcdef0123456789abcdef';

    const store = new SqliteTrainingStore(join(dir, 'e2e.sqlite'));
    const owner = 'device:' + 'a'.repeat(64);
    const service = new TrainingService(store, owner);
    const project = await service.createProject({
      clientRequestId: 'proj-lk-1',
      title: '分式的基本性质',
      grade: '八年级',
      scope: '分式定义与分母不为零',
    });
    await service.saveDraft(project.id, {
      expectedRevision: 0,
      content: {
        ...emptyMaterial(),
        objectives: '理解分式分母不能为零的原因。',
        process: '引导学生举例验证分母为零时商不存在或不唯一。',
      },
    });
    const materialVersion = await service.confirmDraft(project.id, { expectedRevision: 1 });
    const classConfig = await service.createClass({
      clientRequestId: 'cls-lk-1',
      projectId: project.id,
      template: 'mixed',
      students: [
        {
          id: 's1',
          name: '小林',
          priorKnowledge: '熟悉整数除法',
          expression: 'responsive',
          misconceptions: ['以为分子为零分式也无意义'],
        },
        {
          id: 's2',
          name: '小周',
          priorKnowledge: '基础扎实',
          expression: 'responsive',
          misconceptions: ['偶尔漏写约束条件'],
        },
      ],
    });
    const session = await service.createSession({
      clientRequestId: 'sess-lk-1',
      projectId: project.id,
      materialVersionId: materialVersion.id,
      classConfigVersionId: classConfig.id,
      inputMode: 'mixed',
      assistance: 'independent',
      scope: 'full',
      plannedMinutes: 15,
    });
    await service.command(session.id, {
      clientEventId: 'start-lk-1',
      expectedRevision: 0,
      command: 'start',
    });

    // Spin up real HTTP gateway server with /internal/livekit/join
    const sockets = createVoiceWebSocketServer();
    const livekitRooms = new Map();
    const providerSockets: FakeQwenSocket[] = [];
    const bridge = async (body: Record<string, unknown>) => {
      const req = new Request('http://127.0.0.1:3000/api/teacher-training/voice-bridge', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-training-voice-secret': bridgeSecret,
        },
        body: JSON.stringify(body),
      });
      return voiceBridgeRequest(req, body, async () => store);
    };

    const gatewayServer = createServer(
      createGatewayHttpHandler({
        secret: bridgeSecret,
        sockets,
        livekitRooms,
        livekitInternalUrl: lkInternalUrl,
        classroomOptions: {
          bridge,
          budget: createUpstreamBudget(16),
          connectProvider: (meta?: { role?: string }) => {
            const sock = new FakeQwenSocket(meta?.role === 'teacher-asr' ? 'listener' : 'student');
            providerSockets.push(sock);
            return sock;
          },
          voice: 'Tina',
          heartbeatMs: 60_000,
        },
      }),
    );
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve));
    const gwPort = (gatewayServer.address() as { port: number }).port;

    process.env.TEACHER_VOICE_TRANSPORT = 'livekit';
    process.env.TEACHER_VOICE_BRIDGE_SECRET = bridgeSecret;
    process.env.TEACHER_VOICE_INTERNAL_URL = `http://127.0.0.1:${gwPort}`;
    process.env.LIVEKIT_PUBLIC_URL = lkPublicUrl;
    process.env.LIVEKIT_INTERNAL_URL = lkInternalUrl;
    process.env.LIVEKIT_API_KEY = lkKey;
    process.env.LIVEKIT_API_SECRET = lkSecret;

    const teacherRoom = new Room();
    const teacherMicSource = new AudioSource(16_000, 1, 1000);
    const teacherMicTrack = LocalAudioTrack.createAudioTrack('teacher-mic', teacherMicSource);

    try {
      const voiceService = new VoiceService(store, owner);
      const grant = await voiceService.classroomTicket(
        session.id,
        { clientRequestId: 'room-e2e-1', participation: 'reactive' },
        'http://127.0.0.1:18080',
      );
      expect('transport' in grant && grant.transport).toBe('livekit');
      if (!('livekit' in grant) || !grant.livekit) throw new Error('Expected livekit grant');
      expect(livekitRooms.size).toBe(1);

      const receivedControl: Array<Record<string, unknown>> = [];
      const decodeTeacher = createDataDecoder((msg: unknown) => {
        receivedControl.push(msg as Record<string, unknown>);
      });
      const receivedStudentAudioFrames: number[] = [];

      teacherRoom.on(RoomEvent.DataReceived, (payload, _p, _k, topic) => {
        if (topic && topic !== LIVEKIT_DATA_TOPIC) return;
        decodeTeacher(payload);
      });
      teacherRoom.on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== TrackKind.KIND_AUDIO) return;
        const stream = new AudioStream(track, {
          sampleRate: 24_000,
          numChannels: 1,
          frameSizeMs: 20,
        });
        void (async () => {
          const reader = stream.getReader();
          try {
            while (true) {
              const { value: frame, done } = await reader.read();
              if (done || !frame) break;
              let energy = 0;
              for (let i = 0; i < frame.data.length; i++) energy += Math.abs(frame.data[i]);
              if (energy > 0) receivedStudentAudioFrames.push(energy);
            }
          } finally {
            reader.releaseLock();
          }
        })();
      });

      // Connect teacher through Caddy /livekit subpath reverse proxy!
      await teacherRoom.connect(grant.livekit.url, grant.livekit.token, {
        autoSubscribe: true,
        dynacast: false,
      });
      await teacherRoom.localParticipant!.publishTrack(
        teacherMicTrack,
        new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
      );

      const sendToAgent = async (msg: Record<string, unknown>) => {
        for (const chunk of encodeDataChunks(msg)) {
          await teacherRoom.localParticipant!.publishData(chunk, {
            reliable: true,
            topic: LIVEKIT_DATA_TOPIC,
          });
        }
      };

      // Send start over DataChannel
      await sendToAgent({
        type: 'start',
        protocol: 'classroom-v2',
        ticket: grant.ticket,
        recoverablePlayback: true,
        sentencePlayback: true,
      });

      await vi.waitFor(() => expect(receivedControl.some((m) => m.type === 'ready')).toBe(true), {
        timeout: 10_000,
      });

      // Push 16kHz audio frames over real WebRTC Opus from teacher to agent -> triggers fake ASR!
      const sine16k = new Int16Array(320);
      for (let i = 0; i < 320; i++) {
        sine16k[i] = Math.round(Math.sin((i / 16_000) * 300 * Math.PI * 2) * 8_000);
      }
      for (let i = 0; i < 20; i++) {
        await teacherMicSource.captureFrame(new AudioFrame(sine16k, 16_000, 1, 320));
        await new Promise((r) => setTimeout(r, 20));
      }

      await vi.waitFor(
        () => expect(receivedControl.some((m) => m.type === 'teacher-final')).toBe(true),
        { timeout: 10_000 },
      );

      // Call on student s1 -> receives real WebRTC student audio + caption + playback-done!
      await sendToAgent({ type: 'call-on', studentId: 's1' });
      await vi.waitFor(
        () => expect(receivedControl.some((m) => m.type === 'playback-done')).toBe(true),
        { timeout: 10_000 },
      );
      expect(receivedStudentAudioFrames.length).toBeGreaterThan(0);
      expect(
        receivedControl.some(
          (m) =>
            m.type === 'student-caption' &&
            typeof m.text === 'string' &&
            m.text.includes('零不能作除数'),
        ),
      ).toBe(true);

      // Send 10,000-char Chinese supplement over chunked LiveKit DataChannel!
      const longText = '请结合分式定义再想一想分母为什么不能为零。'.repeat(500).slice(0, 10_000);
      expect(longText.length).toBe(10_000);
      await sendToAgent({
        type: 'teacher-text',
        id: 'long-txt-1',
        text: longText,
        intent: 'explain',
      });
      await vi.waitFor(
        () =>
          expect(
            receivedControl.some((m) => m.type === 'teacher-text-saved' && m.id === 'long-txt-1'),
          ).toBe(true),
        { timeout: 10_000 },
      );

      // Graceful hangup + saved acknowledgement
      await sendToAgent({ type: 'hangup' });
      await vi.waitFor(
        () =>
          expect(receivedControl.some((m) => m.type === 'closed' && m.saved === true)).toBe(true),
        { timeout: 10_000 },
      );
      await vi.waitFor(() => expect(livekitRooms.size).toBe(0), { timeout: 5_000 });

      // Confirm persisted SQLite events include ASR teacher text, student speech, and 10k text
      const detail = await service.getSession(session.id);
      expect(
        detail.events.some(
          (e) => e.type === 'teacher_text' && e.payload.text === '请举例说明为什么分母不能为零。',
        ),
      ).toBe(true);
      expect(
        detail.events.some(
          (e) =>
            e.type === 'student_speech' &&
            e.payload.studentId === 's1' &&
            e.payload.text?.includes('零不能作除数') &&
            (e.payload.voice?.playedMs ?? 0) >= 200,
        ),
      ).toBe(true);
      expect(
        detail.events.some((e) => e.type === 'teacher_text' && e.payload.text?.length === 10_000),
      ).toBe(true);
    } finally {
      await teacherMicSource.close().catch(() => {});
      await teacherRoom.disconnect().catch(() => {});
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    }
  }, 45_000);
});
