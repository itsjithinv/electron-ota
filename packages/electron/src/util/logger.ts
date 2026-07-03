import fs from 'node:fs';
import path from 'node:path';

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/**
 * Appends JSON lines to `logs/updater.log`, best-effort: logging must never
 * take the updater down. Optionally tees to a user-provided logger.
 */
export function createFileLogger(logsDir: string, tee?: Logger): Logger {
  const file = path.join(logsDir, 'updater.log');
  const write = (level: string, message: string, data?: Record<string, unknown>) => {
    tee?.[level as keyof Logger]?.(message, data);
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...data });
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      /* best effort */
    }
  };
  return {
    debug: (m, d) => write('debug', m, d),
    info: (m, d) => write('info', m, d),
    warn: (m, d) => write('warn', m, d),
    error: (m, d) => write('error', m, d),
  };
}
