import type { FastifyInstance } from 'fastify';

import { authenticate, createSession, deleteSession, type AuthConfig } from '../auth';
import type { Db } from '../db/client';

export interface AuthRouteDeps {
  db: Db;
  auth: AuthConfig;
}

/**
 * Dashboard session auth. The browser pastes the admin (or an API) token ONCE
 * at login and exchanges it here for a short-lived session token — the only
 * credential it ever persists. Raw tokens keep working everywhere for CLI/CI;
 * this endpoint just derives a revocable, expiring token for the browser.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { db } = deps;

  // Accept the token either as `Authorization: Bearer` (matches the rest of
  // the API) or in the JSON body `{ token }` (convenient for a login form).
  app.post('/api/v1/auth/session', async (request, reply) => {
    const bodyToken = (request.body as { token?: string } | null)?.token;
    if (bodyToken && !request.headers.authorization) {
      request.headers.authorization = `Bearer ${bodyToken}`;
    }
    const auth = await authenticate(request, db, deps.auth);
    if (!auth) return reply.code(401).send({ error: 'invalid token' });
    const { token, expiresAt } = await createSession(db, auth);
    return reply.code(201).send({ token, expiresAt: expiresAt.toISOString() });
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    if (token) await deleteSession(db, token);
    return reply.code(204).send();
  });
}
