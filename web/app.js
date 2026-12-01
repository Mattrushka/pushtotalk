// pushtotalk web client — static, no build step. Talks directly to the GitHub REST API.
import {
  GitHubApi, getViewer, parseSpace, spaceName, checkSpace, initSpace, createSpace, inviteMember, discoverSpaces,
  listChannels, validateChannel, sendMessage, ChannelWatcher, getImage, IMAGE_TYPES, MAX_IMAGE_BYTES, messageMeta,
  readSpaceConfig, channelAudience,
} from '../core/ptt.js';
import { issueThreads, fetchIssues, overview, SECTIONS, staleHoursOf } from '../core/issues.js';
import { listDocs, readDoc, docsUrl, signOff, PROTOCOL, DECISIONS } from '../core/docs.js';
import { renderMarkdown } from '../core/markdown.js';
import { GITHUB_APP, appConfigured, installUrl } from '../core/app-config.js';
import {
  createTokenAuth, tokenSetFromResponse, oauthErrorMessage, workerPost, authorizeUrl, pkceChallenge, randomString,
} from '../core/auth.js';

const POLL_MS = 3000;
const POLL_ERROR_MS = 15000;
const MAX_IMAGE_DIM = 1600;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v; // only ever used with escaped content (renderText, renderMarkdown)
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const store = {
  get(key, fallback = null) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (_) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* private mode etc. */ }
  },
  del(key) { try { localStorage.removeItem(key); } catch (_) { /* ignore */ } },
};

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Tiny, safe Markdown subset: ```code```, `code`, **bold**, *italic*, links, line breaks. */
function renderText(text) {
  const blocks = escapeHtml(text).split(/```/);
  return blocks.map((part, i) => {
    if (i % 2 === 1) return `<pre><code>${part.replace(/^\w*\n/, '')}</code></pre>`;
    return part
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
      .replace(/\n/g, '<br>');
  }).join('');
}

/** One-line plain-text snippet (for reply quotes). */
// Names @mentions may refer to: authors seen so far + the space's people (so "@mentions" in prose isn't a person).
const knownNames = new Set();
function learnNames(messages) {
  for (const m of messages) knownNames.add(m.author.toLowerCase());
  for (const [n, l] of Object.entries((state.config && state.config.people) || {})) { knownNames.add(n.toLowerCase()); knownNames.add(String(l).toLowerCase()); }
}
const snippet = (m) => (messageMeta(m).text || '📷 Image').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
/** Identity label when an agent posted with someone's login ("agent:gary"), else null. */
const agentOf = (m) => { const f = messageMeta(m).from; return f && f.toLowerCase() !== m.author.toLowerCase() ? f : null; };
const senderLabel = (m) => (agentOf(m) ? `${m.author} · ${agentOf(m)}` : m.author);

function fmtTime(iso) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function avatar(login, url) {
  const el = h('div', { class: 'avatar', 'aria-hidden': 'true' }, (login || '?')[0].toUpperCase());
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy' });
    img.addEventListener('load', () => { el.textContent = ''; el.append(img); });
  }
  return el;
}

// The API base can only be overridden for local testing (fake server on localhost).
function resolveApiUrl() {
  const param = new URLSearchParams(location.search).get('api');
  if (!param) return 'https://api.github.com';
  const local = (host) => ['127.0.0.1', 'localhost'].includes(host);
  try {
    if (local(location.hostname) && local(new URL(param).hostname)) return param;
  } catch (_) { /* invalid URL */ }
  console.warn('Ignoring ?api= override: only allowed for localhost.');
  return 'https://api.github.com';
}
const API_URL = resolveApiUrl();
const TOKEN_KEY = API_URL === 'https://api.github.com' ? 'ptt.token' : `ptt.token@${API_URL}`;
// GitHub App sign-in is offered when the app is configured and this page is one of its callback URLs.
const CALLBACK_URL = location.origin + location.pathname.replace(/index\.html$/, '');
const APP_SIGNIN = API_URL === 'https://api.github.com' && appConfigured(GITHUB_APP) && GITHUB_APP.callbackUrls.includes(CALLBACK_URL);
const OAUTH_PENDING_KEY = 'ptt.oauth';  // sessionStorage: { state, verifier } while on github.com
const FLASH_KEY = 'ptt.flash';          // sessionStorage: message for the login screen after a reload

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  api: null,
  viewer: null,
  spaces: [],          // ["owner/repo", ...] — per GitHub user
  space: null,         // "owner/repo"
  spaceMeta: {},       // "owner/repo" -> { private, canWrite }
  channels: [],        // [{ name, members }]
  extraChannels: [],   // channels created locally but without messages yet
  channel: null,
  watcher: null,
  messages: [],
  replyTo: null,
  image: null,         // { base64, mime, url, size }
  pollTimer: null,
  setup: { name: '', result: null, busy: false, error: null, notice: null },
  config: {},          // the space's ptt.json
  ov: null,            // Overview: { watcher, issues, issuesAt, issuesError, threads, timer }
  docs: [],            // team docs of the space: [{ path, sha, branch }]
  doc: null,           // the doc on screen: path
};
const OVERVIEW_KEY = '@overview';
const DOCS_KEY = '@docs';
const docTexts = new Map(); // blob sha -> text (docs are immutable per sha)
const OVERVIEW_POLL_MS = 15000;
const ISSUES_REFRESH_MS = 120000;

const spacesKey = () => `ptt.spaces.${state.viewer.login}`;
const lastKey = () => `ptt.last.${state.viewer.login}`;
const imageCache = new Map(); // image path -> Promise<objectURL>

// Keep the view pinned to the newest message unless the user scrolled up.
let stickToBottom = true;
$('messages').addEventListener('scroll', () => {
  const box = $('messages');
  stickToBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
});
function scrollToBottomIfSticky() {
  const box = $('messages');
  if (stickToBottom) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

// Stored credential: a string (personal token) or a GitHub App token set { kind: 'app', access, refresh, … }.
function makeApi(cred) {
  if (typeof cred === 'string') return new GitHubApi({ token: cred, baseUrl: API_URL });
  const auth = createTokenAuth({
    load: () => { const v = store.get(TOKEN_KEY); return v && typeof v === 'object' ? v : null; },
    save: (set) => (set ? store.set(TOKEN_KEY, set) : store.del(TOKEN_KEY)),
    refresh: (refreshToken) => workerPost(window.fetch.bind(window), GITHUB_APP.authUrl, '/refresh', { refresh_token: refreshToken }),
    // Refresh tokens rotate: only one tab may use one, the others pick up the result from localStorage.
    lock: navigator.locks ? (fn) => navigator.locks.request('ptt-token-refresh', fn) : undefined,
  });
  return new GitHubApi({ auth, app: { slug: GITHUB_APP.slug }, baseUrl: API_URL });
}

async function signIn(cred) {
  const api = makeApi(cred);
  const viewer = await getViewer(api);
  state.api = api;
  state.viewer = viewer;
  if (typeof cred === 'string') store.set(TOKEN_KEY, cred); // app token sets are stored (and refreshed) by makeApi's auth
  $('install-app').hidden = !api.app;
  if (api.app) {
    $('install-app').href = installUrl(GITHUB_APP);
    $('install-app').textContent = `Add repositories to the ${GITHUB_APP.slug} app ↗`;
  }
  state.spaces = store.get(spacesKey(), []);
  state.spaceMeta = store.get(`${spacesKey()}.meta`, {});
  $('login').hidden = true;
  $('app').hidden = false;
  $('viewer').replaceChildren(avatar(viewer.login, viewer.avatarUrl), h('span', {}, viewer.login));
  renderSpaces();
  const last = store.get(lastKey(), {});
  if (last.space && state.spaces.includes(last.space)) await selectSpace(last.space, last.channel);
  else if (state.spaces[0]) await selectSpace(state.spaces[0]);
  else openSetup('');
}

function signOut(reason) {
  stopPolling();
  store.del(TOKEN_KEY);
  if (reason) sessionStorage.setItem(FLASH_KEY, reason);
  location.reload();
}

async function startGitHubSignIn() {
  const verifier = randomString(32);
  const st = randomString(16);
  sessionStorage.setItem(OAUTH_PENDING_KEY, JSON.stringify({ state: st, verifier }));
  location.assign(authorizeUrl({
    clientId: GITHUB_APP.clientId, redirectUri: CALLBACK_URL, state: st, codeChallenge: await pkceChallenge(verifier),
  }));
}

/** Back from github.com with ?code=…&state=… (or ?error=…). Returns a token set, or throws. */
async function finishGitHubSignIn(q) {
  const pending = JSON.parse(sessionStorage.getItem(OAUTH_PENDING_KEY) || 'null');
  sessionStorage.removeItem(OAUTH_PENDING_KEY);
  if (q.get('error')) throw new Error(oauthErrorMessage({ error: q.get('error'), error_description: q.get('error_description') }));
  if (!pending || pending.state !== q.get('state')) throw new Error('Sign-in could not be verified. Please try again.');
  const data = await workerPost(window.fetch.bind(window), GITHUB_APP.authUrl, '/token', {
    code: q.get('code'), code_verifier: pending.verifier, redirect_uri: CALLBACK_URL,
  });
  return tokenSetFromResponse(data);
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter || e.target.querySelector('button');
  btn.disabled = true;
  $('login-error').textContent = '';
  try {
    await signIn($('token').value.trim());
  } catch (err) {
    $('login-error').textContent = err.status === 401 ? 'That token was rejected by GitHub.' : err.message;
  } finally {
    btn.disabled = false;
  }
});
$('logout').addEventListener('click', () => signOut());
$('github-signin').addEventListener('click', () => {
  $('github-signin').disabled = true;
  startGitHubSignIn().catch((err) => { $('github-signin').disabled = false; $('login-error').textContent = err.message; });
});
$('show-pat').addEventListener('click', () => {
  $('show-pat').hidden = true;
  $('pat-section').hidden = false;
  $('token').focus();
});
if (API_URL !== 'https://api.github.com') {
  $('demo-hint').hidden = false;
  document.querySelectorAll('[data-demo-token]').forEach((b) => b.addEventListener('click', () => {
    $('token').value = b.dataset.demoToken;
    $('login-form').requestSubmit();
  }));
}

// ---------------------------------------------------------------------------
// Spaces
// ---------------------------------------------------------------------------

function saveSpaces() {
  store.set(spacesKey(), state.spaces);
  store.set(`${spacesKey()}.meta`, state.spaceMeta);
}

function renderSpaces() {
  $('spaces').replaceChildren(...state.spaces.map((name) => {
    const meta = state.spaceMeta[name] || {};
    return h('li', { class: name === state.space ? 'active' : '' },
      h('button', { class: 'item', title: name, onclick: () => selectSpace(name) },
        `${meta.private ? '🔒 ' : ''}${name}`,
        meta.ready === false ? h('span', { class: 'tag' }, 'setup') : meta.canWrite === false ? h('span', { class: 'meta' }, 'read-only') : null),
      h('button', { class: 'remove ghost', title: `Remove ${name} from your list`, 'aria-label': `Remove ${name}`, onclick: () => removeSpace(name) }, '×'));
  }));
}

function registerSpace(info, ready) {
  const name = info.fullName;
  if (!state.spaces.includes(name)) state.spaces.push(name);
  state.spaceMeta[name] = { private: info.private, canWrite: info.canWrite, ready, title: info.title };
  saveSpaces();
  renderSpaces();
}

/** Adding a repo always goes through the checklist; ready spaces open straight away. */
async function addSpace(input) {
  const name = spaceName(parseSpace(input));
  await openSetup(name, { autoOpen: true });
}

// ---------------------------------------------------------------------------
// Setup panel: check access, initialize, create repo, invite people
// ---------------------------------------------------------------------------

function showView(view) {
  if (view !== 'overview') stopOverview();
  $('messages').hidden = view !== 'chat' && view !== 'thread';
  $('setup').hidden = view !== 'setup';
  $('overview').hidden = view !== 'overview';
  $('docs').hidden = view !== 'docs';
  const meta = state.spaceMeta[state.space] || {};
  $('composer').hidden = view !== 'chat' || meta.canWrite === false;
  $('open-overview').parentElement.classList.toggle('active', view === 'overview' || view === 'thread');
  $('open-docs').parentElement.classList.toggle('active', view === 'docs');
  $('space-setup').hidden = view !== 'chat';
}

async function openSetup(name, { autoOpen = false } = {}) {
  stopPolling();
  state.watcher = null;
  Object.assign(state.setup, { name, result: null, busy: false, error: null, notice: null });
  setTitle('Space setup', name || 'Connect a repository or create a new one');
  showView('setup');
  closeNav();
  renderSetup();
  if (name) await runCheck(name, { autoOpen });
}

async function runCheck(name, { autoOpen = false } = {}) {
  const su = state.setup;
  Object.assign(su, { name, busy: true, error: null, result: null });
  renderSetup();
  try {
    const result = await checkSpace(state.api, parseSpace(name), { viewerLogin: state.viewer.login });
    su.result = result;
    if (result.info) {
      su.name = result.info.fullName;
      registerSpace(result.info, result.ready);
      setTitle('Space setup', su.name);
    }
    if (result.ready && autoOpen) {
      su.busy = false;
      await selectSpace(result.info.fullName);
      return;
    }
  } catch (err) {
    su.error = err.message;
  }
  su.busy = false;
  renderSetup();
}

async function setupAction(fn) {
  const su = state.setup;
  Object.assign(su, { busy: true, error: null, notice: null });
  renderSetup();
  try {
    await fn();
  } catch (err) {
    su.error = err.message;
  }
  su.busy = false;
  renderSetup();
}

const CHECK_ICON = { ok: '✓', warn: '!', fail: '✕' };

function renderSetup() {
  const su = state.setup;
  const r = su.result;
  const info = r && r.info;
  const busy = su.busy;

  const checkCard = h('div', { class: 'setup-card' },
    h('div', {},
      h('h2', {}, 'Connect a repository'),
      h('p', { class: 'muted' }, 'Any repository you can write to works. Private ones keep the chat private.')),
    h('form', {
      class: 'setup-row',
      onsubmit: (e) => {
        e.preventDefault();
        try { runCheck(spaceName(parseSpace($('setup-repo').value)), { autoOpen: false }); } catch (err) { su.error = err.message; renderSetup(); }
      },
    },
    h('input', { id: 'setup-repo', type: 'text', value: su.name, placeholder: 'owner/repo or https://github.com/owner/repo', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Repository' }),
    h('button', { id: 'setup-check', class: 'primary', type: 'submit', disabled: busy }, busy && !r ? 'Checking…' : 'Check')),
    r ? h('ul', { class: 'checklist', id: 'setup-checks' }, r.checks.map((c) => h('li', { class: `check ${c.level}`, 'data-check': c.id },
      h('span', { class: 'check-icon', 'aria-label': c.level }, CHECK_ICON[c.level]),
      h('div', {}, h('strong', {}, c.label), c.detail ? h('p', { class: 'muted' }, c.detail) : null)))) : null,

    // Initialize
    info && !info.initialized && info.canWrite ? h('form', {
      class: 'setup-row',
      onsubmit: (e) => {
        e.preventDefault();
        const title = $('setup-title').value;
        setupAction(async () => {
          await initSpace(state.api, { owner: info.owner, repo: info.repo }, { title });
          await runCheck(info.fullName, { autoOpen: false });
          state.setup.notice = `${info.fullName} is ready. Invite people below or open the chat.`;
        });
      },
    },
    h('input', { id: 'setup-title', type: 'text', value: info.repo, placeholder: 'Space name', 'aria-label': 'Space name' }),
    h('button', { id: 'setup-init', class: 'primary', type: 'submit', disabled: busy }, 'Initialize space')) : null,

    // Ready / retry
    r ? h('div', { class: 'setup-row' },
      r.ready ? h('button', { id: 'setup-open', class: 'primary', type: 'button', onclick: () => selectSpace(info.fullName) }, 'Open chat') : null,
      h('button', { id: 'setup-recheck', class: 'ghost small-btn', type: 'button', disabled: busy, onclick: () => runCheck(su.name) }, 'Re-check'),
      info && state.spaces.includes(info.fullName) ? h('button', {
        class: 'ghost small-btn', type: 'button', onclick: () => { removeSpace(info.fullName); openSetup(''); },
      }, 'Remove from my list') : null) : null,
    su.notice ? h('p', { class: 'notice', role: 'status' }, su.notice) : null,
    su.error ? h('p', { class: 'error', role: 'alert' }, su.error) : null);

  // Invite people (admins of an initialized space)
  const inviteCard = info && info.initialized && info.isAdmin ? h('div', { class: 'setup-card' },
    h('div', {},
      h('h3', {}, `Invite people to ${info.fullName}`),
      h('p', { class: 'muted' }, 'Adds them as collaborators with write access. They get an email invitation and must accept it. ' +
        'Because they are collaborators, they need a classic token with the "repo" scope (fine-grained tokens can\'t write to repos they don\'t own).')),
    h('form', {
      class: 'setup-row',
      onsubmit: (e) => {
        e.preventDefault();
        const login = $('setup-invite').value;
        setupAction(async () => {
          const res = await inviteMember(state.api, { owner: info.owner, repo: info.repo }, login);
          state.setup.notice = res === 'invited'
            ? `Invited ${login.replace(/^@/, '')}. They can accept at github.com/${info.fullName}/invitations.`
            : `${login.replace(/^@/, '')} already has access.`;
          $('setup-invite').value = '';
        });
      },
    },
    h('input', { id: 'setup-invite', type: 'text', placeholder: 'GitHub username', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'GitHub username' }),
    h('button', { id: 'setup-invite-btn', class: 'primary', type: 'submit', disabled: busy }, 'Invite'))) : null;

  // Create a new repository
  const createCard = h('div', { class: 'setup-card' },
    h('div', {},
      h('h3', {}, 'Or create a new repository for chatting'),
      h('p', { class: 'muted' }, 'Creates the repository under your account and initializes it in one step.')),
    h('form', {
      class: 'setup-row',
      onsubmit: (e) => {
        e.preventDefault();
        const name = $('setup-create-name').value.trim();
        const priv = $('setup-create-private').checked;
        setupAction(async () => {
          const created = await createSpace(state.api, { name, viewerLogin: state.viewer.login, private: priv });
          await runCheck(created.fullName, { autoOpen: false });
          state.setup.notice = `Created ${created.fullName}. Invite people or open the chat.`;
        });
      },
    },
    h('input', { id: 'setup-create-name', type: 'text', placeholder: 'repository-name', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'New repository name' }),
    h('label', { class: 'checkbox' }, h('input', { id: 'setup-create-private', type: 'checkbox', checked: true }), 'Private'),
    h('button', { id: 'setup-create', class: 'ghost small-btn', type: 'submit', disabled: busy }, 'Create space')),
    h('p', { class: 'muted small' }, state.api.app
      ? `Creates the repository in your account. If the ${GITHUB_APP.slug} app is installed on selected repositories only, add the new one to it afterwards.`
      : 'Needs a classic token with the "repo" scope, or a fine-grained token with Administration → "Read and write" on all repositories. ' +
        'Otherwise create the repo on github.com/new and connect it above.'));

  $('setup').replaceChildren(h('div', { class: 'setup-inner' }, checkCard, inviteCard, createCard));
}

function removeSpace(name) {
  state.spaces = state.spaces.filter((s) => s !== name);
  delete state.spaceMeta[name];
  saveSpaces();
  if (state.space === name) {
    state.space = null;
    stopPolling();
    if (state.spaces[0]) selectSpace(state.spaces[0]);
    else { $('channels-section').hidden = true; openSetup(''); }
  }
  renderSpaces();
}

$('add-space').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('add-space-input');
  try {
    await addSpace(input.value);
    input.value = '';
  } catch (err) { toast(err.message); }
});

$('new-space').addEventListener('click', () => openSetup(''));
$('space-setup').addEventListener('click', () => openSetup(state.space));

$('discover').addEventListener('click', async () => {
  const dialog = $('discover-dialog');
  const list = $('discover-list');
  list.replaceChildren(h('li', { class: 'muted' }, h('span', { class: 'item' }, 'Loading…')));
  dialog.showModal();
  try {
    const repos = await discoverSpaces(state.api);
    if (!repos.length) {
      list.replaceChildren(h('li', { class: 'muted' }, 'No repositories visible to this token.'));
      return;
    }
    list.replaceChildren(...repos.map((r) => h('li', {},
      h('button', {
        class: 'item',
        onclick: async () => { dialog.close(); try { await addSpace(r.fullName); } catch (err) { toast(err.message); } },
      }, `${r.private ? '🔒 ' : ''}${r.fullName}`,
      r.isSpace ? h('span', { class: 'meta' }, '· space') : null,
      r.canWrite ? null : h('span', { class: 'meta' }, '· read-only')))));
  } catch (err) {
    list.replaceChildren(h('li', { class: 'error' }, err.message));
  }
});
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

async function selectSpace(name, channel) {
  state.space = name;
  state.channels = [];
  state.extraChannels = [];
  renderSpaces();
  closeNav();
  if ((state.spaceMeta[name] || {}).ready === false) {
    $('channels-section').hidden = true;
    return openSetup(name, { autoOpen: true });
  }
  $('channels-section').hidden = false;
  try {
    state.channels = await listChannels(state.api, parseSpace(name));
  } catch (err) {
    toast(err.message);
  }
  state.config = {};
  state.ov = null;
  try { state.config = (await readSpaceConfig(state.api, parseSpace(name))).config; } catch (_) { /* no config: plain chat */ }
  state.docs = [];
  state.doc = null;
  try { state.docs = await listDocs(state.api, parseSpace(name)); } catch (_) { /* no docs */ }
  if (state.space !== name) return; // switched meanwhile
  const names = state.channels.map((c) => c.name);
  const hasOverview = !!(state.config.issues || names.includes(tasksChannel()));
  $('overview-nav-item').hidden = !hasOverview;
  $('docs-nav-item').hidden = !state.docs.length;
  $('overview-nav').hidden = !hasOverview && !state.docs.length;
  if (channel === OVERVIEW_KEY && hasOverview) {
    renderChannels();
    return openOverview();
  }
  if (channel && channel.startsWith(DOCS_KEY) && state.docs.length) {
    renderChannels();
    return openDocs(channel.slice(DOCS_KEY.length + 1) || null);
  }
  const target = channel && names.includes(channel) ? channel : names.includes('general') ? 'general' : names[0] || 'general';
  if (!names.includes(target)) state.extraChannels.push(target);
  renderChannels();
  selectChannel(target);
}

const tasksChannel = () => state.config.tasksChannel || 'tasks';

function renderChannels() {
  const all = [...state.channels];
  for (const c of state.extraChannels) if (!all.some((x) => x.name === c)) all.push({ name: c, members: [] });
  all.sort((a, b) => a.name.localeCompare(b.name));
  const tag = { humans: 'humans only', agents: 'agents' };
  $('channels').replaceChildren(...all.map((c) => h('li', { class: c.name === state.channel ? 'active' : '' },
    h('button', { class: 'item', onclick: () => selectChannel(c.name) },
      `# ${c.name}`,
      tag[channelAudience(state.config, c.name)] ? h('span', { class: 'meta' }, tag[channelAudience(state.config, c.name)]) : null,
      c.members.length ? h('span', { class: 'meta' }, String(c.members.length)) : null))));
}

$('add-channel').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('add-channel-input');
  const name = input.value.trim().toLowerCase().replace(/\s+/g, '-');
  try {
    validateChannel(name);
  } catch (err) { return toast(err.message); }
  input.value = '';
  if (!state.extraChannels.includes(name)) state.extraChannels.push(name);
  selectChannel(name);
});

function setTitle(title, sub) {
  $('chat-title').textContent = title;
  $('chat-sub').textContent = sub;
}

function selectChannel(name) {
  stopPolling();
  state.channel = name;
  state.messages = [];
  state.replyTo = null;
  stickToBottom = true;
  state.watcher = new ChannelWatcher(state.api, parseSpace(state.space), name);
  store.set(lastKey(), { space: state.space, channel: name });
  renderChannels();
  const meta = state.spaceMeta[state.space] || {};
  const hint = { agents: " · agents' work log: humans, see Overview", humans: ' · humans only: agents don\'t read or post here' }[channelAudience(state.config, name)] || '';
  setTitle(`# ${name}`, `${meta.private ? '🔒 ' : ''}${state.space} · branches chat/${name}/*${hint}`);
  showView('chat');
  renderReplyBar();
  renderEmpty('Loading…');
  closeNav();
  poll();
}

// ---------------------------------------------------------------------------
// Polling + rendering messages
// ---------------------------------------------------------------------------

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function poll() {
  stopPolling();
  const watcher = state.watcher;
  if (!watcher) return;
  let delay = POLL_MS;
  try {
    const { changed, messages } = await watcher.poll();
    if (watcher !== state.watcher) return; // channel switched meanwhile
    if (changed || !state.messages.length) {
      state.messages = messages;
      learnNames(messages);
      renderMessages();
      if (changed) refreshChannelsQuietly();
    }
    const rl = state.api.rateLimit;
    $('status').textContent = rl ? `API ${rl.remaining}/${rl.limit}` : '';
  } catch (err) {
    if (watcher !== state.watcher) return;
    $('status').textContent = 'offline – retrying';
    if (err.status === 401) return signOut('Your session expired. Sign in again.');
    delay = POLL_ERROR_MS;
  }
  if (watcher === state.watcher) {
    state.pollTimer = setTimeout(() => (document.hidden ? null : poll()), delay);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.watcher) poll();
});

async function refreshChannelsQuietly() {
  try {
    state.channels = await listChannels(state.api, parseSpace(state.space));
    state.extraChannels = state.extraChannels.filter((c) => !state.channels.some((x) => x.name === c));
    renderChannels();
  } catch (_) { /* ignore */ }
}

function renderEmpty(text) {
  $('messages').replaceChildren(h('p', { class: 'empty' }, text));
}

function loadImage(path) {
  if (!imageCache.has(path)) {
    imageCache.set(path, getImage(state.api, parseSpace(state.space), path).then(({ bytes, mime }) =>
      URL.createObjectURL(new Blob([bytes], { type: mime }))));
  }
  return imageCache.get(path);
}

function renderMessages() {
  const box = $('messages');
  if (!state.messages.length) {
    return renderEmpty(`No messages in #${state.channel} yet. Say hello — your message becomes a commit on chat/${state.channel}/${state.viewer.login}.`);
  }
  const byId = new Map(state.messages.map((m) => [m.sha, m]));
  let prev = null;
  const nodes = state.messages.map((m) => {
    const grouped = prev && prev.author === m.author && agentOf(prev) === agentOf(m) && !m.replyTo
      && new Date(m.date) - new Date(prev.date) < 5 * 60 * 1000;
    prev = m;
    return messageNode(m, byId, !grouped);
  });
  box.replaceChildren(...nodes);
  scrollToBottomIfSticky();
}

function messageNode(m, byId, first) {
  const parent = m.replyTo ? byId.get(m.replyTo) : null;
  const body = h('div', { class: 'msg-body' });
  if (m.replyTo) {
    body.append(h('div', {
      class: 'quote',
      title: 'Jump to message',
      onclick: () => jumpTo(m.replyTo),
    }, parent ? `↪ ${senderLabel(parent)}: ${snippet(parent)}` : `↪ ${m.replyTo.slice(0, 7)}`));
  }
  const meta = messageMeta(m, knownNames);
  const agent = agentOf(m);
  if (meta.text) body.append(h('p', { html: renderText(meta.text) }));
  if (m.image) {
    const slot = h('div', { class: 'attachment' }, h('div', { class: 'loading' }));
    const failed = () => slot.replaceChildren(h('span', { class: 'muted' }, '⚠︎ image could not be loaded'));
    loadImage(m.image).then((url) => {
      const img = h('img', { src: url, alt: `Image from ${m.author}`, onclick: () => window.open(url, '_blank') });
      // Swap in only once decoded, so the layout height is final before we re-pin the scroll.
      img.addEventListener('load', () => { slot.replaceChildren(img); scrollToBottomIfSticky(); });
      img.addEventListener('error', failed);
    }).catch(failed);
    body.append(slot);
  }

  return h('article', { class: `msg${first ? ' first' : ''}`, id: `m-${m.sha}` },
    avatar(m.author, m.avatarUrl),
    first ? h('div', { class: 'msg-head' },
      h('span', { class: 'author' }, m.author),
      agent ? h('span', { class: 'badge agent', title: `Posted by ${agent} with ${m.author}'s GitHub account` }, agent) : null,
      meta.to.length ? h('span', { class: 'to', title: 'Addressed to' }, `→ ${meta.to.join(', ')}`) : null,
      h('time', { datetime: m.date, title: new Date(m.date).toLocaleString() }, fmtTime(m.date)),
      h('span', { class: 'sha', title: m.sha }, m.sha.slice(0, 7)),
      m.spoofed ? h('span', { class: 'badge', title: `Written by ${m.author} onto ${m.branchUser}'s branch` }, `⚠︎ on ${m.branchUser}'s branch`) : null) : null,
    body,
    h('div', { class: 'msg-actions' },
      h('button', { type: 'button', onclick: () => setReply(m) }, 'Reply')));
}

function jumpTo(sha) {
  const el = document.getElementById(`m-${sha}`);
  if (!el) return toast('That message is not loaded.');
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('highlight');
  void el.offsetWidth;
  el.classList.add('highlight');
}

// ---------------------------------------------------------------------------
// Overview: the space's issues by what they need (issues repo = source of truth, #tasks = agents' work log)
// ---------------------------------------------------------------------------

$('open-overview').addEventListener('click', () => openOverview());

function stopOverview() {
  if (state.ov) { clearTimeout(state.ov.timer); state.ov.timer = null; }
}

function openOverview() {
  stopPolling();
  state.watcher = null;
  state.channel = null;
  store.set(lastKey(), { space: state.space, channel: OVERVIEW_KEY });
  renderChannels();
  setTitle('Overview', state.config.issues ? `Issues of ${state.config.issues} · work log #${tasksChannel()}` : `Board tasks in #${tasksChannel()}`);
  showView('overview');
  closeNav();
  if (!state.ov) state.ov = { watcher: new ChannelWatcher(state.api, parseSpace(state.space), tasksChannel()), issues: null, issuesAt: 0, issuesError: null, threads: new Map(), timer: null };
  if (!state.ov.threads.size) $('overview').replaceChildren(h('div', { class: 'overview-inner' }, h('p', { class: 'muted' }, 'Loading…')));
  else renderOverview();
  pollOverview();
}

async function pollOverview() {
  const ov = state.ov;
  if (!ov) return;
  clearTimeout(ov.timer);
  let changed = false;
  try {
    const res = await ov.watcher.poll();
    if (res.changed || !ov.threads.size) {
      ov.threads = issueThreads(res.messages, { defaultRepo: state.config.issues || null, people: state.config.people || {} });
      ov.messages = res.messages;
      learnNames(res.messages);
      changed = true;
    }
    if (state.config.issues && Date.now() - ov.issuesAt > ISSUES_REFRESH_MS) {
      ov.issuesAt = Date.now();
      try { ov.issues = await fetchIssues(state.api, state.config.issues); ov.issuesError = null; } catch (e) { ov.issuesError = e; }
      changed = true;
    }
  } catch (err) {
    if (err.status === 401) return signOut('Your session expired. Sign in again.');
  }
  if (state.ov !== ov) return; // space switched meanwhile
  if (changed && !$('overview').hidden) renderOverview();
  if (!$('overview').hidden) ov.timer = setTimeout(() => (document.hidden ? null : pollOverview()), OVERVIEW_POLL_MS);
}

const STATUS_LABEL = {
  open: 'open', claimed: 'claimed', 'in-progress': 'in progress', blocked: 'blocked', 'needs-human': 'needs a human', review: 'ready for review', done: 'done',
};

function renderOverview() {
  const ov = state.ov;
  const me = { identity: state.viewer.login, login: state.viewer.login };
  const sections = overview(ov.threads, ov.issues, me, { people: state.config.people || {}, issuesRepo: state.config.issues || null, staleHours: staleHoursOf(state.config) });
  $('overview-count').hidden = !sections.needsYou.length;
  $('overview-count').textContent = String(sections.needsYou.length);
  const notes = [];
  if (!state.config.issues) notes.push('No issues repository configured for this space (ptt space set issues owner/repo): showing board tasks only.');
  else if (ov.issuesError) {
    notes.push(state.api.app
      ? `Can't read the issues of ${state.config.issues}: the ${state.api.app.slug} app needs "Issues: Read" and access to that repository. Showing the board status only.`
      : `Can't read the issues of ${state.config.issues} (${ov.issuesError.message}). Showing the board status only.`);
  }
  const blocks = SECTIONS.filter(([key]) => sections[key].length).map(([key, label]) => h('section', { class: `ov-section ${key}` },
    h('h3', {}, label, ' ', h('span', { class: 'meta' }, `(${sections[key].length})`)),
    ...sections[key].map((it) => overviewItem(it))));
  $('overview').replaceChildren(h('div', { class: 'overview-inner' },
    ...notes.map((n) => h('p', { class: 'ov-note' }, n)),
    ...(blocks.length ? blocks : [h('p', { class: 'muted' }, 'Nothing open. Agents post their work in #tasks (ptt issue claim/update/ask/done).')])));
}

function overviewItem(it) {
  const statusKey = it.state === 'closed' ? 'closed' : it.status || 'none';
  const who = it.claimedBy || (it.status ? it.statusBy : null);
  const thread = state.ov.threads.get(it.key);
  const lastMeta = it.last ? messageMeta(it.last) : null;
  return h('article', { class: `ov-item${it.forYou ? ' for-you' : ''}` },
    h('div', { class: 'ov-title' },
      it.url ? h('a', { href: it.url, target: '_blank', rel: 'noopener', title: 'Open on GitHub' }, it.number ? `#${it.number}` : 'task') : h('span', { class: 'muted' }, 'task'),
      h('span', { class: 't' }, it.title)),
    h('div', { class: 'ov-meta' },
      h('span', { class: `chip st-${statusKey}` }, it.state === 'closed' ? 'closed' : STATUS_LABEL[it.status] || 'no agent yet'),
      who ? h('span', { class: 'badge agent' }, who) : null,
      it.stale ? h('span', { class: 'chip st-stale', title: `No activity for more than ${staleHoursOf(state.config)}h. Another agent should ask the holder before taking it over.` }, 'stale') : null,
      it.needs.length ? h('span', { class: 'chip needs' }, `needs ${it.needs.join(', ')}`) : null,
      it.pr ? h('span', {}, `PR #${it.pr}${it.prState ? ` (${it.prState})` : ''}`) : null,
      it.assignees.length ? h('span', {}, `assigned: ${it.assignees.join(', ')}`) : null,
      it.lastAt ? h('time', { datetime: it.lastAt, title: new Date(it.lastAt).toLocaleString() }, fmtTime(it.lastAt)) : null,
      thread ? h('span', { class: 'ov-actions' }, h('button', { type: 'button', class: 'link', onclick: () => openThread(it) }, `Thread (${thread.messages.length})`)) : null),
    lastMeta ? h('p', { class: 'ov-last', title: lastMeta.text }, `${lastMeta.from || it.last.author}: ${snippet(it.last)}`) : null);
}

function openThread(it) {
  const thread = state.ov && state.ov.threads.get(it.key);
  if (!thread) return;
  stopOverview();
  setTitle(it.number ? `#${it.number} ${it.title}` : it.title, `Board thread in #${tasksChannel()} · ${thread.messages.length} messages`);
  showView('thread');
  const byId = new Map((state.ov.messages || thread.messages).map((m) => [m.sha, m]));
  let prev = null;
  const nodes = thread.messages.map((m) => {
    const grouped = prev && prev.author === m.author && agentOf(prev) === agentOf(m) && !m.replyTo;
    prev = m;
    return messageNode(m, byId, !grouped);
  });
  $('messages').replaceChildren(
    h('div', { class: 'thread-back' }, h('button', { type: 'button', class: 'link', onclick: () => openOverview() }, '← Overview'),
      it.url ? h('span', { class: 'muted' }, ' · ', h('a', { href: it.url, target: '_blank', rel: 'noopener' }, 'Issue on GitHub ↗')) : null),
    ...nodes);
  $('messages').scrollTop = 0;
}

// ---------------------------------------------------------------------------
// Team docs: docs/ in the space repo (protocol, role cards, decisions, knowledge). Read-only; edit on GitHub.
// ---------------------------------------------------------------------------

$('open-docs').addEventListener('click', () => openDocs(null, { refresh: true }));
$('docs').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-doc]');
  if (!a) return;
  e.preventDefault();
  openDocs(a.getAttribute('data-doc'));
});

const DOC_GROUPS = [
  ['How we work', (p) => p === PROTOCOL], ['Role cards', (p) => p.startsWith('docs/agents/')], ['Decisions', (p) => p === DECISIONS],
  ['Knowledge', (p) => p.startsWith('docs/kb/')], ['More', () => true],
];
const docLabel = (p) => (p === PROTOCOL ? 'Protocol' : p === DECISIONS ? 'Decision log'
  : p.startsWith('docs/agents/') ? `agent:${p.slice(12, -3)}` : p.replace(/^docs\/(kb\/)?/, '').replace(/\.md$/, ''));

async function openDocs(path, { refresh = false } = {}) {
  stopPolling();
  state.watcher = null;
  state.channel = null;
  const space = state.space;
  if (refresh) { try { state.docs = await listDocs(state.api, parseSpace(space)); } catch (err) { toast(err.message); } }
  if (state.space !== space) return;
  await Promise.all(state.docs.filter((d) => d.path.startsWith('docs/agents/') && d.signed === undefined).map(async (d) => {
    try {
      if (!docTexts.has(d.sha)) { const r = await readDoc(state.api, parseSpace(space), d.path); if (r) { docTexts.set(r.sha, r.text); d.sha = r.sha; } }
      d.signed = !!signOff(docTexts.get(d.sha));
    } catch (_) { /* index without the chip */ }
  }));
  if (state.space !== space) return;
  const doc = state.docs.find((d) => d.path === path) || state.docs.find((d) => d.path === PROTOCOL) || state.docs[0];
  if (!doc) return toast('This space has no team docs yet.');
  state.doc = doc.path;
  store.set(lastKey(), { space, channel: `${DOCS_KEY}/${doc.path}` });
  renderChannels();
  setTitle('Team docs', `${state.space} · docs/ on ${doc.branch} · read-only here, edit on GitHub or with ptt doc`);
  showView('docs');
  closeNav();
  const used = new Set();
  const index = DOC_GROUPS.map(([label, test]) => {
    const list = state.docs.filter((d) => !used.has(d.path) && test(d.path));
    list.forEach((d) => used.add(d.path));
    return list.length ? h('div', { class: 'docs-group' }, h('h3', {}, label),
      h('ul', { class: 'list' }, ...list.map((d) => h('li', { class: d.path === doc.path ? 'active' : '' },
        h('button', { class: 'item', type: 'button', onclick: () => openDocs(d.path) }, docLabel(d.path),
          d.path.startsWith('docs/agents/') && d.signed === false ? h('span', { class: 'chip st-draft' }, 'draft') : null))))) : null;
  });
  const body = h('div', { class: 'doc-body' }, h('p', { class: 'muted' }, 'Loading…'));
  const sp = parseSpace(space);
  $('docs').replaceChildren(h('div', { class: 'docs-inner' },
    h('nav', { class: 'docs-index', 'aria-label': 'Team docs' }, ...index),
    h('article', { class: 'doc' },
      h('div', { class: 'doc-head' }, h('code', {}, doc.path),
        h('a', { href: docsUrl(sp, doc.path, { branch: doc.branch }), target: '_blank', rel: 'noopener' }, 'GitHub ↗'),
        h('a', { href: docsUrl(sp, doc.path, { branch: doc.branch, edit: true }), target: '_blank', rel: 'noopener' }, 'Edit ↗'),
        h('a', { href: `https://github.com/${space}/commits/${encodeURIComponent(doc.branch)}/${doc.path}`, target: '_blank', rel: 'noopener' }, 'History ↗')),
      body)));
  try {
    if (!docTexts.has(doc.sha)) {
      const res = await readDoc(state.api, sp, doc.path);
      docTexts.set(res ? res.sha : doc.sha, res ? res.text : '');
      if (res && res.sha !== doc.sha) doc.sha = res.sha;
    }
    if (state.doc !== doc.path || state.space !== space) return;
    const text = docTexts.get(doc.sha);
    if (doc.path.startsWith('docs/agents/')) {
      const so = signOff(text);
      doc.signed = !!so;
      $('docs').querySelector('.doc-head').prepend(so
        ? h('span', { class: 'chip st-done', title: 'The human whose agent this is has signed off this card' }, `signed off: ${so.by}${so.date ? ` ${so.date}` : ''}`)
        : h('span', { class: 'chip st-draft', title: 'Not signed off by a human yet: a proposal. Sign off by ending the card with "Signed off: <name>, <date>".' }, 'draft'));
    }
    body.replaceChildren(h('div', { class: 'md', html: renderMarkdown(text, { from: doc.path }) }));
  } catch (err) {
    body.replaceChildren(h('p', { class: 'ov-note' }, `Can't read ${doc.path}: ${err.message}`));
  }
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

function setReply(m) {
  state.replyTo = m;
  renderReplyBar();
  $('text').focus();
}

function renderReplyBar() {
  const bar = $('reply-bar');
  const m = state.replyTo;
  bar.hidden = !m;
  if (!m) return bar.replaceChildren();
  bar.replaceChildren(
    h('span', {}, `Replying to ${senderLabel(m)}: ${snippet(m)}`),
    h('button', { type: 'button', class: 'ghost icon', 'aria-label': 'Cancel reply', onclick: () => { state.replyTo = null; renderReplyBar(); } }, '✕'));
}

function renderImageBar() {
  const bar = $('image-bar');
  const img = state.image;
  bar.hidden = !img;
  if (!img) return bar.replaceChildren();
  bar.replaceChildren(
    h('img', { src: img.url, alt: 'Attachment preview' }),
    h('span', {}, `${img.mime.split('/')[1].toUpperCase()} · ${(img.size / 1024).toFixed(0)} KB`),
    h('button', { type: 'button', class: 'ghost icon', 'aria-label': 'Remove image', onclick: clearImage }, '✕'));
}

function clearImage() {
  if (state.image) URL.revokeObjectURL(state.image.url);
  state.image = null;
  renderImageBar();
}

const blobToBase64 = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1]);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

const canvasToBlob = (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));

/** Downscale/compress so images stay small in the repo (max 1600px, ≤ 2 MB). */
async function prepareImage(file) {
  if (!IMAGE_TYPES[file.type]) throw new Error('Only PNG, JPEG, GIF and WebP images are supported.');
  // Keep GIFs (animation) and already-small images untouched.
  if (file.type === 'image/gif') {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('GIFs must be under 2 MB.');
    return file;
  }
  const bitmap = await createImageBitmap(file);
  const fits = Math.max(bitmap.width, bitmap.height) <= MAX_IMAGE_DIM;
  if (fits && file.size <= 400 * 1024) return file;

  let scale = Math.min(1, MAX_IMAGE_DIM / Math.max(bitmap.width, bitmap.height));
  for (let i = 0; i < 6; i++) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // JPEG has no alpha
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const q of [0.85, 0.7, 0.55]) {
      const blob = await canvasToBlob(canvas, 'image/jpeg', q);
      if (blob && blob.size <= MAX_IMAGE_BYTES) return blob;
    }
    scale *= 0.7;
  }
  throw new Error('Could not compress the image below 2 MB.');
}

async function attachFile(file) {
  if (!file) return;
  try {
    const blob = await prepareImage(file);
    clearImage();
    state.image = { base64: await blobToBase64(blob), mime: blob.type, size: blob.size, url: URL.createObjectURL(blob) };
    renderImageBar();
    $('text').focus();
  } catch (err) { toast(err.message); }
}

$('attach').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (e) => { attachFile(e.target.files[0]); e.target.value = ''; });

$('text').addEventListener('paste', (e) => {
  const item = [...(e.clipboardData && e.clipboardData.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) { e.preventDefault(); attachFile(item.getAsFile()); }
});

const chat = $('chat');
let dragDepth = 0;
chat.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files') || $('composer').hidden) return;
  dragDepth++;
  $('drop').hidden = false;
});
chat.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
chat.addEventListener('dragover', (e) => e.preventDefault());
chat.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  if (!$('composer').hidden) attachFile([...e.dataTransfer.files].find((f) => f.type.startsWith('image/')));
});

const textarea = $('text');
textarea.addEventListener('input', () => {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight}px`;
});
textarea.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = textarea.value.trim();
  if (!text && !state.image) return;
  const btn = $('send');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    await sendMessage(state.api, parseSpace(state.space), {
      me: state.viewer.login,
      channel: state.channel,
      text,
      replyTo: state.replyTo ? state.replyTo.sha : null,
      image: state.image ? { base64: state.image.base64, mime: state.image.mime } : null,
    });
    textarea.value = '';
    textarea.style.height = 'auto';
    state.replyTo = null;
    renderReplyBar();
    clearImage();
    stickToBottom = true;
    await poll();
    scrollToBottomIfSticky();
  } catch (err) {
    toast(err.status === 403 || err.status === 404
      ? `Sending failed: your token can't write to ${state.space}. (${err.message})`
      : `Sending failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send';
  }
});

// ---------------------------------------------------------------------------
// Mobile nav + boot
// ---------------------------------------------------------------------------

function closeNav() { $('app').classList.remove('nav-open'); }
$('menu').addEventListener('click', () => $('app').classList.toggle('nav-open'));
$('messages').addEventListener('click', closeNav);

function showLogin(message) {
  if (APP_SIGNIN) {
    $('github-signin').hidden = false;
    $('show-pat').hidden = false;
    $('pat-section').hidden = true;
  }
  $('login-error').textContent = message || '';
  $('login').hidden = false;
  (APP_SIGNIN ? $('github-signin') : $('token')).focus();
}

(async function boot() {
  const returned = new URLSearchParams(location.search); // as GitHub sent us back
  const q = new URLSearchParams(location.search);
  let flash = sessionStorage.getItem(FLASH_KEY);
  sessionStorage.removeItem(FLASH_KEY);
  const oauthReturn = APP_SIGNIN && (q.has('code') || q.has('error'));
  const installed = q.has('installation_id'); // back from installing the app (setup URL)
  if (oauthReturn || installed) {
    q.delete('code'); q.delete('state'); q.delete('error'); q.delete('error_description');
    q.delete('installation_id'); q.delete('setup_action');
    history.replaceState(null, '', location.pathname + (q.toString() ? `?${q}` : '')); // never keep the code in history
  }
  if (oauthReturn) {
    try {
      store.set(TOKEN_KEY, await finishGitHubSignIn(returned));
    } catch (err) {
      return showLogin(err.message);
    }
  }
  const cred = store.get(TOKEN_KEY);
  if (cred) {
    try {
      await signIn(cred);
      if (installed) toast(`${GITHUB_APP.slug} app installed. Open Setup on a space to re-check access.`);
      return;
    } catch (err) {
      if (err.status === 401) store.del(TOKEN_KEY);
      flash = err.status === 401
        ? (typeof cred === 'string' ? 'Your saved token expired. Sign in again.' : 'Your session expired. Sign in again.')
        : err.message;
    }
  }
  showLogin(flash);
})();

// Expose for debugging in the console.
window.ptt = { state, spaceName };
