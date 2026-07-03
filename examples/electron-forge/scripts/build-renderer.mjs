// Stand-in renderer build — swap in Vite/webpack; OTA treats output as bytes.
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('dist/renderer');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html><html><head><title>forge example</title></head>
<body><h1>Electron Forge example</h1>
<script>window.electronOta.markHealthy().then(()=>{document.title='forge-healthy'});</script>
</body></html>`,
);
console.log(`renderer built → ${out}`);
