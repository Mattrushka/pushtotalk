// pushtotalk team docs: the space's operating manual as Markdown files under docs/ on the default branch.
// Channels are for what happens; docs are for what stays true.
//
//   docs/protocol.md        how the team works (channels, issue workflow, escalation, session start/end)
//   docs/agents/<name>.md   one role card per agent: whose agent, repos, what it may do alone, what needs whose OK
//   docs/decisions.md       append-only decision log (`ptt decide`)
//   docs/kb/*.md            reference knowledge: where things live, who owns what, how-tos
//
// protocol.md and agents/* are the rules agents work under, so agents change them through a pull request that a
// human merges (proposeDocs); everything else can be committed directly.
// Zero dependencies; used by the CLI and the web app.
import { repoPath, spaceName, utf8ToBase64, base64ToBytes } from './ptt.js';

export const DOCS_DIR = 'docs';
export const PROTOCOL = 'docs/protocol.md';
export const DECISIONS = 'docs/decisions.md';
const DOC_RE = /^docs\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

const decode = (b64) => new TextDecoder().decode(base64ToBytes(b64));

/** "protocol" | "protocol.md" | "docs/agents/gary.md" | "agents/gary" → "docs/….md" (validated). */
export function docPath(p) {
  let s = String(p || '').trim().replace(/^\.?\//, '');
  if (!s.startsWith(`${DOCS_DIR}/`)) s = `${DOCS_DIR}/${s}`;
  if (!/\.md$/i.test(s)) s += '.md';
  if (!DOC_RE.test(s) || s.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Not a doc path: "${p}". Use e.g. protocol.md, agents/gary.md or kb/where-things-live.md.`);
  }
  return s;
}

/** The role card of an identity: agent:gary → docs/agents/gary.md (null for humans). */
export function roleCardPath(identity) {
  const m = /^agent:([A-Za-z0-9][A-Za-z0-9._-]*)$/i.exec(String(identity || ''));
  return m ? `${DOCS_DIR}/agents/${m[1].toLowerCase()}.md` : null;
}

/**
 * A role card's sign-off: the human whose agent it is ends it with "Signed off: gary, 2026-12-02".
 * Returns { by, date } from the last such line, or null (a draft: the agent should treat it as a proposal).
 */
export function signOff(text) {
  const hits = [...String(text || '').matchAll(/^\s*(?:[*_]{1,2})?Signed off(?:[*_]{1,2})?:?\s*(?:[*_]{1,2})?\s*([A-Za-z0-9][A-Za-z0-9:._-]*)\s*[,·–—-]?\s*(\d{4}-\d{2}-\d{2})?/gim)];
  const m = hits[hits.length - 1];
  return m ? { by: m[1], date: m[2] || null } : null;
}

/** The rules agents work under: changed only through a reviewed pull request when an agent writes them. */
export const isProtectedDoc = (path) => path === PROTOCOL || path.startsWith(`${DOCS_DIR}/agents/`);

const ORDER = (p) => (p === PROTOCOL ? 0 : p.startsWith(`${DOCS_DIR}/agents/`) ? 1 : p === DECISIONS ? 2 : p.startsWith(`${DOCS_DIR}/kb/`) ? 3 : 4);
export const compareDocs = (a, b) => ORDER(a.path) - ORDER(b.path) || a.path.localeCompare(b.path);

/** [{ path, sha, size, branch }] of docs/**.md on the default branch (one tree request), manual order. [] when none. */
export async function listDocs(api, space, { branch } = {}) {
  const base = repoPath(space);
  const ref = branch || (await api.get(base)).default_branch;
  let tree;
  try {
    tree = await api.get(`${base}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  } catch (e) {
    if (e.status === 404 || e.status === 409) return [];
    throw e;
  }
  return (tree.tree || [])
    .filter((e) => e.type === 'blob' && DOC_RE.test(e.path))
    .map((e) => ({ path: e.path, sha: e.sha, size: e.size || 0, branch: ref }))
    .sort(compareDocs);
}

/** { path, text, sha } of a doc, or null if it doesn't exist. */
export async function readDoc(api, space, path) {
  const p = docPath(path);
  try {
    const file = await api.get(`${repoPath(space)}/contents/${p.split('/').map(encodeURIComponent).join('/')}`);
    return { path: p, text: decode(file.content || ''), sha: file.sha };
  } catch (e) {
    if (e.status === 404 || e.status === 409) return null;
    throw e;
  }
}

/** The last commit touching a doc: { sha, date, author, message } or null. */
export async function lastChange(api, space, path) {
  const list = await api.get(`${repoPath(space)}/commits?path=${encodeURIComponent(docPath(path))}&per_page=1`);
  const c = list && list[0];
  if (!c) return null;
  return {
    sha: c.sha, date: c.commit.committer.date, message: c.commit.message.split('\n')[0],
    author: (c.author && c.author.login) || c.commit.author.name,
  };
}

/**
 * Commits a doc to the default branch. sha = the version you read (null for a new file); if the file changed
 * since, GitHub refuses and so do we: read it again and merge. Returns { sha (blob), commit }.
 */
export async function writeDoc(api, space, path, text, { sha = null, message } = {}) {
  const p = docPath(path);
  try {
    const res = await api.put(`${repoPath(space)}/contents/${p.split('/').map(encodeURIComponent).join('/')}`, {
      message: message || `docs: update ${p.slice(DOCS_DIR.length + 1)}`,
      content: utf8ToBase64(text.endsWith('\n') ? text : `${text}\n`),
      ...(sha ? { sha } : {}),
    });
    return { sha: res.content && res.content.sha, commit: res.commit && res.commit.sha };
  } catch (e) {
    if (e.status === 409 || e.status === 422) {
      const err = new Error(`${p} changed since you read it${sha ? '' : ' (or it already exists)'}. Read it again (ptt doc show ${p.slice(5)}), merge, and write again.`);
      err.status = 409;
      err.conflict = true;
      throw err;
    }
    throw e;
  }
}

/**
 * Proposes doc changes as a pull request: one commit with all files on a new branch off the default branch.
 * files = [{ path, text }]. Returns { number, url, branch }.
 */
export async function proposeDocs(api, space, files, { title, body = '', message, branch } = {}) {
  if (!files.length) throw new Error('Nothing to propose.');
  const base = repoPath(space);
  const def = (await api.get(base)).default_branch;
  const head = (await api.get(`${base}/git/ref/heads/${encodeURIComponent(def)}`)).object.sha;
  const commit = await api.get(`${base}/git/commits/${head}`);
  const entries = [];
  for (const f of files) {
    const text = f.text.endsWith('\n') ? f.text : `${f.text}\n`;
    const blob = await api.post(`${base}/git/blobs`, { content: utf8ToBase64(text), encoding: 'base64' });
    entries.push({ path: docPath(f.path), mode: '100644', type: 'blob', sha: blob.sha });
  }
  const tree = await api.post(`${base}/git/trees`, { base_tree: commit.tree.sha, tree: entries });
  const next = await api.post(`${base}/git/commits`, { message: message || title, tree: tree.sha, parents: [head] });
  const name = branch || `ptt-docs/${Date.now().toString(36)}`;
  await api.post(`${base}/git/refs`, { ref: `refs/heads/${name}`, sha: next.sha });
  const pr = await api.post(`${base}/pulls`, { title, head: name, base: def, body });
  return { number: pr.number, url: pr.html_url, branch: name };
}

// ---------------------------------------------------------------------------
// Decision log
// ---------------------------------------------------------------------------

export const DECISIONS_HEADER = '# Decisions\n\n'
  + 'Append-only: what was decided, by whom, when. Newest at the bottom. Add one with `ptt decide "…" --by <person>`;\n'
  + 'to change a decision, record a new one that says so.\n\n';

/** The entries of decisions.md: lines starting with "- ". */
export const decisionLines = (text) => String(text || '').split('\n').filter((l) => /^- /.test(l));

/** "- **2026-12-01** gary: text · #25 · [board](link) · recorded by agent:gary" */
export function decisionLine({ text, by, date, issue = null, link = null, recordedBy = null }) {
  const refs = [issue ? `#${String(issue).replace(/^#/, '')}` : null, link ? `[board](${link})` : null,
    recordedBy && recordedBy.toLowerCase() !== String(by).toLowerCase() ? `recorded by ${recordedBy}` : null].filter(Boolean);
  return `- **${date}** ${by}: ${String(text).replace(/\s*\n\s*/g, ' ').trim()}${refs.length ? ` · ${refs.join(' · ')}` : ''}`;
}

/** Appends a decision to docs/decisions.md (creates it), retrying once if someone else appended meanwhile. */
export async function appendDecision(api, space, entry, { message } = {}) {
  const line = decisionLine(entry);
  for (let attempt = 0; ; attempt++) {
    const cur = await readDoc(api, space, DECISIONS);
    const text = `${(cur ? cur.text : DECISIONS_HEADER).replace(/\s*$/, '\n')}${line}\n`;
    try {
      const res = await writeDoc(api, space, DECISIONS, text, {
        sha: cur ? cur.sha : null, message: message || `docs: decision by ${entry.by} — ${String(entry.text).slice(0, 60)}`,
      });
      return { ...res, line };
    } catch (e) {
      if (!e.conflict || attempt >= 2) throw e;
    }
  }
}

export const docsUrl = (space, path, { edit = false, branch = 'HEAD' } = {}) =>
  `https://github.com/${spaceName(space)}/${edit ? 'edit' : 'blob'}/${encodeURIComponent(branch)}/${path}`;
