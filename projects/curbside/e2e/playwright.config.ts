import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// On headless Linux boxes without root `playwright install-deps`, pick up user-space libs if present.
if (process.platform === 'linux') {
  const localChromiumDeps = path.join(os.homedir(), '.local/opt/chromium-deps/usr/lib/x86_64-linux-gnu');
  if (fs.existsSync(localChromiumDeps)) {
    const current = process.env.LD_LIBRARY_PATH ?? '';
    if (!current.split(':').includes(localChromiumDeps)) {
      process.env.LD_LIBRARY_PATH = current ? `${localChromiumDeps}:${current}` : localChromiumDeps;
    }
  }
}

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  outputDir: './test-results',
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: './playwright-report' }],
  ],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'e2e',
      testMatch: /.*\.spec\.ts$/,
      testIgnore: /snapshot.*\.spec\.ts$/i,
    },
    {
      name: 'snapshots',
      testMatch: /snapshot.*\.spec\.ts$/i,
    },
  ],
});
