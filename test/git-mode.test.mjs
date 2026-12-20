// Run: node test/git-mode.test.mjs — git mode end to end: the CLI against real git repos (a bare "remote" and
// clones laid out like a cloud session), with an API that answers 401 like a proxy-only token does.
import { strict as assert } from 'assert';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { GitCheckoutApi, FallbackApi, remoteSlug } from '../cli/git-api.mjs';
import { sendMessage, ChannelWatcher, parseCommitMessage } from '../core/ptt.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'ptt.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptt-git-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// The remote: acme/board with ptt.json and docs on main.
const bare = path.join(tmp, 'remote', 'acme', 'board.git');
fs.mkdirSync(bare, { recursive: true });
git(bare, 'init', '-q', '--bare', '-b', 'main');
const seed = path.join(tmp, 'seed');
git(tmp, 'clone', '-q', bare, seed);
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true }); fs.writeFileSync(path.join(seed, rel), text); };
write('ptt.json', JSON.stringify({ pushtotalk: 1, issues: 'acme/product', people: { ann: 'ann-gh', ben: 'ben-gh' }, channels: { tasks: { audience: 'agents' } } }));
write('docs/protocol.md', '# Protocol\n\nUse `ptt issue` for work.\n');
write('docs/agents/ann.md', '# agent:ann\n\nMay edit Marketing/.\n\nSigned off: ann, 2026-12-01\n');
write('docs/decisions.md', '# Decisions\n\n- **2026-12-01** ann: Issues are the source of truth.\n');
git(seed, 'add', '-A');
git(seed, 'commit', '-q', '-m', 'init');
git(seed, 'push', '-q', 'origin', 'HEAD:main');

// Two "cloud sessions": a folder holding the checkouts, the CLI started in that folder.
function cloud(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  git(dir, 'clone', '-q', bare, 'board');
  fs.mkdirSync(path.join(dir, 'product'));
  git(path.join(dir, 'product'), 'init', '-q');
  git(path.join(dir, 'product'), 'remote', 'add', 'origin', 'https://github.com/acme/product.git');
  return dir;
}
const annCloud = cloud('ann-cloud');
const benCloud = cloud('ben-cloud');
const empty = path.join(tmp, 'empty');
fs.mkdirSync(empty);

// An API that refuses every token, like the cloud's git-only token.
const server = http.createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"message":"Bad credentials"}'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;

function ptt(cwd, login, as, args, extraEnv = {}) {
  const env = { ...process.env, PTT_API_URL: API, PTT_TOKEN: 'git-only-token', PTT_LOGIN: login, PTT_AS: as, PTT_CONFIG_DIR: path.join(tmp, `cfg-${login}`) };
  delete env.PTT_GIT; delete env.GITHUB_TOKEN;
  Object.assign(env, extraEnv);
  for (const [k, v] of Object.entries(extraEnv)) if (v === null) delete env[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--space', 'acme/board'], { cwd, env });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}
const ok = (r) => { assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`); return r; };
const remoteMsg = (branch) => parseCommitMessage(git(bare, 'log', '-1', '--format=%B', branch).replace(/\n+$/, ''));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('remoteSlug reads https, ssh, proxy and path remotes', () => {
  assert.equal(remoteSlug('https://github.com/Acme/Board.git'), 'acme/board');
  assert.equal(remoteSlug('git@github.com:acme/board.git'), 'acme/board');
  assert.equal(remoteSlug('http://127.0.0.1:43123/git/acme/board'), 'acme/board');
  assert.equal(remoteSlug(bare), 'acme/board');
});

let annSha;
test('a 401 switches to git mode: send pushes a message commit to your branch', async () => {
  const r = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['send', 'general', 'hello from the cloud']));
  assert.match(r.stderr, /git mode \(GitHub answered 401 \(Bad credentials\)\): acme\/board through the checkout at .*board/);
  const msg = remoteMsg('chat/general/ann-gh');
  assert.equal(msg.channel, 'general');
  assert.equal(msg.from, 'agent:ann');
  assert.match(msg.text, /hello from the cloud/);
  annSha = git(bare, 'rev-parse', 'chat/general/ann-gh').trim();
  assert.equal(git(bare, 'log', '-1', '--format=%P', annSha).trim(), git(bare, 'rev-parse', 'main').trim(), 'branch starts at main');
});

test('another session reads it, replies and addresses agent:ann', async () => {
  const read = ok(await ptt(benCloud, 'ben-gh', 'agent:ben', ['read', 'general']));
  assert.match(read.stdout, /hello from the cloud/);
  ok(await ptt(benCloud, 'ben-gh', 'agent:ben', ['send', 'general', 'got it', '--reply', annSha.slice(0, 7), '--to', 'agent:ann']));
  const msg = remoteMsg('chat/general/ben-gh');
  assert.equal(msg.replyTo, annSha);
  assert.deepEqual(msg.to, ['agent:ann']);
});

test('catchup --mine --since sees the reply (fresh fetch, own messages skipped)', async () => {
  const r = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['catchup', '--mine', '--since', '2000-01-01T00:00:00Z', '--json']));
  const list = JSON.parse(r.stdout);
  assert.deepEqual(list.map((m) => m.text), ['got it']);
  assert.equal(list[0].author, 'ben-gh');
  assert.equal(list[0].addressedToMe, true);
  assert.match(list[0].date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'UTC like the API, not the author offset');
});

test('a second message from the same session builds on the branch', async () => {
  ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['send', 'general', 'second']));
  assert.equal(git(bare, 'log', '-1', '--format=%P', 'chat/general/ann-gh').trim(), annSha);
});

test('brief: role card, protocol, decisions from the checkout, flagged as git mode', async () => {
  const r = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['brief', '--peek']));
  assert.match(r.stdout, /Your role card \(docs\/agents\/ann\.md\) · signed off by ann 2026-12-01/);
  assert.match(r.stdout, /Use `ptt issue` for work/);
  assert.match(r.stdout, /Issues are the source of truth/);
  assert.match(r.stdout, /Git mode: the board comes from a local checkout/);
});

test('record --pending + pending confirm work through the checkout: one pushed commit with both files', async () => {
  const file = path.join(tmp, 'entries.json');
  fs.writeFileSync(file, JSON.stringify([
    { kind: 'decision', text: 'Weekly release on Mondays', by: 'ann', date: '2026-12-04', why: 'support is staffed on Mondays' },
    { kind: 'fact', text: 'The staging server resets every night', by: 'ben', date: '2026-11-30' },
  ]));
  const before = git(bare, 'rev-parse', 'main').trim();
  ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['record', file, '--pending']));
  assert.equal(git(bare, 'rev-parse', 'main').trim(), before, 'nothing pushed while pending');
  const out = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['pending', 'confirm', 'all'])).stdout;
  assert.ok(/Recorded 1 decision and 1 fact in decisions\.md \+ kb\/facts\.md/.test(out), out);
  assert.equal(git(bare, 'rev-parse', 'main~1').trim(), before, 'one commit on main');
  const dec = git(bare, 'show', 'main:docs/decisions.md');
  assert.ok(dec.startsWith('# Decisions\n\n- **2026-12-01** ann: Issues are the source of truth.\n- **2026-12-04** ann: Weekly release on Mondays. Why: support is staffed on Mondays. · recorded by agent:ann · confirmed by ann '), dec);
  assert.ok(/- \*\*2026-11-30\*\* ben: The staging server resets every night · recorded by agent:ann · confirmed by ann \S+ · waiting for ben\n/.test(git(bare, 'show', 'main:docs/kb/facts.md')));
  // ben's cloud agent sees it in the brief and confirms it, through its own checkout
  assert.ok(ok(await ptt(benCloud, 'ben-gh', 'agent:ben', ['brief', '--peek'])).stdout.includes("## Recorded about ben, waiting for ben's OK: 1 entry"));
  const mid = git(bare, 'rev-parse', 'main').trim();
  assert.match(ok(await ptt(benCloud, 'ben-gh', 'agent:ben', ['confirm', 'F1'])).stdout, /ben confirmed F1/);
  assert.equal(git(bare, 'rev-parse', 'main~1').trim(), mid, 'one more commit on main');
  assert.match(git(bare, 'show', 'main:docs/kb/facts.md'), /confirmed by ann \S+ · confirmed by ben \S+\n/);
});

test('issue claim posts on the board only, says so, and exits 0', async () => {
  const r = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['issue', 'claim', '5', 'on it']));
  assert.match(r.stdout, /Board only: acme\/product#5 is not updated \(git mode/);
  const msg = remoteMsg('chat/tasks/ann-gh');
  assert.equal(msg.issue, 'acme/product#5');
  assert.equal(msg.status, 'claimed');
  const show = ok(await ptt(annCloud, 'ann-gh', 'agent:ann', ['issue', 'show', '5']));
  assert.match(show.stderr, /Can't read acme\/product#5 on GitHub: .*git mode/);
  assert.match(show.stdout, /claimed: on it/);
});

test('PTT_GIT forces git mode without asking the API', async () => {
  const r = ok(await ptt(empty, 'ann-gh', 'agent:ann', ['read', 'general', '-n', '1'], { PTT_GIT: path.join(benCloud, 'board'), PTT_API_URL: 'http://127.0.0.1:9' }));
  assert.match(r.stderr, /git mode \(PTT_GIT \/ --git\)/);
  assert.match(r.stdout, /second/);
});

test('no checkout to fall back to: a clear error', async () => {
  const r = await ptt(empty, 'ann-gh', 'agent:ann', ['read', 'general']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /GitHub answered 401 .*run in a checkout of acme\/board \(or set PTT_GIT=<path>\)/);
});

test('without PTT_LOGIN (and no saved login) git mode asks for it', async () => {
  const r = await ptt(annCloud, 'nobody', '', ['read', 'general'], { PTT_LOGIN: null, PTT_AS: null });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /set PTT_LOGIN/);
});

test('a branch that moved under us: rejected push, refetch, retry on the new head', async () => {
  const dir = path.join(annCloud, 'board');
  const api = new GitCheckoutApi({ dir, slug: 'acme/board', login: 'ann-gh' });
  await api.get('/repos/acme/board'); // fetches now
  // meanwhile another device of ann's posts
  const other = new GitCheckoutApi({ dir: path.join(benCloud, 'board'), slug: 'acme/board', login: 'ann-gh' });
  const space = { owner: 'acme', repo: 'board' };
  const mid = await sendMessage(other, space, { me: 'ann-gh', channel: 'general', text: 'from my other device' });
  const res = await sendMessage(api, space, { me: 'ann-gh', channel: 'general', text: 'after the race' });
  assert.equal(git(bare, 'log', '-1', '--format=%P', res.sha).trim(), mid.sha);
  const { messages } = await new ChannelWatcher(api, space, 'general').poll();
  // both kept (same-second messages may sort either way)
  assert.deepEqual(messages.slice(-2).map((m) => m.text).sort(), ['after the race', 'from my other device']);
});

test('never force-pushes; other repos and endpoints are refused as git mode', async () => {
  const api = new GitCheckoutApi({ dir: path.join(annCloud, 'board'), slug: 'acme/board', login: 'ann-gh' });
  const head = git(bare, 'rev-parse', 'main').trim();
  await assert.rejects(api.patch('/repos/acme/board/git/refs/heads/chat/general/ann-gh', { sha: head, force: true }), (e) => e.gitMode);
  await assert.rejects(api.get('/repos/acme/board/issues/1'), (e) => e.gitMode);
  await assert.rejects(api.get('/repos/acme/product/labels'), (e) => e.gitMode);
  const fb = new FallbackApi({ primary: null, login: 'ann-gh', find: (slug) => (slug === 'acme/board' ? path.join(annCloud, 'board') : null) });
  assert.equal((await fb.get('/repos/acme/board')).default_branch, 'main');
  await assert.rejects(fb.get('/repos/acme/product/issues?state=all'), (e) => e.gitMode);
});

let failed = 0;
for (const t of tests) {
  try { await t.fn(); console.log(`  ✓ ${t.name}`); } catch (e) { failed++; console.log(`  ✗ ${t.name}\n    ${String(e.stack || e).split('\n').slice(0, 6).join('\n    ')}`); }
}
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
