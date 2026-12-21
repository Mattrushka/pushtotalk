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

const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const endStop = (s) => (/[.!?:)]$/.test(s) ? s : `${s}.`);
const issueRef = (issue) => (String(issue).includes('#') ? String(issue) : `#${String(issue).replace(/^#/, '')}`);

/**
 * "- **2026-12-01** ben: [release] text. Why: reason. · #25 · source: … · via agent:x · [board](link) · recorded by
 * agent:ben · confirmed by ann 2026-12-20". `by` is optional (facts); `why` only renders when given: a string adds
 * "Why: …", null adds "(No reason given.)" — reasons are never made up, so a decision without one says so.
 */
export function decisionLine({
  text, by = null, date, issue = null, link = null, recordedBy = null,
  tags = [], why, source = null, via = null, confirmedBy = null, confirmedAt = null, waitingFor = null,
}) {
  let body = oneLine(text);
  if (why !== undefined) body = `${endStop(body)} ${why ? `Why: ${endStop(oneLine(why))}` : '(No reason given.)'}`;
  const refs = [
    issue ? issueRef(issue) : null,
    source ? `source: ${oneLine(source)}` : null,
    via ? `via ${via}` : null,
    link ? `[board](${link})` : null,
    recordedBy && (!by || recordedBy.toLowerCase() !== String(by).toLowerCase()) ? `recorded by ${recordedBy}` : null,
    confirmedBy ? `confirmed by ${confirmedBy}${confirmedAt ? ` ${confirmedAt}` : ''}` : null,
    waitingFor ? `waiting for ${waitingFor}` : null,
  ].filter(Boolean);
  const tagText = (tags || []).length ? `${tags.map((t) => `[${t}]`).join(' ')} ` : '';
  return `- **${date}** ${by ? `${by}: ` : ''}${tagText}${body}${refs.length ? ` · ${refs.join(' · ')}` : ''}`;
}

// ---------------------------------------------------------------------------
// Batch entries: decisions and facts distilled from sessions, issues and the board (`ptt record`)
// ---------------------------------------------------------------------------

export const FACTS = 'docs/kb/facts.md';
export const FACTS_HEADER = '# Facts\n\n'
  + 'Worth knowing across repos and people: who said it, when, where it came from, who confirmed it. Newest at the bottom.\n'
  + 'Add with `ptt record`; to correct a fact, record a new one that says so.\n\n';
export const MAX_ENTRIES = 100;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

/**
 * Validates a batch: a JSON array (or { entries: [...] }) of
 *   { kind: "decision"|"fact", text, by, date: "YYYY-MM-DD", why, tags: ["release"], issue: 10, source, via: "agent:x",
 *     confirmedBy, confirmedAt }
 * A decision needs `by` (who decided). A missing `why` stays missing ("(No reason given.)"), never invented.
 * Returns normalised entries; throws with the entry's number on the first problem.
 */
export function normalizeEntries(input, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const list = Array.isArray(input) ? input : input && Array.isArray(input.entries) ? input.entries : null;
  if (!list) throw new Error('Expected a JSON array of entries, or { "entries": [ … ] }.');
  if (!list.length) throw new Error('No entries.');
  if (list.length > MAX_ENTRIES) throw new Error(`${list.length} entries; at most ${MAX_ENTRIES} at once.`);
  return list.map((e, i) => {
    const fail = (msg) => { throw new Error(`Entry ${i + 1}: ${msg}`); };
    if (!e || typeof e !== 'object' || Array.isArray(e)) fail('not an object.');
    const kind = String(e.kind || '').toLowerCase();
    if (kind !== 'decision' && kind !== 'fact') fail('"kind" must be "decision" or "fact".');
    const text = oneLine(e.text);
    if (!text) fail('"text" is empty.');
    const by = e.by ? oneLine(e.by) : null;
    if (kind === 'decision' && !by) fail('a decision needs "by": who decided (e.g. "ben").');
    const name = (v, field) => { if (v && !NAME_RE.test(v)) fail(`"${field}" should be a short name like ben or agent:ben, not "${v}".`); return v || null; };
    const date = e.date ? String(e.date).trim() : today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`"date" should be YYYY-MM-DD, not "${date}".`);
    const tags = (Array.isArray(e.tags) ? e.tags : e.tags ? [e.tags] : []).map((t) => String(t).trim().toLowerCase().replace(/^\[|\]$/g, ''));
    for (const t of tags) if (!/^[a-z0-9][a-z0-9-]*$/.test(t)) fail(`tag "${t}": lowercase letters, digits and dashes only.`);
    const issue = e.issue == null || e.issue === '' ? null : String(e.issue).trim().replace(/^#/, '');
    if (issue && !/^([\w.-]+\/[\w.-]+#)?\d+$/.test(issue)) fail(`"issue" should be a number or owner/repo#n, not "${e.issue}".`);
    const confirmedAt = e.confirmedAt ? String(e.confirmedAt).trim() : null;
    if (confirmedAt && !/^\d{4}-\d{2}-\d{2}$/.test(confirmedAt)) fail('"confirmedAt" should be YYYY-MM-DD.');
    return {
      kind, text, by: name(by, 'by'), date, tags: [...new Set(tags)], issue,
      why: e.why == null || oneLine(e.why) === '' ? null : oneLine(e.why),
      source: e.source ? oneLine(e.source) : null,
      via: name(e.via ? oneLine(e.via) : null, 'via'),
      confirmedBy: name(e.confirmedBy ? oneLine(e.confirmedBy) : null, 'confirmedBy'),
      confirmedAt,
    };
  });
}

/** The line an entry becomes (decisions render their reason, or that none was given). */
export const entryLine = (e, { recordedBy = null } = {}) => decisionLine({ ...e, why: e.kind === 'decision' ? e.why : undefined, recordedBy });

/**
 * Appends entries to docs/decisions.md and docs/kb/facts.md (created with a header when missing) in ONE commit on the
 * default branch: read both at the head, append, commit, fast-forward the branch. If someone else committed in
 * between, it reads again and retries. Existing text is kept as it is. Returns { commit, decisions, facts, paths }.
 */
export async function recordEntries(api, space, entries, { recordedBy = null, message } = {}) {
  const lines = { decision: [], fact: [] };
  for (const e of entries) lines[e.kind].push(entryLine(e, { recordedBy }));
  const targets = [
    { path: DECISIONS, header: DECISIONS_HEADER, add: lines.decision },
    { path: FACTS, header: FACTS_HEADER, add: lines.fact },
  ].filter((t) => t.add.length);
  if (!targets.length) throw new Error('Nothing to record.');
  const counts = [lines.decision.length && `${lines.decision.length} decision${lines.decision.length === 1 ? '' : 's'}`,
    lines.fact.length && `${lines.fact.length} fact${lines.fact.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
  const res = await commitAtHead(api, space, targets.map((t) => t.path), (cur) => targets.map((t) => ({
    path: t.path, text: `${cur[t.path] === null ? t.header : cur[t.path].replace(/\s*$/, '\n')}${t.add.join('\n')}\n`,
  })), { message: message || `docs: record ${counts}` });
  return { commit: res.commit, decisions: lines.decision, facts: lines.fact, paths: targets.map((t) => t.path), counts };
}

/**
 * One commit on the default branch, built from the files as they are at the head: build(cur) gets
 * { path: text|null } and returns [{ path, text }]. If someone committed in between (the fast-forward is refused),
 * it reads again and builds again, up to three times. Returns { commit, files }.
 */
export async function commitAtHead(api, space, paths, build, { message }) {
  const base = repoPath(space);
  const branch = (await api.get(base)).default_branch;
  for (let attempt = 0; ; attempt++) {
    const head = (await api.get(`${base}/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha;
    const commit = await api.get(`${base}/git/commits/${head}`);
    const tree = await api.get(`${base}/git/trees/${head}?recursive=1`);
    const blobOf = new Map((tree.tree || []).filter((t) => t.type === 'blob').map((t) => [t.path, t.sha]));
    const cur = {};
    for (const p of paths) cur[p] = blobOf.has(p) ? decode((await api.get(`${base}/git/blobs/${blobOf.get(p)}`)).content || '') : null;
    const files = build(cur);
    if (!files.length) throw new Error('Nothing to change.');
    const out = [];
    for (const f of files) {
      const blob = await api.post(`${base}/git/blobs`, { content: utf8ToBase64(f.text), encoding: 'base64' });
      out.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await api.post(`${base}/git/trees`, { base_tree: commit.tree.sha, tree: out });
    const next = await api.post(`${base}/git/commits`, { message, tree: newTree.sha, parents: [head] });
    try {
      await api.patch(`${base}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: next.sha, force: false });
    } catch (e) {
      if ((e.status === 422 || e.status === 409) && attempt < 2) continue; // someone committed meanwhile: read again
      throw e;
    }
    return { commit: next.sha, files };
  }
}

// ---------------------------------------------------------------------------
// Two-step confirmation: an entry someone else said or decided waits for that person ("· waiting for ben")
// ---------------------------------------------------------------------------

/** Entry ids: D12 = the 12th entry ("- " line) of decisions.md, F3 = the 3rd of kb/facts.md. Both files are append-only. */
export const ENTRY_FILES = { D: DECISIONS, F: FACTS };
const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const waitRe = (name) => new RegExp(` · waiting for ${reEsc(name)}(?= · |$)`, 'i');

/** Who has to confirm an entry: its `by`, if that's a person of the space and not the one who confirmed it. */
export function waitingForOf(entry, people) {
  const by = entry.by ? String(entry.by).toLowerCase() : null;
  if (!by || !(people || []).map((p) => String(p).toLowerCase()).includes(by)) return null;
  return entry.confirmedBy && String(entry.confirmedBy).toLowerCase() === by ? null : entry.by;
}

/** The entries waiting for `name`: [{ id: "D12", kind, n, line }], decisions first. texts = { D: text|null, F: text|null }. */
export function waitingEntries(texts, name) {
  const out = [];
  for (const [letter, kind] of [['D', 'decision'], ['F', 'fact']]) {
    decisionLines(texts[letter]).forEach((line, i) => {
      if (waitRe(name).test(line)) out.push({ id: `${letter}${i + 1}`, kind, n: i + 1, line });
    });
  }
  return out;
}

/** "d12" / "F3" → { letter, path, n } (validated). */
export function parseEntryId(id) {
  const m = /^([DF])(\d+)$/i.exec(String(id || '').trim());
  if (!m) throw new Error(`"${id}" isn't an entry id. Use D<n> for decisions.md, F<n> for kb/facts.md (as \`ptt brief\` lists them).`);
  const letter = m[1].toUpperCase();
  return { letter, path: ENTRY_FILES[letter], n: Number(m[2]) };
}

/** Replaces " · waiting for <name>" on the n-th entry line with " · <status>". Throws if that entry isn't waiting for name. */
export function setEntryStatus(text, n, name, status, id = `#${n}`, { own = false } = {}) {
  let seen = 0;
  let done = false;
  const lines = String(text || '').split('\n').map((l) => {
    if (!/^- /.test(l) || ++seen !== n) return l;
    done = true;
    if (waitRe(name).test(l)) return l.replace(waitRe(name), ` · ${status}`);
    if (own && entryBy(l) === String(name).toLowerCase()) return `${l} · ${status}`; // their own entry
    throw new Error(`${id} isn't waiting for ${name}${own ? ` and isn't ${name}'s own entry` : ''}.`);
  });
  if (!done) throw new Error(`There is no entry ${id}.`);
  return lines.join('\n');
}

/** Who an entry line says decided or said it ("- **2026-12-01** ben: …" → "ben"), lower case, or null. */
const entryBy = (line) => { const m = /^- \*\*[\d-]+\*\* ([^:\s]+): /.exec(line); return m ? m[1].toLowerCase() : null; };

/** `name` confirms entries waiting for them: one commit. ids = ["D12", "F3"] or "all". Returns { commit, lines }. */
export async function confirmEntries(api, space, ids, { name, date, message }) {
  const paths = [DECISIONS, FACTS];
  let confirmed = [];
  const res = await commitAtHead(api, space, paths, (cur) => {
    const waiting = waitingEntries({ D: cur[DECISIONS], F: cur[FACTS] }, name);
    const pick = ids === 'all' ? waiting : ids.map((id) => {
      const { letter, n } = parseEntryId(id);
      const hit = waiting.find((w) => w.id === `${letter}${n}`);
      if (!hit) throw new Error(`${letter}${n} isn't waiting for ${name}.`);
      return hit;
    });
    if (!pick.length) throw new Error(`Nothing is waiting for ${name}.`);
    const next = { D: cur[DECISIONS], F: cur[FACTS] };
    for (const w of pick) next[w.id[0]] = setEntryStatus(next[w.id[0]], w.n, name, `confirmed by ${name} ${date}`, w.id);
    confirmed = pick;
    return ['D', 'F'].filter((l) => pick.some((w) => w.id[0] === l)).map((l) => ({ path: ENTRY_FILES[l], text: next[l] }));
  }, { message: message || `docs: ${name} confirms entries` });
  return { commit: res.commit, lines: confirmed };
}

/**
 * `name` corrects an entry waiting for them, or one of their own: the correction becomes a new entry (same kind and tags, by name, confirmed
 * by name, "source: corrects D12"), and the old line says "corrected by <name> <date>, see D25". One commit.
 */
export async function correctEntry(api, space, id, { text, why = null, name, date, recordedBy = null, message }) {
  const { letter, path, n } = parseEntryId(id);
  let result = null;
  const res = await commitAtHead(api, space, [path], (cur) => {
    // an entry waiting for them, or one of their own (whoever said it may correct it)
    const all = decisionLines(cur[path]);
    const waiting = waitingEntries({ D: letter === 'D' ? cur[path] : null, F: letter === 'F' ? cur[path] : null }, name).find((w) => w.n === n);
    const mine = all[n - 1] && entryBy(all[n - 1]) === String(name).toLowerCase() && !/ · corrected by /.test(all[n - 1]);
    const old = waiting || (mine ? { kind: letter === 'D' ? 'decision' : 'fact', n, line: all[n - 1] } : null);
    if (!old) throw new Error(`${letter}${n} isn't waiting for ${name} and isn't ${name}'s own entry.`);
    const run = /^- \*\*[\d-]+\*\* (?:[^:\s]+: )?((?:\[[a-z0-9-]+\] )*)/.exec(old.line);
    const tags = [...((run && run[1]) || '').matchAll(/\[([a-z0-9-]+)\]/g)].map((m) => m[1]);
    const [entry] = normalizeEntries([{ kind: old.kind, text, why, by: name, date, tags, source: `corrects ${letter}${n}`, confirmedBy: name, confirmedAt: date }], { today: date });
    const newId = `${letter}${decisionLines(cur[path]).length + 1}`;
    const marked = setEntryStatus(cur[path], n, name, `corrected by ${name} ${date}, see ${newId}`, `${letter}${n}`, { own: true });
    const line = entryLine(entry, { recordedBy });
    result = { id: newId, line, old: old.line };
    return [{ path, text: `${marked.replace(/\s*$/, '\n')}${line}\n` }];
  }, { message: message || `docs: ${name} corrects ${letter}${n}` });
  return { commit: res.commit, ...result };
}

/** Appends a decision to docs/decisions.md (creates it), retrying once if someone else appended meanwhile. */
export async function appendDecision(api, space, entry, { message } = {}) {
  const line = decisionLine(entry);
  for (let attempt = 0; ; attempt++) {
    const cur = await readDoc(api, space, DECISIONS);
    const text = `${cur ? cur.text.replace(/\s*$/, '\n') : DECISIONS_HEADER}${line}\n`;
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
