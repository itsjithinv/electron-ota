import { randomBytes, timingSafeEqual } from 'node:crypto';

import { and, eq, gt } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';

import { sha256Hex } from '@electron-ota/core';

import type { Db } from './db/client';
import { apiTokens, sessions } from './db/schema';

/** How long a dashboard session token stays valid after minting. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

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

  // Dashboard session tokens carry the ots_ prefix. Resolving one is the same
  // auth path as the raw token it was minted from, so both CLI (raw token) and
  // browser (session token) reach the identical downstream authorization.
  if (token.startsWith(SESSION_PREFIX)) {
    return resolveSession(db, token);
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

const SESSION_PREFIX = 'ots_';

/** subject column encoding: 'admin' or `project:<id>`. */
function subjectFor(auth: AuthResult): string {
  return auth.kind === 'admin' ? 'admin' : `project:${auth.projectId}`;
}

async function resolveSession(db: Db, token: string): Promise<AuthResult | null> {
  const hash = sha256Hex(token);
  const rows = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, hash), gt(sessions.expiresAt, new Date())))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.subject === 'admin') return { kind: 'admin', name: 'session' };
  const projectId = Number(row.subject.slice('project:'.length));
  if (!Number.isFinite(projectId)) return null;
  return { kind: 'project', projectId, name: 'session' };
}

/**
 * Mints a short-lived dashboard session that inherits the scope of the token
 * it was created from (admin → admin, project → that project). Returns the
 * plaintext token (shown once); only its sha256 is stored.
 */
export async function createSession(
  db: Db,
  auth: AuthResult,
): Promise<{ token: string; expiresAt: Date }> {
  const token = `${SESSION_PREFIX}${randomBytes(24).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db
    .insert(sessions)
    .values({ tokenHash: sha256Hex(token), subject: subjectFor(auth), expiresAt });
  return { token, expiresAt };
}

/** Deletes a session by its plaintext token (logout). No-op if unknown. */
export async function deleteSession(db: Db, token: string): Promise<void> {
  if (!token.startsWith(SESSION_PREFIX)) return;
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(token)));
}

export function canAccessProject(auth: AuthResult, projectId: number): boolean {
  return auth.kind === 'admin' || auth.projectId === projectId;
}

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}
