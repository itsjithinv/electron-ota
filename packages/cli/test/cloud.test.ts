import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { CloudClient } from '../src/cloud';
import { runCloudUpdate } from '../src/commands/cloud';
import { runInit } from '../src/commands/init';
import { runKeysRotate } from '../src/commands/keys';
import { loadConfig, saveConfig } from '../src/config';
import { CliError } from '../src/context';
import { tmpProject, writeRenderer } from './helpers';

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function startServer(
  handler: (req: Recorded, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: Recorded[]; close: () => Promise<void> }> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const recorded: Recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function json(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('CloudClient.uploadBundle', () => {
  const mkClient = (apiUrl: string) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('', { status: 200 });
    }) as typeof fetch;
    return { client: new CloudClient(apiUrl, 'tok-123', fetchImpl), calls };
  };

  it('sends the bearer token only to the API origin', async () => {
    const { client, calls } = mkClient('https://api.acme.dev');
    await client.uploadBundle('https://api.acme.dev/upload/u1', new Uint8Array([1]));
    expect((calls[0]?.init.headers as Record<string, string>)['authorization']).toBe(
      'Bearer tok-123',
    );

    await client.uploadBundle(
      'https://bucket.s3.amazonaws.com/u1?X-Amz-Signature=abc',
      new Uint8Array([1]),
    );
    expect((calls[1]?.init.headers as Record<string, string>)['authorization']).toBeUndefined();
  });

  it('forwards uploadHeaders and defaults content-type to application/zip', async () => {
    const { client, calls } = mkClient('https://api.acme.dev');
    await client.uploadBundle('https://store.example.com/u1', new Uint8Array([1]), {
      'x-store-token': 'abc',
    });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['x-store-token']).toBe('abc');
    expect(headers['content-type']).toBe('application/zip');

    await client.uploadBundle('https://store.example.com/u1', new Uint8Array([1]), {
      'Content-Type': 'application/octet-stream',
    });
    const headers2 = calls[1]?.init.headers as Record<string, string>;
    expect(headers2['Content-Type']).toBe('application/octet-stream');
    expect(headers2['content-type']).toBeUndefined();
  });

  it('treats a non-2xx upload response as fatal', async () => {
    const fetchImpl = (async () => new Response('denied', { status: 403 })) as typeof fetch;
    const client = new CloudClient('https://api.acme.dev', 'tok', fetchImpl);
    await expect(
      client.uploadBundle('https://store.example.com/u1', new Uint8Array([1])),
    ).rejects.toThrow(CliError);
    await expect(
      client.uploadBundle('https://store.example.com/u1', new Uint8Array([1])),
    ).rejects.toThrow(/403/);
  });
});

describe('runCloudUpdate upload contract', () => {
  it('PUTs to the presigned uploadUrl without the bearer, then completes and finalizes', async () => {
    const store = await startServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const api = await startServer((req, res) => {
      if (req.url.endsWith('/updates') && req.method === 'POST') {
        json(res, {
          uploadUrl: `${store.url}/presigned/bundle.zip`,
          uploadMethod: 'PUT',
          uploadHeaders: { 'x-store-token': 'store-secret' },
          requiresCompletion: true,
          bundleUrl: `${api.url}/bundles/latest.zip`,
        });
        return;
      }
      json(res, {});
    });

    try {
      const { ctx: baseCtx, cwd } = await tmpProject();
      const ctx = { ...baseCtx, env: { ELECTRON_OTA_TOKEN: 'test-token' } };
      await writeRenderer(cwd);
      await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
      const config = await loadConfig(ctx);
      config.cloud = { apiUrl: api.url };
      await saveConfig(ctx, config);

      const { updateId } = await runCloudUpdate({ channel: 'production', sequence: 777 }, ctx);

      // Bundle bytes went to the presigned URL — with its headers, WITHOUT our bearer.
      expect(store.requests).toHaveLength(1);
      const upload = store.requests[0]!;
      expect(upload.method).toBe('PUT');
      expect(upload.url).toBe('/presigned/bundle.zip');
      expect(upload.headers['x-store-token']).toBe('store-secret');
      expect(upload.headers['authorization']).toBeUndefined();
      expect(upload.body.length).toBeGreaterThan(0);

      // No bundle PUT against the API itself.
      expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);

      // requiresCompletion → POST .../bundle/complete with the bearer token.
      const complete = api.requests.find((r) => r.url.endsWith('/bundle/complete'));
      expect(complete).toBeDefined();
      expect(complete?.headers['authorization']).toBe('Bearer test-token');

      // The signed manifest carries projectId, the sequence override, and the
      // server-assigned bundle URL.
      const finalize = api.requests.find((r) => r.url.endsWith('/finalize'));
      expect(finalize).toBeDefined();
      const payload = JSON.parse(finalize!.body.toString()) as {
        manifest: {
          projectId: string;
          sequence: number;
          updateId: string;
          bundle: { url: string };
        };
      };
      expect(payload.manifest.projectId).toBe('acme');
      expect(payload.manifest.sequence).toBe(777);
      expect(payload.manifest.updateId).toBe(updateId);
      expect(payload.manifest.bundle.url).toBe(`${api.url}/bundles/latest.zip`);
    } finally {
      await store.close();
      await api.close();
    }
  });

  it('skips the completion call when requiresCompletion is not set', async () => {
    const api = await startServer((req, res) => {
      if (req.url.endsWith('/updates') && req.method === 'POST') {
        json(res, {
          uploadUrl: `${api.url}/api/v1/projects/acme/updates/x/bundle`,
          uploadMethod: 'PUT',
          bundleUrl: `${api.url}/bundles/latest.zip`,
        });
        return;
      }
      json(res, {});
    });

    try {
      const { ctx: baseCtx, cwd } = await tmpProject();
      const ctx = { ...baseCtx, env: { ELECTRON_OTA_TOKEN: 'test-token' } };
      await writeRenderer(cwd);
      await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
      const config = await loadConfig(ctx);
      config.cloud = { apiUrl: api.url };
      await saveConfig(ctx, config);

      await runCloudUpdate({ channel: 'production' }, ctx);

      // API-origin upload keeps the bearer token.
      const upload = api.requests.find((r) => r.method === 'PUT');
      expect(upload).toBeDefined();
      expect(upload?.headers['authorization']).toBe('Bearer test-token');
      expect(api.requests.some((r) => r.url.endsWith('/bundle/complete'))).toBe(false);
    } finally {
      await api.close();
    }
  });

  it('warns about a freshly-rotated key on cloud publish (retiredKeys non-empty)', async () => {
    const api = await startServer((req, res) => {
      if (req.url.endsWith('/updates') && req.method === 'POST') {
        json(res, {
          uploadUrl: `${api.url}/api/v1/projects/acme/updates/x/bundle`,
          uploadMethod: 'PUT',
          bundleUrl: `${api.url}/bundles/latest.zip`,
        });
        return;
      }
      json(res, {});
    });

    try {
      const { ctx: baseCtx, cwd, logs } = await tmpProject();
      const ctx = { ...baseCtx, env: { ELECTRON_OTA_TOKEN: 'test-token' } };
      await writeRenderer(cwd);
      await runInit({ project: 'acme', runtime: 'runtime-7' }, ctx);
      const config = await loadConfig(ctx);
      config.cloud = { apiUrl: api.url };
      await saveConfig(ctx, config);

      // No rotation yet → no warning.
      await runCloudUpdate({ channel: 'production' }, ctx);
      expect(logs.join('\n')).not.toContain('PUBLISHING WITH A ROTATED KEY');

      await runKeysRotate(ctx);
      logs.length = 0;
      await runCloudUpdate({ channel: 'production' }, ctx);
      const output = logs.join('\n');
      expect(output).toContain('PUBLISHING WITH A ROTATED KEY');
      expect(output).toContain('REJECT');
      // Warn-only: the publish still went through.
      expect(output).toContain('✓ published');
    } finally {
      await api.close();
    }
  });
});
