// Registers the pushtotalk GitHub App from a manifest (one click on github.com), then:
//   - writes clientId + slug into core/app-config.js
//   - stores the client secret as the GitHub Actions secret GH_APP_CLIENT_SECRET (via `gh`, never printed)
//   - discards the private key and webhook secret (user sign-in doesn't need them; regenerate in app settings if ever)
//
//   node scripts/register-app.mjs --repo owner/repo [--org my-org] [--name pushtotalk] [--port 5199]
//
// Needs the `gh` CLI, logged in with access to --repo. Forks: run it once to get your own app.
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { GITHUB_APP } from '../core/app-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'core', 'app-config.js');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const repo = arg('repo');
const org = arg('org');
const port = Number(arg('port', 5199));
if (!repo) { console.error('Usage: node scripts/register-app.mjs --repo owner/repo [--org org] [--name pushtotalk]'); process.exit(1); }

const site = GITHUB_APP.callbackUrls.find((u) => u.startsWith('https://'));
const redirect = `http://127.0.0.1:${port}/done`;
const state = crypto.randomBytes(16).toString('hex');
const manifest = {
  name: arg('name', 'pushtotalk'),
  url: site,
  description: 'A messenger that uses GitHub repositories as its backend: every message is a commit.',
  public: true, // anyone can install it on their own chat repos
  hook_attributes: { url: site, active: false }, // no webhooks
  redirect_url: redirect,
  callback_urls: GITHUB_APP.callbackUrls,
  setup_url: site,
  setup_on_update: true,
  request_oauth_on_install: false,
  default_permissions: {
    contents: 'write',       // messages are commits on chat/* branches, images are blobs
    metadata: 'read',        // repository info (always granted)
    administration: 'write', // "Create space" and "Invite people"; only on repos the owner picked
  },
  default_events: [],
};

const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const target = org ? `https://github.com/organizations/${org}/settings/apps/new` : 'https://github.com/settings/apps/new';
const page = `<!doctype html><meta charset="utf-8"><title>Register pushtotalk GitHub App</title>
<body style="font:16px/1.5 -apple-system,sans-serif;max-width:560px;margin:60px auto;padding:0 16px">
<h1>Register the pushtotalk GitHub App</h1>
<p>This sends the app configuration to GitHub${org ? ` (organization <b>${esc(org)}</b>)` : ''}. Review it there and click <b>Create GitHub App</b>.</p>
<form method="post" action="${target}?state=${state}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<button style="font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#1f6feb;color:#fff;cursor:pointer">Continue to GitHub</button>
</form><details><summary>Manifest</summary><pre>${esc(JSON.stringify(manifest, null, 2))}</pre></details></body>`;

function convert(code) {
  return new Promise((resolve, reject) => {
    const req = https.request(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pushtotalk-register', 'X-GitHub-Api-Version': '2022-11-28' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 201) return reject(new Error(`conversion failed (${res.statusCode}): ${data.message}`));
          resolve(data);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, redirect);
  if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page); }
  if (u.pathname !== '/done') { res.writeHead(404); return res.end(); }
  if (u.searchParams.get('state') !== state) { res.writeHead(400); return res.end('state mismatch — start again'); }
  try {
    const app = await convert(u.searchParams.get('code'));
    let cfg = fs.readFileSync(CONFIG, 'utf8');
    cfg = cfg.replace(/clientId: '[^']*'/, `clientId: '${app.client_id}'`).replace(/slug: '[^']*'/, `slug: '${app.slug}'`);
    fs.writeFileSync(CONFIG, cfg);
    execFileSync('gh', ['secret', 'set', 'GH_APP_CLIENT_SECRET', '--repo', repo], { input: app.client_secret, stdio: ['pipe', 'ignore', 'inherit'] });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px/1.5 -apple-system,sans-serif;max-width:560px;margin:60px auto">
<h1>Done ✓</h1><p>App <b>${esc(app.slug)}</b> registered. You can close this tab.</p>
<p>One more setting: <a href="${esc(app.html_url.replace('/apps/', '/settings/apps/'))}">app settings</a> → tick <b>Enable Device Flow</b> → Save (for <code>ptt login</code>).</p></body>`);
    console.log(`Registered ${app.html_url}`);
    console.log(`  client_id ${app.client_id} and slug ${app.slug} → core/app-config.js`);
    console.log(`  client secret → GitHub Actions secret GH_APP_CLIENT_SECRET on ${repo}`);
    console.log('  private key + webhook secret discarded (not needed for user sign-in)');
    server.close();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`Failed: ${e.message}`);
    console.error(e.message);
    process.exitCode = 1;
    server.close();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Open http://127.0.0.1:${port}/ and click "Continue to GitHub".`));
