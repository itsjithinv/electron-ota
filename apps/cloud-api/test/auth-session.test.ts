import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { sessions } from '../src/db/schema';

import { ADMIN_TOKEN, seedProject, testApp } from './helpers';

async function mintSession(
  t: Awaited<ReturnType<typeof testApp>>,
  token = ADMIN_TOKEN,
): Promise<string> {
  const response = await t.app.inject({
    method: 'POST',
    url: '/api/v1/auth/session',
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { token: string }).token;
}

describe('dashboard session auth', () => {
  it('mints a session from the admin token usable as a Bearer', async () => {
    const t = await testApp();
    await seedProject(t);
    const session = await mintSession(t);
    expect(session.startsWith('ots_')).toBe(true);

    const listed = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${session}` },
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { projects: unknown[] }).projects).toHaveLength(1);
  });

  it('lets an admin session perform an admin-only management write', async () => {
    const t = await testApp();
    const session = await mintSession(t);
    // A session minted from the admin token inherits admin scope: it can hit
    // the admin-only write surface (creating a project), not just reads.
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${session}` },
      payload: { slug: 'via-session', name: 'Via Session' },
    });
    expect(created.statusCode).toBe(201);
  });

  it('accepts the token in the JSON body as well as the header', async () => {
    const t = await testApp();
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      payload: { token: ADMIN_TOKEN },
    });
    expect(response.statusCode).toBe(201);
  });

  it('rejects a bad token at mint time and a bad session at use time', async () => {
    const t = await testApp();
    await seedProject(t);
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.statusCode).toBe(401);

    const withGarbage = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: 'Bearer ots_garbage' },
    });
    expect(withGarbage.statusCode).toBe(401);
  });

  it('scopes a project-token session to that project', async () => {
    const t = await testApp();
    await seedProject(t, 'acme');
    await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: t.admin,
      payload: { slug: 'other', name: 'Other' },
    });
    const minted = await t.app.inject({
      method: 'POST',
      url: '/api/v1/projects/acme/tokens',
      headers: t.admin,
      payload: { name: 'ci' },
    });
    const { token: projectToken } = minted.json() as { token: string };
    const session = await mintSession(t, projectToken);

    const listed = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${session}` },
    });
    const scoped = (listed.json() as { projects: { slug: string }[] }).projects;
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.slug).toBe('acme');
  });

  it('expires sessions → 401', async () => {
    const t = await testApp();
    await seedProject(t);
    const session = await mintSession(t);
    // Force expiry in the DB rather than waiting 12h.
    await t.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.subject, 'admin'));

    const listed = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${session}` },
    });
    expect(listed.statusCode).toBe(401);
  });

  it('logout deletes the session row → subsequent use is 401', async () => {
    const t = await testApp();
    await seedProject(t);
    const session = await mintSession(t);

    const before = (
      (await t.db.execute(sql.raw('SELECT count(*)::int AS n FROM sessions'))) as unknown as {
        rows: { n: number }[];
      }
    ).rows[0]?.n;
    expect(before).toBe(1);

    const out = await t.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${session}` },
    });
    expect(out.statusCode).toBe(204);

    const listed = await t.app.inject({
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${session}` },
    });
    expect(listed.statusCode).toBe(401);
  });

  it('still accepts the raw admin token (CLI path unbroken)', async () => {
    const t = await testApp();
    await seedProject(t);
    const listed = await t.app.inject({ url: '/api/v1/projects', headers: t.admin });
    expect(listed.statusCode).toBe(200);
  });
});
