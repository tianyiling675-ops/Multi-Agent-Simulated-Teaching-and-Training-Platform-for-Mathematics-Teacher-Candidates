import { expect, test } from '@playwright/test';

test('first access-code login initializes the workspace before creating a preparation', async ({
  page,
}) => {
  let authenticated = false;
  let submitted: Record<string, unknown> | undefined;
  await page.route('**/api/access-code/status', (route) =>
    route.fulfill({ json: { success: true, enabled: true, authenticated } }),
  );
  await page.route('**/api/access-code/verify', (route) => {
    authenticated = true;
    return route.fulfill({ json: { success: true, valid: true } });
  });
  await page.route('**/api/teacher-training/**', async (route) => {
    if (!authenticated)
      return route.fulfill({ status: 401, json: { error: 'Access code required' } });
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/capabilities'))
      return route.fulfill({
        json: { data: { storage: 'postgres', identity: 'device', available: [], pending: [] } },
      });
    if (path.endsWith('/overview'))
      return route.fulfill({
        json: { data: { projects: [], recentSessions: [], resumeSession: null } },
      });
    if (path.endsWith('/projects') && route.request().method() === 'POST') {
      submitted = route.request().postDataJSON();
      // Stop before creating any production data; the request itself is the assertion.
      return route.fulfill({ status: 503, json: { message: '已捕获回归测试提交' } });
    }
    return route.fulfill({ status: 404, json: { message: 'Unexpected test request' } });
  });

  await page.goto('/teacher-training');
  const loginHeading = page.getByRole('heading', { name: /请输入访问码|Enter Access Code/ });
  const codeInput = page.locator('input[type="password"]');
  await expect(loginHeading).toBeVisible();
  await codeInput.fill('regression-only-code');
  await codeInput.press('Enter');
  await expect(loginHeading).toBeHidden();
  await page.getByRole('button', { name: '新建课题', exact: true }).click();
  await page.getByLabel('课题名称').fill('基本不等式');
  await page.getByLabel('学段与年级').fill('高中一年级');
  await page.getByLabel('本次教学范围').fill('讲清楚基本不等式的概念');
  await expect(page.getByRole('button', { name: '创建备课' })).toBeEnabled();
  await page.getByRole('button', { name: '创建备课' }).click();
  await expect.poll(() => submitted?.title).toBe('基本不等式');
  expect(submitted).toMatchObject({ grade: '高中一年级', scope: '讲清楚基本不等式的概念' });
  expect(submitted?.clientRequestId).toEqual(expect.any(String));
});

test('a new browser creates and reloads a real preparation after first login', async ({ page }) => {
  test.skip(!process.env.ACCESS_CODE, 'Requires the deployment access code in the test process.');
  // Use the real authentication API without entering the deployment secret in the UI.
  await page.route('**/api/access-code/verify', async (route) => {
    const response = await route.fetch({
      postData: JSON.stringify({ code: process.env.ACCESS_CODE }),
    });
    await route.fulfill({ response });
  });
  await page.goto('/teacher-training');
  await expect(page.getByRole('heading', { name: /请输入访问码|Enter Access Code/ })).toBeVisible();
  await page.locator('input[type="password"]').fill('browser-regression-probe');
  await page.locator('input[type="password"]').press('Enter');
  await expect(page.getByText('服务器保存 · 当前设备身份')).toBeVisible();
  await page.getByRole('button', { name: '新建课题', exact: true }).click();
  const title = '首次登录回归检查 · 基本不等式';
  await page.getByLabel('课题名称').fill(title);
  await page.getByLabel('学段与年级').fill('高中一年级');
  await page.getByLabel('本次教学范围').fill('讲清楚基本不等式的概念');
  await page.getByRole('button', { name: '创建备课' }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '教学过程', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
});
