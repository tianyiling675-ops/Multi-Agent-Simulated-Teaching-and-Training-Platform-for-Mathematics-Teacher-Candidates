import { afterEach, expect, it, vi } from 'vitest';
import { openTeacherVoice } from '@/lib/teacher-training/voice-client';

const playback = vi.hoisted(() => ({
  id: undefined as string | undefined,
  start: vi.fn(),
  stop: vi.fn(),
  finish: vi.fn(),
  enqueue: vi.fn(),
  markSentence: vi.fn(),
  hold: vi.fn(),
  resume: vi.fn(),
}));
vi.mock('@/lib/teacher-training/voice-playback', () => ({ createPlayback: () => playback }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  playback.id = undefined;
});

it('keeps the same student answer when its avatar is clicked again, while another student still interrupts', async () => {
  const track = Object.assign(new EventTarget(), { enabled: true, stop: vi.fn() });
  class Audio {
    destination = {};
    audioWorklet = { addModule: async () => {} };
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
  }
  class Worklet {
    port = { onmessage: null };
    connect() {}
    disconnect() {}
  }
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent: { type: string; studentId?: string }[] = [];
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(data: string) {
      const packet = JSON.parse(data);
      this.sent.push(packet);
      if (packet.type === 'hangup')
        queueMicrotask(() => this.receive({ type: 'closed', saved: true }));
    }
    receive(data: object) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  playback.start.mockImplementation((id) => {
    playback.id = id;
  });
  playback.stop.mockImplementation(() => {
    playback.id = undefined;
  });
  vi.stubGlobal('AudioContext', Audio);
  vi.stubGlobal('AudioWorkletNode', Worklet);
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    },
  });
  const client = openTeacherVoice(
    async () => ({ url: 'ws://localhost/voice', ticket: 'test' }),
    { update: vi.fn(), notice: vi.fn(), saved: vi.fn(), closed: vi.fn() },
    { protocol: 'classroom-v2' },
  );
  try {
    await vi.waitFor(() => expect(sockets[0]?.sent.some((p) => p.type === 'start')).toBe(true));
    const socket = sockets[0];
    socket.receive({ type: 'ready', transportEpoch: 1 });
    socket.receive({
      type: 'response',
      id: 'answer',
      studentId: 's0',
      epoch: 1,
      transportEpoch: 1,
    });
    expect(playback.id).toBe('answer');
    client.callStudent('s0');
    expect(playback.stop).not.toHaveBeenCalled();
    expect(socket.sent.at(-1)).toEqual({ type: 'call-on', studentId: 's0' });
    client.callStudent('s1');
    expect(playback.stop).toHaveBeenCalledOnce();
    expect(socket.sent.at(-1)).toEqual({ type: 'call-on', studentId: 's1' });
  } finally {
    await client.stop();
  }
  expect(track.stop).toHaveBeenCalledOnce();
});
