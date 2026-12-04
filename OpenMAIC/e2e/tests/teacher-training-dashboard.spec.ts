import { test, expect } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { SqliteTrainingStore } from '../../lib/teacher-training/sqlite-store';
import { TrainingService, appendEvent } from '../../lib/teacher-training/service';
import { ReviewReportService } from '../../lib/teacher-training/report-service';
import { emptyMaterial } from '../../lib/teacher-training/contracts';
import { blankSlide } from '../../lib/teacher-training/slides';

test('dashboard uses actual ledger, persists controlled analysis, exports Word, prints and starts a rehearsal', async ({
  page,
  context,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const boot = await page.request.get('/api/teacher-training/capabilities');
  expect(boot.ok()).toBe(true);
  const cookie = (await context.cookies()).find((entry) => entry.name === 'training_identity')!;
  const owner = `device:${createHash('sha256').update(cookie.value).digest('hex')}`;
  // Isolated acceptance DB only. Fixture events are explicitly synthetic; no test endpoint ships.
  const store = new SqliteTrainingStore('data/teacher-classroom-acceptance.sqlite');
  try {
    const service = new TrainingService(store, owner);
    const project = await service.createProject({
      title: '一次函数的概念与图象',
      grade: '初中八年级',
      scope: '定义与反例',
      clientRequestId: randomUUID(),
    });
    const canvas = blankSlide('page_one');
    canvas.elements.push({
      id: 'title',
      type: 'text',
      left: 80,
      top: 60,
      width: 800,
      height: 100,
      rotate: 0,
      content: '<p>当时展示：一次函数与反例</p>',
      defaultFontName: 'Noto Sans SC',
      defaultColor: '#29483b',
    });
    await service.saveDraft(project.id, {
      expectedRevision: 0,
      content: {
        ...emptyMaterial(),
        objectives: '能依据次数和系数判断一次函数。',
        process: '情境引入、定义、反例与理解检查',
        pages: [{ id: 'page_one', title: '一次函数', canvas, source: 'edited' }],
      },
    });
    const material = await service.confirmDraft(project.id, { expectedRevision: 1 });
    const config = await service.createClass({
      projectId: project.id,
      template: 'mixed',
      clientRequestId: randomUUID(),
      students: ['小林', '小周', '小陈', '小许', '小赵'].map((name, index) => ({
        id: `student_${index}`,
        name,
        expression: 'responsive',
        priorKnowledge: '',
        misconceptions: [],
      })),
    });
    const session = await service.createSession({
      projectId: project.id,
      materialVersionId: material.id,
      classConfigVersionId: config.id,
      inputMode: 'mixed',
      assistance: 'independent',
      scope: 'full',
      plannedMinutes: 15,
      clientRequestId: randomUUID(),
    });
    const base = Date.now() - 816000;
    let questionId = '',
      answerId = '',
      voiceId = '';
    await store.update(owner, (state) => {
      const current = state.sessions[session.id];
      const add = (
        seconds: number,
        type: string,
        payload = {},
        actor: 'teacher' | 'student' = 'teacher',
      ) => {
        const event = appendEvent(state, current, randomUUID(), type, payload, actor);
        event.receivedAt = event.occurredAt = new Date(base + seconds * 1000).toISOString();
        return event.id;
      };
      add(0, 'start');
      add(1, 'page_exposure', { pageId: 'page_one' });
      add(30, 'teacher_text', { text: '我们先看水费与用水量的关系。', intent: 'explain' });
      add(100, 'teacher_text', { text: '这个函数为什么是一次函数？', intent: 'question' });
      add(
        108,
        'student_speech',
        { text: '因为最高次数是一次。', studentId: 'student_1', turnId: 'turn_1' },
        'student',
      );
      add(180, 'pause');
      add(240, 'resume');
      questionId = add(360, 'teacher_text', {
        text: '只要有 x，就是一次函数吗？',
        intent: 'question',
      });
      answerId = add(
        402,
        'student_speech',
        { text: '只要有 x，就是一次函数。', studentId: 'student_0', turnId: 'turn_2' },
        'student',
      );
      add(410, 'teacher_text', { text: '还要看 x 的次数，应该是一次。', intent: 'explain' });
      voiceId = add(580, 'teacher_text', {
        text: '你能举出一个反例吗？',
        input: 'asr',
        voice: { callId: 'test-voice' },
      });
      add(
        601,
        'student_speech',
        { text: 'y 等于 x 的平方不符合条件。', studentId: 'student_2', turnId: 'turn_3' },
        'student',
      );
      add(700, 'teacher_text', { text: '请解释系数为零时为什么不行。', intent: 'check' });
      add(
        710,
        'student_speech',
        { text: '系数为零就是常数函数。', studentId: 'student_3', turnId: 'turn_4' },
        'student',
      );
      add(816, 'end');
      current.status = 'ended';
      current.endedAt = new Date(base + 816000).toISOString();
    });
    const before = await service.getSession(session.id);
    let modelCalls = 0;
    const reports = new ReviewReportService(store, owner);
    await page.route('**/api/teacher-training/sessions/*/report', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      modelCalls++;
      const report = await reports.generate(
        session.id,
        route.request().postDataJSON(),
        async () =>
          JSON.stringify({
            summary: '情境引入有具体内容，可进一步追问学生的判断理由。',
            dimensions: ['content', 'method', 'performance', 'effect'].map((id) => ({
              id,
              status: id === 'performance' ? 'insufficient' : 'review',
              note:
                id === 'performance'
                  ? '缺少可回听音频，暂不判断口语表现。'
                  : '结合提问和回答复核教学过程。',
              eventIds: id === 'performance' ? [] : [questionId, answerId],
            })),
            findings: [
              {
                kind: 'improvement',
                title: '追问学生的判断依据',
                note: '在学生回答之后，请他举一个反例。',
                eventIds: [answerId],
                practice: '先问你为什么这样想，再请学生举反例。',
              },
            ],
            classifications: [{ eventId: voiceId, intent: 'check' }],
          }),
        new AbortController().signal,
        'controlled-e2e-model',
      );
      return route.fulfill({ json: { data: report } });
    });
    await page.goto(`/teacher-training?project=${project.id}&tab=records&session=${session.id}`);
    await expect(page.getByRole('heading', { name: '本次试讲仪表盘' })).toBeVisible();
    await expect(page.locator('[data-review-dashboard]')).toContainText('12:36');
    await expect(page.locator('[data-review-dashboard]')).toContainText('4 / 5 人');
    await expect(page.locator('[data-review-dashboard]')).toContainText('1 条教师发言待分类');
    await expect(page.getByRole('button', { name: '生成本轮分析', exact: true })).toBeEnabled();
    expect(modelCalls).toBe(0);
    await page.getByRole('button', { name: /^06:42 学生回答/ }).click();
    await expect(page.getByLabel('选中课堂片段')).toContainText('只要有 x，就是一次函数。');
    await page.getByRole('button', { name: '查看当时的课件与板书', exact: false }).click();
    await expect(page.getByRole('dialog')).toContainText('当时展示：一次函数与反例');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '生成本轮分析', exact: true }).click();
    await expect(page.getByRole('button', { name: '重新生成分析', exact: true })).toBeVisible();
    await expect(page.locator('[data-review-dashboard]')).toContainText(
      'AI 识别提问 0 次、检查 1 次',
    );
    expect(modelCalls).toBe(1);
    await page.reload();
    await expect(page.getByRole('button', { name: '重新生成分析', exact: true })).toBeVisible();
    await expect(page.locator('[data-review-dashboard]')).toContainText('追问学生的判断依据');
    expect(modelCalls).toBe(1);
    await page.getByRole('button', { name: /^06:42 学生回答/ }).click();
    await page.screenshot({ path: testInfo.outputPath('dashboard-desktop.png'), fullPage: true });
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载 Word 报告', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/本轮报告\.docx$/);
    const zip = await JSZip.loadAsync(await readFile((await download.path())!));
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(
      Object.keys(zip.files).some(
        (name) => name.startsWith('word/media/') && name.endsWith('.png'),
      ),
    ).toBe(true);
    expect(xml).toContain('12:36');
    expect(xml).toContain('追问学生的判断依据');
    expect(xml).toContain('controlled-e2e-model');
    await page.emulateMedia({ media: 'print' });
    await page.screenshot({ path: testInfo.outputPath('dashboard-print.png'), fullPage: true });
    await page.emulateMedia({ media: 'screen' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: testInfo.outputPath('dashboard-mobile.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
      true,
    );
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.getByRole('button', { name: '小林 1 轮回答，查看记录', exact: true }).click();
    await expect(page.getByLabel('课堂事件记录')).toContainText('只要有 x，就是一次函数。');
    await page.getByRole('button', { name: '评价与反馈', exact: true }).click();
    await expect(page.getByText('本轮已保存分析', { exact: true })).toBeVisible();
    expect(await service.getSession(session.id)).toEqual(before);
    await page.getByRole('button', { name: '本轮概览', exact: true }).click();
    await page.getByRole('button', { name: /^06:42 学生回答/ }).click();
    await page.getByRole('button', { name: '重练这段 · 5 分钟', exact: false }).click();
    await expect(page).toHaveURL(/\/sessions\/[^/]+\/classroom/, { timeout: 120_000 });
    expect(errors).toEqual([]);
  } finally {
    store.close();
  }
});
