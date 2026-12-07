import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { emptyMaterial } from '../../lib/teacher-training/contracts';
import { initialStudent } from '../../lib/teacher-training/class-form';

test('students scroll inside their own area while the assistant slot stays fixed', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/teacher-training/sessions/*/react', (route) =>
    route.fulfill({
      status: 502,
      json: { code: 'STUDENT_GENERATION_FAILED', message: '布局验收：跳过模型生成' },
    }),
  );
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post('/api/teacher-training/' + path, { data });
    await expect(response).toBeOK();
    return (await response.json()).data;
  };
  const project = await post('projects', {
    title: '学生滚动与助教区域验收',
    grade: '高二',
    scope: '布局验收',
    clientRequestId: randomUUID(),
  });
  const draft = await page.request.patch(`/api/teacher-training/drafts/${project.id}`, {
    data: { expectedRevision: 0, content: { ...emptyMaterial(), process: '讨论椭圆。' } },
  });
  await expect(draft).toBeOK();
  const material = await post(`drafts/${project.id}/confirm`, { expectedRevision: 1 });
  const sessionWithStudents = async (count: number) => {
    const config = await post('class-configs', {
      projectId: project.id,
      template: 'mixed',
      students: Array.from({ length: count }, (_, index) => initialStudent('mixed', index)),
      clientRequestId: randomUUID(),
    });
    return post('sessions', {
      projectId: project.id,
      materialVersionId: material.id,
      classConfigVersionId: config.id,
      inputMode: 'text',
      assistance: 'coached',
      scope: 'full',
      plannedMinutes: 15,
      clientRequestId: randomUUID(),
    });
  };
  const session = await sessionWithStudents(8);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/teacher-training/sessions/${session.id}/classroom`);
  const row = page.getByRole('region', { name: '虚拟学生列表', exact: true });
  const assistant = page.getByRole('complementary', { name: 'AI 助教小矩' });
  const cameraPanel = page.getByRole('region', { name: '试讲表情分析' });
  await expect(row.getByRole('button')).toHaveCount(8);
  await expect(assistant).toContainText('AI 助教 · 小矩');
  await expect
    .poll(() =>
      assistant
        .getByRole('img', { name: 'AI 助教小矩', exact: true })
        .evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBeGreaterThan(0);
  const rowBox = (await row.boundingBox())!;
  const third = (await page.getByRole('button', { name: '点名小陈', exact: true }).boundingBox())!;
  const fourth = (await page.getByRole('button', { name: '点名小许', exact: true }).boundingBox())!;
  const cameraBefore = (await cameraPanel.boundingBox())!;
  const assistantBefore = (await assistant.boundingBox())!;
  expect(third.x + third.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
  expect(fourth.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width);
  expect(assistantBefore.y).toBeGreaterThanOrEqual(cameraBefore.y + cameraBefore.height - 2);
  for (const name of ['小林', '小周', '小陈']) {
    await expect
      .poll(() =>
        row
          .getByRole('img', { name: `${name}的头像`, exact: true })
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
  }
  await page.getByRole('button', { name: '开始课堂', exact: true }).click();
  await expect(page.getByRole('button', { name: '点名小林', exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('students-and-assistant-desktop.png') });

  await page.getByRole('button', { name: '向右查看学生' }).click();
  await expect.poll(() => row.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect
    .poll(async () => {
      const card = (await page
        .getByRole('button', { name: '点名小许', exact: true })
        .boundingBox())!;
      return card.x >= rowBox.x && card.x + card.width <= rowBox.x + rowBox.width;
    })
    .toBe(true);
  expect((await assistant.boundingBox())!.x).toBe(assistantBefore.x);
  const realtime = page.getByRole('button', { name: '实时点名开', exact: true });
  if (await realtime.count()) await realtime.click();
  await page.getByRole('button', { name: '点名小许', exact: true }).click();
  await expect(page.getByRole('button', { name: '点名小许', exact: true })).toContainText(
    '在听你讲课',
  );
  await expect
    .poll(async () => {
      const detailResponse = await page.request.get(`/api/teacher-training/sessions/${session.id}`);
      const detail = (await detailResponse.json()).data;
      return detail.events.some(
        (event: { type: string; payload: { studentId?: string } }) =>
          event.type === 'call_on' && event.payload.studentId === 'student_4',
      );
    })
    .toBe(true);
  await page.getByRole('button', { name: '向右查看学生' }).click();
  await row.getByRole('button', { name: '点名小叶', exact: true }).focus();
  await expect
    .poll(() =>
      row.evaluate(
        (element) => element.scrollLeft + element.clientWidth >= element.scrollWidth - 3,
      ),
    )
    .toBe(true);
  expect((await assistant.boundingBox())!.x).toBe(assistantBefore.x);
  await page.screenshot({ path: testInfo.outputPath('students-and-assistant-scrolled.png') });

  for (const [width, height] of [
    [1600, 600],
    [1440, 680],
    [1280, 600],
    [1024, 900],
    [820, 900],
    [390, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const camera = page.getByRole('region', { name: '试讲表情分析' });
    const preview = camera.locator('video').locator('..');
    const label = camera.getByText('摄像头设备', { exact: true });
    const previewBox = (await preview.boundingBox())!;
    const labelBox = (await label.boundingBox())!;
    // In the stacked camera panel, preview and controls must occupy separate rows.
    if (labelBox.x < previewBox.x + previewBox.width) {
      expect(previewBox.y + previewBox.height).toBeLessThanOrEqual(labelBox.y);
    }
    const select = camera.getByLabel('摄像头设备');
    await select.scrollIntoViewIfNeeded();
    expect(
      await select.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === element;
      }),
    ).toBe(true);
    const cameraButton = camera.getByRole('button', { name: '开启摄像头并分析表情' });
    await cameraButton.scrollIntoViewIfNeeded();
    expect(
      await cameraButton.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
        );
      }),
    ).toBe(true);
    await row.evaluate((element) => {
      element.scrollLeft = 0;
    });
    const left = (await row.boundingBox())!;
    const assistantBox = (await assistant.boundingBox())!;
    const cameraBox = (await camera.boundingBox())!;
    expect(left.width).toBeGreaterThan(100);
    expect(assistantBox.y).toBeGreaterThanOrEqual(cameraBox.y + cameraBox.height - 2);
    expect(assistantBox.x + assistantBox.width).toBeLessThanOrEqual(width + 1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await row.getByRole('button', { name: '点名小叶', exact: true }).focus();
    await expect.poll(() => row.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    expect((await assistant.boundingBox())!.x).toBe(assistantBox.x);
    await page.screenshot({
      path: testInfo.outputPath(`students-and-assistant-${width}-${height}.png`),
      fullPage: true,
    });
  }
  // A small class still leaves the assistant column reserved and displays live Xiaoju bubble hints.
  const single = await sessionWithStudents(1);
  let dismissed = false;
  await page.route(`**/api/teacher-training/sessions/${single.id}/assistant-hints*`, (route) => {
    if (route.request().method() === 'PATCH') dismissed = true;
    return route.fulfill({
      status: 200,
      json: {
        data: {
          revision: dismissed ? 2 : 1,
          processedSeq: 2,
          desiredSeq: 2,
          pending: false,
          analyzing: false,
          failed: false,
          hints: [
            {
              id: 'hint_demo_1',
              sessionId: single.id,
              eventId: 'evt_demo_1',
              seq: 2,
              category: 'math_error',
              confidence: 'high',
              title: '开口方向疑似口误',
              quote: '二次项系数小于零时开口向上',
              detail: '刚才表述为“系数小于零时开口向上”，与二次函数性质相反，疑似口误，请核对。',
              suggestion: '可顺手结合图像口头更正为“小于零时开口向下”。',
              createdAt: new Date().toISOString(),
              ...(dismissed ? { dismissedAt: new Date().toISOString() } : {}),
            },
          ],
        },
        requestId: 'demo',
        revision: 1,
      },
    });
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/teacher-training/sessions/${single.id}/classroom`);
  await expect(row.getByRole('button')).toHaveCount(1);
  await expect(assistant).toBeVisible();
  await expect(assistant).toContainText('开口方向疑似口误');
  await page.screenshot({ path: testInfo.outputPath('xiaoju-speaking-bubble-desktop.png') });
  await assistant.getByRole('button', { name: '知道了' }).click();
  await expect(assistant).not.toContainText('开口方向疑似口误');
  await expect(page.getByRole('group', { name: '切换可见学生' })).toHaveCount(0);
  expect(errors).toEqual([]);
});
