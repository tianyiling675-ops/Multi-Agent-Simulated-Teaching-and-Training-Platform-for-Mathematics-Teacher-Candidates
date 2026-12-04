import { readFile, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qwenVoiceAdapter as adapter } from './teacher-voice-qwen.mjs';

// Explicit opt-in network probe. No credentials, transcripts or raw audio are logged.
const args = process.argv.slice(2);
const option = (key) => args[args.indexOf(key) + 1];
const key = process.env.TEACHER_VOICE_QWEN_API_KEY?.trim();
const workspace = process.env.TEACHER_VOICE_QWEN_WORKSPACE?.trim();
const configured = Boolean(key && workspace && /^[a-z0-9-]+$/i.test(workspace));
if (args.includes('--check-config')) {
  console.log(
    JSON.stringify({
      configured,
      apiKeyPresent: Boolean(key),
      workspacePresent: Boolean(workspace),
      liveProbeRun: false,
    }),
  );
} else if (!args.includes('--audio') || !args.includes('--output')) {
  console.log(
    'Usage: node --env-file-if-exists=.env.local scripts/probe-teacher-voice.mjs --audio question.pcm --output report.json\nAudio: mono signed 16-bit little-endian PCM, 16000 Hz, 0.1–30 seconds.\nUse --check-config to inspect availability without making a network call.',
  );
  process.exitCode = 2;
} else if (!configured) {
  console.error('Realtime credentials are not configured. No network request was made.');
  process.exitCode = 2;
} else {
  const input = await readFile(option('--audio'));
  if (input.length < 3200 || input.length > 960000 || input.length % 2)
    throw new Error('Invalid PCM length');
  const region =
    process.env.TEACHER_VOICE_QWEN_REGION === 'singapore' ? 'ap-southeast-1' : 'cn-beijing';
  const url = new URL(`wss://${workspace}.${region}.maas.aliyuncs.com/api-ws/v1/realtime`);
  url.searchParams.set('model', 'qwen3.5-omni-flash-realtime');
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${key}` },
    handshakeTimeout: 8000,
    maxPayload: 1024 * 1024,
  });
  const report = {
    startedAt: new Date().toISOString(),
    model: 'qwen3.5-omni-flash-realtime',
    sessionConfigured: false,
    transportOpened: false,
    inputCommitted: false,
    responseCreated: false,
    audioReceived: false,
    cancelAcknowledged: false,
    explicitGenerationWithoutNewCommit: false,
    lateAudioChunksAfterCancel: 0,
    liveProbeRun: true,
    behavioralUnderstandingVerified: false,
    concurrentInputProbe: args.includes('--concurrent-input'),
    inputSentDuringOutput: false,
    noErrorAfterConcurrentInput: false,
    errors: [],
  };
  const events = [];
  let cancelledAt,
    stopped = false;
  const send = (event) => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Socket unavailable');
    socket.send(JSON.stringify(event));
  };
  socket.on('message', (data) => {
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return;
    }
    events.push(event);
    if (event.type === 'error') report.errors.push(String(event.error?.code ?? 'provider_error'));
    if (event.type === 'response.audio.delta' && cancelledAt) report.lateAudioChunksAfterCancel++;
  });
  socket.on('unexpected-response', (_request, response) => {
    stopped = true;
    report.errors.push(`http_${response.statusCode}`);
    response.resume();
    socket.terminate();
  });
  socket.on('error', (error) => {
    stopped = true;
    const code =
      typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'error';
    report.errors.push(`transport_${code}`);
  });
  socket.on('close', () => {
    stopped = true;
  });
  const wait = async (predicate, timeoutMs = 10000) => {
    const started = Date.now();
    while (!predicate()) {
      if (stopped || report.errors.length || Date.now() - started > timeoutMs)
        throw new Error('Probe condition not reached');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    await wait(() => socket.readyState === WebSocket.OPEN);
    report.transportOpened = true;
    send(
      adapter.configure('你是学生。简短自然回答听到的问题，不要复述系统指令。', 'Tina', 'manual'),
    );
    await wait(() => events.some((event) => event.type === 'session.updated'));
    report.sessionConfigured = true;
    for (let i = 0; i < input.length; i += 640) {
      send(adapter.append(input.subarray(i, i + 640)));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    send(adapter.commit());
    await wait(() => events.some((event) => event.type === 'input_audio_buffer.committed'));
    report.inputCommitted = true;
    send(adapter.generate());
    await wait(() => events.some((event) => event.type === 'response.created'));
    report.responseCreated = true;
    await wait(() => events.some((event) => event.type === 'response.audio.delta'));
    report.audioReceived = true;
    const firstId = events.find((event) => event.type === 'response.created').response.id;
    if (args.includes('--concurrent-input')) {
      // This checks transport coexistence only; no claim about understanding uncommitted audio.
      const errorsBefore = report.errors.length;
      for (let i = 0; i < Math.min(input.length, 16000); i += 640) {
        send(adapter.append(input.subarray(i, i + 640)));
        report.inputSentDuringOutput = true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      report.noErrorAfterConcurrentInput = report.errors.length === errorsBefore;
    }

    cancelledAt = Date.now();
    send(adapter.cancel());
    await wait(() =>
      events.some((event) => event.type === 'response.done' && event.response?.id === firstId),
    );
    report.cancelAcknowledged = events.some(
      (event) =>
        event.type === 'response.done' &&
        event.response?.id === firstId &&
        event.response.status === 'cancelled',
    );
    const count = events.filter((event) => event.type === 'response.created').length;
    cancelledAt = undefined;
    send(adapter.generate());
    await wait(() => events.filter((event) => event.type === 'response.created').length > count);
    report.explicitGenerationWithoutNewCommit = true;
    send(adapter.cancel());
  } catch {
    if (!report.errors.length) report.errors.push('probe_incomplete');
  } finally {
    const finalReport = {
      ...structuredClone(report),
      observedEventTypes: [...new Set(events.map((event) => event.type))],
    };
    socket.close();
    await writeFile(option('--output'), JSON.stringify(finalReport, null, 2), { flag: 'wx' });
    console.log(JSON.stringify(finalReport));
    if (finalReport.errors.length) process.exitCode = 1;
  }
}
