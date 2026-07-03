// Stand-in renderer build (use Vite/webpack/whatever in a real app — the OTA
// system treats the output as opaque bytes either way).
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('dist/renderer');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html><html><head><title>builder example</title></head>
<body><h1>electron-builder example</h1>
<script>window.electronOta.markHealthy().then(()=>{document.title='builder-healthy'});</script>
</body></html>`,
);
console.log(`renderer built → ${out}`);
