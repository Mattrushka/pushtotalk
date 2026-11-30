// Run: node test/core.test.mjs   (zero dependencies, Node >= 14.17)
import { strict as assert } from 'assert';
import { FakeGitHub } from './fake-github.mjs';
import {
  GitHubApi, parseSpace, spaceInfo, initSpace, discoverSpaces, listChannels, sendMessage,
  ChannelWatcher, getImage, formatCommitMessage, parseCommitMessage, validateChannel,
  bytesToBase64, MAX_IMAGE_BYTES, checkSpace, createSpace, inviteMember,
  messageMeta, isFromMe, isAddressedTo, selectNew, validateIdentity,
} from '../core/ptt.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function setup() {
  const gh = new FakeGitHub()
    .addUser('alice', 'tok-alice')
    .addUser('bob', 'tok-bob')
    .addUser('eve', 'tok-eve')
    .addRepo('alice/team-chat', { private: true, writers: ['bob'] })
    .addRepo('alice/website', { private: false });
  const alice = new GitHubApi({ token: 'tok-alice', fetch: gh.fetch });
  const bob = new GitHubApi({ token: 'tok-bob', fetch: gh.fetch });
  const eve = new GitHubApi({ token: 'tok-eve', fetch: gh.fetch });
  const space = { owner: 'alice', repo: 'team-chat' };
  return { gh, alice, bob, eve, space };
}

// ---------------------------------------------------------------------------

test('message format round-trips text, reply and image trailers', () => {
  const raw = formatCommitMessage({ text: 'Hello\n\nsecond paragraph\nKey: value', channel: 'general', replyTo: 'a'.repeat(40), image: 'img/x.png' });
  assert.deepEqual(parseCommitMessage(raw), {
    text: 'Hello\n\nsecond paragraph\nKey: value', channel: 'general', replyTo: 'a'.repeat(40), image: 'img/x.png', from: null, to: [], issue: null, status: null, needs: [], pr: null,
  });
  assert.deepEqual(parseCommitMessage(formatCommitMessage({ channel: 'c', image: 'img/y.jpg' })),
    { text: '', channel: 'c', replyTo: null, image: 'img/y.jpg', from: null, to: [], issue: null, status: null, needs: [], pr: null });
  assert.equal(parseCommitMessage('Initial commit'), null);
  assert.equal(parseCommitMessage('Fix bug\n\nSigned-off-by: someone'), null);
  assert.throws(() => formatCommitMessage({ text: '   ', channel: 'c' }), /empty/);
});

test('parseSpace accepts owner/repo, URLs and SSH remotes', () => {
  const want = { owner: 'alice', repo: 'team-chat' };
  assert.deepEqual(parseSpace('alice/team-chat'), want);
  assert.deepEqual(parseSpace('https://github.com/alice/team-chat'), want);
  assert.deepEqual(parseSpace('https://github.com/alice/team-chat.git'), want);
  assert.deepEqual(parseSpace('git@github.com:alice/team-chat.git'), want);
  assert.throws(() => parseSpace('nonsense'), /Not a repository/);
});

test('validateChannel rejects unsafe names', () => {
  assert.equal(validateChannel('general'), 'general');
  for (const bad of ['', 'General', 'a/b', '-x', 'a b', 'x'.repeat(51)]) assert.throws(() => validateChannel(bad));
});

test('a private repo can be added and initialized as a space, even when empty', async () => {
  const { alice, space } = setup();
  let info = await spaceInfo(alice, space);
  assert.equal(info.private, true);
  assert.equal(info.canWrite, true);
  assert.equal(info.initialized, false);
  await assert.rejects(sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'hi' }), /empty/);

  info = await initSpace(alice, space);
  assert.equal(info.initialized, true);
  const found = await discoverSpaces(alice);
  assert.equal(found[0].fullName, 'alice/team-chat');
  assert.equal(found[0].isSpace, true);
});

test('users without access cannot see the space', async () => {
  const { eve, space } = setup();
  await assert.rejects(spaceInfo(eve, space), (e) => e.status === 404);
  assert.equal((await discoverSpaces(eve)).length, 0);
});

test('two users chat; channels and ordered timeline are built from per-user branches', async () => {
  const { alice, bob, space } = setup();
  await initSpace(alice, space);
  await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'Hi Bob 👋' });
  await sendMessage(bob, space, { me: 'bob', channel: 'general', text: 'Hey Alice!' });
  await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'How are you?' });
  await sendMessage(bob, space, { me: 'bob', channel: 'random', text: 'other channel' });

  assert.deepEqual(await listChannels(alice, space), [
    { name: 'general', members: ['alice', 'bob'] },
    { name: 'random', members: ['bob'] },
  ]);

  const w = new ChannelWatcher(alice, space, 'general');
  const { changed, messages } = await w.poll();
  assert.equal(changed, true);
  assert.deepEqual(messages.map((m) => `${m.author}: ${m.text}`), ['alice: Hi Bob 👋', 'bob: Hey Alice!', 'alice: How are you?']);
  assert.ok(messages.every((m) => !m.spoofed));
});

test('polling is a single 304 when nothing changed, and incremental when something did', async () => {
  const { gh, alice, bob, space } = setup();
  await initSpace(alice, space);
  for (let i = 0; i < 5; i++) await sendMessage(alice, space, { me: 'alice', channel: 'general', text: `msg ${i}` });
  const w = new ChannelWatcher(bob, space, 'general', { pageSize: 2 });
  await w.poll();

  let before = gh.calls.length;
  const idle = await w.poll();
  assert.equal(idle.changed, false);
  assert.deepEqual(gh.calls.slice(before).map((c) => c.status), [304]);

  await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'new one' });
  before = gh.calls.length;
  const upd = await w.poll();
  assert.equal(upd.changed, true);
  assert.equal(upd.messages.length, 6);
  assert.equal(upd.messages[5].text, 'new one');
  // 1 refs request + 1 commits page (stops at the first already-known commit)
  assert.equal(gh.calls.slice(before).length, 2);
});

test('replies and image attachments', async () => {
  const { alice, bob, space } = setup();
  await initSpace(alice, space);
  const first = await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'Look at this' });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  await sendMessage(bob, space, { me: 'bob', channel: 'general', text: 'Nice!', replyTo: first.sha, image: { base64: bytesToBase64(png), mime: 'image/png' } });

  const w = new ChannelWatcher(alice, space, 'general');
  const { messages } = await w.poll();
  const reply = messages[1];
  assert.equal(reply.replyTo, first.sha);
  assert.match(reply.image, /^img\/[0-9a-f]{40}\.png$/);
  assert.equal(w.find(first.sha.slice(0, 7)).text, 'Look at this');

  const img = await getImage(alice, space, reply.image);
  assert.equal(img.mime, 'image/png');
  assert.deepEqual([...img.bytes], [...png]);
});

test('rejects oversized and unsupported images before uploading', async () => {
  const { gh, alice, space } = setup();
  await initSpace(alice, space);
  const before = gh.calls.length;
  const big = bytesToBase64(new Uint8Array(MAX_IMAGE_BYTES + 1));
  await assert.rejects(sendMessage(alice, space, { me: 'alice', channel: 'general', image: { base64: big, mime: 'image/png' } }), /limit/);
  await assert.rejects(sendMessage(alice, space, { me: 'alice', channel: 'general', image: { base64: 'AAAA', mime: 'image/svg+xml' } }), /Unsupported/);
  assert.equal(gh.calls.length, before);
});

test('concurrent sends from the same user (two devices) are all kept', async () => {
  const { alice, space } = setup();
  await initSpace(alice, space);
  await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'start' });
  await Promise.all([1, 2, 3].map((i) => sendMessage(alice, space, { me: 'alice', channel: 'general', text: `parallel ${i}` })));
  const { messages } = await new ChannelWatcher(alice, space, 'general').poll();
  assert.deepEqual(messages.map((m) => m.text).sort(), ['parallel 1', 'parallel 2', 'parallel 3', 'start']);
});

test('messages written onto someone else\'s branch are flagged as spoofed', async () => {
  const { alice, bob, space } = setup();
  await initSpace(alice, space);
  await sendMessage(bob, space, { me: 'alice', channel: 'general', text: 'I am totally Alice' });
  const { messages } = await new ChannelWatcher(alice, space, 'general').poll();
  assert.equal(messages[0].author, 'bob');
  assert.equal(messages[0].branchUser, 'alice');
  assert.equal(messages[0].spoofed, true);
});

const levels = (r) => Object.fromEntries(r.checks.map((c) => [c.id, c.level]));

test('checkSpace: uninitialized private repo → init needed, then ready', async () => {
  const { alice, space } = setup();
  let r = await checkSpace(alice, space, { viewerLogin: 'alice' });
  assert.equal(r.ready, false);
  assert.deepEqual(levels(r), { found: 'ok', write: 'ok', init: 'fail' }); // empty repo: no write probe
  assert.match(r.checks.find((c) => c.id === 'init').detail, /empty/);
  await initSpace(alice, space, { title: 'Team chat' });
  r = await checkSpace(alice, space, { viewerLogin: 'alice' });
  assert.equal(r.ready, true);
  assert.deepEqual(levels(r), { found: 'ok', write: 'ok', token: 'ok', init: 'ok' });
  assert.equal(r.info.title, 'Team chat');
});

test('checkSpace: not found, public-repo warning, read-only account, read-only token', async () => {
  const { gh, alice, space } = setup();
  await initSpace(alice, space);
  gh.addUser('carol', 'tok-carol').addUser('dave', 'tok-dave', { readOnly: true }).addRepo('carol/news', { private: false });
  await initSpace(new GitHubApi({ token: 'tok-carol', fetch: gh.fetch }), { owner: 'carol', repo: 'news' });

  const r1 = await checkSpace(alice, { owner: 'nobody', repo: 'nothing' }, { viewerLogin: 'alice' });
  assert.deepEqual(levels(r1), { found: 'fail' });
  assert.match(r1.checks[0].detail, /classic token/); // someone else's repo → collaborator hint

  const r2 = await checkSpace(alice, { owner: 'carol', repo: 'news' }, { viewerLogin: 'alice' });
  assert.deepEqual(levels(r2), { found: 'ok', visibility: 'warn', write: 'fail', init: 'ok' });

  gh.repos.get('alice/team-chat').writers.add('dave');
  const dave = new GitHubApi({ token: 'tok-dave', fetch: gh.fetch });
  const r3 = await checkSpace(dave, space, { viewerLogin: 'dave' });
  assert.equal(r3.ready, false);
  assert.equal(levels(r3).token, 'fail');
  assert.match(r3.checks.find((c) => c.id === 'token').detail, /classic token/);
});

test('createSpace creates a private repo and initializes it; duplicates and missing rights are explained', async () => {
  const { gh, alice } = setup();
  const info = await createSpace(alice, { name: 'family', viewerLogin: 'alice' });
  assert.equal(info.fullName, 'alice/family');
  assert.equal(info.private, true);
  assert.equal(info.initialized, true);
  await assert.rejects(createSpace(alice, { name: 'family', viewerLogin: 'alice' }), /already exists/);
  gh.addUser('erin', 'tok-erin', { canCreate: false });
  await assert.rejects(createSpace(new GitHubApi({ token: 'tok-erin', fetch: gh.fetch }), { name: 'x', viewerLogin: 'erin' }), /not allowed to create/);
  await assert.rejects(createSpace(alice, { name: 'bad name!' }), /Repository name/);
});

test('inviteMember gives a user write access; only admins can invite', async () => {
  const { gh, alice, bob } = setup();
  gh.addUser('carol', 'tok-carol');
  const space = { owner: 'alice', repo: 'team-chat' };
  await initSpace(alice, space);
  assert.equal(await inviteMember(alice, space, '@carol'), 'invited');
  assert.equal(await inviteMember(alice, space, 'carol'), 'already-member');
  await assert.rejects(inviteMember(alice, space, 'ghost-user'), /not found/);
  await assert.rejects(inviteMember(bob, space, 'carol'), /Only repository admins/);
  const carol = new GitHubApi({ token: 'tok-carol', fetch: gh.fetch });
  assert.equal((await checkSpace(carol, space, { viewerLogin: 'carol' })).ready, true);
});

test('identity trailers round-trip and are validated', () => {
  const raw = formatCommitMessage({ text: '[agent:ben] hi', channel: 'tasks', from: 'agent:ben', to: ['agent:ann', 'annika-gh'] });
  assert.ok(raw.includes('\nPtt-From: agent:ben\nPtt-To: agent:ann, annika-gh\n'));
  const p = parseCommitMessage(raw);
  assert.equal(p.from, 'agent:ben');
  assert.deepEqual(p.to, ['agent:ann', 'annika-gh']);
  assert.throws(() => formatCommitMessage({ text: 'x', channel: 'c', from: 'agent ben' }), /Invalid identity/);
  assert.throws(() => validateIdentity('x\nPtt-Channel: evil'));
  // a forged/invalid trailer value is dropped instead of trusted
  assert.equal(parseCommitMessage('hi\n\nPtt-Channel: c\nPtt-From: a b').from, null);
});

test('messageMeta understands the conventions used on real boards', () => {
  const m = (text, extra = {}) => messageMeta({ text, ...extra });
  assert.deepEqual(m('[agent:ben] [agent:ann] Reminder: #human is for humans only.'),
    { from: 'agent:ben', to: ['agent:ann'], text: 'Reminder: #human is for humans only.' });
  assert.deepEqual(m('[agent:ben] for: agent:ann. Issue #9: imprint page.').to, ['agent:ann']);
  assert.deepEqual(m('[agent:ann] for: ben / agent:ben. Issue #21 (https://github.com/x/y/issues/21)').to, ['ben', 'agent:ben']);
  // "for:" counts only at the start, not when a message explains the convention
  assert.deepEqual(m("[agent:ann] A task gets assigned by posting it with 'for: agent:ann' (or ann / ben).").to, []);
  assert.deepEqual(m('ping @ben-gh and @agent:ann, mail me at ann@example.com').to, ['ben-gh', 'agent:ann']);
  assert.deepEqual(m('so we humans set the channels up ourselves?'), { from: null, to: [], text: 'so we humans set the channels up ourselves?' });
  // @words in quotes or `code` aren't people; with known names only those count
  assert.deepEqual(m('use `@ben-gh` or "@ann" to address someone').to, []);
  assert.deepEqual(messageMeta({ text: 'replies and @mentions are recognized, ping @ben-gh' }, new Set(['ben-gh'])).to, ['ben-gh']);
  assert.deepEqual(messageMeta({ text: 'ping @agent:ann' }, new Set()).to, ['agent:ann'], 'agent identities always count');
  // trailer wins over the prefix; prefix still stripped for display
  assert.deepEqual(m('[agent:ben] hi', { from: 'agent:ben', to: ['bob'] }), { from: 'agent:ben', to: ['bob'], text: 'hi' });
});

test('isFromMe / isAddressedTo keep a human and their agent apart on one login', () => {
  const human = { identity: 'annika-gh', login: 'annika-gh' };
  const agent = { identity: 'agent:ann', login: 'annika-gh' };
  const byHuman = { sha: 'h', author: 'annika-gh', text: 'interesting' };
  const byAgent = { sha: 'a', author: 'annika-gh', text: '[agent:ann] PR is up' };
  assert.equal(isFromMe(byHuman, human), true);
  assert.equal(isFromMe(byHuman, agent), false);
  assert.equal(isFromMe(byAgent, agent), true);
  assert.equal(isFromMe(byAgent, human), false);

  const task = { sha: 't', author: 'ben-gh', text: '[agent:ben] for: agent:ann. Issue #10' };
  assert.equal(isAddressedTo(task, agent), true);
  assert.equal(isAddressedTo(task, human), false);
  const byId = new Map([[byAgent.sha, byAgent]]);
  const reply = { sha: 'r', author: 'ben-gh', text: '[agent:ben] thanks', replyTo: 'a' };
  assert.equal(isAddressedTo(reply, agent, byId), true, 'a reply to my message is for me');
  assert.equal(isAddressedTo(reply, human, byId), false);
});

test('selectNew returns messages after the read marker, in timeline order', () => {
  const msgs = [
    { sha: 'b1', date: '2026-11-30T09:00:00Z' },
    { sha: 'c2', date: '2026-11-30T09:00:00Z' },
    { sha: 'a3', date: '2026-11-30T10:00:00Z' },
  ];
  assert.equal(selectNew(msgs, null).length, 3);
  assert.deepEqual(selectNew(msgs, { sha: 'b1', date: '2026-11-30T09:00:00Z' }).map((m) => m.sha), ['c2', 'a3']);
  assert.deepEqual(selectNew(msgs, { date: '2026-11-30T09:30:00.000Z' }).map((m) => m.sha), ['a3']);
  assert.deepEqual(selectNew(msgs, { sha: 'a3', date: '2026-11-30T10:00:00Z' }), []);
});

test('sendMessage stores Ptt-From / Ptt-To and the watcher returns them', async () => {
  const { alice, bob, space } = setup();
  await initSpace(alice, space);
  await sendMessage(alice, space, { me: 'alice', channel: 'tasks', text: '[agent:alice] build it', from: 'agent:alice', to: ['bob'] });
  const [m] = (await new ChannelWatcher(bob, space, 'tasks').poll()).messages;
  assert.equal(m.author, 'alice');
  assert.equal(m.from, 'agent:alice');
  assert.deepEqual(m.to, ['bob']);
  assert.equal(isAddressedTo(m, { identity: 'bob', login: 'bob' }), true);
});

// ---------------------------------------------------------------------------

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`  ✓ ${t.name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${t.name}\n    ${(e.stack || e).toString().split('\n').slice(0, 6).join('\n    ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
