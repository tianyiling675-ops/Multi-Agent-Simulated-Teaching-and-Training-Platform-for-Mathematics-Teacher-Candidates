'use client';

type PlayingResponse = {
  id: string;
  nodes: Map<AudioBufferSourceNode, { start: number; duration: number }>;
  /** Merged contiguous [start, end) audio playback spans so outputLatency across chunk boundaries never flickers back to 'preparing'. */
  spans: { start: number; end: number }[];
  played: number;
  scheduled: number;
  nextStart: number;
  done: boolean;
  holdId?: string;
  drain?: ReturnType<typeof setTimeout>;
  monitor?: ReturnType<typeof setTimeout>;
  playing: boolean;
  sentences: { index: number; end: number; reported: boolean }[];
};

const outputSampleRate = 24_000;
const maxQueuedAudioSeconds = 30;

export function createPlayback(
  context: AudioContext,
  report: (id: string, playedMs: number, interrupted: boolean) => void,
  onPlaying?: (id: string, playing: boolean) => void,
  onSentencePlayed?: (id: string, index: number) => void,
) {
  let current: PlayingResponse | undefined;
  let suspended = Promise.resolve();
  function reportSentences(response: PlayingResponse) {
    const stamp = context.getOutputTimestamp?.().contextTime;
    const clock =
      stamp && stamp > 0
        ? stamp
        : context.currentTime - (context.outputLatency || context.baseLatency || 0);
    for (const sentence of response.sentences) {
      if (sentence.reported) continue;
      if (clock + 0.001 < sentence.end) break;
      sentence.reported = true;
      onSentencePlayed?.(response.id, sentence.index);
    }
  }
  function setPlaying(response: PlayingResponse, playing: boolean) {
    if (response.playing === playing) return;
    response.playing = playing;
    onPlaying?.(response.id, playing);
  }

  function monitorOutput(response: PlayingResponse) {
    if (
      (!onPlaying && !onSentencePlayed) ||
      current !== response ||
      response.monitor ||
      response.holdId
    )
      return;
    reportSentences(response);
    const timestamp = context.getOutputTimestamp?.().contextTime;
    const clock =
      timestamp && timestamp > 0
        ? timestamp
        : context.currentTime - (context.outputLatency || context.baseLatency || 0);
    if (response.spans.length > 32) {
      while (response.spans.length > 16 && response.spans[0].end <= clock - 1)
        response.spans.shift();
    }
    const audioAtOutput = response.spans.some(({ start, end }) => clock >= start && clock < end);
    const hasPendingSpan = response.spans.some(({ end }) => clock < end);
    setPlaying(
      response,
      context.state === 'running' && (audioAtOutput || (response.playing && !!response.drain)),
    );
    if (
      response.nodes.size ||
      hasPendingSpan ||
      response.sentences.some((sentence) => !sentence.reported)
    )
      response.monitor = setTimeout(() => {
        response.monitor = undefined;
        monitorOutput(response);
      }, 16);
  }

  function stopMonitoring(response: PlayingResponse) {
    clearTimeout(response.monitor);
    response.monitor = undefined;
    setPlaying(response, false);
  }

  function syncOutput() {
    suspended = suspended
      .catch(() => {})
      .then(async () => {
        if (context.state === 'closed') return;
        if (current?.holdId) await context.suspend();
        else await context.resume();
      });
    return suspended;
  }

  function stop(id = current?.id) {
    const response = current;
    if (!response || response.id !== id) return;
    current = undefined;
    reportSentences(response);
    stopMonitoring(response);
    void syncOutput().catch(() => {});
    clearTimeout(response.drain);
    const clock = context.getOutputTimestamp?.().contextTime;
    const playedThrough = clock && clock > 0 ? clock : context.currentTime;
    let played = response.played;
    for (const [node, { start, duration }] of response.nodes) {
      played += Math.max(0, Math.min(duration, playedThrough - start));
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    response.nodes.clear();
    report(response.id, Math.round(played * 1000), true);
  }

  function complete(response: PlayingResponse) {
    if (
      current !== response ||
      response.holdId ||
      !response.done ||
      response.nodes.size ||
      response.drain
    )
      return;
    // Allow the final scheduled buffer to clear the browser's output pipeline.
    const latency = (context.outputLatency || context.baseLatency || 0) * 1000;
    response.drain = setTimeout(() => {
      if (current !== response) return;
      reportSentences(response);
      if (response.sentences.some((sentence) => !sentence.reported)) {
        response.drain = undefined;
        complete(response);
        return;
      }
      current = undefined;
      stopMonitoring(response);
      report(response.id, Math.round(response.scheduled * 1000), false);
    }, latency);
  }

  return {
    get id() {
      return current?.id;
    },
    get playing() {
      return current?.playing === true;
    },
    start(id: string) {
      stop();
      current = {
        id,
        nodes: new Map(),
        spans: [],
        played: 0,
        scheduled: 0,
        nextStart: 0,
        done: false,
        playing: false,
        sentences: [],
      };
    },
    enqueue(id: string, data: string) {
      const response = current;
      if (!response || response.id !== id || response.done) return;
      const raw = atob(data);
      if (!raw.length || raw.length % 2) return;
      const length = raw.length / 2;
      if (
        response.nextStart + length / outputSampleRate - context.currentTime >
        maxQueuedAudioSeconds
      )
        throw new Error('语音播放积压，请重新点名。');
      const buffer = context.createBuffer(1, length, outputSampleRate);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        const value = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
        samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
      }
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      const start = Math.max(context.currentTime + 0.035, response.nextStart);
      const end = start + buffer.duration;
      response.nextStart = end;
      response.scheduled += buffer.duration;
      const lastSpan = response.spans[response.spans.length - 1];
      if (lastSpan && lastSpan.end >= start - 0.005) {
        lastSpan.end = Math.max(lastSpan.end, end);
      } else {
        response.spans.push({ start, end });
      }
      response.nodes.set(node, { start, duration: buffer.duration });
      node.onended = () => {
        response.nodes.delete(node);
        node.disconnect();
        response.played += buffer.duration;
        complete(response);
        monitorOutput(response);
      };
      node.start(start);
      monitorOutput(response);
    },
    finish(id: string) {
      if (current?.id !== id) return;
      current.done = true;
      complete(current);
    },
    markSentence(id: string, index: number) {
      if (!current || current.id !== id || current.done || index !== current.sentences.length)
        return;
      current.sentences.push({ index, end: current.nextStart, reported: false });
      monitorOutput(current);
    },
    async hold(id: string, holdId: string) {
      if (!current || current.id !== id) return;
      current.holdId = holdId;
      clearTimeout(current.drain);
      current.drain = undefined;
      stopMonitoring(current);
      await syncOutput();
    },
    async resume(id: string, holdId: string) {
      if (!current || current.id !== id || current.holdId !== holdId) return false;
      const response = current;
      delete response.holdId;
      await syncOutput();
      if (current !== response || response.holdId) return false;
      complete(response);
      monitorOutput(response);
      return true;
    },
    stop,
  };
}
