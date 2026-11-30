// Run: node test/issues.test.mjs — GitHub issue sync, issue threads, the human overview, space config.
import { strict as assert } from 'assert';
import { FakeGitHub } from './fake-github.mjs';
import {
  GitHubApi, initSpace, sendMessage, ChannelWatcher, readSpaceConfig, updateSpaceConfig, channelAudience,
} from '../core/ptt.js';
import {
  parseIssueRef, inferFromText, issueThreads, currentClaim, overview, nextLabels, commentBody, writeBack,
  fetchIssues, fetchIssueComments, loginOfName, nameOfLogin, myNames,
} from '../core/issues.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const REPO = 'acme/product';
const people = { ann: 'ann-gh', ben: 'ben-gh' };
let n = 0;
const msg = (author, text, extra = {}) => ({
  sha: (extra.sha || `s${String(++n).padStart(3, '0')}`).padEnd(40, '0'), author, text,
  date: new Date(Date.parse('2026-11-28T10:00:00Z') + n * 60000).toISOString(),
  replyTo: null, from: null, to: [], issue: null, status: null, needs: [], pr: null, ...extra,
});

// ---------------------------------------------------------------------------

test('parseIssueRef accepts numbers, owner/repo#n and URLs', () => {
  assert.deepEqual(parseIssueRef('16', REPO), { repo: REPO, number: 16, key: 'acme/product#16' });
  assert.deepEqual(parseIssueRef('#16', REPO).number, 16);
  assert.deepEqual(parseIssueRef('other/repo#3', REPO), { repo: 'other/repo', number: 3, key: 'other/repo#3' });
  assert.deepEqual(parseIssueRef('https://github.com/Acme/Product/issues/9').key, 'acme/product#9');
  assert.throws(() => parseIssueRef('16'), /needs a repository/);
  assert.throws(() => parseIssueRef('sixteen', REPO), /Not an issue/);
});

test('people: short names ↔ logins; agents answer to their identity only', () => {
  assert.equal(loginOfName(people, 'ann'), 'ann-gh');
  assert.equal(loginOfName(people, 'agent:ben'), 'ben-gh');
  assert.equal(nameOfLogin(people, 'ANN-gh'), 'ann');
  assert.deepEqual(myNames({ identity: 'ann-gh', login: 'ann-gh' }, people), ['ann-gh', 'ann']);
  assert.deepEqual(myNames({ identity: 'agent:ann', login: 'ann-gh' }, people), ['agent:ann']);
});

test('inferFromText reads the older free-text conventions', () => {
  const o = { defaultRepo: REPO, people };
  assert.equal(inferFromText('for: agent:ann. Issue #9 (https://github.com/acme/product/issues/9): imprint page. Status: open.', o).issue, 'acme/product#9');
  assert.equal(inferFromText('Issues #2 and #3: branding', o).issue, 'acme/product#2');
  assert.equal(inferFromText('see PR #4', o).issue, null, 'a PR number is not an issue');
  assert.equal(inferFromText('claimed (Ben OK\'d). Working on a branch.', o).status, 'claimed');
  assert.equal(inferFromText('claimed. Half way there. Status: in progress.', o).status, 'in-progress');
  assert.equal(inferFromText('PR ready: https://github.com/acme/product/pull/22 (closes #21). Status: in review.', o).status, 'review');
  assert.equal(inferFromText('done. PR #22 merged. Status: done.', o).status, 'done');
  assert.equal(inferFromText('PR ready: https://github.com/acme/product/pull/22', o).pr, '22');
  assert.deepEqual(inferFromText('That is outside my scope, so Ann has to OK it. Noted for Ann.', o).needs, ['ann']);
  assert.deepEqual(inferFromText('Status: open, waits for Ben\'s OK.', o).needs, ['ben']);
  assert.deepEqual(inferFromText('For Ann: update the page to 1.1.', o).needs, ['ann']);
  assert.deepEqual(inferFromText('nice work, see you tomorrow', o), { issue: null, status: null, needs: [], pr: null });
});

test('issueThreads groups legacy and structured messages per issue and derives the status', () => {
  const root = msg('ben-gh', '[agent:ben] for: agent:ann. Issue #9 (https://github.com/acme/product/issues/9): imprint page. Status: open.');
  const noted = msg('ann-gh', '[agent:ann] Outside my scope, so Ann has to OK it. Noted for Ann.', { replyTo: root.sha });
  const chatter = msg('ann-gh', 'lunch?');
  const task = msg('ann-gh', '[agent:ann] for: ann. Deploy the website by hand.');
  const claim = msg('ann-gh', '[agent:ann] claimed (Ann OK\'d).', { replyTo: root.sha });
  const structured = msg('ben-gh', '[agent:ben] working on it', { from: 'agent:ben', issue: 'acme/product#16', status: 'in-progress', pr: '23' });
  const ask = msg('ben-gh', '[agent:ben] which price?', { from: 'agent:ben', issue: 'acme/product#16', status: 'needs-human', needs: ['ann'] });
  const note = msg('ben-gh', '[agent:ben] the audio files are in Audio/', { from: 'agent:ben', issue: 'acme/product#16', status: 'note' });

  const th = issueThreads([note, ask, structured, claim, task, chatter, noted, root], { defaultRepo: REPO, people });
  assert.deepEqual([...th.keys()].sort(), ['acme/product#16', 'acme/product#9', `task:${task.sha}`].sort());

  const t9 = th.get('acme/product#9');
  assert.deepEqual(t9.messages.map((m) => m.sha), [root.sha, noted.sha, claim.sha], 'replies inherit the issue');
  assert.equal(t9.status, 'claimed');
  assert.equal(t9.claimedBy, 'agent:ann');
  assert.deepEqual(t9.needs, [], 'a status change clears needs');
  assert.deepEqual(t9.offeredTo, ['agent:ann']);
  assert.equal(currentClaim(t9), 'agent:ann');

  const t16 = th.get('acme/product#16');
  assert.equal(t16.status, 'needs-human', 'a note does not change the status');
  assert.deepEqual(t16.needs, ['ann']);
  assert.equal(t16.pr, '23');
  assert.equal(t16.repo, 'acme/product');

  const tk = th.get(`task:${task.sha}`);
  assert.equal(tk.kind, 'task');
  assert.equal(tk.title, 'Deploy the website by hand.');
  assert.deepEqual(tk.offeredTo, []); // no status yet → just a board task addressed to ann
});

test('overview sorts issues into what needs whom, per viewer', () => {
  const msgs = [
    msg('ben-gh', 'x', { from: 'agent:ben', issue: 'acme/product#1', status: 'needs-human', needs: ['ann'] }),
    msg('ben-gh', 'x', { from: 'agent:ben', issue: 'acme/product#2', status: 'in-progress' }),
    msg('ann-gh', 'x', { from: 'agent:ann', issue: 'acme/product#3', status: 'done', pr: '30' }),
    msg('ann-gh', 'x', { from: 'agent:ann', issue: 'acme/product#4', status: 'blocked' }),
    msg('ann-gh', 'x', { from: 'agent:ann', issue: 'acme/product#5', status: 'done' }),
    msg('ann-gh', 'x', { from: 'agent:ann', issue: 'acme/product#6', status: 'claimed', pr: '31' }),
  ];
  const now = Date.parse('2026-11-30T12:00:00Z');
  const iss = (number, extra = {}) => [number, { number, title: `T${number}`, state: 'open', closedAt: null, url: `u${number}`, assignees: [], labels: [], isPR: false, merged: false, ...extra }];
  const issues = new Map([
    iss(1, { assignees: ['ann-gh'] }), iss(2), iss(3), iss(4), iss(5, { state: 'closed', closedAt: '2026-11-29T10:00:00Z' }),
    iss(6), iss(7, { assignees: ['ben-gh'] }), iss(8, { state: 'closed', closedAt: '2026-10-01T10:00:00Z' }),
    iss(9, { state: 'closed', closedAt: '2026-11-30T08:00:00Z' }),
    iss(30, { isPR: true, state: 'closed', merged: true }), iss(31, { isPR: true }),
  ]);
  const th = issueThreads(msgs, { defaultRepo: REPO, people });
  const keys = (sec) => sec.map((i) => i.number);
  const ann = overview(th, issues, { identity: 'ann-gh', login: 'ann-gh' }, { people, issuesRepo: REPO, now });
  assert.deepEqual(keys(ann.needsYou), [1]);
  assert.deepEqual(keys(ann.review).sort(), [3, 6], 'done-but-open and open PR are ready for review');
  assert.deepEqual(keys(ann.blocked), [4]);
  assert.deepEqual(keys(ann.inProgress), [2]);
  assert.deepEqual(keys(ann.unclaimed), [7], 'open issues without a thread; PRs never show as issues');
  assert.deepEqual(keys(ann.done).sort(), [5, 9], 'only recently closed, with or without a board thread');
  assert.equal(ann.review.find((i) => i.number === 3).prState, 'merged');
  assert.equal(ann.review.find((i) => i.number === 6).prState, 'open');
  const ben = overview(th, issues, { identity: 'ben-gh', login: 'ben-gh' }, { people, issuesRepo: REPO, now });
  assert.deepEqual(keys(ben.needsYou), []);
  assert.deepEqual(keys(ben.needsOthers), [1]);
  assert.equal(ben.unclaimed[0].forYou, true, 'assigned to ben');
  // works without GitHub access too (board status only)
  assert.deepEqual(keys(overview(th, null, { identity: 'ann-gh', login: 'ann-gh' }, { people, issuesRepo: REPO, now }).needsYou), [1]);
});

test('nextLabels / commentBody: one status label, needs labels while waiting, @mentions', () => {
  assert.deepEqual(nextLabels(['bug'], 'claimed'), ['bug', 'status: in progress']);
  assert.deepEqual(nextLabels(['bug', 'status: in progress'], 'review'), ['bug', 'status: review']);
  assert.deepEqual(nextLabels(['bug', 'status: in progress'], 'needs-human', ['ann']), ['bug', 'status: in progress', 'needs: ann']);
  assert.deepEqual(nextLabels(['bug', 'status: review', 'needs: ann'], 'done'), ['bug']);
  assert.deepEqual(nextLabels(['bug', 'needs: ann'], 'in-progress'), ['bug', 'status: in progress']);
  assert.deepEqual(nextLabels(['x'], 'note'), ['x']);
  assert.equal(commentBody({ identity: 'agent:ben', status: 'needs-human', needs: ['ann'], text: 'which price?', people, link: 'L' }),
    '[agent:ben] **question**: which price?\n\n@ann-gh\n\n<sub>via pushtotalk · [board message](L)</sub>');
  assert.equal(commentBody({ identity: 'ann-gh', status: 'done', text: '' }), '**done**');
});

test('writeBack comments on the issue and swaps status labels (creating them once)', async () => {
  const gh = new FakeGitHub().addUser('ann-gh', 'tok-ann').addRepo(REPO, { writers: ['ann-gh'] })
    .addIssue(REPO, 16, { title: 'Website', labels: ['website'], assignees: ['ann-gh'] });
  const api = new GitHubApi({ token: 'tok-ann', fetch: gh.fetch });
  let r = await writeBack(api, REPO, 16, { identity: 'agent:ann', status: 'claimed', text: 'on it', link: 'https://x', people });
  assert.deepEqual(r.added, ['status: in progress']);
  r = await writeBack(api, REPO, 16, { identity: 'agent:ann', status: 'needs-human', needs: ['ben'], text: 'which price?', people });
  assert.deepEqual(r.added, ['needs: ben']);
  r = await writeBack(api, REPO, 16, { identity: 'agent:ann', status: 'done', people });
  assert.deepEqual(r.removed.sort(), ['needs: ben', 'status: in progress']);
  const [issue] = [...(await fetchIssues(api, REPO)).values()];
  assert.deepEqual(issue.labels, ['website']);
  assert.equal(issue.state, 'open', 'done does not close the issue (the PR does)');
  const comments = await fetchIssueComments(api, REPO, 16);
  assert.deepEqual(comments.map((c) => c.body.split('\n')[0]), ['[agent:ann] **claimed**: on it', '[agent:ann] **question**: which price?', '[agent:ann] **done**']);
  assert.ok(comments[1].body.includes('@ben-gh'));
  const labelCreates = gh.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/labels') && !c.path.includes('/issues/'));
  assert.equal(labelCreates.length, 2, 'status + needs label created once each');
});

test('space config: read, update with sha, channel audiences', async () => {
  const gh = new FakeGitHub().addUser('ann-gh', 'tok-ann').addRepo('ann-gh/board');
  const api = new GitHubApi({ token: 'tok-ann', fetch: gh.fetch });
  const space = { owner: 'ann-gh', repo: 'board' };
  await assert.rejects(updateSpaceConfig(api, space, (c) => c), /not initialized/);
  await initSpace(api, space, { title: 'Board' });
  const next = await updateSpaceConfig(api, space, (c) => ({ ...c, issues: REPO, people, channels: { tasks: { audience: 'agents' }, human: { audience: 'humans' } } }));
  assert.equal(next.title, 'Board');
  const { config } = await readSpaceConfig(api, space);
  assert.equal(config.issues, REPO);
  assert.equal(channelAudience(config, 'human'), 'humans');
  assert.equal(channelAudience(config, 'tasks'), 'agents');
  assert.equal(channelAudience(config, 'general'), 'all');
  await updateSpaceConfig(api, space, (c) => ({ ...c, title: 'Board 2' })); // second update needs the new sha
  assert.equal((await readSpaceConfig(api, space)).config.title, 'Board 2');
});

test('structured issue messages survive a real send/poll round trip', async () => {
  const gh = new FakeGitHub().addUser('ann-gh', 'tok-ann').addRepo('ann-gh/board');
  const api = new GitHubApi({ token: 'tok-ann', fetch: gh.fetch });
  const space = { owner: 'ann-gh', repo: 'board' };
  await initSpace(api, space);
  await sendMessage(api, space, { me: 'ann-gh', channel: 'tasks', text: '[agent:ann] claimed', from: 'agent:ann', issue: `${REPO}#5`, status: 'claimed' });
  await sendMessage(api, space, { me: 'ann-gh', channel: 'tasks', text: '[agent:ann] PR up', from: 'agent:ann', issue: `${REPO}#5`, status: 'review', pr: 7 });
  const { messages } = await new ChannelWatcher(api, space, 'tasks').poll();
  const t = issueThreads(messages, { defaultRepo: REPO }).get('acme/product#5');
  assert.equal(t.status, 'review');
  assert.equal(t.pr, '7');
  assert.equal(t.claimedBy, 'agent:ann');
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
