import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { waitFor } from './harness';

const require_ = createRequire(import.meta.url);

export const ADMIN_TOKEN = 'e2e-admin-token';

export interface CloudApi {
  url: string;
  child: ChildProcess;
  dataDir: string;
  stop(): Promise<void>;
}

/** Spawns a real cloud-api server process (embedded PGlite, fs blobs). */
export async function startCloudApi(options?: { dashboardDir?: string }): Promise<CloudApi> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dataDir = await fs.mkdtemp(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cloud-data-'),
  );
  const entry = require_.resolve('cloud-api');
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      PUBLIC_URL: url,
      DATA_DIR: dataDir,
      ELECTRON_OTA_ADMIN_TOKEN: ADMIN_TOKEN,
      ...(options?.dashboardDir !== undefined && { DASHBOARD_DIR: options.dashboardDir }),
    },
    stdio: 'pipe',
  });
  child.stderr?.on('data', (chunk: Buffer) =>
    console.error(`[cloud-api] ${chunk.toString().trim()}`),
  );

  await waitFor(
    async () => {
      try {
        return (await fetch(`${url}/healthz`)).ok;
      } catch {
        return false;
      }
    },
    { timeoutMs: 30_000 },
  );

  return {
    url,
    child,
    dataDir,
    async stop() {
      child.kill('SIGTERM');
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}
