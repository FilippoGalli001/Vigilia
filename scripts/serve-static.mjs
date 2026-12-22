// A plain static file server for checking the exported demo locally, the way a
// static host serves it: one folder, under a sub-path, GET and HEAD only.
// Loopback only. No application code, no directory listing, no writes.
//
//   node scripts/serve-static.mjs --dir dist/demo --base /vigilia/ --port 18970
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { dir: { type: 'string' }, base: { type: 'string', default: '/' }, port: { type: 'string', default: '18970' } } });
if (!values.dir) { console.error('Usage: node scripts/serve-static.mjs --dir <folder> [--base /sub/path/] [--port 18970]'); process.exit(2); }
const root = resolve(values.dir);
if (!existsSync(join(root, 'index.html'))) { console.error(`No index.html in ${root}`); process.exit(2); }
const base = `/${values.base.replace(/^\/+|\/+$/g, '')}/`.replace(/^\/\/$/, '/');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
};

const server = createServer((req, res) => {
  const send = (code, text) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : text); };
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('allow', 'GET, HEAD'); return send(405, 'Read only.'); }
  const url = new URL(req.url ?? '/', 'http://localhost');
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return send(400, 'Bad path.'); }
  if (path === base.slice(0, -1)) { res.writeHead(301, { location: base + url.search }); return res.end(); }
  if (!path.startsWith(base)) return send(404, 'Not found.');
  let rel = path.slice(base.length) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = resolve(root, normalize(rel));
  if (file !== root && !file.startsWith(root + sep)) return send(404, 'Not found.');
  if (!existsSync(file) || !statSync(file).isFile()) return send(404, 'Not found.');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
});
server.listen(Number(values.port), '127.0.0.1', () => console.log(`Static demo from ${root} · http://127.0.0.1:${values.port}${base}`));
