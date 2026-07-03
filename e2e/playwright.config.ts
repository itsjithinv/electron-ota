import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  // Each test drives its own Electron instance through multiple launches;
  // parallel Electron apps fight over focus and slow CI down.
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['list'], ['github']] : [['list']],
});
