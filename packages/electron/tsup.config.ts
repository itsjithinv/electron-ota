import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/preload.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
  external: ['electron'],
  // The CJS build needs import.meta.url polyfilled (createRequire in updater.ts).
  shims: true,
});
