/**
 * Every command runs against an injected context instead of touching
 * process globals directly, so tests (and the e2e harness) can drive the CLI
 * programmatically with a temp cwd and controlled env.
 */
export interface CliContext {
  cwd: string;
  env: Record<string, string | undefined>;
  log: (message: string) => void;
}

export function defaultContext(): CliContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    log: (message) => console.log(message),
  };
}

/** User-facing failure: printed as a clean error, exit code 1, no stack. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}
