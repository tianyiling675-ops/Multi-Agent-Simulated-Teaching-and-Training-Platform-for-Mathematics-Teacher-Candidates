import { expect, it, vi } from 'vitest';
import { createPlayback } from '@/lib/teacher-training/voice-playback';

function fixture(
  onPlaying?: (id: string, playing: boolean) => void,
  onSentence?: (id: string, index: number) => void,
) {
  const nodes: { onended: (() => void) | null; stop: ReturnType<typeof vi.fn> }[] = [];
  const context = {
    currentTime: 0,
    state: 'running',
    destination: {},
    suspend: vi.fn(async () => {
      context.state = 'suspended';
    }),
    resume: vi.fn(async () => {
      context.state = 'running';
    }),
    createBuffer: (_channels: number, length: number, rate: number) => ({
      duration: length / rate,
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource: () => {
      const node = {
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as (() => void) | null,
      };
      nodes.push(node);
      return node;
    },
  };
  const report = vi.fn();
  const player = createPlayback(context as unknown as AudioContext, report, onPlaying, onSentence);
  player.start('response');
  player.enqueue('response', Buffer.alloc(48000).toString('base64'));
  return { context, nodes, report, player };
}
it('reports playback only once the scheduled audio reaches the output clock', async () => {
  const onPlaying = vi.fn();
  const f = fixture(onPlaying);
  try {
    expect(onPlaying).not.toHaveBeenCalled();
    f.context.currentTime = 0.2;
    await vi.waitFor(() => expect(onPlaying).toHaveBeenLastCalledWith('response', true));
    await f.player.hold('response', 'hold-a');
    expect(onPlaying).toHaveBeenLastCalledWith('response', false);
    await f.player.resume('response', 'hold-a');
    expect(onPlaying).toHaveBeenLastCalledWith('response', true);
    f.player.stop();
    expect(onPlaying).toHaveBeenLastCalledWith('response', false);
  } finally {
    f.player.stop();
  }
});

it('acknowledges only sentences that actually reached the output clock before interruption', async () => {
  const sentence = vi.fn();
  const f = fixture(undefined, sentence);
  try {
    f.player.markSentence('response', 0);
    f.player.enqueue('response', Buffer.alloc(48000).toString('base64'));
    f.player.markSentence('response', 1);
    f.context.currentTime = 0.8;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentence).not.toHaveBeenCalled();
    f.context.currentTime = 1.3;
    f.player.stop();
    expect(sentence).toHaveBeenCalledExactlyOnceWith('response', 0);
    expect(f.report).toHaveBeenCalledExactlyOnceWith('response', 1265, true);
  } finally {
    f.player.stop();
  }
});
it('retains buffered audio across hold/resume and reports completion only once', async () => {
  const f = fixture();
  f.context.currentTime = 0.2;
  await f.player.hold('response', 'hold-a');
  f.player.finish('response');
  expect(f.context.state).toBe('suspended');
  expect(f.report).not.toHaveBeenCalled();
  expect(f.nodes[0].stop).not.toHaveBeenCalled();
  expect(await f.player.resume('response', 'old-hold')).toBe(false);
  expect(f.context.state).toBe('suspended');
  await f.player.resume('response', 'hold-a');
  expect(f.context.state).toBe('running');
  f.nodes[0].onended?.();
  await vi.waitFor(() => expect(f.report).toHaveBeenCalledExactlyOnceWith('response', 1000, false));
});
it('does not restore a cancelled response or count the pause as played time', async () => {
  const f = fixture();
  f.context.currentTime = 0.235;
  await f.player.hold('response', 'hold-a');
  f.player.stop();
  expect(await f.player.resume('response', 'hold-a')).toBe(false);
  expect(f.report).toHaveBeenCalledExactlyOnceWith('response', 200, true);
  expect(f.nodes[0].stop).toHaveBeenCalledOnce();
});
it('ignores a stale resume after another hold replaces it', async () => {
  const f = fixture();
  await f.player.hold('response', 'first');
  await f.player.hold('response', 'second');
  expect(await f.player.resume('response', 'first')).toBe(false);
  expect(f.context.state).toBe('suspended');
  expect(await f.player.resume('response', 'second')).toBe(true);
  f.player.stop();
});

it('does not flicker back to preparing across back-to-back chunk boundaries with outputLatency', async () => {
  const onPlaying = vi.fn();
  const f = fixture(onPlaying);
  const ctx = f.context as unknown as { currentTime: number; outputLatency: number };
  ctx.outputLatency = 0.06;
  try {
    // Enqueue a second contiguous 1s chunk immediately after the first (scheduled [0.035, 1.035] and [1.035, 2.035])
    f.player.enqueue('response', Buffer.alloc(48000).toString('base64'));
    ctx.currentTime = 0.3;
    await vi.waitFor(() => expect(onPlaying).toHaveBeenLastCalledWith('response', true));
    const callsBeforeBoundary = onPlaying.mock.calls.length;

    // Chunk 0 ends at currentTime=1.035, while speaker clock = 1.035 - 0.06 = 0.975 (< chunk1.start = 1.035)
    ctx.currentTime = 1.035;
    f.nodes[0].onended?.();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Must remain playing continuously without toggling back to preparing
    expect(onPlaying.mock.calls.length).toBe(callsBeforeBoundary);
    expect(f.player.playing).toBe(true);
  } finally {
    f.player.stop();
  }
});
