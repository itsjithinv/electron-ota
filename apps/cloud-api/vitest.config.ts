import { defineConfig } from 'vitest/config';

// Every test boots a fresh in-memory PGlite (WASM Postgres) and runs the
// versioned migrations against it. That is CPU-heavy, and on shared CI runners
// — where this suite competes with the other packages' suites under the
// top-level `pnpm test` — a single test's DB round-trips can exceed vitest's
// default 5s timeout. Give the DB-backed suite realistic headroom.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
