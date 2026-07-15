import { describe, expect, it } from 'vitest';

import { EventReporter } from '../src/events-reporter';
import { silentLogger } from '../src/util/logger';

function captureFetch() {
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    requests.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body),
    });
    return new Response('ok', { status: 200 });
  };
  return { requests, fetchImpl };
}

describe('EventReporter ingest token', () => {
  it('sends x-ota-ingest-token when configured', () => {
    const { requests, fetchImpl } = captureFetch();
    const reporter = new EventReporter({
      updateUrl: 'https://host.example.com/p/myapp',
      channel: 'production',
      deviceId: 'device-1',
      ingestToken: 'secret-token',
      fetchImpl,
      logger: silentLogger,
    });

    reporter.report('check', 'update_1');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers['x-ota-ingest-token']).toBe('secret-token');
    expect(requests[0]?.headers['content-type']).toBe('application/json');
  });

  it('omits the header when no ingest token is configured', () => {
    const { requests, fetchImpl } = captureFetch();
    const reporter = new EventReporter({
      updateUrl: 'https://host.example.com/p/myapp',
      channel: 'production',
      deviceId: 'device-1',
      fetchImpl,
      logger: silentLogger,
    });

    reporter.report('check', 'update_1');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers).not.toHaveProperty('x-ota-ingest-token');
  });
});
