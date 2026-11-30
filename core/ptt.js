// pushtotalk core — use a GitHub repository as a messenger.
//
// Model
//   space    = a GitHub repository (usually private) the user has write access to
//   channel  = a set of branches  chat/<channel>/<login>  (one branch per participant → no write conflicts)
//   message  = one commit on the author's branch; text in the commit message, metadata in git trailers
//   identity = who wrote it: the GitHub login, or a label like "agent:gary" (Ptt-From) when an agent posts with
//              its human's login. Self-declared, like the "[agent:gary]" text prefix it formalizes.
//   image    = a blob committed to img/<blobSha>.<ext> in the same commit
//
// Zero dependencies. Runs in browsers and in Node (pass a fetch implementation on Node < 18).

export const BRANCH_PREFIX = 'chat/';
export const SPACE_FILE = 'ptt.json';
export const SPACE_TOPIC = 'pushtotalk';
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const IDENTITY_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,39}$/;
const ISSUE_TRAILER_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,8}$/;
/** Work status of a message about an issue (Ptt-Status). "note" = context only, no status change. */
export const STATUSES = ['open', 'claimed', 'in-progress', 'blocked', 'needs-human', 'review', 'done', 'note'];
const IMAGE_ONLY_TEXT = '📷 Image';

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

export class GitHubError extends Error {
  constructor(status, message, data) {
    super(`GitHub API ${status}: ${message}`);
    this.name = 'GitHubError';
    this.status = status;
    this.data = data;
  }
}

export class GitHubApi {
  /**
   * token: a fixed token (PAT, `gh auth token`).  auth: a refreshing GitHub App sign-in (core/auth.js
   * createTokenAuth) — on 401 it is refreshed once and the request retried.  app: { slug } when signed in
   * through the GitHub App, so error messages can point at its installation page.
   */
  constructor({ token, auth, app, fetch: fetchImpl, baseUrl = 'https://api.github.com' } = {}) {
    const f = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!f) throw new Error('No fetch implementation available; pass { fetch } explicitly.');
    this.token = token;
    this.auth = auth || null;
    this.app = app || null;
    this.fetch = f;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.rateLimit = null;
  }

  /** Low-level request. Returns { status, data, etag }. A 304 returns { status: 304, data: null }. */
  async request(method, path, opts = {}) {
    const { body, etag, accept } = opts;
    const headers = {
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const token = this.auth ? await this.auth.getToken() : this.token;
    if (!token && this.auth) throw new GitHubError(401, 'Your session expired. Please sign in again.', null);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (etag) headers['If-None-Match'] = etag;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', // we do our own ETag handling; let 304s reach us
    });

    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining !== null && remaining !== undefined) {
      this.rateLimit = { remaining: Number(remaining), limit: Number(res.headers.get('x-ratelimit-limit')) };
    }

    if (res.status === 304) return { status: 304, data: null, etag };
    if (res.status === 401 && this.auth && !opts.retried) {
      const fresh = await this.auth.refresh(token);
      if (!fresh) throw new GitHubError(401, 'Your session expired. Please sign in again.', null);
      return this.request(method, path, { ...opts, retried: true });
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (_) { data = text; }
    }
    if (!res.ok) {
      throw new GitHubError(res.status, (data && data.message) || res.statusText || 'request failed', data);
    }
    return { status: res.status, data, etag: res.headers.get('etag') || undefined };
  }

  async get(path, opts) { return (await this.request('GET', path, opts)).data; }
  async post(path, body) { return (await this.request('POST', path, { body })).data; }
  async put(path, body) { return (await this.request('PUT', path, { body })).data; }
  async patch(path, body) { return (await this.request('PATCH', path, { body })).data; }
  async del(path) { return (await this.request('DELETE', path)).data; }
}

// ---------------------------------------------------------------------------
// Encoding helpers (browser + Node)
// ---------------------------------------------------------------------------

export function utf8ToBase64(str) {
  if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
  return bytesToBase64(new TextEncoder().encode(str));
}

export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const clean = b64.replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64ByteLength(b64) {
  const clean = b64.replace(/\s+/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

// ---------------------------------------------------------------------------
// Spaces (repositories)
// ---------------------------------------------------------------------------

/** Accepts "owner/repo", "https://github.com/owner/repo(.git)" or "git@github.com:owner/repo.git". */
export function parseSpace(input) {
  const s = String(input || '').trim()
    .replace(/^git@github\.com:/, '')
    .replace(/^https?:\/\/(www\.)?github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(s);
  if (!m) throw new Error(`Not a repository: "${input}". Use owner/repo.`);
  return { owner: m[1], repo: m[2] };
}

export const spaceName = (space) => `${space.owner}/${space.repo}`;
export const repoPath = (space) => `/repos/${encodeURIComponent(space.owner)}/${encodeURIComponent(space.repo)}`;

export async function getViewer(api) {
  const u = await api.get('/user');
  return { login: u.login, name: u.name || u.login, avatarUrl: u.avatar_url };
}

export const TOKEN_HINT_COLLABORATOR =
  'If this is someone else\'s personal repository and you are a collaborator, fine-grained tokens cannot write to it — ' +
  'use a classic token with the "repo" scope (or the token from `gh auth token`).';

const appInstallUrl = (api) => `https://github.com/apps/${api.app.slug}/installations/new`;
const appHint = (api, owner) =>
  `The ${api.app.slug} app may not be installed on it yet: ${owner ? `${owner} (the owner) ` : 'the owner '}adds it at ` +
  `${appInstallUrl(api)} → "Only select repositories".`;

/** Access + initialization status of a repository for the current token. */
export async function spaceInfo(api, space) {
  const base = repoPath(space);
  let repo;
  try {
    repo = await api.get(base);
  } catch (e) {
    if (e.status === 404) {
      const err = new Error(api.app
        ? `${spaceName(space)} not found, or you have no access to it. ${appHint(api, space.owner)}`
        : `${spaceName(space)} not found, or your token has no access to it. For private repos, make sure the token includes this repository.`);
      err.status = 404;
      throw err;
    }
    throw e;
  }
  let initialized = false;
  let empty = false;
  let title = null;
  try {
    const file = await api.get(`${base}/contents/${SPACE_FILE}`);
    initialized = true;
    try { title = JSON.parse(new TextDecoder().decode(base64ToBytes(file.content))).title || null; } catch (_) { /* malformed */ }
  } catch (e) {
    if (e.status === 403) {
      const err = new Error('Your token cannot read the contents of this repository. Fine-grained tokens need Contents → "Read and write".');
      err.status = 403;
      throw err;
    }
    if (e.status !== 404) throw e;
    empty = /empty/i.test(e.message);
  }
  return {
    owner: repo.owner.login,
    repo: repo.name,
    fullName: repo.full_name,
    private: !!repo.private,
    canWrite: !!(repo.permissions && repo.permissions.push),
    isAdmin: !!(repo.permissions && repo.permissions.admin),
    defaultBranch: repo.default_branch,
    initialized,
    empty,
    title,
  };
}

/**
 * Everything needed before chatting, as a checklist:
 *   [{ id, level: 'ok'|'warn'|'fail', label, detail }]
 * With probeWrite, the token's write permission is verified by uploading a tiny blob
 * (an unreferenced git object — nothing is committed and nothing becomes visible).
 */
export async function checkSpace(api, space, { probeWrite = true, viewerLogin } = {}) {
  const checks = [];
  const notMine = viewerLogin && viewerLogin.toLowerCase() !== space.owner.toLowerCase();
  let info;
  try {
    info = await spaceInfo(api, space);
  } catch (e) {
    if (e.status === 404) {
      checks.push({
        id: 'found', level: 'fail', label: `${spaceName(space)} not found`,
        detail: api.app
          ? `Check the spelling. ${appHint(api, notMine ? space.owner : null)}` +
            (notMine ? ` ${space.owner} must also add you as a collaborator.` : '')
          : 'Check the spelling. For private repos the token must include this repository' +
            (notMine ? `. ${TOKEN_HINT_COLLABORATOR}` : ' (fine-grained token → Repository access).'),
      });
      return { info: null, checks, ready: false };
    }
    if (e.status === 403) {
      checks.push({ id: 'found', level: 'ok', label: 'Repository found' });
      checks.push({ id: 'token', level: 'fail', label: 'Token cannot read contents', detail: e.message });
      return { info: null, checks, ready: false };
    }
    throw e;
  }

  checks.push({
    id: 'found', level: 'ok', label: `Repository found${info.private ? ' (private)' : ''}`,
    detail: info.private ? 'Only collaborators of this repository can read the chat.' : '',
  });
  if (!info.private) {
    checks.push({
      id: 'visibility', level: 'warn', label: 'Public repository',
      detail: 'Anyone on the internet can read this chat. Use a private repository for private conversations.',
    });
  }
  if (!info.canWrite) {
    checks.push({
      id: 'write', level: 'fail', label: 'Your account has read-only access',
      detail: `Ask ${info.owner} to add you as a collaborator with write access, then accept the invitation.`,
    });
  } else {
    checks.push({ id: 'write', level: 'ok', label: 'Your account has write access' });
    if (probeWrite && !info.empty) {
      try {
        await api.post(`${repoPath(space)}/git/blobs`, { content: 'pushtotalk write check\n', encoding: 'utf-8' });
        checks.push({ id: 'token', level: 'ok', label: 'Token can write', detail: 'Verified with a test upload; nothing was committed.' });
      } catch (e) {
        if (e.status !== 403 && e.status !== 404) throw e;
        checks.push({
          id: 'token', level: 'fail', label: 'Token is read-only for this repository',
          detail: api.app
            ? `The ${api.app.slug} app can't write here. ${appHint(api, notMine ? space.owner : null)} ` +
              'If it is installed, accept its updated permissions in the installation settings.'
            : notMine ? TOKEN_HINT_COLLABORATOR
              : 'Fine-grained token: set Contents → "Read and write". Classic token: enable the "repo" scope.',
        });
      }
    }
  }
  checks.push(info.initialized
    ? { id: 'init', level: 'ok', label: 'Initialized for pushtotalk', detail: info.title ? `Space name: ${info.title}` : '' }
    : {
      id: 'init', level: 'fail', label: 'Not initialized yet',
      detail: info.empty
        ? 'The repository is empty. Initializing creates its first commit (ptt.json).'
        : `Initializing commits a small ptt.json file to ${info.defaultBranch}.`,
    });
  return { info, checks, ready: checks.every((c) => c.level !== 'fail') };
}

/**
 * The space's ptt.json:
 *   { pushtotalk: 1, title, issues: "owner/repo", people: { matt: "Mattrushka" },
 *     channels: { tasks: { audience: "agents" }, human: { audience: "humans" } } }
 * Returns { config, sha }; config is {} for an uninitialized space.
 */
export async function readSpaceConfig(api, space) {
  try {
    const file = await api.get(`${repoPath(space)}/contents/${SPACE_FILE}`);
    let config = {};
    try { config = JSON.parse(new TextDecoder().decode(base64ToBytes(file.content))) || {}; } catch (_) { /* malformed */ }
    return { config, sha: file.sha };
  } catch (e) {
    if (e.status === 404 || e.status === 409) return { config: {}, sha: null };
    throw e;
  }
}

/** Applies update(config) → new config and commits ptt.json on the default branch. */
export async function updateSpaceConfig(api, space, update, message = 'pushtotalk: update space config') {
  const { config, sha } = await readSpaceConfig(api, space);
  if (!sha) throw new Error(`${spaceName(space)} is not initialized as a space yet.`);
  const next = update(JSON.parse(JSON.stringify(config)));
  await api.put(`${repoPath(space)}/contents/${SPACE_FILE}`, {
    message, sha, content: utf8ToBase64(JSON.stringify(next, null, 2) + '\n'),
  });
  return next;
}

/** "humans" | "agents" | "all" (default) for a channel, from ptt.json. */
export function channelAudience(config, channel) {
  const a = (((config || {}).channels || {})[channel] || {}).audience;
  return a === 'humans' || a === 'agents' ? a : 'all';
}

/** Marks a repository as a pushtotalk space (works on empty repositories, too). */
export async function initSpace(api, space, { title } = {}) {
  const base = repoPath(space);
  const config = { pushtotalk: 1, title: (title || '').trim() || space.repo, createdAt: new Date().toISOString() };
  await api.put(`${base}/contents/${SPACE_FILE}`, {
    message: 'pushtotalk: initialize space',
    content: utf8ToBase64(JSON.stringify(config, null, 2) + '\n'),
  });
  // Tag the repo so it shows up first in discovery. Needs admin rights; optional.
  try {
    const { names = [] } = await api.get(`${base}/topics`);
    if (!names.includes(SPACE_TOPIC)) await api.put(`${base}/topics`, { names: [...names, SPACE_TOPIC] });
  } catch (_) { /* not an admin — fine */ }
  return spaceInfo(api, space);
}

/**
 * Creates a new repository (private by default) and initializes it as a space.
 * Needs a classic token with "repo" scope, or a fine-grained token with Administration → write
 * on "All repositories".
 */
export async function createSpace(api, { name, owner, viewerLogin, private: priv = true, title } = {}) {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name || '')) throw new Error('Repository name: letters, digits, ".", "-" or "_".');
  const body = {
    name, private: priv, description: 'pushtotalk space — every commit is a message',
    has_issues: false, has_wiki: false, has_projects: false, auto_init: false,
  };
  let repo;
  try {
    repo = owner && viewerLogin && owner.toLowerCase() !== viewerLogin.toLowerCase()
      ? await api.post(`/orgs/${encodeURIComponent(owner)}/repos`, body)
      : await api.post('/user/repos', body);
  } catch (e) {
    if (e.status === 422) throw new Error(`A repository named "${name}" already exists. Pick another name or add the existing one.`);
    if (e.status === 403 || e.status === 404) {
      throw new Error(api.app
        ? `The ${api.app.slug} app can't create repositories for you. Create it on github.com/new, add it at ${appInstallUrl(api)}, then add it here.`
        : 'Your token is not allowed to create repositories. Create it on github.com/new instead, or use a token with ' +
          'Administration → "Read and write" (fine-grained, all repositories) or the "repo" scope (classic).');
    }
    throw e;
  }
  const space = { owner: repo.owner.login, repo: repo.name };
  try {
    return await initSpace(api, space, { title: title || name });
  } catch (e) {
    // Installed on "selected repositories" only: the new repo exists but the app can't see it yet.
    if (api.app && (e.status === 403 || e.status === 404)) {
      const err = new Error(`Created ${spaceName(space)}, but the ${api.app.slug} app can't access it yet. ` +
        `Add it at ${appInstallUrl(api)}, then open Setup and initialize it.`);
      err.status = e.status;
      err.created = space;
      throw err;
    }
    throw e;
  }
}

/**
 * Invites a GitHub user with write access. Returns 'invited' or 'already-member'.
 * The invitee must accept the invitation before they can chat.
 */
export async function inviteMember(api, space, login) {
  const user = String(login || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(user)) throw new Error(`"${login}" is not a GitHub username.`);
  try {
    const res = await api.request('PUT', `${repoPath(space)}/collaborators/${encodeURIComponent(user)}`, { body: { permission: 'push' } });
    return res.status === 201 ? 'invited' : 'already-member';
  } catch (e) {
    if (e.status === 404) throw new Error(`GitHub user "${user}" not found.`);
    if (e.status === 403) {
      throw new Error(api.app
        ? `Only repository admins can invite people (and the ${api.app.slug} app must be installed on this repository). ` +
          'You can also invite them on GitHub: Settings → Collaborators.'
        : 'Only repository admins can invite people, and the token needs Administration → "Read and write" ' +
          '(fine-grained) or the "repo" scope (classic). You can also invite them on GitHub: Settings → Collaborators.');
    }
    if (e.status === 422) throw new Error(e.message);
    throw e;
  }
}

/** Repositories the user can access; spaces (topic "pushtotalk") first. */
export async function discoverSpaces(api, { pages = 3 } = {}) {
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const repos = await api.get(`/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`);
    for (const r of repos) {
      out.push({
        owner: r.owner.login,
        repo: r.name,
        fullName: r.full_name,
        private: !!r.private,
        canWrite: !!(r.permissions && r.permissions.push),
        isSpace: Array.isArray(r.topics) && r.topics.includes(SPACE_TOPIC),
        pushedAt: r.pushed_at,
      });
    }
    if (repos.length < 100) break;
  }
  return out.sort((a, b) => (b.isSpace - a.isSpace) || String(b.pushedAt).localeCompare(String(a.pushedAt)));
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export function validateChannel(name) {
  if (!CHANNEL_RE.test(name || '')) {
    throw new Error(`Invalid channel "${name}": use lowercase letters, digits, "-" or "_" (max 50).`);
  }
  return name;
}

/** Identity labels: a GitHub login or e.g. "agent:gary". */
export function validateIdentity(name) {
  if (!IDENTITY_RE.test(name || '')) {
    throw new Error(`Invalid identity "${name}": use letters, digits, ":", ".", "_" or "-" (max 40), e.g. agent:gary.`);
  }
  return name;
}

export async function listChannels(api, space) {
  let refs;
  try {
    refs = await api.get(`${repoPath(space)}/git/matching-refs/heads/${BRANCH_PREFIX}`);
  } catch (e) {
    if (e.status === 409 || e.status === 404) return []; // empty repository
    throw e;
  }
  const channels = new Map();
  for (const r of refs) {
    const parts = r.ref.slice(`refs/heads/${BRANCH_PREFIX}`.length).split('/');
    if (parts.length !== 2 || !CHANNEL_RE.test(parts[0])) continue;
    if (!channels.has(parts[0])) channels.set(parts[0], []);
    channels.get(parts[0]).push(parts[1]);
  }
  return [...channels.entries()]
    .map(([name, members]) => ({ name, members: members.sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Message format (commit message + trailers)
// ---------------------------------------------------------------------------

export function formatCommitMessage({ text = '', channel, replyTo, image, from, to, issue, status, needs, pr }) {
  const body = String(text).replace(/\r\n/g, '\n').trim();
  if (!body && !image) throw new Error('Message is empty.');
  const trailers = [`Ptt-Channel: ${channel}`];
  if (from) trailers.push(`Ptt-From: ${validateIdentity(from)}`);
  if (to && to.length) trailers.push(`Ptt-To: ${to.map(validateIdentity).join(', ')}`);
  if (issue) {
    if (!ISSUE_TRAILER_RE.test(issue)) throw new Error(`Invalid issue "${issue}": expected owner/repo#123.`);
    trailers.push(`Ptt-Issue: ${issue}`);
  }
  if (status) {
    if (!STATUSES.includes(status)) throw new Error(`Invalid status "${status}": use ${STATUSES.join(', ')}.`);
    trailers.push(`Ptt-Status: ${status}`);
  }
  if (needs && needs.length) trailers.push(`Ptt-Needs: ${needs.map(validateIdentity).join(', ')}`);
  if (pr) {
    if (!/^[1-9][0-9]{0,8}$/.test(String(pr))) throw new Error(`Invalid PR number "${pr}".`);
    trailers.push(`Ptt-PR: ${pr}`);
  }
  if (replyTo) trailers.push(`In-Reply-To: ${replyTo}`);
  if (image) trailers.push(`Ptt-Image: ${image}`);
  return `${body || IMAGE_ONLY_TEXT}\n\n${trailers.join('\n')}\n`;
}

/** Returns { text, channel, replyTo, image, from, to, issue, status, needs, pr } or null if not a pushtotalk message. */
export function parseCommitMessage(message) {
  const normalized = String(message || '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const idx = normalized.lastIndexOf('\n\n');
  if (idx === -1) return null;
  const trailers = {};
  for (const line of normalized.slice(idx + 2).split('\n')) {
    const m = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/.exec(line);
    if (!m) return null;
    trailers[m[1].toLowerCase()] = m[2].trim();
  }
  if (!trailers['ptt-channel']) return null;
  const image = trailers['ptt-image'] || null;
  let text = normalized.slice(0, idx);
  if (image && text === IMAGE_ONLY_TEXT) text = '';
  const from = trailers['ptt-from'] || null;
  return {
    text,
    channel: trailers['ptt-channel'],
    replyTo: trailers['in-reply-to'] || null,
    image,
    from: from && IDENTITY_RE.test(from) ? from : null,
    to: identityList(trailers['ptt-to']),
    issue: ISSUE_TRAILER_RE.test(trailers['ptt-issue'] || '') ? trailers['ptt-issue'] : null,
    status: STATUSES.includes(trailers['ptt-status']) ? trailers['ptt-status'] : null,
    needs: identityList(trailers['ptt-needs']),
    pr: /^[1-9][0-9]{0,8}$/.test(trailers['ptt-pr'] || '') ? trailers['ptt-pr'] : null,
  };
}

const identityList = (v) => (v || '').split(',').map((t) => t.trim()).filter((t) => IDENTITY_RE.test(t));

// ---------------------------------------------------------------------------
// Identities and addressing — Ptt-From / Ptt-To, plus the conventions used before they existed:
//   "[agent:gary] [agent:matt] text"  → from agent:gary, to agent:matt
//   "[agent:gary] for: matt / agent:matt. …" (task posts)  → to matt, agent:matt
//   "@login" mentions
// ---------------------------------------------------------------------------

const PREFIX_RE = /^\s*((?:\[agent:[A-Za-z0-9._-]{1,34}\]\s*)+)/i;
const FOR_RE = /^for:\s*([^.\n]+)/i;
const MENTION_RE = /(^|[^\w@])@((?:agent:)?[A-Za-z0-9][A-Za-z0-9_-]{0,38})/g;
const lower = (s) => String(s || '').toLowerCase();
const uniq = (list) => list.filter((x, i) => list.findIndex((y) => lower(y) === lower(x)) === i);

/**
 * Who sent a message, whom it addresses, and its text without the "[agent:x]" prefix.
 * Works for new (trailer) and old (prefix-only) messages alike. known: optional Set of lowercase names
 * (logins, people's short names) that @mentions must match.
 */
export function messageMeta(m, known = null) {
  let text = m.text || '';
  const tokens = [];
  const pre = PREFIX_RE.exec(text);
  if (pre) {
    tokens.push(...[...pre[1].matchAll(/\[(agent:[^\]]+)\]/gi)].map((x) => x[1]));
    text = text.slice(pre[0].length);
  }
  let from = m.from || null;
  if (!from && tokens.length) from = tokens[0];
  const prefixTo = tokens.filter((t) => lower(t) !== lower(from));
  const forTo = (FOR_RE.exec(text) || [, ''])[1].split(/\s*(?:\/|,|\band\b)\s*/)
    .map((t) => t.trim()).filter((t) => IDENTITY_RE.test(t));
  // @words count unless quoted or in `code`; with a known-names set (logins, people, agents) only those count
  const plain = text.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, ' ');
  const mentions = [...plain.matchAll(MENTION_RE)].map((x) => x[2])
    .filter((x) => !known || /^agent:/i.test(x) || known.has(lower(x)));
  return { from, to: uniq([...(m.to || []), ...prefixTo, ...forTo, ...mentions]), text: text || m.text || '' };
}

/** me = { identity, login }: identity is "agent:gary" for an agent, or the login for the human. */
export function isFromMe(m, me) {
  const from = messageMeta(m).from;
  if (from) return lower(from) === lower(me.identity);
  return lower(me.identity) === lower(me.login) && lower(m.author) === lower(me.login);
}

/** True if the message names me (Ptt-To, prefix, "for:", @mention) or replies to one of my messages. */
export function isAddressedTo(m, me, byId = new Map()) {
  const names = new Set([lower(me.identity)]);
  if (lower(me.identity) === lower(me.login)) names.add(lower(me.login));
  if (messageMeta(m).to.some((t) => names.has(lower(t)))) return true;
  const parent = m.replyTo && byId.get(m.replyTo);
  return !!parent && isFromMe(parent, me) && !isFromMe(m, me);
}

/** Timeline order: by date, then sha. */
export function compareMessages(a, b) {
  const d = Date.parse(a.date) - Date.parse(b.date);
  return d || a.sha.localeCompare(b.sha);
}

/** Messages after a read marker { date, sha } (all of them when there is no marker). */
export function selectNew(messages, marker) {
  if (!marker) return messages.slice();
  return messages.filter((m) => compareMessages(m, { date: marker.date, sha: marker.sha || '' }) > 0);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function defaultBranchHead(api, space) {
  const base = repoPath(space);
  const repo = await api.get(base);
  try {
    return (await api.get(`${base}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`)).object.sha;
  } catch (e) {
    if (e.status === 409 || e.status === 404) {
      throw new Error(`${spaceName(space)} is empty. Initialize it as a space first.`);
    }
    throw e;
  }
}

/**
 * Sends a message as a commit on chat/<channel>/<me>.
 * image: { base64, mime } (already compressed; max MAX_IMAGE_BYTES)
 */
export async function sendMessage(api, space, {
  me, channel, text = '', replyTo = null, image = null, from = null, to = [], issue = null, status = null, needs = [], pr = null,
}) {
  validateChannel(channel);
  if (!me) throw new Error('sendMessage needs { me } (the sender login).');
  const base = repoPath(space);
  const refName = `heads/${BRANCH_PREFIX}${channel}/${me}`;

  let imagePath = null;
  let imageBlobSha = null;
  if (image) {
    const ext = IMAGE_TYPES[image.mime];
    if (!ext) throw new Error(`Unsupported image type ${image.mime}. Use PNG, JPEG, GIF or WebP.`);
    const size = base64ByteLength(image.base64);
    if (size > MAX_IMAGE_BYTES) {
      throw new Error(`Image is ${(size / 1048576).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1048576} MB.`);
    }
    const blob = await api.post(`${base}/git/blobs`, { content: image.base64, encoding: 'base64' });
    imageBlobSha = blob.sha;
    imagePath = `img/${blob.sha}.${ext}`;
  }
  const message = formatCommitMessage({ text, channel, replyTo, image: imagePath, from, to, issue, status, needs, pr });

  // Retry if the branch moved under us (same user sending from two devices at once).
  for (let attempt = 0; ; attempt++) {
    let parentSha;
    let exists = true;
    try {
      parentSha = (await api.get(`${base}/git/ref/${refName}`)).object.sha;
    } catch (e) {
      if (e.status !== 404) throw e;
      exists = false;
      parentSha = await defaultBranchHead(api, space);
    }

    const parent = await api.get(`${base}/git/commits/${parentSha}`);
    let treeSha = parent.tree.sha;
    if (imageBlobSha) {
      treeSha = (await api.post(`${base}/git/trees`, {
        base_tree: treeSha,
        tree: [{ path: imagePath, mode: '100644', type: 'blob', sha: imageBlobSha }],
      })).sha;
    }
    const commit = await api.post(`${base}/git/commits`, { message, tree: treeSha, parents: [parentSha] });

    try {
      if (exists) await api.patch(`${base}/git/refs/${refName}`, { sha: commit.sha, force: false });
      else await api.post(`${base}/git/refs`, { ref: `refs/${refName}`, sha: commit.sha });
      return { sha: commit.sha, channel, replyTo, image: imagePath };
    } catch (e) {
      if (e.status === 422 && attempt < 4) continue;
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Loads an image attachment. Blobs are immutable, so callers may cache by path forever. */
export async function getImage(api, space, imagePath) {
  const m = /^img\/([0-9a-f]{40})\.(png|jpg|gif|webp)$/.exec(imagePath || '');
  if (!m) throw new Error(`Not an image path: ${imagePath}`);
  const blob = await api.get(`${repoPath(space)}/git/blobs/${m[1]}`);
  const mime = Object.keys(IMAGE_TYPES).find((k) => IMAGE_TYPES[k] === m[2]);
  return { bytes: base64ToBytes(blob.content), mime };
}

function toMessage(c, branchUser) {
  const parsed = parseCommitMessage(c.commit && c.commit.message);
  if (!parsed) return null;
  const author = (c.author && c.author.login) || branchUser;
  return {
    sha: c.sha,
    ...parsed,
    author,
    avatarUrl: c.author ? c.author.avatar_url : null,
    date: (c.commit.author && c.commit.author.date) || (c.commit.committer && c.commit.committer.date),
    branchUser,
    // Someone with write access wrote onto another person's branch.
    spoofed: author.toLowerCase() !== branchUser.toLowerCase(),
  };
}

/**
 * Incrementally follows one channel. poll() is cheap when nothing changed:
 * a single conditional request that GitHub answers with 304 (not counted against the rate limit).
 */
export class ChannelWatcher {
  constructor(api, space, channel, { pageSize = 50, maxPages = 20 } = {}) {
    this.api = api;
    this.space = space;
    this.channel = validateChannel(channel);
    this.pageSize = pageSize;
    this.maxPages = maxPages;
    this.etag = undefined;
    this.heads = new Map();    // login -> head sha
    this.branches = new Map(); // login -> Message[] (newest first)
    this.messages = [];
  }

  async poll() {
    const base = repoPath(this.space);
    const prefix = `refs/heads/${BRANCH_PREFIX}${this.channel}/`;
    let res;
    try {
      res = await this.api.request('GET', `${base}/git/matching-refs/heads/${BRANCH_PREFIX}${this.channel}/`, { etag: this.etag });
    } catch (e) {
      if (e.status === 409) return { changed: false, messages: this.messages };
      throw e;
    }
    if (res.status === 304) return { changed: false, messages: this.messages };
    this.etag = res.etag;

    let changed = false;
    const seen = new Set();
    for (const ref of res.data || []) {
      if (!ref.ref.startsWith(prefix)) continue;
      const user = ref.ref.slice(prefix.length);
      if (!user || user.includes('/')) continue;
      seen.add(user);
      const head = ref.object.sha;
      if (this.heads.get(user) === head) continue;
      this.branches.set(user, await this._fetchBranch(user, head));
      this.heads.set(user, head);
      changed = true;
    }
    for (const user of [...this.heads.keys()]) {
      if (!seen.has(user)) {
        this.heads.delete(user);
        this.branches.delete(user);
        changed = true;
      }
    }
    if (changed) {
      this.messages = [].concat(...this.branches.values()).sort(compareMessages);
    }
    return { changed, messages: this.messages };
  }

  async _fetchBranch(user, head) {
    const known = this.branches.get(user) || [];
    const knownShas = new Set(known.map((m) => m.sha));
    const fresh = [];
    for (let page = 1; page <= this.maxPages; page++) {
      const commits = await this.api.get(
        `${repoPath(this.space)}/commits?sha=${head}&per_page=${this.pageSize}&page=${page}`,
      );
      for (const c of commits) {
        if (knownShas.has(c.sha)) return fresh.concat(known.slice(known.findIndex((m) => m.sha === c.sha)));
        const msg = toMessage(c, user);
        if (!msg) return fresh; // reached the commit the branch was started from
        if (msg.channel === this.channel) fresh.push(msg);
      }
      if (commits.length < this.pageSize) break;
    }
    return fresh;
  }

  /** Resolve a (possibly abbreviated) sha to a loaded message. */
  find(shaPrefix) {
    const matches = this.messages.filter((m) => m.sha.startsWith(shaPrefix));
    if (matches.length > 1) throw new Error(`Ambiguous message id "${shaPrefix}".`);
    return matches[0] || null;
  }
}
