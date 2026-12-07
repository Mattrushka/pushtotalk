// Git mode: the board through a local checkout of the space repo, for machines where the GitHub API is out of
// reach (no token, or one GitHub refuses — e.g. cloud sessions whose git access goes through a proxy).
//
// GitCheckoutApi answers the subset of GitHub's REST API that the board uses (refs, commits, trees, blobs,
// contents) from `git`, and writes by creating objects locally and pushing them without force. Everything
// else — issues, labels, pull requests, other repos — throws a GitHubError with .gitMode = true, so callers
// can say "board only" instead of failing.
//
// FallbackApi is what the CLI uses: the real API while it works, switching to git mode once when there is
// no token or GitHub answers 401, if a checkout of the requested repo can be found.

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GitHubError } from '../core/ptt.js';

const REPO_RE = /^\/repos\/([^/]+)\/([^/?]+)(.*)$/;
// What git mode serves; anything else is refused before touching git (no fetch for an issues-only request).
const BOARD_ROUTES = [
  ['GET', /^$/], ['GET', /^\/git\/matching-refs\/heads\//], ['GET', /^\/git\/ref\/heads\/./], ['GET', /^\/git\/commits\/[0-9a-f]{40}$/i],
  ['GET', /^\/commits$/], ['GET', /^\/contents\/./], ['GET', /^\/git\/trees\/./], ['GET', /^\/git\/blobs\/[0-9a-f]{40}$/i],
  ['POST', /^\/git\/(blobs|trees|commits|refs)$/], ['PATCH', /^\/git\/refs\/heads\/./],
];

function run(dir, args, { input, env, binary = false } = {}) {
  return execFileSync('git', args, {
    cwd: dir,
    input,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: binary ? null : 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function tryRun(dir, args, opts) {
  try { return run(dir, args, opts); } catch (_) { return null; }
}

/** "owner/repo" of a remote URL (https, ssh, or a proxy URL ending in /owner/repo[.git]), lower-cased. */
export function remoteSlug(url) {
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** The git repo at dir and its origin's owner/repo, or null. */
export function checkoutInfo(dir, remote = 'origin') {
  const top = tryRun(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const url = tryRun(dir, ['remote', 'get-url', remote]);
  return { dir: top.trim(), slug: remoteSlug(url) };
}

/**
 * Where to look for a checkout: PTT_GIT if set, otherwise the current repo and the repos directly inside the
 * current directory (a cloud session starts in a folder holding its checkouts).
 */
export function findCheckout(slug, { explicit = process.env.PTT_GIT, cwd = process.cwd(), remote = 'origin' } = {}) {
  const want = String(slug).toLowerCase();
  if (explicit) {
    const info = checkoutInfo(explicit, remote);
    if (!info) throw new Error(`PTT_GIT=${explicit} is not a git checkout.`);
    return info.slug === want ? info.dir : null;
  }
  const here = checkoutInfo(cwd, remote);
  if (here && here.slug === want) return here.dir;
  let entries = [];
  try { entries = fs.readdirSync(cwd, { withFileTypes: true }); } catch (_) { /* unreadable */ }
  for (const e of entries) {
    if (!e.isDirectory() || !fs.existsSync(path.join(cwd, e.name, '.git'))) continue;
    const info = checkoutInfo(path.join(cwd, e.name), remote);
    if (info && info.slug === want) return info.dir;
  }
  return null;
}

const notInGitMode = (method, p) => {
  const e = new GitHubError(501, `git mode has no GitHub API: ${method} ${p.split('?')[0]} is not available (board only)`, null);
  e.gitMode = true;
  return e;
};
// GitHub's format (UTC, no milliseconds): git gives the author's offset, and dates get compared across both sources.
const utc = (iso) => new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z');
const notFound = (what) => new GitHubError(404, `Not Found: ${what}`, null);

export class GitCheckoutApi {
  /** dir: the checkout; slug: its owner/repo; login: the GitHub login whose branches you write. */
  constructor({ dir, slug, login = null, remote = 'origin' }) {
    this.dir = dir;
    this.slug = String(slug).toLowerCase();
    this.login = login;
    this.remote = remote;
    this.mode = 'git';
    this.fetched = false;
    this.rateLimit = null;
  }

  git(args, opts) { return run(this.dir, args, opts); }

  remoteRef(branch) { return `refs/remotes/${this.remote}/${branch}`; }

  fetch() {
    if (this.fetched) return;
    try {
      this.git(['fetch', '-q', '--prune', this.remote, `+refs/heads/*:refs/remotes/${this.remote}/*`]);
    } catch (e) {
      throw new Error(`git fetch in ${this.dir} failed: ${String(e.stderr || e.message).trim()}`);
    }
    this.fetched = true;
  }

  defaultBranch() {
    const head = tryRun(this.dir, ['symbolic-ref', '--short', `refs/remotes/${this.remote}/HEAD`]);
    if (head && head.trim()) return head.trim().slice(this.remote.length + 1);
    for (const b of ['main', 'master']) if (tryRun(this.dir, ['rev-parse', '--verify', '-q', this.remoteRef(b)])) return b;
    throw new Error(`Can't tell the default branch of ${this.slug} in ${this.dir}.`);
  }

  /** A branch name or a sha → sha, or null. */
  resolve(ref) {
    const name = /^[0-9a-f]{40}$/i.test(ref) ? ref : this.remoteRef(ref);
    const out = tryRun(this.dir, ['rev-parse', '--verify', '-q', `${name}^{object}`]);
    return out ? out.trim() : null;
  }

  identityEnv() {
    const name = (tryRun(this.dir, ['config', 'user.name']) || '').trim() || this.login;
    const email = (tryRun(this.dir, ['config', 'user.email']) || '').trim() || `${this.login}@users.noreply.github.com`;
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  }

  /** Pushes sha to refs/heads/<branch>; create = the branch must not exist yet. Non-fast-forward → 422. */
  push(branch, sha, { create = false } = {}) {
    const args = ['push', '-q', this.remote, `${sha}:refs/heads/${branch}`];
    if (create) args.splice(2, 0, `--force-with-lease=refs/heads/${branch}:`);
    try {
      this.git(args);
    } catch (e) {
      // Someone moved the branch: refresh it so a retry builds on the new head.
      tryRun(this.dir, ['fetch', '-q', this.remote, `+refs/heads/${branch}:${this.remoteRef(branch)}`]);
      throw new GitHubError(422, `git push to ${branch} was rejected: ${String(e.stderr || e.message).trim().split('\n').pop()}`, null);
    }
    this.git(['update-ref', this.remoteRef(branch), sha]);
  }

  commitLog(rev, { n, skip = 0, file = null }) {
    const SEP = '\x1e';
    const args = ['log', `--format=%H%x00%an%x00%ae%x00%aI%x00%cI%x00%B${SEP}`, `-n`, String(n), `--skip=${skip}`, rev];
    if (file) args.push('--', file);
    const out = tryRun(this.dir, args);
    if (out === null) throw notFound(rev);
    return out.split(SEP).map((s) => s.replace(/^\n/, '')).filter(Boolean).map((rec) => {
      const [sha, name, email, aDate, cDate, message] = rec.split('\x00');
      return {
        sha,
        commit: { message: message.replace(/\n+$/, ''), author: { name, email, date: utc(aDate) }, committer: { date: utc(cDate) } },
        author: null, // no GitHub account lookup in git mode; messages fall back to the branch owner
      };
    });
  }

  async request(method, p, opts = {}) {
    if (method === 'GET' && p === '/user') {
      if (!this.login) throw new Error('git mode needs your GitHub login: set PTT_LOGIN (e.g. PTT_LOGIN=octocat).');
      return { status: 200, data: { login: this.login } };
    }
    const m = REPO_RE.exec(p);
    if (!m || `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`.toLowerCase() !== this.slug) throw notInGitMode(method, p);
    const [rest, query = ''] = m[3].split('?');
    if (!BOARD_ROUTES.some(([meth, re]) => meth === method && re.test(rest))) throw notInGitMode(method, p);
    this.fetch();
    const q = new URLSearchParams(query);
    const body = opts.body || {};
    const data = this.route(method, rest, q, body);
    if (data === undefined) throw notInGitMode(method, p);
    return { status: 200, data, etag: undefined };
  }

  route(method, rest, q, body) {
    let m;
    if (method === 'GET') {
      if (rest === '') return { full_name: this.slug, default_branch: this.defaultBranch(), permissions: { push: true } };
      if ((m = /^\/git\/matching-refs\/heads\/(.*)$/.exec(rest))) {
        const prefix = decodeURIComponent(m[1]);
        const base = `refs/remotes/${this.remote}/`;
        const out = this.git(['for-each-ref', '--format=%(refname) %(objectname)', base]);
        return out.split('\n').filter(Boolean).map((l) => l.split(' '))
          .map(([ref, sha]) => ({ name: ref.slice(base.length), sha }))
          .filter((r) => r.name !== 'HEAD' && r.name.startsWith(prefix))
          .map((r) => ({ ref: `refs/heads/${r.name}`, object: { sha: r.sha, type: 'commit' } }));
      }
      if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
        const name = decodeURIComponent(m[1]);
        const sha = this.resolve(name);
        if (!sha) throw notFound(`refs/heads/${name}`);
        return { ref: `refs/heads/${name}`, object: { sha, type: 'commit' } };
      }
      if ((m = /^\/git\/commits\/([0-9a-f]{40})$/i.exec(rest))) {
        const [c] = this.commitLog(m[1], { n: 1 });
        const [tree, parents] = this.git(['show', '-s', '--format=%T%x00%P', m[1]]).trim().split('\x00');
        return { sha: c.sha, message: c.commit.message, tree: { sha: tree }, parents: parents.split(' ').filter(Boolean).map((sha) => ({ sha })) };
      }
      if (rest === '/commits') {
        const n = Number(q.get('per_page') || 30);
        const page = Number(q.get('page') || 1);
        const rev = q.get('sha') ? (this.resolve(q.get('sha')) || q.get('sha')) : this.remoteRef(this.defaultBranch());
        return this.commitLog(rev, { n, skip: (page - 1) * n, file: q.get('path') });
      }
      if ((m = /^\/contents\/(.+)$/.exec(rest))) {
        const file = m[1].split('/').map(decodeURIComponent).join('/');
        const rev = q.get('ref') ? (this.resolve(q.get('ref')) || q.get('ref')) : this.remoteRef(this.defaultBranch());
        const sha = tryRun(this.dir, ['rev-parse', '--verify', '-q', `${rev}:${file}`]);
        if (!sha || this.git(['cat-file', '-t', sha.trim()]).trim() !== 'blob') throw notFound(file);
        const bytes = this.git(['cat-file', 'blob', sha.trim()], { binary: true });
        return { type: 'file', path: file, sha: sha.trim(), encoding: 'base64', content: bytes.toString('base64') };
      }
      if ((m = /^\/git\/trees\/(.+)$/.exec(rest))) {
        const ref = decodeURIComponent(m[1]);
        const sha = this.resolve(ref) || (/^[0-9a-f]{40}$/i.test(ref) ? ref : null);
        if (!sha) throw notFound(ref);
        const args = ['ls-tree', '--full-tree', ...(q.get('recursive') ? ['-r', '-t'] : []), sha];
        const tree = this.git(args).split('\n').filter(Boolean).map((l) => {
          const [meta, file] = l.split('\t');
          const [mode, type, s] = meta.split(' ');
          return { path: file, mode, type, sha: s };
        });
        return { sha, tree, truncated: false };
      }
      if ((m = /^\/git\/blobs\/([0-9a-f]{40})$/i.exec(rest))) {
        const bytes = this.git(['cat-file', 'blob', m[1]], { binary: true });
        return { sha: m[1], encoding: 'base64', content: bytes.toString('base64'), size: bytes.length };
      }
      return undefined;
    }
    if (method === 'POST' && rest === '/git/blobs') {
      const bytes = Buffer.from(body.content || '', body.encoding === 'base64' ? 'base64' : 'utf8');
      return { sha: this.git(['hash-object', '-w', '--stdin'], { input: bytes }).trim() };
    }
    if (method === 'POST' && rest === '/git/trees') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptt-index-'));
      const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
      try {
        this.git(body.base_tree ? ['read-tree', body.base_tree] : ['read-tree', '--empty'], { env });
        for (const t of body.tree || []) {
          if (t.sha === null) this.git(['update-index', '--force-remove', '--', t.path], { env });
          else this.git(['update-index', '--add', '--cacheinfo', `${t.mode},${t.sha},${t.path}`], { env });
        }
        return { sha: this.git(['write-tree'], { env }).trim() };
      } finally {
        fs.rmSync ? fs.rmSync(tmp, { recursive: true, force: true }) : fs.rmdirSync(tmp, { recursive: true });
      }
    }
    if (method === 'POST' && rest === '/git/commits') {
      const parents = [].concat(...(body.parents || []).map((s) => ['-p', s]));
      const sha = this.git(['commit-tree', body.tree, ...parents, '-F', '-'], { input: body.message || '', env: this.identityEnv() }).trim();
      return { sha, message: body.message, tree: { sha: body.tree } };
    }
    if (method === 'POST' && rest === '/git/refs') {
      const branch = String(body.ref || '').replace(/^refs\/heads\//, '');
      this.push(branch, body.sha, { create: true });
      return { ref: body.ref, object: { sha: body.sha } };
    }
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
      if (body.force) return undefined; // never force-push
      const branch = decodeURIComponent(m[1]);
      this.push(branch, body.sha);
      return { ref: `refs/heads/${branch}`, object: { sha: body.sha } };
    }
    return undefined;
  }

  async get(p, opts) { return (await this.request('GET', p, opts)).data; }
  async post(p, body) { return (await this.request('POST', p, { body })).data; }
  async put(p, body) { return (await this.request('PUT', p, { body })).data; }
  async patch(p, body) { return (await this.request('PATCH', p, { body })).data; }
  async del(p) { return (await this.request('DELETE', p)).data; }
}

/**
 * The real API while it works; git mode from the first request that has no token or gets a 401, if a checkout
 * of the requested repo exists. primary: a GitHubApi or null. forceGit: start in git mode (--git / PTT_GIT).
 */
export class FallbackApi {
  constructor({ primary, login = null, forceGit = false, onSwitch = () => {}, find = findCheckout }) {
    this.primary = primary;
    this.login = login;
    this.find = find;
    this.onSwitch = onSwitch;
    this.checkouts = new Map(); // owner/repo → GitCheckoutApi (or null: no checkout found)
    this.mode = forceGit || !primary ? 'git' : 'api';
    this.reason = forceGit ? 'PTT_GIT / --git' : primary ? null : 'no GitHub token';
    this.rateLimit = null;
  }

  /** The checkout serving this request's repo, or null. */
  gitFor(p) {
    const m = REPO_RE.exec(p);
    if (!m) return null;
    const slug = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`.toLowerCase();
    if (!this.checkouts.has(slug)) {
      const dir = this.find(slug);
      const git = dir ? new GitCheckoutApi({ dir, slug, login: this.login }) : null;
      this.checkouts.set(slug, git);
      if (git) this.onSwitch({ dir, slug, reason: this.reason });
    }
    return this.checkouts.get(slug);
  }

  async request(method, p, opts = {}) {
    if (this.mode === 'api') {
      try {
        const res = await this.primary.request(method, p, opts);
        this.rateLimit = this.primary.rateLimit;
        return res;
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 401) throw e;
        this.mode = 'git';
        this.reason = `GitHub answered 401 (${e.message.replace(/^GitHub API 401: /, '')})`;
      }
    }
    if (p === '/user') {
      if (this.login) return { status: 200, data: { login: this.login } };
      throw new Error(`${this.reason}, and git mode needs your GitHub login: set PTT_LOGIN.`);
    }
    const git = this.gitFor(p);
    if (git) return git.request(method, p, opts);
    if (this.checkouts.size && [...this.checkouts.values()].some(Boolean)) throw notInGitMode(method, p); // e.g. the issues repo
    const m = REPO_RE.exec(p);
    if (m) throw new Error(`${this.reason}. For git mode, run in a checkout of ${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])} (or set PTT_GIT=<path>), or sign in: ptt login.`);
    throw notInGitMode(method, p);
  }

  async get(p, opts) { return (await this.request('GET', p, opts)).data; }
  async post(p, body) { return (await this.request('POST', p, { body })).data; }
  async put(p, body) { return (await this.request('PUT', p, { body })).data; }
  async patch(p, body) { return (await this.request('PATCH', p, { body })).data; }
  async del(p) { return (await this.request('DELETE', p)).data; }
}
