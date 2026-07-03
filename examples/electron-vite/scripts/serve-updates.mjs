// Minimal static file server for the updates-site tree — stand-in for any
// static host / CDN. Supports Range requests so interrupted downloads resume.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const [root = 'updates-site', port = '8080'] = process.argv.slice(2);
const rootDir = path.resolve(root);

http
  .createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const file = path.join(rootDir, urlPath);
    if (!file.startsWith(rootDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    const size = fs.statSync(file).size;
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const start = match ? Number(match[1]) : 0;
    res.writeHead(match ? 206 : 200, {
      'content-length': size - start,
      'content-type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
    });
    fs.createReadStream(file, { start }).pipe(res);
    console.log(`${match ? 206 : 200} ${urlPath}`);
  })
  .listen(Number(port), () => console.log(`serving ${rootDir} on http://localhost:${port}`));
