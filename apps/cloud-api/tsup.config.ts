import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  sourcemap: true,
  clean: true,
  target: 'node20',
  // Runtime deps stay external; this is an app, not a library.
  external: ['@electric-sql/pglite', 'pg'],
});
