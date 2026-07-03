import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/renderer',
  // Relative asset paths so the bundle works from app://bundle/ and file paths alike.
  base: './',
  build: {
    // Electron 33 ships Chrome 130 — modern target enables top-level await.
    target: 'chrome130',
    outDir: '../../dist/renderer',
    emptyOutDir: true,
  },
});
