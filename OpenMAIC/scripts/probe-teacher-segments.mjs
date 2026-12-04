import { readFile, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qwenVoiceAdapter as adapter } from './teacher-voice-qwen.mjs';

// Opt-in synthetic-audio probe. Reports booleans only, never audio, text or credentials.
const args = process.argv.slice(2);
const option = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
if (!option('--first') || !option('--second') || !option('--output'))
  throw new Error('Use --first first.pcm --second second.pcm --output new-report.json');
const key = process.env.TEACHER_VOICE_QWEN_API_KEY?.trim();
const workspace = process.env.TEACHER_VOICE_QWEN_WORKSPACE?.trim();
if (!key || !workspace || !/^[a-z0-9-]+$/i.test(workspace))
  throw new Error('Realtime credentials missing');
const first = await readFile(option('--first')),
  second = await readFile(option('--second'));
for (const bytes of [first, second])
  if (bytes.length < 3200 || bytes.length > 960000 || bytes.length % 2)
    throw new Error('Invalid PCM');
const report = {
  schemaVersion: 2,
  strictCodewordPrefix: true,
  model: 'qwen3.5-omni-flash-realtime',
  startedAt: new Date().toISOString(),
  configured: false,
  transportOpened: false,
  closeCode: null,
  generatedBeforeSecondSegment: false,
  overlapObserved: false,
  commitDuringGeneration: false,
  firstCodewordMatched: false,
  secondCodewordMatched: false,
  errors: [],
  classroomBehaviorVerified: false,
  burstSecondSegment: args.includes('--burst-second'),
};
const region =
  process.env.TEACHER_VOICE_QWEN_REGION === 'singapore' ? 'ap-southeast-1' : 'cn-beijing';
const url = new URL(
  `wss://${workspace}.${region}.maas.aliyuncs.com/api-ws/v1/realtime?model=${report.model}`,
);
const socket = new WebSocket(url, {
  headers: { Authorization: `Bearer ${key}` },
  handshakeTimeout: 8000,
});
const events = [];
let stopped = false;
socket.on('message', (data) => {
  try {
    const event = JSON.parse(data.toString());
    events.push(event);
    if (event.type === 'error') report.errors.push(event.error?.code ?? 'provider_error');
  } catch {
    /* Ignore malformed frames. */
  }
});
socket.on('error', () => {
  stopped = true;
  report.errors.push('transport_error');
});
socket.on('close', (code) => {
  report.closeCode = code;
  stopped = true;
});
socket.on('unexpected-response', (_request, response) => {
  response.resume();
  stopped = true;
  report.errors.push(`http_${response.statusCode}`);
  socket.terminate();
});
const send = (event) => socket.send(JSON.stringify(event));
const wait = async (predicate) => {
  const until = Date.now() + 15000;
  while (!predicate()) {
    if (stopped || report.errors.length || Date.now() > until) throw new Error('probe_incomplete');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const stream = async (bytes) => {
  for (let i = 0; i < bytes.length; i += 640) {
    send(adapter.append(bytes.subarray(i, i + 640)));
    await new Promise((r) => setTimeout(r, 20));
  }
};
try {
  await wait(() => socket.readyState === WebSocket.OPEN);
  report.transportOpened = true;
  send(
    adapter.configure(
      'Remember the most recently heard code word. Always begin with that word in English, then explain what code words are in several sentences. A later correction replaces an earlier word.',
      'Tina',
      'manual',
    ),
  );
  await wait(() => events.some((e) => e.type === 'session.updated'));
  report.configured = true;
  await stream(first);
  send(adapter.commit());
  await wait(() => events.some((e) => e.type === 'input_audio_buffer.committed'));
  send(adapter.generate());
  await wait(() => events.some((e) => e.type === 'response.audio.delta'));
  const id = events.find((e) => e.type === 'response.created').response.id;
  report.generatedBeforeSecondSegment = true;
  for (let i = 0; i < second.length; i += 640) {
    if (!events.some((e) => e.type === 'response.done' && e.response?.id === id))
      report.overlapObserved = true;
    send(adapter.append(second.subarray(i, i + 640)));
    if (!args.includes('--burst-second')) await new Promise((r) => setTimeout(r, 20));
  }
  const count = events.filter((e) => e.type === 'input_audio_buffer.committed').length;
  const active = !events.some((e) => e.type === 'response.done' && e.response?.id === id);
  send(adapter.commit());
  await wait(() => events.filter((e) => e.type === 'input_audio_buffer.committed').length > count);
  report.commitDuringGeneration = active;
  await wait(() => events.some((e) => e.type === 'response.done' && e.response?.id === id));
  report.firstCodewordMatched = events.some(
    (e) =>
      e.type === 'response.audio_transcript.done' &&
      /^[\s"'‘’“”]*apple\b/i.test(e.transcript ?? ''),
  );
  const previous = events.filter((e) => e.type === 'response.created').length;
  send(adapter.generate());
  await wait(() => events.filter((e) => e.type === 'response.created').length > previous);
  const secondId = events.filter((e) => e.type === 'response.created').at(-1).response.id;
  await wait(() =>
    events.some((e) => e.type === 'response.audio_transcript.done' && e.response_id === secondId),
  );
  report.secondCodewordMatched = events.some(
    (e) =>
      e.type === 'response.audio_transcript.done' &&
      e.response_id === secondId &&
      /^[\s"'‘’“”]*banana\b/i.test(e.transcript ?? ''),
  );
  if (!events.some((e) => e.type === 'response.done' && e.response?.id === secondId))
    send(adapter.cancel());
} catch {
  if (!report.errors.length) report.errors.push('probe_incomplete');
} finally {
  socket.close();
  await writeFile(option('--output'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(report));
  if (report.errors.length) process.exitCode = 1;
}
