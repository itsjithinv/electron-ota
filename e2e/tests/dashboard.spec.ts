import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';
import { chromium } from 'playwright';

import {
  loadConfig,
  runCloudSetup,
  runCloudUpdate,
  runInit,
  runLogin,
  saveConfig,
  type CliContext,
} from 'electron-ota';

import { ADMIN_TOKEN, startCloudApi } from '../helpers/cloud-server';
import { rendererFiles } from '../helpers/publish';

const dashboardDist = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../apps/dashboard/dist',
);

/**
 * Phase 5 exit gate — the bad-deploy drill, in a real browser against a real
 * server: publish a broken update to preview at 10%, watch failures appear on
 * the dashboard, click Roll back (confirm + required reason), and verify
 * devices stop receiving the bad update.
 */
test('bad-deploy drill: failures appear, rollback button recovers the channel', async () => {
  const api = await startCloudApi({ dashboardDir: dashboardDist });
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dash-project-'));
  const cli: CliContext = { cwd: projectDir, env: {}, log: () => {} };
  const browser = await chromium.launch();

  try {
    // --- Developer: project setup + a GOOD v1 on preview at 100%.
    await runInit({ project: 'acme', runtime: 'runtime-7' }, cli);
    const config = await loadConfig(cli);
    config.cloud = { apiUrl: api.url };
    await saveConfig(cli, config);
    await runLogin({ token: ADMIN_TOKEN }, cli);
    await runCloudSetup(cli);

    const rendererDir = path.join(projectDir, 'dist', 'renderer');
    for (const [name, content] of Object.entries(rendererFiles('v1', 'healthy'))) {
      const file = path.join(rendererDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    const v1 = await runCloudUpdate({ channel: 'preview', rendererVersion: '1.0.0' }, cli);

    // --- Fleet: 40 devices adopt v1.
    const fleet = Array.from({ length: 40 }, (_, i) => `drill-device-${i}`);
    const ingestToken = await fetchIngestToken(api.url, 'acme');
    await simulateFleetCheckIn(api.url, fleet, v1.updateId);
    await postEvents(
      api.url,
      fleet.map((deviceId) => event(deviceId, v1.updateId, 'promoted')),
      ingestToken,
    );

    // --- Developer: the BROKEN v2 goes out at 10%.
    await fs.writeFile(
      path.join(rendererDir, 'assets', 'app.js'),
      'document.title="broken";/* never healthy */',
    );
    const v2 = await runCloudUpdate(
      { channel: 'preview', rendererVersion: '1.0.1-broken', rollout: 10 },
      cli,
    );

    // --- Fleet: devices inside the 10% try v2, fail boot twice, roll back.
    const victims = await devicesServed(api.url, fleet, v2.updateId);
    expect(victims.length).toBeGreaterThan(0); // ~4 of 40
    expect(victims.length).toBeLessThan(20);
    for (const deviceId of victims) {
      await postEvents(
        api.url,
        [
          event(deviceId, v2.updateId, 'staged'),
          event(deviceId, v2.updateId, 'boot_failure'),
          event(deviceId, v2.updateId, 'boot_failure'),
          event(deviceId, v2.updateId, 'rolled_back'),
        ],
        ingestToken,
      );
    }

    // --- Operator: opens the dashboard.
    const page = await browser.newPage();
    await page.goto(api.url);
    await page.getByTestId('token-input').fill(ADMIN_TOKEN);
    await page.getByTestId('login-button').click();
    await page.getByTestId('project-acme').click();

    // Failures are visible on the project page, worst first.
    await expect(page.getByTestId('failing-updates')).toBeVisible();
    await expect(page.getByTestId('failing-updates')).toContainText(v2.updateId);

    // Channel page: the broken update is active at 10%.
    await page.getByTestId('channel-preview').click();
    await expect(page.getByTestId('active-update-id')).toHaveText(v2.updateId);
    await expect(page.getByTestId('rollout-value')).toHaveText('10%');

    // Rollout slider works (pause the bleeding at 0% before rolling back).
    await page.getByTestId('rollout-slider').fill('0');
    await page.getByTestId('rollout-apply').click();
    await expect(page.getByTestId('rollout-value')).toHaveText('0%');

    // THE BUTTON: confirm dialog demands a reason, then the channel recovers.
    await page.getByTestId('rollback-button').click();
    await expect(page.getByTestId('rollback-confirm')).toBeDisabled(); // reason required
    await page.getByTestId('rollback-reason').fill('bad deploy — boot failures at 10%');
    await page.getByTestId('rollback-confirm').click();

    await expect(page.getByTestId('active-update-id')).toHaveText(v1.updateId);
    await expect(page.getByTestId('history')).toContainText('rollback');
    await expect(page.getByTestId('history')).toContainText('bad deploy — boot failures at 10%');

    // Devices stop receiving the bad update — even previous victims now get v1.
    const afterRollback = await devicesServed(api.url, fleet, v2.updateId);
    expect(afterRollback).toHaveLength(0);
    const nowServed = await devicesServed(api.url, fleet, v1.updateId);
    expect(nowServed.length).toBe(fleet.length);
  } finally {
    await browser.close();
    await fs.rm(projectDir, { recursive: true, force: true });
    await api.stop();
  }
});

function event(deviceId: string, updateId: string, type: string) {
  return {
    project: 'acme',
    deviceId,
    channel: 'preview',
    updateId,
    type,
    timestamp: new Date().toISOString(),
  };
}

/** Events require the project's ingest token now; rotate to obtain one. */
async function fetchIngestToken(apiUrl: string, slug: string): Promise<string> {
  const response = await fetch(`${apiUrl}/api/v1/projects/${slug}/ingest-token/rotate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  if (!response.ok) throw new Error(`ingest token rotate failed: ${response.status}`);
  return ((await response.json()) as { ingestToken: string }).ingestToken;
}

async function postEvents(
  apiUrl: string,
  events: unknown[],
  ingestToken: string,
): Promise<void> {
  for (let i = 0; i < events.length; i += 100) {
    const response = await fetch(`${apiUrl}/api/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ota-ingest-token': ingestToken },
      body: JSON.stringify(events.slice(i, i + 100)),
    });
    if (!response.ok) throw new Error(`event ingest failed: ${response.status}`);
  }
}

async function simulateFleetCheckIn(
  apiUrl: string,
  fleet: string[],
  currentUpdateId: string,
): Promise<void> {
  for (const deviceId of fleet) {
    await fetch(
      `${apiUrl}/p/acme/preview/${process.platform}/${process.arch}/runtime-7/manifest.json` +
        `?deviceId=${deviceId}&appVersion=3.4.2&currentUpdateId=${currentUpdateId}`,
    );
  }
}

/** Which devices does the channel currently serve this update to? */
async function devicesServed(apiUrl: string, fleet: string[], updateId: string): Promise<string[]> {
  const served: string[] = [];
  for (const deviceId of fleet) {
    const response = await fetch(
      `${apiUrl}/p/acme/preview/${process.platform}/${process.arch}/runtime-7/manifest.json?deviceId=${deviceId}&appVersion=3.4.2`,
    );
    const body = (await response.json()) as { type: string; manifest?: { updateId: string } };
    if (body.type === 'update' && body.manifest?.updateId === updateId) served.push(deviceId);
  }
  return served;
}
