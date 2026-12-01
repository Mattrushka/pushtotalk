// In-memory fake of the subset of the GitHub REST API that pushtotalk uses.
// Usable as a fetch() replacement (tests) or behind an HTTP server (web UI testing).
import crypto from 'crypto';

const json = (status, data, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: data === undefined ? '' : JSON.stringify(data) });
const notFound = (msg = 'Not Found') => json(404, { message: msg });

export class FakeGitHub {
  constructor() {
    this.tokens = new Map(); // token -> { login, readOnly, canCreate }
    this.repos = new Map();  // "owner/repo" -> repo
    this.clock = Date.parse('2026-11-17T09:00:00Z');
    this.calls = [];         // { method, path, status }
  }

  addUser(login, token, { readOnly = false, canCreate = true } = {}) {
    this.tokens.set(token, { login, readOnly, canCreate });
    return this;
  }
  userExists(login) { return [...this.tokens.values()].some((t) => t.login.toLowerCase() === login.toLowerCase()); }

  addRepo(fullName, { private: priv = true, writers = [], topics = [] } = {}) {
    const [owner, name] = fullName.split('/');
    this.repos.set(fullName.toLowerCase(), {
      owner, name, private: priv, default_branch: 'main', topics: [...topics],
      writers: new Set([owner, ...writers]), objects: new Map(), refs: new Map(), issues: new Map(), labels: new Map(), pulls: [],
    });
    return this;
  }

  /** Issues (and PRs: { pr: true, merged }) for the issues/labels/comments endpoints. */
  addIssue(fullName, number, { title = `Issue ${number}`, state = 'open', assignees = [], labels = [], pr = false, merged = false, closedAt = null } = {}) {
    const repo = this.repos.get(fullName.toLowerCase());
    repo.issues.set(number, { number, title, state, assignees, labels: [...labels], pr, merged, closedAt, comments: [] });
    for (const l of labels) if (!repo.labels.has(l.toLowerCase())) repo.labels.set(l.toLowerCase(), { name: l, color: 'cccccc' });
    return this;
  }
  issueJson(repo, i) {
    return {
      number: i.number, title: i.title, state: i.state, closed_at: i.closedAt,
      html_url: `https://github.com/${repo.owner}/${repo.name}/${i.pr ? 'pull' : 'issues'}/${i.number}`,
      assignees: i.assignees.map((login) => ({ login })), labels: i.labels.map((name) => ({ name })),
      ...(i.pr ? { pull_request: { merged_at: i.merged ? new Date(this.clock).toISOString() : null } } : {}),
    };
  }

  sha(content) { return crypto.createHash('sha1').update(content + Math.random()).digest('hex'); }
  tick() { this.clock += 1000; return new Date(this.clock).toISOString(); }

  // ---- object helpers -----------------------------------------------------
  putBlob(repo, base64) { const sha = this.sha(base64); repo.objects.set(sha, { type: 'blob', content: base64 }); return sha; }
  putTree(repo, entries) { const sha = this.sha(JSON.stringify([...entries])); repo.objects.set(sha, { type: 'tree', entries }); return sha; }
  putCommit(repo, { message, tree, parents, login }) {
    const sha = this.sha(message + tree);
    repo.objects.set(sha, { type: 'commit', message, tree, parents, login, date: this.tick() });
    return sha;
  }
  isAncestor(repo, ancestor, sha) {
    for (let cur = sha; cur; cur = (repo.objects.get(cur).parents || [])[0]) if (cur === ancestor) return true;
    return false;
  }

  // ---- fetch-compatible entry point ----------------------------------------
  fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const res = this.handle(method, url, headers, body);
    const h = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      statusText: String(res.status),
      headers: { get: (n) => (n.toLowerCase() in h ? h[n.toLowerCase()] : null) },
      text: async () => res.body,
      json: async () => JSON.parse(res.body),
    };
  };

  // ---- GitHub App OAuth (github.com/login/*) ------------------------------
  // Codes come from authorize(); device codes are approved with approveDevice(). Refresh tokens rotate.
  addOAuthApp({ clientId, clientSecret, deviceFlow = true }) {
    this.oauthApp = { clientId, clientSecret, deviceFlow };
    this.codes = new Map();    // code -> { login, challenge, redirectUri }
    this.refreshes = new Map(); // refresh token -> { login, access, viaDevice }
    this.devices = new Map();   // device code -> { userCode, login|null, polls }
    return this;
  }
  /** What GitHub does when the user approves: returns the code it would append to the redirect. */
  authorize(login, { codeChallenge, redirectUri } = {}) {
    const code = 'code-' + this.sha(login).slice(0, 12);
    this.codes.set(code, { login, challenge: codeChallenge, redirectUri });
    return code;
  }
  approveDevice(userCode, login) {
    for (const d of this.devices.values()) if (d.userCode === userCode) d.login = login;
  }
  expireToken(token) { this.tokens.delete(token); }
  /** GitHub App installed on "selected repositories": app tokens only reach these. */
  installApp(...fullNames) {
    this.installed = this.installed || new Set();
    for (const n of fullNames) this.installed.add(n.toLowerCase());
    return this;
  }
  appCanSee(tok, repo) { return !tok.app || !this.installed || this.installed.has(`${repo.owner}/${repo.name}`.toLowerCase()); }
  issueUserToken(login, viaDevice) {
    const access = 'ghu_' + this.sha(login).slice(0, 20);
    const refresh = 'ghr_' + this.sha(login).slice(0, 20);
    this.tokens.set(access, { login, readOnly: false, canCreate: true, app: true });
    this.refreshes.set(refresh, { login, access, viaDevice });
    return { access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600, token_type: 'bearer', scope: '' };
  }
  oauthRoute(method, p, params) {
    const app = this.oauthApp;
    const err = (error) => json(200, { error, error_description: error });
    if (!app || method !== 'POST') return notFound();
    if (params.client_id !== app.clientId) return err('incorrect_client_credentials');
    if (p === '/login/device/code') {
      if (!app.deviceFlow) return err('device_flow_disabled');
      const deviceCode = this.sha('device');
      const userCode = `${deviceCode.slice(0, 4)}-${deviceCode.slice(4, 8)}`.toUpperCase();
      this.devices.set(deviceCode, { userCode, login: null, polls: 0 });
      return json(200, { device_code: deviceCode, user_code: userCode, verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
    }
    if (p !== '/login/oauth/access_token') return notFound();
    const grant = params.grant_type;
    if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
      const d = this.devices.get(params.device_code);
      if (!d) return err('expired_token');
      d.polls++;
      if (!d.login) return err('authorization_pending');
      this.devices.delete(params.device_code);
      return json(200, this.issueUserToken(d.login, true));
    }
    if (grant === 'refresh_token') {
      const r = this.refreshes.get(params.refresh_token);
      if (!r) return err('bad_refresh_token');
      if (!r.viaDevice && params.client_secret !== app.clientSecret) return err('incorrect_client_credentials');
      this.refreshes.delete(params.refresh_token); // rotation: old pair is dead
      this.tokens.delete(r.access);
      return json(200, this.issueUserToken(r.login, r.viaDevice));
    }
    // authorization_code
    if (params.client_secret !== app.clientSecret) return err('incorrect_client_credentials');
    const c = this.codes.get(params.code);
    if (!c) return err('bad_verification_code');
    this.codes.delete(params.code);
    if (c.redirectUri && params.redirect_uri && c.redirectUri !== params.redirect_uri) return err('redirect_uri_mismatch');
    if (c.challenge) {
      const ok = params.code_verifier && crypto.createHash('sha256').update(params.code_verifier).digest('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === c.challenge;
      if (!ok) return err('bad_verification_code');
    }
    return json(200, this.issueUserToken(c.login, false));
  }

  handle(method, url, headers, body) {
    const u = new URL(url, 'http://fake');
    if (u.pathname.startsWith('/login/')) {
      const ct = headers['Content-Type'] || headers['content-type'] || '';
      const params = ct.includes('json') ? JSON.parse(body || '{}') : Object.fromEntries(new URLSearchParams(body || ''));
      const res = this.oauthRoute(method, u.pathname, params);
      this.calls.push({ method, path: u.pathname, status: res.status });
      return res;
    }
    const res = this.route(method, u, headers, body ? JSON.parse(body) : undefined);
    this.calls.push({ method, path: u.pathname + u.search, status: res.status });
    return res;
  }

  route(method, u, headers, body) {
    const auth = headers.Authorization || headers.authorization || '';
    const tok = this.tokens.get(auth.replace(/^Bearer /, ''));
    if (!tok) return json(401, { message: 'Bad credentials' });
    const login = tok.login;
    const denied = () => json(403, { message: 'Resource not accessible by personal access token' });
    const p = decodeURIComponent(u.pathname);
    const q = u.searchParams;

    if (method === 'GET' && p === '/user') return json(200, { login, name: login, avatar_url: `https://avatars.example/${login}` });
    if (method === 'GET' && p === '/user/repos') {
      const repos = [...this.repos.values()].filter((r) => r.writers.has(login) && this.appCanSee(tok, r)).map((r) => this.repoJson(r, login));
      return json(200, repos);
    }
    if (method === 'POST' && (p === '/user/repos' || /^\/orgs\/[^/]+\/repos$/.test(p))) {
      if (!tok.canCreate || tok.readOnly) return denied();
      const owner = p === '/user/repos' ? login : p.split('/')[2];
      if (this.repos.has(`${owner}/${body.name}`.toLowerCase())) return json(422, { message: 'Repository creation failed: name already exists on this account' });
      this.addRepo(`${owner}/${body.name}`, { private: body.private !== false, writers: [login] });
      return json(201, this.repoJson(this.repos.get(`${owner}/${body.name}`.toLowerCase()), login));
    }

    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
    if (!m) return notFound();
    const repo = this.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
    if (!repo || (repo.private && !repo.writers.has(login)) || !this.appCanSee(tok, repo)) return notFound();
    const rest = m[3] || '';
    if (method !== 'GET' && (!repo.writers.has(login) || tok.readOnly)) return denied();
    const empty = repo.refs.size === 0;

    if (method === 'GET' && rest === '') return json(200, this.repoJson(repo, login));
    let cm;
    if (method === 'PUT' && (cm = /^\/collaborators\/([^/]+)$/.exec(rest))) {
      if (repo.owner !== login) return denied();
      if (!this.userExists(cm[1])) return notFound();
      if (repo.writers.has(cm[1])) return { status: 204, headers: {}, body: '' };
      repo.writers.add(cm[1]); // real GitHub: pending invitation until accepted
      return json(201, { invitee: { login: cm[1] } });
    }
    if (method === 'PUT' && rest === '/topics' && repo.owner !== login) return denied();
    if (method === 'GET' && rest === '/topics') return json(200, { names: repo.topics });
    if (method === 'PUT' && rest === '/topics') { repo.topics = body.names; return json(200, { names: repo.topics }); }

    let mm;
    if (method === 'GET' && rest === '/issues') {
      const perPage = Number(q.get('per_page') || 30);
      const page = Number(q.get('page') || 1);
      const all = [...repo.issues.values()].filter((i) => q.get('state') === 'all' || i.state === (q.get('state') || 'open'))
        .sort((a, b) => b.number - a.number);
      return json(200, all.slice((page - 1) * perPage, page * perPage).map((i) => this.issueJson(repo, i)));
    }
    if ((mm = /^\/issues\/(\d+)(\/.*)?$/.exec(rest))) {
      const issue = repo.issues.get(Number(mm[1]));
      if (!issue) return notFound();
      const sub = mm[2] || '';
      let lm;
      if (method === 'GET' && sub === '') return json(200, this.issueJson(repo, issue));
      if (method === 'GET' && sub === '/comments') return json(200, issue.comments);
      if (method === 'POST' && sub === '/comments') {
        const c = { id: issue.comments.length + 1, body: body.body, user: { login }, created_at: this.tick(),
          html_url: `https://github.com/${repo.owner}/${repo.name}/issues/${issue.number}#issuecomment-${issue.comments.length + 1}` };
        issue.comments.push(c);
        return json(201, c);
      }
      if (method === 'POST' && sub === '/labels') {
        for (const l of body.labels) {
          if (!repo.labels.has(l.toLowerCase())) repo.labels.set(l.toLowerCase(), { name: l, color: 'ededed' }); // GitHub auto-creates
          if (!issue.labels.includes(l)) issue.labels.push(l);
        }
        return json(200, issue.labels.map((name) => ({ name })));
      }
      if (method === 'DELETE' && (lm = /^\/labels\/(.+)$/.exec(sub))) {
        const idx = issue.labels.findIndex((l) => l.toLowerCase() === lm[1].toLowerCase());
        if (idx < 0) return notFound('Label does not exist');
        issue.labels.splice(idx, 1);
        return json(200, issue.labels.map((name) => ({ name })));
      }
      return notFound(`fake: no issue route for ${method} ${sub}`);
    }
    if (method === 'GET' && rest === '/labels') return json(200, [...repo.labels.values()]);
    if (method === 'POST' && rest === '/labels') {
      if (repo.labels.has(body.name.toLowerCase())) return json(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
      repo.labels.set(body.name.toLowerCase(), { name: body.name, color: body.color, description: body.description });
      return json(201, repo.labels.get(body.name.toLowerCase()));
    }
    if ((mm = /^\/contents\/(.+)$/.exec(rest))) {
      const path = mm[1];
      if (method === 'GET') {
        if (empty) return notFound('This repository is empty.');
        const head = repo.objects.get(repo.refs.get(`refs/heads/${repo.default_branch}`));
        const blob = repo.objects.get(head.tree).entries.get(path);
        return blob ? json(200, { path, sha: blob, content: repo.objects.get(blob).content }) : notFound();
      }
      if (method === 'PUT') {
        const ref = `refs/heads/${repo.default_branch}`;
        const parent = repo.refs.get(ref);
        const entries = new Map(parent ? repo.objects.get(repo.objects.get(parent).tree).entries : []);
        // like GitHub: updating an existing file needs its current sha
        if (entries.has(path) && body.sha !== entries.get(path)) return json(409, { message: `${path} does not match ${body.sha || 'undefined'}` });
        entries.set(path, this.putBlob(repo, body.content));
        const commit = this.putCommit(repo, { message: body.message, tree: this.putTree(repo, entries), parents: parent ? [parent] : [], login });
        repo.refs.set(ref, commit);
        return json(201, { content: { path, sha: entries.get(path) }, commit: { sha: commit } });
      }
    }

    if (method === 'POST' && rest === '/pulls') {
      if (!repo.refs.has(`refs/heads/${body.head}`)) return json(422, { message: 'Validation Failed: head' });
      const number = Math.max(0, ...repo.issues.keys(), ...repo.pulls.map((x) => x.number)) + 1;
      const pr = { number, title: body.title, head: body.head, base: body.base, body: body.body, html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${number}` };
      repo.pulls.push(pr);
      return json(201, pr);
    }
    if (method === 'GET' && (mm = /^\/git\/trees\/(.+)$/.exec(rest))) {
      if (empty) return json(409, { message: 'Git Repository is empty.' });
      const ref = mm[1] === 'HEAD' ? repo.default_branch : mm[1];
      const commitSha = repo.refs.get(`refs/heads/${ref}`) || (repo.objects.has(ref) ? ref : null);
      if (!commitSha) return notFound();
      const tree = repo.objects.get(repo.objects.get(commitSha).tree);
      return json(200, {
        sha: repo.objects.get(commitSha).tree, truncated: false,
        tree: [...tree.entries].map(([path, sha]) => ({ path, type: 'blob', mode: '100644', sha, size: Buffer.from(repo.objects.get(sha).content, 'base64').length })),
      });
    }
    if (empty && rest.startsWith('/git/') && method === 'GET' && !rest.startsWith('/git/blobs')) {
      return json(409, { message: 'Git Repository is empty.' });
    }

    if (method === 'GET' && (mm = /^\/git\/ref\/(.+)$/.exec(rest))) {
      const sha = repo.refs.get(`refs/${mm[1]}`);
      return sha ? json(200, { ref: `refs/${mm[1]}`, object: { sha, type: 'commit' } }) : notFound();
    }
    if (method === 'GET' && (mm = /^\/git\/matching-refs\/(.*)$/.exec(rest))) {
      const prefix = `refs/${mm[1]}`;
      const list = [...repo.refs.entries()].filter(([r]) => r.startsWith(prefix)).sort()
        .map(([ref, sha]) => ({ ref, object: { sha, type: 'commit' } }));
      const etag = `W/"${crypto.createHash('sha1').update(JSON.stringify(list)).digest('hex')}"`;
      const inm = headers['If-None-Match'] || headers['if-none-match'];
      if (inm === etag) return { status: 304, headers: { etag }, body: '' };
      return json(200, list, { etag });
    }
    if (method === 'POST' && rest === '/git/refs') {
      if (repo.refs.has(body.ref)) return json(422, { message: 'Reference already exists' });
      repo.refs.set(body.ref, body.sha);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (method === 'PATCH' && (mm = /^\/git\/refs\/(.+)$/.exec(rest))) {
      const ref = `refs/${mm[1]}`;
      const cur = repo.refs.get(ref);
      if (!cur) return json(422, { message: 'Reference does not exist' });
      if (!body.force && !this.isAncestor(repo, cur, body.sha)) return json(422, { message: 'Update is not a fast forward' });
      repo.refs.set(ref, body.sha);
      return json(200, { ref, object: { sha: body.sha } });
    }
    if (method === 'GET' && (mm = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest))) {
      const c = repo.objects.get(mm[1]);
      if (!c || c.type !== 'commit') return notFound();
      return json(200, { sha: mm[1], message: c.message, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) });
    }
    if (method === 'POST' && rest === '/git/blobs') return json(201, { sha: this.putBlob(repo, body.content) });
    if (method === 'GET' && (mm = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest))) {
      const b = repo.objects.get(mm[1]);
      return b && b.type === 'blob' ? json(200, { sha: mm[1], content: b.content, encoding: 'base64' }) : notFound();
    }
    if (method === 'POST' && rest === '/git/trees') {
      const entries = new Map(body.base_tree ? repo.objects.get(body.base_tree).entries : []);
      for (const e of body.tree) entries.set(e.path, e.sha);
      return json(201, { sha: this.putTree(repo, entries) });
    }
    if (method === 'POST' && rest === '/git/commits') {
      return json(201, { sha: this.putCommit(repo, { message: body.message, tree: body.tree, parents: body.parents, login }) });
    }
    if (method === 'GET' && rest === '/commits') {
      const perPage = Number(q.get('per_page') || 30);
      const page = Number(q.get('page') || 1);
      let all = [];
      const start = q.get('sha') ? (repo.refs.get(`refs/heads/${q.get('sha')}`) || q.get('sha')) : repo.refs.get(`refs/heads/${repo.default_branch}`);
      for (let cur = start; cur; cur = repo.objects.get(cur).parents[0]) all.push(cur);
      if (q.get('path')) {
        const blobAt = (sha) => (sha ? repo.objects.get(repo.objects.get(sha).tree).entries.get(q.get('path')) : undefined);
        all = all.filter((sha) => blobAt(sha) !== blobAt(repo.objects.get(sha).parents[0]));
      }
      return json(200, all.slice((page - 1) * perPage, page * perPage).map((sha) => {
        const c = repo.objects.get(sha);
        return {
          sha,
          commit: { message: c.message, author: { name: c.login, date: c.date }, committer: { name: c.login, date: c.date }, verification: { verified: false } },
          author: { login: c.login, avatar_url: `https://avatars.example/${c.login}` },
        };
      }));
    }
    return notFound(`fake: no route for ${method} ${rest}`);
  }

  repoJson(repo, login) {
    return {
      name: repo.name, full_name: `${repo.owner}/${repo.name}`, owner: { login: repo.owner },
      private: repo.private, default_branch: repo.default_branch, topics: repo.topics,
      permissions: { push: repo.writers.has(login), admin: repo.owner === login },
      pushed_at: new Date(this.clock).toISOString(),
    };
  }
}
