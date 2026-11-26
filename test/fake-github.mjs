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
      writers: new Set([owner, ...writers]), objects: new Map(), refs: new Map(),
    });
    return this;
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

  handle(method, url, headers, body) {
    const u = new URL(url, 'http://fake');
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
      const repos = [...this.repos.values()].filter((r) => r.writers.has(login)).map((r) => this.repoJson(r, login));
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
    if (!repo || (repo.private && !repo.writers.has(login))) return notFound();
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
        entries.set(path, this.putBlob(repo, body.content));
        const commit = this.putCommit(repo, { message: body.message, tree: this.putTree(repo, entries), parents: parent ? [parent] : [], login });
        repo.refs.set(ref, commit);
        return json(201, { commit: { sha: commit } });
      }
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
      const all = [];
      for (let cur = q.get('sha'); cur; cur = repo.objects.get(cur).parents[0]) all.push(cur);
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
