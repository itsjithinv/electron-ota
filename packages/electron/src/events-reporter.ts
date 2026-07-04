import type { FetchLike } from './source/http-source';
import { resolveFetch } from './util/fetch';
import type { Logger } from './util/logger';

export type ReportableEventType =
  | 'check'
  | 'download_start'
  | 'download_complete'
  | 'staged'
  | 'promoted'
  | 'health_ok'
  | 'boot_failure'
  | 'rolled_back'
  | 'verify_failure'
  | 'pending_discarded';

/**
 * Cloud updateUrls have the shape <origin>/p/<project-slug>; a match means
 * events have somewhere to go. Static hosts produce no match and event
 * reporting stays off — no 404 noise against plain file servers.
 */
export function deriveProjectSlug(updateUrl: string): string | null {
  try {
    const match = /^\/p\/([a-z0-9][a-z0-9-]*)\/?$/.exec(new URL(updateUrl).pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface EventReporterOptions {
  updateUrl: string;
  /** Explicit project slug; defaults to deriving from a /p/<slug> updateUrl. */
  project?: string | undefined;
  channel: string;
  deviceId: string;
  /** Sent as the `x-ota-ingest-token` header when the endpoint requires one. */
  ingestToken?: string | undefined;
  fetchImpl?: FetchLike | undefined;
  logger: Logger;
  now?: () => Date;
}

/**
 * Fire-and-forget device telemetry. Updates must NEVER block or fail on
 * event delivery: sends are unawaited, errors are swallowed (logged at
 * debug), and a 404/405 (not a cloud host after all) disables the reporter
 * for the rest of the session.
 */
export class EventReporter {
  readonly #options: EventReporterOptions;
  readonly #eventsUrl: string | null;
  readonly #project: string | null;
  #disabled = false;

  constructor(options: EventReporterOptions) {
    this.#options = options;
    this.#project = options.project ?? deriveProjectSlug(options.updateUrl);
    this.#eventsUrl = this.#project
      ? new URL('/api/v1/events', options.updateUrl).toString()
      : null;
  }

  get enabled(): boolean {
    return this.#eventsUrl !== null && !this.#disabled;
  }

  report(type: ReportableEventType, updateId?: string, details?: Record<string, unknown>): void {
    if (!this.enabled || this.#eventsUrl === null || this.#project === null) return;
    const fetchImpl = resolveFetch(this.#options.fetchImpl);
    const now = this.#options.now ?? (() => new Date());
    const event = {
      project: this.#project,
      deviceId: this.#options.deviceId,
      channel: this.#options.channel,
      ...(updateId !== undefined && { updateId }),
      type,
      timestamp: now().toISOString(),
      ...(details !== undefined && { details }),
    };
    void fetchImpl(this.#eventsUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.#options.ingestToken !== undefined && {
          'x-ota-ingest-token': this.#options.ingestToken,
        }),
      },
      body: JSON.stringify([event]),
      signal: AbortSignal.timeout(5_000),
    })
      .then((response) => {
        if (response.status === 404 || response.status === 405) {
          this.#disabled = true;
          this.#options.logger.debug('event endpoint not available; reporting disabled');
        }
      })
      .catch((error) => {
        this.#options.logger.debug('event report failed (ignored)', { error: String(error) });
      });
  }
}
