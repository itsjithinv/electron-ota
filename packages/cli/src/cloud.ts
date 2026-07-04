import fs from 'node:fs/promises';
import path from 'node:path';

import { CliError, type CliContext } from './context';
import { KEYS_DIR } from './keys';

export const CLOUD_TOKEN_ENV = 'ELECTRON_OTA_TOKEN';
const TOKEN_FILE = `${KEYS_DIR}/cloud-token`; // lives in the gitignored keys dir

export async function saveCloudToken(ctx: CliContext, token: string): Promise<void> {
  const file = path.join(ctx.cwd, TOKEN_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${token}\n`, { mode: 0o600 });
}

export async function loadCloudToken(ctx: CliContext): Promise<string> {
  const fromEnv = ctx.env[CLOUD_TOKEN_ENV];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    return (await fs.readFile(path.join(ctx.cwd, TOKEN_FILE), 'utf8')).trim();
  } catch {
    throw new CliError(
      `no cloud API token — run "electron-ota login --token <token>" or set ${CLOUD_TOKEN_ENV}`,
    );
  }
}

/** Minimal typed client for the cloud-api management plane. */
export class CloudClient {
  constructor(
    private readonly apiUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(
    method: string,
    urlPath: string,
    body?: unknown,
    raw?: Uint8Array,
  ): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    let payload: string | Uint8Array | undefined;
    if (raw !== undefined) {
      headers['content-type'] = 'application/zip';
      payload = raw;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiUrl.replace(/\/+$/, '')}${urlPath}`, {
        method,
        headers,
        ...(payload !== undefined && { body: payload as string | Uint8Array }),
      });
    } catch (error) {
      throw new CliError(`cloud API unreachable at ${this.apiUrl}: ${String(error)}`);
    }
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const message = (json as { error?: string } | null)?.error ?? `HTTP ${response.status}`;
      throw new CliError(`cloud API: ${message}`);
    }
    return json;
  }

  get(urlPath: string): Promise<unknown> {
    return this.request('GET', urlPath);
  }
  post(urlPath: string, body?: unknown): Promise<unknown> {
    return this.request('POST', urlPath, body);
  }
  patch(urlPath: string, body: unknown): Promise<unknown> {
    return this.request('PATCH', urlPath, body);
  }
  put(urlPath: string, body: unknown): Promise<unknown> {
    return this.request('PUT', urlPath, body);
  }
  putRaw(urlPath: string, data: Uint8Array): Promise<unknown> {
    return this.request('PUT', urlPath, undefined, data);
  }

  /**
   * PUT bundle bytes to the upload target the server handed out. The URL may
   * be the API itself or a presigned object-store URL: presigned URLs carry
   * their own auth in the query string, and leaking our bearer token to a
   * third-party host would be a credential exfiltration bug — so the bearer
   * is attached only when the upload URL is on the API's own origin.
   */
  async uploadBundle(
    uploadUrl: string,
    data: Uint8Array,
    uploadHeaders?: Record<string, string>,
  ): Promise<void> {
    const headers: Record<string, string> = { ...uploadHeaders };
    const hasContentType = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type');
    if (!hasContentType) headers['content-type'] = 'application/zip';
    if (this.isApiOrigin(uploadUrl)) headers['authorization'] = `Bearer ${this.token}`;

    let response: Response;
    try {
      response = await this.fetchImpl(uploadUrl, { method: 'PUT', headers, body: data });
    } catch (error) {
      throw new CliError(`bundle upload failed: ${uploadUrl} unreachable: ${String(error)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new CliError(
        `bundle upload to ${uploadUrl} failed: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`,
      );
    }
  }

  private isApiOrigin(url: string): boolean {
    try {
      return new URL(url).origin === new URL(this.apiUrl).origin;
    } catch {
      return false;
    }
  }
}
