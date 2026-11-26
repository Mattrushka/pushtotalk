// Run: node test/auth.test.mjs — GitHub App sign-in: token Worker, refresh, device flow (zero dependencies).
import { strict as assert } from 'assert';
import crypto from 'crypto';
import { FakeGitHub } from './fake-github.mjs';
import { handle } from '../auth/worker.js';
import {
  createTokenAuth, tokenSetFromResponse, pkceChallenge, randomString, authorizeUrl, workerPost,
  startDeviceFlow, pollDeviceFlow, refreshDeviceToken,
} from '../core/auth.js';
import { GitHubApi, getViewer, checkSpace, createSpace, initSpace } from '../core/ptt.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const APP = {
  clientId: 'Iv23-test', slug: 'pushtotalk-test', authUrl: 'https://auth.example',
  callbackUrls: ['https://chat.example/web/', 'http://127.0.0.1:5173/web/'],
};
const SITE = 'https://chat.example';
const CB = 'https://chat.example/web/';
const ENV = { CLIENT_SECRET: 'shh-secret' };

// Node 14 has no WebCrypto: a tiny shim with the two calls core/auth.js uses.
const nodeCrypto = globalThis.crypto && globalThis.crypto.subtle ? globalThis.crypto : {
  getRandomValues: (a) => crypto.randomFillSync(a),
  subtle: { digest: async (_alg, data) => crypto.createHash('sha256').update(Buffer.from(data)).digest() },
};

function setup() {
  const gh = new FakeGitHub().addOAuthApp({ clientId: APP.clientId, clientSecret: ENV.CLIENT_SECRET })
    .addUser('alice', 'tok-alice').addUser('bob', 'tok-bob')
    .addRepo('alice/team-chat', { private: true, writers: ['bob'] });
  const worker = (path, body, origin = SITE, method = 'POST') =>
    handle({ method, path, origin, body: body === undefined ? '' : JSON.stringify(body) }, ENV, gh.fetch, APP);
  // fetch() for the browser side: routes the Worker URL to handle(), everything else to the fake.
  const browserFetch = async (url, init = {}) => {
    if (url.startsWith(APP.authUrl)) {
      const r = await handle({ method: init.method, path: new URL(url).pathname, origin: SITE, body: init.body }, ENV, gh.fetch, APP);
      return { status: r.status, ok: r.status < 300, text: async () => r.body, headers: { get: (n) => r.headers[n] || null } };
    }
    return gh.fetch(url, init);
  };
  return { gh, worker, browserFetch };
}

/** Full browser sign-in against the fake: authorize URL → code → Worker /token → token set. */
async function webSignIn(gh, browserFetch, login = 'alice') {
  const verifier = randomString(32, nodeCrypto);
  const challenge = await pkceChallenge(verifier, nodeCrypto);
  const url = new URL(authorizeUrl({ clientId: APP.clientId, redirectUri: CB, state: 's1', codeChallenge: challenge }));
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const code = gh.authorize(login, { codeChallenge: url.searchParams.get('code_challenge'), redirectUri: CB });
  const data = await workerPost(browserFetch, APP.authUrl, '/token', { code, code_verifier: verifier, redirect_uri: CB });
  return tokenSetFromResponse(data);
}

function memoryAuth(gh, browserFetch, initial, opts = {}) {
  let stored = initial;
  const calls = { refresh: 0 };
  const auth = createTokenAuth({
    load: () => stored,
    save: (s) => { stored = s; },
    refresh: (rt) => { calls.refresh++; return workerPost(browserFetch, APP.authUrl, '/refresh', { refresh_token: rt }); },
    ...opts,
  });
  return { auth, calls, get stored() { return stored; }, set stored(v) { stored = v; } };
}

// ---------------------------------------------------------------------------

test('PKCE challenge is base64url(SHA-256(verifier)), 43 chars', async () => {
  const v = randomString(32, nodeCrypto);
  assert.match(v, /^[A-Za-z0-9_-]{43}$/);
  const c = await pkceChallenge(v, nodeCrypto);
  assert.equal(c, crypto.createHash('sha256').update(v).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  assert.equal(c.length, 43);
});

test('worker: only registered origins, preflight, unknown paths', async () => {
  const { worker } = setup();
  assert.equal((await worker('/token', {}, 'https://evil.example')).status, 403);
  assert.equal((await worker('/token', {}, '')).status, 403);
  const pre = await worker('/token', undefined, SITE, 'OPTIONS');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['Access-Control-Allow-Origin'], SITE);
  assert.equal((await worker('/nope', {})).status, 404);
  assert.equal((await worker('/token', undefined, SITE, 'GET')).status, 404);
  const r = await handle({ method: 'POST', path: '/token', origin: SITE, body: '{}' }, {}, null, APP);
  assert.equal(JSON.parse(r.body).error, 'not_configured');
});

test('worker: code exchange checks redirect_uri and PKCE, never leaks the secret', async () => {
  const { gh, worker, browserFetch } = setup();
  const set = await webSignIn(gh, browserFetch);
  assert.match(set.access, /^ghu_/);
  assert.match(set.refresh, /^ghr_/);
  assert.ok(set.expiresAt > Date.now() + 7 * 3600e3);
  assert.equal((await getViewer(new GitHubApi({ token: set.access, fetch: gh.fetch }))).login, 'alice');

  const code = gh.authorize('alice', { redirectUri: CB });
  // redirect_uri must be registered AND belong to the calling origin
  assert.equal(JSON.parse((await worker('/token', { code, code_verifier: 'x'.repeat(43), redirect_uri: 'https://evil.example/' })).body).error, 'redirect_uri_mismatch');
  assert.equal(JSON.parse((await worker('/token', { code, code_verifier: 'x'.repeat(43), redirect_uri: 'http://127.0.0.1:5173/web/' })).body).error, 'redirect_uri_mismatch');
  // wrong verifier
  const code2 = gh.authorize('alice', { codeChallenge: await pkceChallenge('right', nodeCrypto), redirectUri: CB });
  const bad = await worker('/token', { code: code2, code_verifier: 'wrong', redirect_uri: CB });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error, 'bad_verification_code');
  // malformed input
  assert.equal((await worker('/token', { code: 'c' })).status, 400);
  assert.equal((await handle({ method: 'POST', path: '/token', origin: SITE, body: 'not json' }, ENV, gh.fetch, APP)).status, 400);
  assert.equal((await worker('/refresh', { refresh_token: 'ghp_classic' })).status, 400);
  for (const r of [bad]) assert.ok(!r.body.includes(ENV.CLIENT_SECRET));
});

test('worker: refresh rotates tokens; reused refresh token is rejected', async () => {
  const { gh, worker, browserFetch } = setup();
  const set = await webSignIn(gh, browserFetch);
  const r1 = JSON.parse((await worker('/refresh', { refresh_token: set.refresh })).body);
  assert.match(r1.access_token, /^ghu_/);
  assert.notEqual(r1.access_token, set.access);
  assert.equal(JSON.parse((await worker('/refresh', { refresh_token: set.refresh })).body).error, 'bad_refresh_token');
  await assert.rejects(getViewer(new GitHubApi({ token: set.access, fetch: gh.fetch })), /401/); // old access token is dead
});

test('GitHubApi + createTokenAuth: 401 → refresh once → retry', async () => {
  const { gh, browserFetch } = setup();
  const m = memoryAuth(gh, browserFetch, await webSignIn(gh, browserFetch));
  const api = new GitHubApi({ auth: m.auth, fetch: gh.fetch });
  gh.expireToken(m.stored.access); // GitHub revoked/expired it before our clock says so
  assert.equal((await getViewer(api)).login, 'alice');
  assert.equal(m.calls.refresh, 1);
  assert.equal((await getViewer(api)).login, 'alice');
  assert.equal(m.calls.refresh, 1);
});

test('createTokenAuth: refreshes early, single-flight for parallel requests', async () => {
  const { gh, browserFetch } = setup();
  const set = await webSignIn(gh, browserFetch);
  const m = memoryAuth(gh, browserFetch, { ...set, expiresAt: Date.now() + 60e3 }); // 1 min left → refresh now
  const api = new GitHubApi({ auth: m.auth, fetch: gh.fetch });
  const views = await Promise.all([getViewer(api), getViewer(api), getViewer(api)]);
  assert.deepEqual(views.map((v) => v.login), ['alice', 'alice', 'alice']);
  assert.equal(m.calls.refresh, 1);
  assert.notEqual(m.stored.access, set.access);
});

test('createTokenAuth: uses a token another tab already refreshed', async () => {
  const { gh, browserFetch } = setup();
  const set = await webSignIn(gh, browserFetch);
  const m = memoryAuth(gh, browserFetch, set);
  const stale = set.access;
  // "other tab" refreshes and stores the new pair
  const other = tokenSetFromResponse(await workerPost(browserFetch, APP.authUrl, '/refresh', { refresh_token: set.refresh }));
  m.stored = other;
  assert.equal(await m.auth.refresh(stale), other.access);
  assert.equal(m.calls.refresh, 0);
});

test('createTokenAuth: dead refresh token ends the session (401, storage cleared)', async () => {
  const { gh, browserFetch } = setup();
  const set = await webSignIn(gh, browserFetch);
  await workerPost(browserFetch, APP.authUrl, '/refresh', { refresh_token: set.refresh }); // burns it elsewhere
  const m = memoryAuth(gh, browserFetch, set);
  gh.expireToken(set.access);
  const api = new GitHubApi({ auth: m.auth, fetch: gh.fetch });
  await assert.rejects(getViewer(api), (e) => e.status === 401 && /sign in again/.test(e.message));
  assert.equal(m.stored, null);
  // network failure keeps the session
  const m2 = memoryAuth(gh, browserFetch, await webSignIn(gh, browserFetch), {});
  const auth2 = createTokenAuth({ load: () => m2.stored, save: (s) => { m2.stored = s; }, refresh: async () => { throw new Error('offline'); } });
  await assert.rejects(auth2.refresh(m2.stored.access), /offline/);
  assert.ok(m2.stored);
});

test('device flow (CLI): pending → approved → token; refresh without client secret', async () => {
  const { gh } = setup();
  const start = await startDeviceFlow({ clientId: APP.clientId, fetch: gh.fetch });
  assert.match(start.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  let polls = 0;
  const set = await pollDeviceFlow({
    clientId: APP.clientId, deviceCode: start.deviceCode, interval: start.interval, fetch: gh.fetch,
    sleep: async () => { if (++polls === 2) gh.approveDevice(start.userCode, 'bob'); },
  });
  assert.equal(polls, 2);
  assert.equal((await getViewer(new GitHubApi({ token: set.access, fetch: gh.fetch }))).login, 'bob');
  const r = await refreshDeviceToken({ clientId: APP.clientId, refreshToken: set.refresh, fetch: gh.fetch });
  assert.match(r.access_token, /^ghu_/);

  const off = new FakeGitHub().addOAuthApp({ clientId: APP.clientId, clientSecret: 'x', deviceFlow: false });
  await assert.rejects(startDeviceFlow({ clientId: APP.clientId, fetch: off.fetch }), /Enable Device Flow/);
  await assert.rejects(startDeviceFlow({ clientId: 'wrong', fetch: gh.fetch }), /misconfigured/);
});

test('app mode: checks point at the installation page; collaborator works once installed', async () => {
  const { gh, browserFetch } = setup();
  gh.installApp('alice/other');
  const bobSet = await webSignIn(gh, browserFetch, 'bob');
  const bob = new GitHubApi({ token: bobSet.access, fetch: gh.fetch, app: { slug: APP.slug } });
  const space = { owner: 'alice', repo: 'team-chat' };
  const before = await checkSpace(bob, space, { viewerLogin: 'bob' });
  assert.equal(before.ready, false);
  assert.match(before.checks[0].detail, /github\.com\/apps\/pushtotalk-test\/installations\/new/);
  assert.match(before.checks[0].detail, /alice \(the owner\)/);
  await initSpace(new GitHubApi({ token: 'tok-alice', fetch: gh.fetch }), space);
  gh.installApp('alice/team-chat');
  const after = await checkSpace(bob, space, { viewerLogin: 'bob' });
  assert.deepEqual(after.checks.map((c) => [c.id, c.level]), [['found', 'ok'], ['write', 'ok'], ['token', 'ok'], ['init', 'ok']]);
  assert.equal(after.ready, true);
});

test('app mode: created repo outside the installation gives an actionable error', async () => {
  const { gh, browserFetch } = setup();
  gh.installApp('alice/team-chat');
  const set = await webSignIn(gh, browserFetch);
  const alice = new GitHubApi({ token: set.access, fetch: gh.fetch, app: { slug: APP.slug } });
  await assert.rejects(createSpace(alice, { name: 'new-chat', viewerLogin: 'alice' }),
    (e) => /Created alice\/new-chat/.test(e.message) && /installations\/new/.test(e.message) && e.created.repo === 'new-chat');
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
