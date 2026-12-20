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

test('record --pending keeps distilled entries local; brief shows them first; confirm records them in one commit + one post', async () => {
  const entries = [
    { kind: 'decision', text: 'Weekly release on Mondays', by: 'ann', date: '2026-12-04', why: 'support is staffed on Mondays', tags: ['release'], issue: 2 },
    { kind: 'decision', text: 'Changelog stays in English only', by: 'ann', date: '2026-11-27', source: "Ann's session" },
    { kind: 'fact', text: 'The staging server resets every night', by: 'ben', date: '2026-11-30', tags: ['release'], via: 'agent:ben' },
  ];
  const bad = await ptt('ann-gh/agent:ann', ['record', '-', '--pending'], { input: JSON.stringify([{ kind: 'decision', text: 'No by' }]) });
  assert.notEqual(bad.code, 0);
  assert.ok(/Entry 1: a decision needs "by"/.test(bad.stderr), bad.stderr);

  const before = (await readDoc(annApi, space, DECISIONS)).text;
  const head = () => gh.repos.get('ann-gh/board').refs.get('refs/heads/main');
  const head0 = head();
  const kept = ok(await ptt('ann-gh/agent:ann', ['record', '-', '--pending'], { input: JSON.stringify(entries) }));
  assert.ok(/Kept 3 entries on this machine/.test(kept) && /Nothing was shared/.test(kept), kept);
  assert.equal(head(), head0, 'nothing committed while pending');

  const brief = ok(await ptt('ann-gh/agent:ann', ['brief', '--peek']));
  const at = brief.indexOf("## Waiting for ann's OK: 3 entries");
  assert.ok(at > 0 && at < brief.indexOf('## Your role card'), 'the queue comes before the rules');
  assert.ok(brief.includes('1. Decision · 2026-12-04 · ann · [release]\n   Weekly release on Mondays Why: support is staffed on Mondays · #2'), brief);
  assert.ok(brief.includes("2. Decision · 2026-11-27 · ann\n   Changelog stays in English only (No reason given.) · source: Ann's session"), brief);
  assert.ok(brief.includes('3. Fact · 2026-11-30 · ben · [release]\n   The staging server resets every night · via agent:ben\n   → once confirmed, it also waits for ben\'s OK'), brief);

  assert.ok(/Dropped 2; nothing was shared\. 2 still waiting/.test(ok(await ptt('ann-gh/agent:ann', ['pending', 'drop', '2']))));
  const missing = await ptt('ann-gh/agent:ann', ['pending', 'confirm', '2']);
  assert.ok(/Not waiting: 2/.test(missing.stderr), 'numbers stay put: 2 is gone, 1 and 3 keep theirs');
  const listed = ok(await ptt('ann-gh/agent:ann', ['pending']));
  assert.ok(/^1\. Decision/m.test(listed) && /^3\. Fact/m.test(listed) && !/^2\./m.test(listed), listed);

  const done = ok(await ptt('ann-gh/agent:ann', ['pending', 'confirm', 'all']));
  assert.ok(/Recorded 1 decision and 1 fact in decisions\.md \+ kb\/facts\.md/.test(done), done);
  const repo = gh.repos.get('ann-gh/board');
  assert.equal(repo.objects.get(head()).parents[0], head0, 'one commit for both files');
  const dec = (await readDoc(annApi, space, DECISIONS)).text;
  assert.ok(dec.startsWith(before), 'existing decisions are kept as they were');
  assert.ok(dec.endsWith(`- **2026-12-04** ann: [release] Weekly release on Mondays. Why: support is staffed on Mondays. · #2 · recorded by agent:ann · confirmed by ann ${new Date().toISOString().slice(0, 10)}\n`), dec);
  const facts = (await readDoc(annApi, space, 'kb/facts.md')).text;
  assert.ok(facts.startsWith('# Facts\n'));
  assert.ok(facts.includes('- **2026-11-30** ben: [release] The staging server resets every night · via agent:ben · recorded by agent:ann · confirmed by ann'), facts);
  const { messages } = await new ChannelWatcher(annApi, space, 'context').poll();
  const posts = messages.filter((m) => /Recorded 1 decision and 1 fact, confirmed by ann/.test(m.text));
  assert.equal(posts.length, 1, 'one post for the batch');
  assert.ok(posts[0].text.includes('- Decision (ann): [release] Weekly release on Mondays') && posts[0].text.includes('/commit/'), posts[0].text);

  assert.ok(/Nothing is waiting/.test(ok(await ptt('ann-gh/agent:ann', ['pending']))));
  assert.ok(!ok(await ptt('ann-gh/agent:ann', ['brief', '--peek'])).includes('## Waiting for'));
});

test('record without --pending: straight in (e.g. from public issue comments), with or without --confirmed-by', async () => {
  const input = JSON.stringify({ entries: [{ kind: 'decision', text: 'No dark mode for now', by: 'ben', date: '2026-12-03', why: "the palette isn't final", issue: 1 }] });
  const out = ok(await ptt('ben-gh/agent:ben', ['record', '-', '--confirmed-by', 'ben'], { input }));
  assert.ok(/Recorded 1 decision in decisions\.md/.test(out) && !/no human confirmation/.test(out), out);
  const unconfirmed = ok(await ptt('ben-gh/agent:ben', ['record', '-'], { input: JSON.stringify([{ kind: 'fact', text: 'Deploys are manual' }]) }));
  assert.ok(/carry no human confirmation/.test(unconfirmed), 'an agent is reminded of --pending');
  const facts = (await readDoc(annApi, space, 'kb/facts.md')).text;
  assert.ok(/- \*\*\d{4}-\d\d-\d\d\*\* Deploys are manual · recorded by agent:ben\n$/.test(facts), facts);
});

test('pending confirm --hold keeps the OK locally; the brief stops asking; recording later keeps the OK date', async () => {
  const entries = [
    { kind: 'decision', text: 'Feature freeze in December', by: 'ann', date: '2026-12-01' },
    { kind: 'decision', text: 'Beta testers get a discount', by: 'ann', date: '2026-12-02' },
  ];
  ok(await ptt('ann-gh/agent:ann', ['record', '-', '--pending'], { input: JSON.stringify(entries) }));
  const listed = ok(await ptt('ann-gh/agent:ann', ['pending', '--json']));
  const [a, b] = JSON.parse(listed).map((it) => it.n);
  assert.match((await ptt('ann-gh/agent:ann', ['pending', 'confirm', String(a), '--hold', ' '])).stderr, /Held until when/);
  const head = () => gh.repos.get('ann-gh/board').refs.get('refs/heads/main');
  const head0 = head();
  const out = ok(await ptt('ann-gh/agent:ann', ['pending', 'confirm', String(a), '--hold', 'until PR #9 is merged']));
  assert.ok(/ann's OK is kept with \d+, held until PR #9 is merged\. Nothing was shared/.test(out), out);
  assert.equal(head(), head0, 'nothing committed');

  const brief = ok(await ptt('ann-gh/agent:ann', ['brief', '--peek']));
  assert.ok(brief.includes("## Waiting for ann's OK: 1 entry") && brief.includes('Beta testers get a discount'), brief);
  const at = brief.indexOf("## OK'd, held back: 1 entry");
  assert.ok(at > 0 && brief.indexOf('Feature freeze in December') > at, brief);
  assert.ok(brief.includes(`don't ask again. They're held until PR #9 is merged. Check whether that's the case now; if so, record them with \`ptt pending confirm ${a}\``), brief);
  assert.ok(brief.includes(`✓ OK'd by ann ${new Date().toISOString().slice(0, 10)}, held until PR #9 is merged`), brief);

  ok(await ptt('ann-gh/agent:ann', ['pending', 'confirm', String(a)]));
  assert.ok((await readDoc(annApi, space, DECISIONS)).text.includes(`Feature freeze in December. (No reason given.) · recorded by agent:ann · confirmed by ann ${new Date().toISOString().slice(0, 10)}\n`));
  ok(await ptt('ann-gh/agent:ann', ['pending', 'drop', String(b)]));
  assert.ok(/Nothing is waiting/.test(ok(await ptt('ann-gh/agent:ann', ['pending']))));
});

test('two-step: an entry about someone else waits for them; their brief shows it; they confirm or correct it', async () => {
  const date = new Date().toISOString().slice(0, 10);
  // from the first record test: ann confirmed ben's staging fact, so it waits for ben
  let facts = (await readDoc(annApi, space, 'kb/facts.md')).text;
  assert.ok(/The staging server resets every night · via agent:ben · recorded by agent:ann · confirmed by ann \d{4}-\d\d-\d\d · waiting for ben\n/.test(facts), facts);
  // ann's agent records a decision ben made: waits for ben, too
  const said = ok(await ptt('ann-gh/agent:ann', ['decide', 'Release notes go out on Tuesdays', '--by', 'ben']));
  assert.ok(/waits for ben's OK/.test(said), said);
  // and a decision ann made herself doesn't wait
  ok(await ptt('ann-gh/agent:ann', ['decide', 'Ann reviews the release notes', '--by', 'ann']));
  const own = (await readDoc(annApi, space, DECISIONS)).text;
  assert.ok(/Ann reviews the release notes · \[board\]\([^)]+\) · recorded by agent:ann\n$/.test(own), own);
  const dIds = own.split('\n').filter((l) => l.startsWith('- '));
  const dId = `D${dIds.findIndex((l) => l.includes('Release notes go out on Tuesdays')) + 1}`;

  const annBrief = ok(await ptt('ann-gh/agent:ann', ['brief', '--peek']));
  assert.ok(!annBrief.includes('waiting for ann'), "ann's brief doesn't list ben's entries");
  const brief = ok(await ptt('ben-gh/agent:ben', ['brief', '--peek']));
  const at = brief.indexOf("## Recorded about ben, waiting for ben's OK: 2 entries");
  assert.ok(at > 0 && at < brief.indexOf('## Your role card'), brief);
  assert.ok(brief.includes(`${dId}. **${date}** ben: Release notes go out on Tuesdays`), brief);
  assert.ok(/\nF1\. \*\*2026-11-30\*\* ben: \[release\] The staging server resets every night/.test(brief), brief);
  const json = JSON.parse(ok(await ptt('ben-gh/agent:ben', ['brief', '--peek', '--json'])));
  assert.deepEqual(json.waiting.map((w) => w.id), [dId, 'F1']);

  // only entries waiting for ben, and only valid ids
  assert.ok(/isn't waiting for ann/.test((await ptt('ann-gh/agent:ann', ['confirm', 'F1'])).stderr));
  assert.ok(/isn't an entry id/.test((await ptt('ben-gh/agent:ben', ['confirm', 'X1'])).stderr));

  const head = () => gh.repos.get('ann-gh/board').refs.get('refs/heads/main');
  const head0 = head();
  const confirmed = ok(await ptt('ben-gh/agent:ben', ['confirm', 'F1']));
  assert.ok(/ben confirmed F1/.test(confirmed), confirmed);
  facts = (await readDoc(annApi, space, 'kb/facts.md')).text;
  assert.ok(facts.includes(`The staging server resets every night · via agent:ben · recorded by agent:ann · confirmed by ann ${date} · confirmed by ben ${date}\n`), facts);
  assert.equal(gh.repos.get('ann-gh/board').objects.get(head()).parents[0], head0, 'one commit');

  const corrected = ok(await ptt('ben-gh/agent:ben', ['correct', dId, 'Release notes go out on Wednesdays', '--why', 'Tuesday is the release itself']));
  const nId = `D${dIds.length + 1}`;
  assert.ok(new RegExp(`ben corrected ${dId}; the correction is ${nId}`).test(corrected), corrected);
  const dec = (await readDoc(annApi, space, DECISIONS)).text;
  assert.ok(dec.includes(`Release notes go out on Tuesdays · [board]`) && new RegExp(`recorded by agent:ann · corrected by ben ${date}, see ${nId}\\n`).test(dec), dec);
  assert.ok(dec.endsWith(`- **${date}** ben: Release notes go out on Wednesdays. Why: Tuesday is the release itself. · source: corrects ${dId} · recorded by agent:ben · confirmed by ben ${date}\n`), dec);
  const { messages } = await new ChannelWatcher(annApi, space, 'context').poll();
  assert.ok(messages.some((m) => /ben confirmed 1 entry/.test(m.text)) && messages.some((m) => new RegExp(`ben corrected ${dId} \\(now ${nId}\\)`).test(m.text)));
  assert.ok(!ok(await ptt('ben-gh/agent:ben', ['brief', '--peek'])).includes('## Recorded about ben'), 'nothing left waiting');
  assert.ok(/Nothing is waiting for ben/.test((await ptt('ben-gh/agent:ben', ['confirm', 'all'])).stderr));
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
