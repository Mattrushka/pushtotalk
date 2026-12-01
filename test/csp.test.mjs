// Run: node test/csp.test.mjs — guards the Content-Security-Policy of the deployed web client.
import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withDevCsp } from '../scripts/serve.mjs';
import { GITHUB_APP } from '../core/app-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
const AUTH_ORIGIN = GITHUB_APP.authUrl ? new URL(GITHUB_APP.authUrl).origin : null;
const code = ['web/app.js', 'core/ptt.js', 'core/auth.js', 'core/issues.js', 'core/docs.js', 'core/markdown.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
const policy = meta ? Object.fromEntries(meta[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v])) : {};

test('CSP meta exists and comes before any other resource', () => {
  assert.ok(meta, 'no CSP <meta> in web/index.html');
  const firstResource = html.search(/<(link|script|style|img)\b/);
  assert.ok(meta.index < firstResource, 'CSP <meta> must precede <link>/<script>');
});

test('policy is strict', () => {
  assert.deepEqual(policy['default-src'], ["'none'"]);
  assert.deepEqual(policy['script-src'], ["'self'"]);
  assert.deepEqual(policy['style-src'], ["'self'"]);
  // api.github.com + the token-exchange Worker from core/app-config.js — nothing else
  assert.deepEqual(policy['connect-src'], ['https://api.github.com', ...(AUTH_ORIGIN ? [AUTH_ORIGIN] : [])]);
  assert.deepEqual(policy['form-action'], ["'none'"]); // a failed JS submit must never put the token in a URL
  assert.deepEqual(policy['base-uri'], ["'none'"]);
  assert.ok(!meta[1].includes('unsafe-'), 'no unsafe-* sources');
});

test('index.html has no inline script, style or handlers', () => {
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), 'inline <script>');
  assert.ok(!/<style\b/.test(html), '<style> block');
  assert.ok(!/\sstyle=/.test(html), 'style="" attribute');
  assert.ok(!/\son[a-z]+=/.test(html), 'inline on*= handler');
});

test('client code stays inside the policy', () => {
  assert.ok(!/\beval\(|new Function\(/.test(code), 'eval/new Function');
  assert.ok(!/['"]data:/.test(code), 'data: URL (img-src only allows blob:)');
  assert.ok(!/setAttribute\(\s*['"]style['"]|\bstyle\s*:/.test(code), 'style attribute (use el.style.x or CSS classes)');
  const origins = new Set([...code.matchAll(/https:\/\/[a-z0-9.-]+/g)].map((m) => m[0]));
  const allowed = new Set(['https://api.github.com', 'https://github.com']); // github.com: links + sign-in navigation
  for (const o of origins) assert.ok(allowed.has(o), `unexpected origin in client code: ${o}`);
});

test('GitHub App config is consistent', () => {
  for (const u of GITHUB_APP.callbackUrls) {
    const url = new URL(u);
    assert.ok(url.protocol === 'https:' || ['127.0.0.1', 'localhost'].includes(url.hostname), `callback must be https or loopback: ${u}`);
    assert.ok(u.endsWith('/web/'), `callback must be the web client: ${u}`);
  }
  if (GITHUB_APP.authUrl) assert.equal(new URL(GITHUB_APP.authUrl).protocol, 'https:');
});

test('dev server widens only connect-src, only to localhost', () => {
  const dev = withDevCsp(html);
  assert.ok(dev.includes('connect-src https://api.github.com http://127.0.0.1:* http://localhost:*'));
  assert.equal(dev.replace(' http://127.0.0.1:* http://localhost:*', ''), html);
});

let failed = 0;
for (const t of tests) {
  try { await t.fn(); console.log(`  ✓ ${t.name}`); } catch (e) { failed++; console.log(`  ✗ ${t.name}\n    ${e.message}`); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
