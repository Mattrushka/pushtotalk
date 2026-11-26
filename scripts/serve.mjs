// Tiny static file server for the web client (no dependencies).
//   node scripts/serve.mjs [port]   → http://127.0.0.1:5173/web/  and  http://localhost:5173/web/
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8',
};

// The production CSP (web/index.html) only allows api.github.com. Locally the ?api= override points
// at the fake GitHub on 127.0.0.1/localhost, so the dev server widens connect-src for that.
const PROD_CONNECT = 'connect-src https://api.github.com';
export function withDevCsp(html) {
  if (!html.includes(PROD_CONNECT)) throw new Error(`web/index.html: CSP without "${PROD_CONNECT}"`);
  return html.replace(PROD_CONNECT, `${PROD_CONNECT} http://127.0.0.1:* http://localhost:*`);
}

function handler(req, res) {
  const url = new URL(req.url, 'http://local');
  if (url.pathname === '/') { res.writeHead(302, { Location: `/web/${url.search}` }); return res.end(); }
  let file = path.resolve(ROOT, '.' + decodeURIComponent(url.pathname));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) { res.writeHead(302, { Location: `${url.pathname}/${url.search}` }); return res.end(); }
    if (err) { res.writeHead(404); return res.end('not found'); }
    const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' };
    if (file === path.join(ROOT, 'web', 'index.html')) {
      res.writeHead(200, headers);
      return res.end(withDevCsp(fs.readFileSync(file, 'utf8')));
    }
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
}

/** Listens on 127.0.0.1 and ::1, so http://127.0.0.1 and http://localhost are two separate origins (= two logins). */
export function startStaticServer(port = 5173) {
  return new Promise((resolve, reject) => {
    const v4 = http.createServer(handler);
    v4.on('error', reject);
    v4.listen(port, '127.0.0.1', () => {
      const v6 = http.createServer(handler);
      v6.on('error', () => {}); // no IPv6 loopback — fine
      v6.listen(port, '::1');
      resolve(port);
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] || 5173);
  startStaticServer(port).then(() => console.log(`pushtotalk web on http://127.0.0.1:${port}/web/`)).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use.` : e.message);
    process.exit(1);
  });
}
