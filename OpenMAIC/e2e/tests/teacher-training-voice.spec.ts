import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { connectVoiceClient } from '../../scripts/teacher-voice-gateway.mjs';

test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream'] } });

test('the whole class listens while one connection switches speakers and preserves heard evidence', async ({
  page,
  context,
}) => {
  const bridgeSecret = process.env.TEACHER_VOICE_BRIDGE_SECRET;
  test.skip(
    !bridgeSecret || !process.env.TEACHER_VOICE_WS_URL,
    'Run with the voice test gateway configuration.',
  );
  await context.grantPermissions(['microphone']);
  const request = page.request;
  const prefix = '/api/teacher-training/';
  const post = async (path: string, data: object, headers?: Record<string, string>) => {
    const response = await request.post(prefix + path, { data, headers });
    const result = await response.json();
    expect(response.ok(), JSON.stringify(result)).toBeTruthy();
    return result.data;
  };
  const { data: status } = await (await request.get(prefix + 'voice-status')).json();
  expect(status.configured).toBe(true);
  const project = await post('projects', {
    title: '实时点名验收',
    grade: '高一',
    scope: '方程',
    clientRequestId: randomUUID(),
  });
  await expect(
    await request.patch(prefix + `drafts/${project.id}`, {
      data: {
        expectedRevision: 0,
        content: {
          objectives: '',
          priorKnowledge: '',
          keyPoints: '',
          process: '讲解分母非零',
          exercises: '',
          notes: '',
          segments: [],
          sources: [],
        },
      },
    }),
  ).toBeOK();
  const material = await post(`drafts/${project.id}/confirm`, { expectedRevision: 1 });
  const config = await post('class-configs', {
    projectId: project.id,
    template: 'mixed',
    students: [
      { id: 'lin', name: '小林', expression: 'responsive', priorKnowledge: '', misconceptions: [] },
      { id: 'wang', name: '小王', expression: 'reserved', priorKnowledge: '', misconceptions: [] },
      ...['liu', 'chen', 'zhou'].map((id) => ({
        id,
        name: id,
        expression: 'responsive',
        priorKnowledge: '',
        misconceptions: [],
      })),
    ],
    clientRequestId: randomUUID(),
  });
  const session = await post('sessions', {
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'mixed',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 15,
    clientRequestId: randomUUID(),
  });
  const providers: Provider[] = [];
  class Provider extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    micFrames = 0;
    generations = 0;
    constructor(
      readonly role: string,
      readonly studentId?: string,
    ) {
      super();
    }
    send(data: string) {
      const message = JSON.parse(data);
      if (message.type === 'session.update')
        queueMicrotask(() => this.receive({ type: 'session.updated' }));
      if (message.type === 'input_audio_buffer.commit')
        queueMicrotask(() => this.receive({ type: 'input_audio_buffer.committed' }));
      if (message.type === 'response.create') this.generations++;
      if (message.type === 'input_audio_buffer.append') this.micFrames++;
    }
    receive(message: object) {
      this.emit('message', Buffer.from(JSON.stringify(message)));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close');
    }
  }
  let classroomConnections = 0;
  let questionHands = { revision: 1, students: ['lin', 'wang'] };
  await page.routeWebSocket('**/voice', (route) => {
    classroomConnections++;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string) => route.send(data),
      close() {
        if (this.readyState !== 1) return;
        this.readyState = 3;
        void route.close({ code: 1000 });
      },
    });
    route.onMessage((data) => socket.emit('message', Buffer.from(data), typeof data !== 'string'));
    route.onClose(() => {
      socket.readyState = 3;
      socket.emit('close');
    });
    connectVoiceClient(socket, {
      origin: new URL(page.url()).origin,
      bridge: async (body: { action: string }) => {
        // This browser regression never calls the paid understanding model.
        // Semantic question formation is exercised with the real service in Vitest.
        if (body.action === 'room-warm') return { ready: true };
        if (body.action === 'room-observe') return { accepted: false, hands: [] };
        if (body.action === 'room-speech') {
          // Model classification itself has dedicated tests; force the teacher-priority path.
          const command = body as unknown as { inputId: string; ticket: string };
          await post(
            'voice-bridge',
            { action: 'room-input', ticket: command.ticket, inputId: command.inputId },
            { 'x-training-voice-secret': bridgeSecret! },
          );
          return { held: false };
        }
        const data = await post('voice-bridge', body, { 'x-training-voice-secret': bridgeSecret! });
        // Drive the card projection deterministically. Semantic transitions are
        // verified separately through room-observe with the service test fixture.
        if (body.action === 'room-claim' || body.action === 'room-sync')
          return { ...data, questionHands: { ...questionHands, sampledAt: Date.now() } };
        return data;
      },
      connectProvider: ({ role, studentId }: { role: string; studentId?: string }) => {
        const provider = new Provider(role, studentId);
        providers.push(provider);
        queueMicrotask(() => provider.emit('open'));
        return provider;
      },
    });
  });
  // Compile the classroom and re-warm its API before browser requests use short UI timeouts.
  await expect(async () => {
    await expect(
      await request.get(`/teacher-training/sessions/${session.id}/classroom`, { timeout: 120000 }),
    ).toBeOK();
  }).toPass({ timeout: 180000, intervals: [2000] });
  await expect(await request.get(prefix + `sessions/${session.id}`, { timeout: 120000 })).toBeOK();
  await page.goto(`/teacher-training/sessions/${session.id}/classroom`);
  // The access-code and classroom bundles can compile after initial navigation.
  await expect(page.getByRole('button', { name: '开始课堂' })).toBeVisible({ timeout: 120_000 });
  const tickets: Record<string, unknown>[] = [];
  await page.route('**/classroom-voice-ticket', async (route) => {
    tickets.push(route.request().postDataJSON());
    await route.continue();
  });
  await page.getByRole('button', { name: '开始课堂' }).click();
  const panel = page.getByLabel('全班实时通话');
  await expect(panel).toContainText('5/5 人在线');
  expect(tickets[0].participation).toBe('proactive');
  await expect(page.getByRole('button', { name: '连接全班', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /全班语音[开关]/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '结束收听', exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '学生实时参与方式' })).toHaveCount(0);
  await page.screenshot({
    path: '.local-logs/auto-classroom-20261128/classroom-desktop.png',
    fullPage: true,
  });
  await expect.poll(() => providers.length).toBe(6);
  await expect.poll(() => providers.every((provider) => provider.micFrames > 0)).toBe(true);
  const listener = providers.find((provider) => provider.role === 'teacher-asr')!;
  await page.getByRole('button', { name: '静音麦克风', exact: true }).click();
  await expect(panel).toContainText('麦克风已静音');
  await expect(panel).not.toContainText('麦克风已开启');
  const mutedFrames = listener.micFrames;
  await expect.poll(() => listener.micFrames).toBeGreaterThan(mutedFrames);
  await page.getByRole('button', { name: '开启麦克风', exact: true }).click();
  expect(classroomConnections).toBe(1);
  const worker = (id: string) => providers.filter((provider) => provider.studentId === id).at(-1)!;
  const lin = page.getByRole('button', { name: '点名小林', exact: true });
  const wang = page.getByRole('button', { name: '点名小王', exact: true });
  await expect(lin.getByTitle('有疑问')).toBeVisible();
  await expect(wang.getByTitle('有疑问')).toBeVisible();
  await expect(lin).toHaveAttribute('data-hand', 'true');
  await lin.click();
  await expect(lin.getByTitle('有疑问')).toBeVisible();
  const start = (item: string) =>
    listener.receive({ type: 'input_audio_buffer.speech_started', item_id: item });
  const ask = async (item: string, studentId: string) => {
    const before = worker(studentId).generations;
    listener.receive({ type: 'input_audio_buffer.speech_stopped', item_id: item });
    listener.receive({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: item,
      transcript: `教师提问 ${item}`,
    });
    await expect.poll(() => worker(studentId).generations).toBeGreaterThan(before);
  };
  const answer = (studentId: string, id: string, ms: number) => {
    const provider = worker(studentId);
    provider.receive({ type: 'response.created', response: { id } });
    provider.receive({
      type: 'response.audio.delta',
      response_id: id,
      delta: Buffer.alloc(48 * ms).toString('base64'),
    });
    provider.receive({
      type: 'response.audio_transcript.done',
      response_id: id,
      transcript: `学生语音 ${id}`,
    });
    provider.receive({ type: 'response.done', response: { id, status: 'completed' } });
  };
  start('第一轮');
  await ask('第一轮', 'lin');
  await expect(lin).toContainText('正在组织回答');
  await expect(lin).toHaveAttribute('data-speaking', 'false');
  answer('lin', 'cut', 1800);
  await expect(panel).toContainText('学生正在回答');
  await expect(lin).toHaveAttribute('data-speaking', 'true');
  await expect(wang).toHaveAttribute('data-speaking', 'false');
  await page.waitForTimeout(220);
  const framesBeforeHold = listener.micFrames;
  start('第二轮');
  await expect(panel).toContainText(/正在听老师介入|正在听你说话/);
  await expect(lin).toHaveAttribute('data-speaking', 'false');
  await expect(lin.getByTitle('有疑问')).toBeVisible();
  await expect.poll(() => listener.micFrames).toBeGreaterThan(framesBeforeHold);
  await expect
    .poll(() => providers.filter((provider) => provider.studentId === 'lin').length)
    .toBe(2);
  await expect(lin).toContainText('举手 · 有疑问');
  await lin.click();
  await ask('第二轮', 'lin');
  answer('lin', 'complete', 150);
  const events = async () =>
    (await (await request.get(prefix + `sessions/${session.id}/runtime`)).json()).data.events;
  await expect
    .poll(async () =>
      (await events()).some(
        (event: { type: string; payload: { text?: string } }) =>
          event.type === 'student_speech' && event.payload.text === '学生语音 complete',
      ),
    )
    .toBe(true);
  await expect(lin.getByTitle('有疑问')).toBeVisible();
  questionHands = { revision: 2, students: ['wang'] };
  await expect(lin.getByTitle('有疑问')).toHaveCount(0);
  await expect(lin).toHaveAttribute('data-hand', 'false');
  await expect(wang.getByTitle('有疑问')).toBeVisible();

  await page.getByRole('button', { name: '点名小王' }).click();
  await expect.poll(() => worker('wang').generations).toBe(1);
  answer('wang', 'wang-complete', 150);
  await expect
    .poll(async () =>
      (await events()).some(
        (event: { type: string; payload: { studentId?: string } }) =>
          event.type === 'student_speech' && event.payload.studentId === 'wang',
      ),
    )
    .toBe(true);
  expect(classroomConnections).toBe(1);
  const micFrames = listener.micFrames;
  await page.getByRole('button', { name: '白板', exact: true }).click();
  await expect(panel).toBeVisible();
  await expect.poll(() => listener.micFrames).toBeGreaterThan(micFrames);
  expect(classroomConnections).toBe(1);
  await expect(page.getByRole('button', { name: '收回发言', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: '补充文字', exact: true }).click();
  const input = page.getByRole('textbox', { name: '教师课堂发言' });
  await input.fill('补充：这里的分母必须不等于零。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect
    .poll(async () =>
      (await events()).some(
        (event: { payload: { text?: string; input?: string } }) =>
          event.payload.text === '补充：这里的分母必须不等于零。' && event.payload.input === 'text',
      ),
    )
    .toBe(true);
  expect(classroomConnections).toBe(1);
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: '继续课堂', exact: true }).click();
  await expect(panel).toContainText('5/5 人在线');
  expect(classroomConnections).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: '.local-logs/auto-classroom-20261128/classroom-mobile.png',
    fullPage: true,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: '结束课堂', exact: true }).click();
  await page.getByRole('button', { name: '确认结束', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看本轮记录', exact: true })).toBeVisible();
  await page.goto(`/teacher-training?project=${project.id}&tab=records&session=${session.id}`);
  await expect(page.getByLabel('课堂事件记录')).toContainText('学生语音被打断');
  await expect(page.getByLabel('课堂事件记录')).toContainText('打断前约播放');
  await expect(page.getByLabel('课堂事件记录')).toContainText('学生语音 complete');
  await expect(page.getByLabel('课堂事件记录')).not.toContainText('学生语音 cut');
});
