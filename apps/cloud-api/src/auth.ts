import { timingSafeEqual } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';

import { sha256Hex } from '@electron-ota/core';

import type { Db } from './db/client';
import { apiTokens } from './db/schema';

export interface AuthResult {
  kind: 'admin' | 'project';
  /** Set for project-scoped tokens. */
  projectId?: number;
  name: string;
}

export interface AuthConfig {
  /** Bootstrap admin token (env ELECTRON_OTA_ADMIN_TOKEN). */
  adminToken?: string;
}

/**
 * Management-plane auth: `Authorization: Bearer <token>`. The bootstrap admin
 * token comes from the environment; project tokens are stored hashed
 * (sha256) — the plaintext is shown exactly once at creation. Device-plane
 * routes are unauthenticated by design.
 */
export async function authenticate(
  request: FastifyRequest,
  db: Db,
  config: AuthConfig,
): Promise<AuthResult | null> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  if (token.length === 0) return null;

  if (config.adminToken && safeEqual(token, config.adminToken)) {
    return { kind: 'admin', name: 'env-admin' };
  }

  const hash = sha256Hex(token);
  const rows = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hash)).limit(1);
  const row = rows[0];
  if (!row) return null;
  // last_used_at is telemetry; failure to record it must not fail the request.
  db.update(apiTokens)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiTokens.id, row.id))
    .then(
      () => undefined,
      () => undefined,
    );
  return row.projectId === null
    ? { kind: 'admin', name: row.name }
    : { kind: 'project', projectId: row.projectId, name: row.name };
}

export function canAccessProject(auth: AuthResult, projectId: number): boolean {
  return auth.kind === 'admin' || auth.projectId === projectId;
}

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}
