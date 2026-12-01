// Run: node test/docs.test.mjs — team docs (docs/ in the space repo), the Markdown renderer, stale claims, myWork.
import { strict as assert } from 'assert';
import { FakeGitHub } from './fake-github.mjs';
import { GitHubApi, initSpace } from '../core/ptt.js';
import {
  docPath, roleCardPath, isProtectedDoc, listDocs, readDoc, writeDoc, proposeDocs, lastChange, appendDecision,
  decisionLines, decisionLine, signOff, DECISIONS, PROTOCOL,
} from '../core/docs.js';
import { renderMarkdown } from '../core/markdown.js';
import { issueThreads, isStale, overview, myWork } from '../core/issues.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function setup() {
  const gh = new FakeGitHub().addUser('ann-gh', 'tok-ann').addUser('ben-gh', 'tok-ben').addRepo('ann-gh/board', { writers: ['ben-gh'] });
  const ann = new GitHubApi({ token: 'tok-ann', fetch: gh.fetch });
  const ben = new GitHubApi({ token: 'tok-ben', fetch: gh.fetch });
  const space = { owner: 'ann-gh', repo: 'board' };
  await initSpace(ann, space);
  return { gh, ann, ben, space };
}

// ---------------------------------------------------------------------------

test('docPath normalises and refuses paths outside docs/', () => {
  assert.equal(docPath('protocol'), 'docs/protocol.md');
  assert.equal(docPath('agents/ben.md'), 'docs/agents/ben.md');
  assert.equal(docPath('docs/kb/deploy.md'), 'docs/kb/deploy.md');
  assert.throws(() => docPath('../ptt.json'), /Not a doc path/);
  assert.throws(() => docPath('kb/../../x'), /Not a doc path/);
  assert.throws(() => docPath('kb/a b.md'), /Not a doc path/);
  assert.equal(roleCardPath('agent:Ben'), 'docs/agents/ben.md');
  assert.equal(roleCardPath('ben-gh'), null);
  assert.ok(isProtectedDoc(PROTOCOL) && isProtectedDoc('docs/agents/ben.md'));
  assert.ok(!isProtectedDoc(DECISIONS) && !isProtectedDoc('docs/kb/deploy.md'));
});

test('signOff: the last "Signed off: <name>, <date>" line; none = draft', () => {
  assert.deepEqual(signOff('# agent:ben\n\n- may do x\n\nSigned off: ben, 2026-12-02\n'), { by: 'ben', date: '2026-12-02' });
  assert.deepEqual(signOff('**Signed off:** ann, 2026-12-01\nSigned off: ann · 2026-12-03'), { by: 'ann', date: '2026-12-03' });
  assert.deepEqual(signOff('Signed off: ben'), { by: 'ben', date: null });
  assert.equal(signOff('# agent:ben\n\nSigned off: …'), null, 'placeholder is not a sign-off');
  assert.equal(signOff('Not signed off yet'), null);
});

test('write, list (manual order), read, last change; a stale sha is refused', async () => {
  const { ann, ben, space } = await setup();
  assert.deepEqual(await listDocs(ann, space), []);
  assert.equal(await readDoc(ann, space, 'protocol'), null);
  await writeDoc(ann, space, 'kb/deploy.md', '# Deploy\n');
  await writeDoc(ann, space, 'protocol', '# Protocol\n\nRule 1');
  await writeDoc(ann, space, 'agents/ben', '# agent:ben\n');
  await writeDoc(ann, space, DECISIONS, '# Decisions\n');
  assert.deepEqual((await listDocs(ann, space)).map((d) => d.path),
    ['docs/protocol.md', 'docs/agents/ben.md', 'docs/decisions.md', 'docs/kb/deploy.md']);
  const doc = await readDoc(ben, space, 'protocol.md');
  assert.equal(doc.text, '# Protocol\n\nRule 1\n');
  const res = await writeDoc(ben, space, 'protocol', `${doc.text}Rule 2\n`, { sha: doc.sha, message: 'docs: rule 2' });
  assert.ok(res.sha && res.commit);
  await assert.rejects(writeDoc(ann, space, 'protocol', 'overwrite', { sha: doc.sha }), (e) => e.conflict && /changed since you read it/.test(e.message));
  await assert.rejects(writeDoc(ann, space, 'protocol', 'blind'), (e) => e.conflict, 'no sha = new file only');
  const change = await lastChange(ann, space, 'protocol');
  assert.equal(change.message, 'docs: rule 2');
  assert.equal(change.author, 'ben-gh');
});

test('proposeDocs: one commit on a new branch + a pull request; main is untouched', async () => {
  const { gh, ben, space } = await setup();
  const pr = await proposeDocs(ben, space, [{ path: 'protocol', text: '# P' }, { path: 'agents/ben', text: '# B' }], { title: 'docs: seed', branch: 'ptt-docs/seed' });
  assert.equal(pr.branch, 'ptt-docs/seed');
  assert.ok(/\/pull\/\d+$/.test(pr.url));
  const repo = gh.repos.get('ann-gh/board');
  assert.equal(repo.pulls[0].head, 'ptt-docs/seed');
  assert.equal(repo.pulls[0].base, 'main');
  assert.deepEqual(await listDocs(ben, space), [], 'nothing on main until merged');
  assert.deepEqual((await listDocs(ben, space, { branch: 'ptt-docs/seed' })).map((d) => d.path), ['docs/protocol.md', 'docs/agents/ben.md']);
});

test('decisions: appended in order, header created, entries parsed', async () => {
  const { ann, ben, space } = await setup();
  await appendDecision(ann, space, { text: 'Tube chart postponed.', by: 'ben', date: '2026-11-28', recordedBy: 'agent:ben' });
  await appendDecision(ben, space, { text: '#human is for humans only', by: 'ben', date: '2026-11-28', issue: 25, link: 'https://x/commit/1' });
  const doc = await readDoc(ann, space, DECISIONS);
  assert.ok(doc.text.startsWith('# Decisions'));
  assert.deepEqual(decisionLines(doc.text), [
    '- **2026-11-28** ben: Tube chart postponed. · recorded by agent:ben',
    '- **2026-11-28** ben: #human is for humans only · #25 · [board](https://x/commit/1)',
  ]);
  assert.equal(decisionLine({ text: 'a\nb', by: 'ann', date: 'd', recordedBy: 'ann' }), '- **d** ann: a b');
});

test('markdown: structure renders, everything else is escaped, only safe links', () => {
  const html = renderMarkdown([
    '# Title', '', 'Text with **bold**, *it*, `<code>` and <script>alert(1)</script>.', '',
    '- one', '  - nested', '- two [card](agents/ben.md) [up](../ptt.json) [x](javascript:alert(1)) [ok](https://example.com/a?b=1&c=2)',
    '', '1. first', '2. second', '', '> quoted', '', '| a | b |', '|---|---|', '| 1 | <i>2</i> |', '', '```', '<b>raw</b>', '```', '', '---',
    'Bare https://example.com/x. and "<img src=x onerror=alert(1)>"',
  ].join('\n'), { from: 'docs/protocol.md' });
  assert.ok(html.includes('<h2>Title</h2>'), 'h1 becomes h2 (the view has the page title)');
  assert.ok(html.includes('<strong>bold</strong>') && html.includes('<em>it</em>') && html.includes('<code>&lt;code&gt;</code>'));
  assert.ok(!/<script|<img|<i>|<b>raw/.test(html), 'no raw HTML survives');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<ul><li>one<ul><li>nested</li></ul></li>'));
  assert.ok(html.includes('<a href="#" data-doc="docs/agents/ben.md">card</a>'));
  assert.ok(!html.includes('ptt.json"'), 'links outside docs/ are not doc links');
  assert.ok(!/href="javascript/i.test(html));
  assert.ok(html.includes('href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer"'));
  assert.ok(html.includes('<ol><li>first</li><li>second</li></ol>'));
  assert.ok(html.includes('<blockquote><p>quoted</p></blockquote>'));
  assert.ok(html.includes('<td>&lt;i&gt;2&lt;/i&gt;</td>'));
  assert.ok(html.includes('<pre><code>&lt;b&gt;raw&lt;/b&gt;</code></pre>'));
  assert.ok(html.includes('<hr>'));
  assert.ok(html.includes('<a href="https://example.com/x" target="_blank" rel="noopener noreferrer">https://example.com/x</a>.'));
});

// stale claims + myWork --------------------------------------------------------

const REPO = 'acme/product';
const people = { ann: 'ann-gh', ben: 'ben-gh' };
const H = 3600 * 1000;
const NOW = Date.parse('2026-12-01T12:00:00Z');
let n = 0;
const msg = (author, text, hoursAgo, extra = {}) => ({
  sha: `m${String(++n).padStart(3, '0')}`.padEnd(40, '0'), author, text, date: new Date(NOW - hoursAgo * H).toISOString(),
  replyTo: null, from: null, to: [], issue: null, status: null, needs: [], pr: null, ...extra,
});

test('claims go stale after N hours without activity on the thread', () => {
  const a = msg('ann-gh', '[agent:ann] claimed', 60, { from: 'agent:ann', issue: `${REPO}#1`, status: 'claimed' });
  const b = msg('ben-gh', '[agent:ben] claimed', 50, { from: 'agent:ben', issue: `${REPO}#2`, status: 'claimed' });
  const b2 = msg('ben-gh', '[agent:ben] Handoff: half done', 10, { from: 'agent:ben', issue: `${REPO}#2`, status: 'note' });
  const threads = issueThreads([a, b, b2], { defaultRepo: REPO, people });
  assert.equal(isStale(threads.get('acme/product#1'), { now: NOW, hours: 48 }), true);
  assert.equal(isStale(threads.get('acme/product#2'), { now: NOW, hours: 48 }), false, 'a note keeps the claim alive');
  assert.equal(isStale(threads.get('acme/product#2'), { now: NOW, hours: 8 }), true);
  const ov = overview(threads, null, { identity: 'ann-gh', login: 'ann-gh' }, { people, issuesRepo: REPO, now: NOW, staleHours: 48 });
  assert.deepEqual(ov.inProgress.map((it) => [it.number, it.stale]), [[2, false], [1, true]]);
});

test('myWork: claimed, offered, answered, waiting, stale claims of others', () => {
  const mine = msg('ann-gh', '[agent:ann] claimed', 2, { from: 'agent:ann', issue: `${REPO}#1`, status: 'claimed' });
  const offer = msg('ben-gh', '[agent:ben] offered to agent:ann', 3, { from: 'agent:ben', to: ['agent:ann'], issue: `${REPO}#2`, status: 'open' });
  const ask = msg('ann-gh', '[agent:ann] question: which price?', 5, { from: 'agent:ann', issue: `${REPO}#3`, status: 'needs-human', needs: ['ben'] });
  const reply = msg('ben-gh', '49 EUR', 4, { issue: `${REPO}#3`, replyTo: ask.sha });
  const ask2 = msg('ann-gh', '[agent:ann] question: logo?', 5, { from: 'agent:ann', issue: `${REPO}#4`, status: 'needs-human', needs: ['ben'] });
  const ask3 = msg('ann-gh', '[agent:ann] question: font?', 5, { from: 'agent:ann', issue: `${REPO}#6`, status: 'needs-human', needs: ['ben'] });
  const old = msg('ben-gh', '[agent:ben] claimed', 72, { from: 'agent:ben', issue: `${REPO}#5`, status: 'claimed' });
  const legacy = msg('ann-gh', '[agent:ann] Issue #7: outside my scope. Noted for Ben.', 6, { from: 'agent:ann' });
  const threads = issueThreads([mine, offer, ask, reply, ask2, ask3, old, legacy], { defaultRepo: REPO, people });
  const issues = new Map([
    [4, { number: 4, title: 'Logo', state: 'open', labels: ['needs: ben'], assignees: [], url: 'u4' }],
    [6, { number: 6, title: 'Font', state: 'open', labels: [], assignees: [], url: 'u6' }], // ben removed the label on GitHub
    [7, { number: 7, title: 'Scope', state: 'open', labels: [], assignees: [], url: 'u7' }], // free-text ask: never had a label
  ]);
  const w = myWork(threads, issues, { identity: 'agent:ann', login: 'ann-gh' }, { people, issuesRepo: REPO, now: NOW });
  assert.deepEqual(w.claimed.map((it) => it.number), [1]);
  assert.deepEqual(w.offered.map((it) => it.number), [2]);
  assert.deepEqual(w.answered.map((it) => [it.number, it.answeredBy]).sort(), [[3, 'ben-gh'], [6, 'GitHub (needs label removed)']]);
  assert.deepEqual(w.waiting.map((it) => it.number).sort(), [4, 7], 'a free-text ask has no label to lose');
  assert.deepEqual(w.staleOthers.map((it) => [it.number, it.claimedBy]), [[5, 'agent:ben']]);
});

// ---------------------------------------------------------------------------

let failed = 0;
for (const t of tests) {
  try { await t.fn(); console.log(`  ✓ ${t.name}`); } catch (e) {
    failed++;
    console.log(`  ✗ ${t.name}\n    ${(e.stack || e).toString().split('\n').slice(0, 8).join('\n    ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
