import { test, expect } from '@playwright/test';

test('a failed refresh after a committed teacher message does not invite a duplicate submission', async ({
  page,
}) => {
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post('/api/teacher-training/' + path, { data });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  };
  const key = () => crypto.randomUUID();
  const project = await post('projects', {
    title: '保存刷新故障回归',
    grade: '高中',
    scope: '椭圆',
    clientRequestId: key(),
  });
  const saved = await page.request.patch('/api/teacher-training/drafts/' + project.id, {
    data: {
      expectedRevision: 0,
      content: {
        objectives: '',
        priorKnowledge: '',
        keyPoints: '',
        process: '椭圆试讲',
        exercises: '',
        notes: '',
        segments: [],
        sources: [],
      },
    },
  });
  expect(saved.ok()).toBe(true);
  const material = await post('drafts/' + project.id + '/confirm', { expectedRevision: 1 });
  const config = await post('class-configs', {
    projectId: project.id,
    template: 'mixed',
    clientRequestId: key(),
    students: [
      { id: 'lin', name: '小林', priorKnowledge: '', expression: 'responsive', misconceptions: [] },
    ],
  });
  const session = await post('sessions', {
    projectId: project.id,
    materialVersionId: material.id,
    classConfigVersionId: config.id,
    inputMode: 'text',
    assistance: 'independent',
    scope: 'full',
    plannedMinutes: 10,
    clientRequestId: key(),
  });
  await page.route('**/sessions/' + session.id + '/react', (route) =>
    route.fulfill({
      status: 502,
      json: { code: 'STUDENT_GENERATION_FAILED', message: '受控模型失败' },
    }),
  );
  let failNextRead = false;
  await page.route('**/sessions/' + session.id + '/runtime', (route) => {
    if (!failNextRead) return route.continue();
    failNextRead = false;
    return route.fulfill({
      status: 503,
      json: { code: 'STORAGE_UNAVAILABLE', message: '受控刷新失败' },
    });
  });
  await page.goto('/teacher-training/sessions/' + session.id + '/classroom');
  await page.getByRole('button', { name: '开始课堂', exact: true }).click();
  const input = page.getByLabel('教师课堂发言');
  await expect(input).toBeEnabled();
  failNextRead = true;
  await input.fill('这段发言只能保存一次。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  const persisted = await page.request.get('/api/teacher-training/sessions/' + session.id);
  const events = (await persisted.json()).data.events as {
    type: string;
    payload: { text?: string };
  }[];
  expect(
    events.filter((e) => e.type === 'teacher_text' && e.payload.text === '这段发言只能保存一次。'),
  ).toHaveLength(1);
});
