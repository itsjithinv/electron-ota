import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * In-memory static update host with the protocol's URL layout, Range support
 * for resume tests, and mutable routes so tests can model developer rollbacks
 * (channel manifest swapped) and mid-download connection failures.
 */
export class StaticUpdateServer {
  #server: http.Server | null = null;
  #routes = new Map<string, Buffer>();
  #cutNextRequestAfter: number | null = null;
  url = '';
  readonly requests: { path: string; range: string | null }[] = [];

  setJson(routePath: string, value: unknown): void {
    this.#routes.set(routePath, Buffer.from(JSON.stringify(value), 'utf8'));
  }

  setBuffer(routePath: string, buffer: Buffer): void {
    this.#routes.set(routePath, buffer);
  }

  channelManifestPath(channel: string, runtimeVersion: string): string {
    return `/${channel}/${process.platform}/${process.arch}/${runtimeVersion}/manifest.json`;
  }

  /** The next bundle request is cut after N bytes to simulate a network drop. */
  cutNextRequestAfter(bytes: number): void {
    this.#cutNextRequestAfter = bytes;
  }

  async start(): Promise<string> {
    this.#server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server?.address() as AddressInfo).port}`;
    return this.url;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    this.requests.push({ path: urlPath, range: req.headers.range ?? null });

    const body = this.#routes.get(urlPath);
    if (!body) {
      res.writeHead(404).end('not found');
      return;
    }

    let start = 0;
    let status = 200;
    if (req.headers.range) {
      const match = /^bytes=(\d+)-$/.exec(req.headers.range);
      if (match) {
        start = Number(match[1]);
        status = 206;
      }
    }
    const slice = body.subarray(start);
    const contentType = urlPath.endsWith('.json') ? 'application/json' : 'application/zip';
    res.writeHead(status, { 'content-length': slice.length, 'content-type': contentType });

    const cut = this.#cutNextRequestAfter;
    if (cut !== null && urlPath.endsWith('.zip') && cut < slice.length) {
      this.#cutNextRequestAfter = null;
      res.write(slice.subarray(0, cut), () => {
        setTimeout(() => res.destroy(), 25);
      });
      return;
    }
    res.end(slice);
  }
}
