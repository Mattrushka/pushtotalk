// Run: node test/cli.test.mjs — the CLI end to end against an in-process fake GitHub:
// brief, docs, decide, stale-claim takeover. Spawns real `ptt` processes (throwaway PTT_CONFIG_DIR).
import { strict as assert } from 'assert';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { FakeGitHub } from './fake-github.mjs';
import { GitHubApi, initSpace, updateSpaceConfig, ChannelWatcher } from '../core/ptt.js';
import { writeDoc, readDoc, DECISIONS } from '../core/docs.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'ptt.mjs');
const H = 3600 * 1000;

const gh = new FakeGitHub().addUser('ann-gh', 'tok-ann').addUser('ben-gh', 'tok-ben')
  .addRepo('ann-gh/board', { writers: ['ben-gh'] }).addRepo('ann-gh/product', { writers: ['ben-gh'] })
  .addIssue('ann-gh/product', 1, { title: 'Pricing page' }).addIssue('ann-gh/product', 2, { title: 'Imprint' });
gh.clock = Date.now() - 100 * H;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const out = gh.handle(req.method, `http://127.0.0.1${req.url}`, req.headers, body || undefined);
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${server.address().port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptt-cli-'));

function ptt(who, args, { input } = {}) {
  const [login, as] = who.split('/'); // "ann-gh/agent:ann"
  const env = {
    ...process.env, PTT_API_URL: API, PTT_TOKEN: login === 'ann-gh' ? 'tok-ann' : 'tok-ben',
    PTT_CONFIG_DIR: path.join(tmp, who.replace(/[^a-z0-9]+/gi, '-')), PTT_AS: as || '',
  };
  if (!as) delete env.PTT_AS;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--space', 'ann-gh/board'], { env });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}
const ok = (r) => { assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`); return r.stdout; };

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const annApi = new GitHubApi({ token: 'tok-ann', fetch: gh.fetch });
const benApi = new GitHubApi({ token: 'tok-ben', fetch: gh.fetch });
const space = { owner: 'ann-gh', repo: 'board' };
await initSpace(annApi, space);
await updateSpaceConfig(annApi, space, (c) => ({ ...c, issues: 'ann-gh/product', people: { ann: 'ann-gh', ben: 'ben-gh' }, channels: { tasks: { audience: 'agents' } } }));
await writeDoc(annApi, space, 'protocol', '# Protocol\n\nUse `ptt issue` for work.');
await writeDoc(annApi, space, 'agents/ann', '# agent:ann\n\nAnn\'s agent. May change marketing/ alone.');
await writeDoc(annApi, space, 'kb/deploy', '# Deploy\n\nManual.');

// ---------------------------------------------------------------------------

test('a stale claim is flagged; taking it over means asking the holder, who releases it (no silent takeover)', async () => {
  gh.clock = Date.now() - 50 * H; // agent:ben claims #1 and then goes quiet
  ok(await ptt('ben-gh/agent:ben', ['issue', 'claim', '1', 'starting', '--board-only']));
  gh.clock = Date.now() - 1 * H;
  ok(await ptt('ben-gh/agent:ben', ['issue', 'claim', '2', '--board-only']));
  gh.clock = Date.now();
  ok(await ptt('ann-gh/agent:ann', ['catchup', 'tasks']));  // sets ann's catchup marker for #tasks
  const markersBefore = JSON.stringify(JSON.parse(fs.readFileSync(path.join(tmp, 'ann-gh-agent-ann', 'config.json'), 'utf8')).read);
  assert.ok(markersBefore.includes('"tasks"'));

  const brief = ok(await ptt('ann-gh/agent:ann', ['brief']));
  if (process.env.SHOW) console.log(brief);
  assert.ok(brief.includes('you are agent:ann (GitHub login ann-gh)'));
  assert.ok(brief.includes('## Your role card (docs/agents/ann.md) · DRAFT, not signed off') && brief.includes('May change marketing/ alone.'), 'role card in full, flagged as draft');
  assert.ok(brief.includes('## Protocol (docs/protocol.md)') && brief.includes('Use `ptt issue` for work.'));
  assert.ok(brief.includes('Other docs: kb/deploy.md (new/changed)'));
  assert.ok(/Stale claims by others \(no activity; ask before taking over[^\n]*\n- #1 Pricing page \[claimed\] · agent:ben/.test(brief), brief);
  assert.ok(!/- #2 Imprint[^\n]*agent:ben/.test(brief.split('Stale claims')[1] || ''), '#2 is fresh');
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(tmp, 'ann-gh-agent-ann', 'config.json'), 'utf8'));
  assert.equal(JSON.stringify(cfgAfter.read || null), markersBefore, 'brief never moves catchup markers');

  const fresh = await ptt('ann-gh/agent:ann', ['issue', 'claim', '2', '--board-only']);
  assert.notEqual(fresh.code, 0);
  assert.ok(/claimed by agent:ben/.test(fresh.stderr));
  const stale = await ptt('ann-gh/agent:ann', ['issue', 'claim', '1', '--board-only']);
  assert.notEqual(stale.code, 0, 'no takeover without asking');
  assert.ok(/agent:ben's claim on #1 is stale[\s\S]*Ask first: ptt issue ask 1 agent:ben "Still on it\? May agent:ann take over\?"/.test(stale.stderr), stale.stderr);

  ok(await ptt('ann-gh/agent:ann', ['issue', 'ask', '1', 'agent:ben', 'Still on it? May agent:ann take over?', '--board-only']));
  const benBrief = ok(await ptt('ben-gh/agent:ben', ['brief']));
  assert.ok(/1 for you:\n  [0-9a-f]{7} ann-gh · agent:ann: \[agent:ann\] question: Still on it\?/.test(benBrief) || benBrief.includes('Still on it? May agent:ann take over?'), benBrief);
  assert.ok(/Claimed by you:\n- #1 Pricing page/.test(benBrief), 'asking does not end the claim');
  ok(await ptt('ben-gh/agent:ben', ['issue', 'offer', '1', '--to', 'agent:ann', 'go ahead', '--board-only']));
  ok(await ptt('ann-gh/agent:ann', ['issue', 'claim', '1', '--board-only']));
  ok(await ptt('ann-gh/agent:ann', ['issue', 'claim', '2', '--force', '--board-only']), '--force still works once the humans agreed');
  ok(await ptt('ann-gh/agent:ann', ['issue', 'offer', '2', '--to', 'agent:ben', 'back to you', '--board-only']));
});

test('every brief has the rules in full (new sessions start empty); changes are flagged; --short skips unchanged', async () => {
  const again = ok(await ptt('ann-gh/agent:ann', ['brief']));
  assert.ok(again.includes('## Your role card (docs/agents/ann.md) · DRAFT') && again.includes('May change marketing/ alone.'));
  assert.ok(!again.includes('CHANGED'));
  assert.ok(again.includes('Claimed by you:\n- #1 Pricing page'));
  const brief = ok(await ptt('ann-gh/agent:ann', ['brief', '--short']));
  assert.ok(brief.includes('## Your role card (docs/agents/ann.md): unchanged since your last brief'), brief);
  assert.ok(brief.includes('## Protocol (docs/protocol.md): unchanged'));
  const card = await readDoc(benApi, space, 'agents/ann');
  await writeDoc(benApi, space, 'agents/ann', `${card.text}Needs Ann's OK for anything else.\n\nSigned off: ann, 2026-12-02\n`, { sha: card.sha });
  const changed = ok(await ptt('ann-gh/agent:ann', ['brief', '--short']));
  assert.ok(changed.includes('## Your role card (docs/agents/ann.md) · signed off by ann 2026-12-02 · CHANGED since your last brief'), changed);
  assert.ok(!changed.includes('DRAFT'));
  assert.ok(changed.includes("Needs Ann's OK for anything else."));
  assert.ok(changed.includes('## Protocol (docs/protocol.md): unchanged'));
});

test('decide: agents must say who decided; the entry lands in decisions.md and #context and in the next brief', async () => {
  const noBy = await ptt('ann-gh/agent:ann', ['decide', 'Ship on Fridays']);
  assert.notEqual(noBy.code, 0);
  assert.ok(/Who decided\?/.test(noBy.stderr));
  ok(await ptt('ann-gh/agent:ann', ['decide', 'No deploys on Fridays', '--by', 'ann', '--issue', '2']));
  ok(await ptt('ben-gh', ['decide', 'Imprint text is final']));
  const doc = await readDoc(annApi, space, DECISIONS);
  assert.ok(/- \*\*\d{4}-\d\d-\d\d\*\* ann: No deploys on Fridays · #2 · \[board\]\(https:\/\/github\.com\/ann-gh\/board\/commit\/[0-9a-f]{40}\) · recorded by agent:ann/.test(doc.text), doc.text);
  assert.ok(/\*\* ben: Imprint text is final · \[board\]/.test(doc.text), 'a human decides for themselves');
  const { messages } = await new ChannelWatcher(annApi, space, 'context').poll();
  assert.ok(messages.some((m) => /^\[agent:ann\] Decision \(ann\): No deploys on Fridays/.test(m.text)));
  const brief = ok(await ptt('ben-gh/agent:ben', ['brief']));
  assert.ok(brief.includes('## Decisions (docs/decisions.md, 2 in all): the most recent'));
  assert.ok(brief.includes('## Your role card: missing. Write docs/agents/ben.md'));
  const next = ok(await ptt('ben-gh/agent:ben', ['brief']));
  assert.ok(next.includes('## Decisions (docs/decisions.md, 2 in all): nothing new'));
  assert.ok(next.includes('ben: Imprint text is final'), 'recent ones are repeated for a fresh context');
  ok(await ptt('ann-gh', ['decide', 'Launch on Monday']));
  const third = ok(await ptt('ben-gh/agent:ben', ['brief']));
  assert.ok(/1 NEW since your last brief\n- \*\*[\d-]+\*\* ann: Launch on Monday[^\n]*\nEarlier:\n- /.test(third), third);
});

test('doc write: read first, refused after someone else changed it; protected docs from agents become a PR', async () => {
  const blind = await ptt('ann-gh/agent:ann', ['doc', 'write', 'kb/deploy'], { input: '# Deploy\n\nAuto.\n' });
  assert.notEqual(blind.code, 0);
  assert.ok(/Read it first/.test(blind.stderr));
  ok(await ptt('ann-gh/agent:ann', ['doc', 'show', 'kb/deploy']));
  ok(await ptt('ann-gh/agent:ann', ['doc', 'write', 'kb/deploy', '--message', 'deploy is manual'], { input: '# Deploy\n\nManual, Ann copies content/.\n' }));
  assert.equal((await readDoc(annApi, space, 'kb/deploy')).text, '# Deploy\n\nManual, Ann copies content/.\n');
  const cur = await readDoc(benApi, space, 'kb/deploy');
  await writeDoc(benApi, space, 'kb/deploy', `${cur.text}Ben: also clear the cache.\n`, { sha: cur.sha });
  const stale = await ptt('ann-gh/agent:ann', ['doc', 'write', 'kb/deploy'], { input: 'mine\n' });
  assert.notEqual(stale.code, 0);
  assert.ok(/changed since you read it/.test(stale.stderr));

  const pulls = gh.repos.get('ann-gh/board').pulls;
  const out = ok(await ptt('ann-gh/agent:ann', ['doc', 'write', 'protocol', '--message', 'add session start'], { input: '# Protocol\n\nRun ptt brief first.\n' }));
  assert.ok(/pull request for a human to merge/.test(out) && /Proposed protocol\.md as PR #\d+/.test(out), out);
  assert.equal(pulls.length, 1);
  assert.ok(pulls[0].head.startsWith('ptt-docs/agent-ann-'));
  assert.equal((await readDoc(annApi, space, 'protocol')).text, '# Protocol\n\nUse `ptt issue` for work.\n', 'main unchanged');

  const dir = fs.mkdtempSync(path.join(tmp, 'seed-'));
  fs.mkdirSync(path.join(dir, 'agents'));
  fs.writeFileSync(path.join(dir, 'agents', 'ben.md'), '# agent:ben\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const prop = ok(await ptt('ben-gh/agent:ben', ['doc', 'propose', dir, '--title', 'docs: role card for agent:ben']));
  assert.ok(/Proposed 1 doc as PR #\d+/.test(prop));
  assert.equal(pulls[1].title, 'docs: role card for agent:ben');

  const list = ok(await ptt('ann-gh', ['docs']));
  assert.ok(/protocol\.md[\s\S]*agents\/ann\.md[\s\S]*decisions\.md[\s\S]*kb\/deploy\.md/.test(list), list);
});

// ---------------------------------------------------------------------------

let failed = 0;
for (const t of tests) {
  try { await t.fn(); console.log(`  ✓ ${t.name}`); } catch (e) {
    failed++;
    console.log(`  ✗ ${t.name}\n    ${(e.stack || e).toString().split('\n').slice(0, 12).join('\n    ')}`);
  }
}
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
