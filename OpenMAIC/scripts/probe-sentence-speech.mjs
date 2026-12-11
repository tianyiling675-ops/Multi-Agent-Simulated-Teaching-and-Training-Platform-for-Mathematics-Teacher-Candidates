import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, expect } from '@playwright/test';

if (!process.argv.includes('--run-live')) throw new Error('Pass --run-live for production testing');
const base = process.env.TEACHER_TRAINING_PUBLIC_URL;
if (!base || !process.env.ACCESS_CODE) throw new Error('Production configuration required');
const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  syntheticInput: true,
  kind: 'real browser AudioWorklet + public WSS + real streamed model/TTS + ASR round trip',
  websocketConnections: 0,
  microphoneFrames: 0,
  incoming: [],
  outgoing: [],
  errors: [],
  notices: [],
  cases: [],
  roundTrips: [],
};
const responses = new Map();
let expectedClose = false,
  sessionId,
  started = Date.now();
const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const context = await browser.newContext({
  baseURL: base,
  permissions: ['microphone'],
  viewport: { width: 1600, height: 1000 },
});
// Controlled synthetic microphone. The application's real capture worklet, socket,
// speaker clock and interruption logic remain in use throughout this probe.
await context.addInitScript(() => {
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (!constraints.audio || constraints.video) return original(constraints);
    const permission = await original(constraints);
    permission.getTracks().forEach((track) => track.stop());
    const input = new AudioContext({ sampleRate: 16000 });
    const destination = input.createMediaStreamDestination();
    await input.resume();
    window.__probeSpeak = async (base64, rate) => {
      await input.resume();
      const bytes = atob(base64);
      const buffer = input.createBuffer(1, bytes.length / 2, rate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < channel.length; i++) {
        const n = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
        channel[i] = (n >= 32768 ? n - 65536 : n) / 32768;
      }
      const source = input.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      await new Promise((resolve) => {
        source.onended = resolve;
        source.start();
      });
      source.disconnect();
    };
    return destination.stream;
  };
});
const api = async (path, body, method) => {
  const response = await context.request.fetch('/api/' + path, {
    method: method || (body ? 'POST' : 'GET'),
    data: body,
    timeout: 30000,
    headers: { Origin: base },
  });
  const data = await response.json();
  if (!response.ok())
    throw new Error(`API ${response.status()} ${data.code || data.errorCode || ''}`);
  return data.data || data;
};
const training = (path, body, method) => api('teacher-training/' + path, body, method);
const page = await context.newPage();
page.setDefaultTimeout(25000);
page.on('pageerror', (error) =>
  report.errors.push({ source: 'browser', message: error.message.slice(0, 300) }),
);
page.on('websocket', (socket) => {
  if (!socket.url().includes('/voice')) return;
  report.websocketConnections++;
  socket.on('framesent', ({ payload }) => {
    if (Buffer.isBuffer(payload)) {
      report.microphoneFrames++;
      return;
    }
    try {
      const packet = JSON.parse(payload);
      if (packet.type !== 'teacher-text')
        report.outgoing.push({ ...packet, at: Date.now() - started, ticket: undefined });
    } catch {}
  });
  socket.on('framereceived', ({ payload }) => {
    let packet;
    try {
      packet = JSON.parse(payload.toString());
    } catch {
      return;
    }
    const at = Date.now() - started;
    if (packet.type === 'audio') {
      const response = responses.get(packet.id);
      if (response) {
        response.firstAudioAt ??= at;
        response.lastAudioAt = at;
        response.pending.push(Buffer.from(packet.data, 'base64'));
        response.audioTimes.push(at);
      }
      return;
    }
    report.incoming.push({ ...packet, at });
    if (packet.type === 'response')
      responses.set(packet.id, {
        ...packet,
        firstAt: at,
        pending: [],
        sentences: [],
        audioTimes: [],
      });
    const response = responses.get(packet.id);
    if (packet.type === 'student-caption' && response) response.displayText = packet.text;
    if (packet.type === 'sentence-end' && response) {
      const previousLength = response.sentences.reduce(
        (length, s) => length + s.displayText.length,
        0,
      );
      response.sentences.push({
        index: packet.index,
        displayText: response.displayText.slice(previousLength),
        spokenText: packet.spokenText,
        pcm: Buffer.concat(response.pending),
        at,
      });
      response.pending = [];
    }
    if (packet.type === 'response-end' && response) response.endAt = at;
    if (packet.type === 'error')
      report.errors.push({ source: 'gateway', at, message: packet.message });
    if (packet.type === 'notice') report.notices.push({ at, message: packet.message });
    if (packet.type === 'closed') report.saved = packet.saved === true;
  });
  socket.on('close', () => {
    if (!expectedClose) report.unexpectedClose = true;
  });
});
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24);
  h.writeUInt32LE(48000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const teacherFinals = () => report.incoming.filter((p) => p.type === 'teacher-final');
const speak = (pcm, rate) =>
  page.evaluate(({ audio, rate }) => window.__probeSpeak(audio, rate), {
    audio: pcm.toString('base64'),
    rate,
  });
try {
  await api('access-code/verify', { code: process.env.ACCESS_CODE });
  const project = await training('projects', {
    title: '逐句公式与中文朗读发布验收（合成测试）',
    grade: '高中',
    scope: '数学朗读与打断',
    clientRequestId: randomUUID(),
  });
  await training(
    `drafts/${project.id}`,
    {
      expectedRevision: 0,
      content: {
        objectives: '',
        priorKnowledge: '',
        keyPoints: '',
        process: '数学朗读验收',
        exercises: '',
        notes: '',
        segments: [],
        sources: [],
      },
    },
    'PATCH',
  );
  const material = await training(`drafts/${project.id}/confirm`, { expectedRevision: 1 });
  const names = ['小林', '小周', '小陈'];
  const config = await training('class-configs', {
    projectId: project.id,
    template: 'mixed',
    clientRequestId: randomUUID(),
    students: names.map((name, i) => ({
      id: `s${i}`,
      name,
      expression: 'responsive',
      priorKnowledge: '理解平方、下标、平均数、根号和基本不等式，知道长方形对角线的性质',
      misconceptions: [],
    })),
  });
  const session = await training('sessions', {
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'mixed',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 10,
    clientRequestId: randomUUID(),
  });
  sessionId = session.id;
  report.sessionId = sessionId;
  await page.goto(`/teacher-training/sessions/${sessionId}/classroom`);
  started = Date.now();
  await page.getByRole('button', { name: '开始课堂', exact: true }).click();
  const panel = page.getByLabel('全班实时通话');
  await expect(panel).toContainText('3/3 人在线', { timeout: 35000 });
  report.autoConnected = true;
  await page.getByRole('button', { name: '补充文字', exact: true }).click();
  const input = page.getByRole('textbox', { name: '教师课堂发言', exact: true });
  const questions = [
    '请读一遍并解释公式 a²+b²≥2ab 和下标 a₁。回答先写这些数学符号，再用两句话解释。',
    String.raw`请解释分数 $\frac{a+b}{2}$ 和根号 $\sqrt{ab}$。回答中保留这两个公式，再说明它们分别表示算术平均数和几何平均数。`,
    '请用两句话说明：长方形的两条对角线等长但不一定重合；当条件改变时，需要重新判断。请保留长方形、对角线、重合、重新这些词。',
  ];
  for (let i = 0; i < questions.length; i++) {
    const previous = new Set(responses.keys());
    await input.fill(questions[i]);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(input).toHaveValue('');
    await page.getByRole('button', { name: `点名${names[i]}`, exact: true }).click();
    await expect
      .poll(
        () =>
          [...responses.values()].find((r) => !previous.has(r.id) && r.studentId === `s${i}`)
            ?.sentences.length || 0,
        { timeout: 65000 },
      )
      .toBeGreaterThan(0);
    const response = [...responses.values()].find(
      (r) => !previous.has(r.id) && r.studentId === `s${i}`,
    );
    if (i === 0) {
      await page.getByRole('button', { name: `点名${names[i]}`, exact: true }).click();
      report.repeatedCallOn = true;
    }
    await expect
      .poll(
        () =>
          report.outgoing.some(
            (p) => p.type === 'played' && p.id === response.id && p.interrupted === false,
          ),
        { timeout: 65000 },
      )
      .toBe(true);
    const completed = report.outgoing.filter(
      (p) => p.type === 'sentence-played' && p.id === response.id,
    );
    expect(report.incoming.some((p) => p.type === 'cut' && p.id === response.id)).toBe(false);
    expect(completed.length).toBe(response.sentences.length);
    expect(response.firstAudioAt).toBeLessThan(response.endAt);
    const spokenText = response.sentences.map((s) => s.spokenText).join('');
    expect(spokenText).not.toMatch(/\\[a-zA-Z]+|[$^_²₁≥]/);
    if (i === 0) expect(spokenText).toMatch(/平方/);
    if (i === 1) expect(spokenText).toMatch(/根号/);
    if (i === 2) expect(spokenText).toMatch(/长方形/);
    const clip = Buffer.concat(response.sentences.map((s) => s.pcm));
    await writeFile(resolve(output, `student-${i + 1}.wav`), wav(clip));
    report.cases.push({
      studentId: response.studentId,
      responseId: response.id,
      displayText: response.displayText,
      spokenText,
      sentences: response.sentences.length,
      durationMs: clip.length / 48,
      firstAudioAt: response.firstAudioAt,
      endAt: response.endAt,
      sentenceReceipts: completed.length,
    });
    console.log(
      JSON.stringify({
        case: i + 1,
        sentences: response.sentences.length,
        durationMs: clip.length / 48,
      }),
    );
  }
  // Interrupt a fresh answer while synthesis/playback are still active.
  const previous = new Set(responses.keys());
  await input.fill('请用三句话解释 a²+b²≥2ab 的含义和等号成立条件，每句话给一点解释。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: '点名小林', exact: true }).click();
  await expect
    .poll(() => [...responses.values()].find((r) => !previous.has(r.id))?.firstAudioAt, {
      timeout: 65000,
    })
    .toBeTruthy();
  const interrupted = [...responses.values()].find((r) => !previous.has(r.id));
  const framesBefore = report.microphoneFrames;
  await page.getByRole('button', { name: '收回发言', exact: true }).click();
  const stoppedAt = Date.now() - started;
  await expect
    .poll(
      () =>
        report.outgoing.some(
          (p) => p.type === 'played' && p.id === interrupted.id && p.interrupted,
        ),
      { timeout: 10000 },
    )
    .toBe(true);
  const beforeFinals = teacherFinals().length;
  const teacherAudio = await readFile(
    '.local-logs/voice-continuity-20261127/chinese-audio/zh-question.pcm',
  );
  await speak(teacherAudio, 16000);
  await expect
    .poll(
      () =>
        teacherFinals()
          .slice(beforeFinals)
          .map((p) => p.text)
          .join(''),
      { timeout: 20000 },
    )
    .toMatch(/零/);
  expect(interrupted.audioTimes.filter((at) => at > stoppedAt + 200)).toEqual([]);
  expect(report.microphoneFrames - framesBefore).toBeGreaterThan(100);
  report.interruption = {
    stoppedAt,
    lateAudioPackets: 0,
    microphoneFramesAfterStop: report.microphoneFrames - framesBefore,
    teacherASRAfterStop: teacherFinals()
      .slice(beforeFinals)
      .map((p) => p.text)
      .join(''),
  };
  // Feed the actual captured student audio into the real production ASR listener.
  // This is an objective pronunciation cross-check, not a human listening rating.
  for (let i = 0; i < report.cases.length; i++) {
    const response = responses.get(report.cases[i].responseId);
    const clip = Buffer.concat(response.sentences.map((s) => s.pcm));
    const before = teacherFinals().length;
    await speak(Buffer.concat([clip, Buffer.alloc(24000 * 2)]), 24000);
    await expect.poll(() => teacherFinals().length, { timeout: 20000 }).toBeGreaterThan(before);
    // Wait until the listener has finalized the last spoken fragment.
    await expect
      .poll(() => report.incoming.filter((p) => p.type === 'teacher-final').at(-1)?.at || 0, {
        timeout: 20000,
      })
      .toBeGreaterThan(Date.now() - started - 5000);
    const expected = [/平方/, /根号/, /长方形/][i];
    await expect
      .poll(
        () =>
          teacherFinals()
            .slice(before)
            .map((p) => p.text)
            .join(''),
        { timeout: 15000 },
      )
      .toMatch(expected);
    const transcription = teacherFinals()
      .slice(before)
      .map((p) => p.text)
      .join('');
    report.roundTrips.push({
      case: i + 1,
      transcription,
      expectedSpokenText: report.cases[i].spokenText,
    });
    console.log(JSON.stringify({ roundTrip: i + 1, transcription }));
  }
  expect(report.websocketConnections).toBe(1);
  expect(report.unexpectedClose).not.toBe(true);
  expect(report.errors).toEqual([]);
  await expect(panel).toContainText('3/3 人在线');
  await page.screenshot({ path: resolve(output, 'connected.png'), fullPage: true });
  expectedClose = true;
  await page.getByRole('button', { name: '结束课堂', exact: true }).click();
  await page.getByRole('button', { name: '确认结束', exact: true }).click();
  await expect.poll(() => report.saved, { timeout: 30000 }).toBe(true);
  const runtime = await training(`sessions/${sessionId}/runtime`);
  report.archivedStudentEvents = runtime.events
    .filter((e) => e.type === 'student_speech')
    .map((e) => ({ studentId: e.payload.studentId, text: e.payload.text }));
  for (const c of report.cases)
    for (const s of responses.get(c.responseId).sentences) {
      expect(
        report.archivedStudentEvents.filter(
          (e) => e.studentId === c.studentId && e.text === s.displayText,
        ).length,
      ).toBe(1);
    }
  report.durationMs = Date.now() - started;
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack?.slice(0, 1500) || error.message;
  await page.screenshot({ path: resolve(output, 'failure.png'), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  expectedClose = true;
  if (sessionId && !report.saved) {
    await page
      .getByRole('button', { name: '结束课堂', exact: true })
      .click({ timeout: 3000 })
      .catch(() => {});
    await page
      .getByRole('button', { name: '确认结束', exact: true })
      .click({ timeout: 3000 })
      .catch(() => {});
  }
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      passed: report.passed,
      failure: report.failure,
      cases: report.cases.length,
      roundTrips: report.roundTrips.length,
      websocketConnections: report.websocketConnections,
    }),
  );
  await browser.close();
}
