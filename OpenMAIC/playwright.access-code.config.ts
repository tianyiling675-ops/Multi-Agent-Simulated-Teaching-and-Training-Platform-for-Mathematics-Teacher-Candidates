import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e/tests',
  testMatch: 'access-code-first-login.spec.ts',
  timeout: 30_000,
  workers: 1,
  retries: 0,
  outputDir: '.local-logs/access-code-regression',
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    channel: 'msedge',
    baseURL: process.env.ACCESS_CODE_TEST_BASE_URL || 'http://127.0.0.1:3000',
    screenshot: 'only-on-failure',
  },
});
