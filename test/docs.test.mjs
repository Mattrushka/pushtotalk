// Run: node test/docs.test.mjs — team docs (docs/ in the space repo), the Markdown renderer, stale claims, myWork.
import { strict as assert } from 'assert';
import { FakeGitHub } from './fake-github.mjs';
import { GitHubApi, initSpace } from '../core/ptt.js';
import {
  docPath, roleCardPath, isProtectedDoc, listDocs, readDoc, writeDoc, proposeDocs, lastChange, appendDecision,
  decisionLines, decisionLine, signOff, DECISIONS, PROTOCOL, normalizeEntries, entryLine, recordEntries, FACTS, FACTS_HEADER,
  waitingForOf, waitingEntries, setEntryStatus, parseEntryId, confirmEntries, correctEntry,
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

test('entry lines: tags, a reason only when one was given, source, via, confirmation', () => {
  const [d, nowhy, f] = normalizeEntries([
    { kind: 'Decision', text: ' No dark mode\nfor now ', by: 'ben', date: '2026-12-03', why: "the palette isn't final", tags: ['Release', '[web]'], issue: '#28' },
    { kind: 'decision', text: 'English only.', by: 'ann', date: '2026-11-27', source: "Ann's session", why: '  ' },
    { kind: 'fact', text: 'Icons are licensed for print too', by: 'ben', via: 'agent:ben', issue: 'acme/product#5', confirmedBy: 'ann', confirmedAt: '2026-12-20' },
  ], { today: '2026-12-20' });
  assert.equal(entryLine(d, { recordedBy: 'agent:ann' }), "- **2026-12-03** ben: [release] [web] No dark mode for now. Why: the palette isn't final. · #28 · recorded by agent:ann");
  assert.equal(entryLine(nowhy), "- **2026-11-27** ann: English only. (No reason given.) · source: Ann's session", 'a blank reason is no reason');
  assert.equal(entryLine(f), '- **2026-12-20** ben: Icons are licensed for print too · acme/product#5 · via agent:ben · confirmed by ann 2026-12-20', 'facts get no "why" and default to today');
  assert.equal(entryLine({ ...f, by: null, via: null, issue: null, confirmedBy: null }, { recordedBy: 'agent:ann' }), '- **2026-12-20** Icons are licensed for print too · recorded by agent:ann');
});

test('normalizeEntries refuses what would make a misleading entry, naming the entry', () => {
  const bad = (e, re) => assert.throws(() => normalizeEntries(e), re);
  bad({}, /JSON array/);
  bad([], /No entries/);
  bad([{ kind: 'note', text: 'x' }], /Entry 1: "kind" must be/);
  bad([{ kind: 'fact', text: 'ok' }, { kind: 'decision', text: 'who?' }], /Entry 2: a decision needs "by"/);
  bad([{ kind: 'fact', text: ' ' }], /"text" is empty/);
  bad([{ kind: 'fact', text: 'x', date: '4.12.2026' }], /YYYY-MM-DD/);
  bad([{ kind: 'fact', text: 'x', tags: ['two words'] }], /tag "two words"/);
  bad([{ kind: 'fact', text: 'x', by: 'Ann Example' }], /short name/);
  bad([{ kind: 'fact', text: 'x', issue: 'soon' }], /"issue" should be/);
  bad(Array.from({ length: 101 }, () => ({ kind: 'fact', text: 'x' })), /at most 100/);
});

test('recordEntries: one commit for both files, existing text kept, retried when someone commits in between', async () => {
  const { gh, ann, ben, space } = await setup();
  await appendDecision(ann, space, { text: 'Old one', by: 'ann', date: '2026-11-28' });
  const repo = gh.repos.get('ann-gh/board');
  const head0 = repo.refs.get('refs/heads/main');
  let raced = false;
  const racy = Object.create(ann); // ben appends a decision right before our branch update
  racy.patch = async (p, body) => {
    if (!raced) { raced = true; await appendDecision(ben, space, { text: 'Meanwhile', by: 'ben', date: '2026-12-01' }); }
    return ann.patch(p, body);
  };
  const entries = normalizeEntries([
    { kind: 'decision', text: 'New one', by: 'ann', date: '2026-12-04' },
    { kind: 'fact', text: 'A fact', date: '2026-12-05' },
  ]);
  const res = await recordEntries(racy, space, entries, { recordedBy: 'agent:ann' });
  assert.ok(raced);
  assert.deepEqual(res.paths, [DECISIONS, FACTS]);
  const head = repo.objects.get(repo.refs.get('refs/heads/main'));
  assert.equal(repo.refs.get('refs/heads/main'), res.commit);
  assert.notEqual(head.parents[0], head0, 'rebuilt on top of ben\'s commit');
  assert.deepEqual(decisionLines((await readDoc(ann, space, DECISIONS)).text).map((l) => l.replace(/ · .*$/, '')), [
    '- **2026-11-28** ann: Old one', '- **2026-12-01** ben: Meanwhile', '- **2026-12-04** ann: New one. (No reason given.)',
  ]);
  assert.equal((await readDoc(ann, space, FACTS)).text, `${FACTS_HEADER}- **2026-12-05** A fact · recorded by agent:ann\n`);
  await assert.rejects(recordEntries(ann, space, []), /Nothing to record/);
});

test('two-step: who an entry waits for, finding and changing waiting lines by id', () => {
  const people = ['ann', 'ben'];
  assert.equal(waitingForOf({ by: 'ben', confirmedBy: 'ann' }, people), 'ben', 'confirmed by someone else: waits for ben');
  assert.equal(waitingForOf({ by: 'Ben', confirmedBy: 'ben' }, people), null, 'ben confirmed it himself');
  assert.equal(waitingForOf({ by: 'ben' }, people), 'ben', 'not confirmed by anyone: waits too');
  assert.equal(waitingForOf({ by: 'agent:ben' }, people), null, 'agent conventions wait for nobody');
  assert.equal(waitingForOf({ by: null }, people), null);
  assert.equal(waitingForOf({ by: 'carl' }, people), null, 'only people of the space');
  assert.equal(entryLine({ kind: 'fact', text: 'X', by: 'ben', date: '2026-12-01', waitingFor: 'ben' }), '- **2026-12-01** ben: X · waiting for ben');

  const text = '# Decisions\n\n- **2026-12-01** ben: A · waiting for ben\n- **2026-12-02** ann: B · waiting for benjamin\nnot an entry · waiting for ben\n- **2026-12-03** ben: [ui] [web] C · waiting for ben · note\n';
  assert.deepEqual(waitingEntries({ D: text, F: null }, 'ben').map((w) => w.id), ['D1', 'D3'], '"benjamin" is not "ben"');
  assert.deepEqual(waitingEntries({ D: null, F: text }, 'BEN').map((w) => `${w.kind} ${w.id}`), ['fact F1', 'fact F3']);
  const next = setEntryStatus(text, 3, 'ben', 'confirmed by ben 2026-12-20');
  assert.ok(next.includes('C · confirmed by ben 2026-12-20 · note\n') && next.includes('A · waiting for ben\n'), next);
  assert.throws(() => setEntryStatus(text, 2, 'ben', 'x', 'D2'), /D2 isn't waiting for ben/);
  assert.throws(() => setEntryStatus(text, 9, 'ben', 'x', 'D9'), /There is no entry D9/);
  assert.deepEqual(parseEntryId(' f12 '), { letter: 'F', path: FACTS, n: 12 });
  assert.throws(() => parseEntryId('12'), /isn't an entry id/);
});

test('confirmEntries / correctEntry: one commit each, retried when someone commits in between, tags carried over', async () => {
  const { gh, ann, ben, space } = await setup();
  const entries = normalizeEntries([
    { kind: 'decision', text: 'Ship on Mondays', by: 'ben', date: '2026-12-04', tags: ['release', 'web'], confirmedBy: 'ann', confirmedAt: '2026-12-20' },
    { kind: 'fact', text: 'Staging resets nightly', by: 'ben', date: '2026-12-05', confirmedBy: 'ann', confirmedAt: '2026-12-20' },
  ]).map((e) => ({ ...e, waitingFor: waitingForOf(e, ['ann', 'ben']) }));
  await recordEntries(ann, space, entries, { recordedBy: 'agent:ann' });
  let raced = false;
  const racy = Object.create(ben);
  racy.patch = async (p, body) => {
    if (!raced) { raced = true; await appendDecision(ann, space, { text: 'Meanwhile', by: 'ann', date: '2026-12-06' }); }
    return ben.patch(p, body);
  };
  const c = await confirmEntries(racy, space, 'all', { name: 'ben', date: '2026-12-21' });
  assert.ok(raced);
  assert.deepEqual(c.lines.map((w) => w.id), ['D1', 'F1']);
  const repo = gh.repos.get('ann-gh/board');
  assert.equal(repo.refs.get('refs/heads/main'), c.commit);
  const dec = (await readDoc(ann, space, DECISIONS)).text;
  assert.ok(dec.includes('Ship on Mondays. (No reason given.) · recorded by agent:ann · confirmed by ann 2026-12-20 · confirmed by ben 2026-12-21\n') && dec.includes('ann: Meanwhile'), dec);
  await assert.rejects(confirmEntries(ben, space, 'all', { name: 'ben', date: '2026-12-21' }), /Nothing is waiting for ben/);

  await appendDecision(ann, space, { text: 'Logo in mint', by: 'ben', date: '2026-12-07', tags: ['brand'], waitingFor: 'ben' });
  await assert.rejects(correctEntry(ann, space, 'D1', { text: 'x', name: 'ann', date: '2026-12-21' }), /D1 isn't waiting for ann and isn't ann's own entry/);
  const r = await correctEntry(ben, space, 'd3', { text: 'Logo in mint on dark, ink on light', name: 'ben', date: '2026-12-21', recordedBy: 'agent:ben' });
  assert.equal(r.id, 'D4');
  const lines = decisionLines((await readDoc(ann, space, DECISIONS)).text);
  assert.ok(lines[2].endsWith('Logo in mint · corrected by ben 2026-12-21, see D4'), lines[2]);
  assert.equal(lines[3], '- **2026-12-21** ben: [brand] Logo in mint on dark, ink on light. (No reason given.) · source: corrects D3 · recorded by agent:ben · confirmed by ben 2026-12-21');
  // ben's own, already confirmed entry: he may correct it too, once
  const own = await correctEntry(ben, space, 'D1', { text: 'Ship on Tuesdays', name: 'ben', date: '2026-12-22' });
  assert.equal(own.id, 'D5');
  const after = decisionLines((await readDoc(ann, space, DECISIONS)).text);
  assert.ok(after[0].endsWith('confirmed by ben 2026-12-21 · corrected by ben 2026-12-22, see D5'), after[0]);
  assert.ok(after[4].includes('ben: [release] [web] Ship on Tuesdays'), after[4]);
  await assert.rejects(correctEntry(ben, space, 'D1', { text: 'again', name: 'ben', date: '2026-12-22' }), /isn't ben's own entry/, 'corrected already: correct the new one');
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
