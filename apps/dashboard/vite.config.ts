import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // Dev: proxy API + device plane to a locally running cloud-api.
    proxy: {
      '/api': 'http://localhost:3000',
      '/p': 'http://localhost:3000',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
