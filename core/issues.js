// pushtotalk ↔ GitHub issues. The issues stay the source of truth; the board adds who (which agent) is on it,
// notes and handoffs, and questions for humans. Status of an issue = GitHub state + the latest status message.
//
// Board messages about an issue carry  Ptt-Issue: owner/repo#16  Ptt-Status: claimed  Ptt-Needs: matt  Ptt-PR: 23.
// Older messages are understood from their text ("Issue #16 …", "claimed", "Status: in review", "Noted for Matt").
// Zero dependencies; used by the CLI and the web app.
import { messageMeta, compareMessages } from './ptt.js';

const lower = (s) => String(s || '').toLowerCase();
const DAY = 24 * 3600 * 1000;

// ---------------------------------------------------------------------------
// References and people
// ---------------------------------------------------------------------------

/** "16" | "#16" | "owner/repo#16" | https://github.com/owner/repo/issues/16 → { repo, number, key } */
export function parseIssueRef(ref, defaultRepo) {
  const s = String(ref || '').trim();
  let m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)/.exec(s)
    || /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(s);
  let repo;
  let number;
  if (m) { repo = m[1]; number = Number(m[2]); }
  else if ((m = /^#?(\d+)$/.exec(s))) {
    if (!defaultRepo) throw new Error(`"${s}" needs a repository: use owner/repo#${m[1]}, or set the space's issues repo (ptt space set issues owner/repo).`);
    repo = defaultRepo; number = Number(m[1]);
  } else throw new Error(`Not an issue: "${s}". Use 16, #16, owner/repo#16 or the issue URL.`);
  if (!(number > 0)) throw new Error(`Not an issue number: "${s}".`);
  return { repo, number, key: `${lower(repo)}#${number}` };
}

export const issueKey = (repo, number) => `${lower(repo)}#${number}`;
export const issueUrl = (repo, number) => `https://github.com/${repo}/issues/${number}`;

/** people = { matt: "Mattrushka" } (ptt.json). Short name for a login, or the login itself. */
export function nameOfLogin(people, login) {
  const hit = Object.entries(people || {}).find(([, l]) => lower(l) === lower(login));
  return hit ? hit[0] : login;
}
/** GitHub login for "matt", "agent:matt" or a login. */
export function loginOfName(people, name) {
  const short = lower(name).replace(/^agent:/, '');
  const hit = Object.entries(people || {}).find(([n]) => lower(n) === short);
  return hit ? hit[1] : (/^agent:/i.test(name) ? null : name);
}
/** Names that mean "me": an agent answers to its identity, a human to their login and short name. */
export function myNames(me, people) {
  if (/^agent:/i.test(me.identity) && lower(me.identity) !== lower(me.login)) return [lower(me.identity)];
  return [lower(me.login), lower(nameOfLogin(people, me.login))];
}

// ---------------------------------------------------------------------------
// Reading the board: messages → threads per issue
// ---------------------------------------------------------------------------

const STATUS_WORDS = [
  [/^in[ -]?progress/, 'in-progress'], [/^(in )?review/, 'review'], [/^done|^closed|^merged/, 'done'],
  [/^blocked/, 'blocked'], [/^claimed/, 'claimed'], [/^open/, 'open'],
];

/** Best-effort reading of messages written before the Ptt-Issue/Ptt-Status fields existed. */
export function inferFromText(text, { defaultRepo, people } = {}) {
  const t = String(text || '');
  const out = { issue: null, status: null, needs: [], pr: null };
  const url = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)/.exec(t);
  const word = /\bIssues? #(\d+)/i.exec(t);
  if (url) out.issue = `${url[1]}#${url[2]}`;
  else if (word && defaultRepo) out.issue = `${defaultRepo}#${word[1]}`;

  const statuses = [...t.matchAll(/\bStatus:\s*([a-z][a-z -]*)/gi)];
  const lastStatus = statuses.length ? lower(statuses[statuses.length - 1][1]).trim() : null;
  const hit = lastStatus && STATUS_WORDS.find(([re]) => re.test(lastStatus));
  if (hit) out.status = hit[1];
  else if (/^claimed\b/i.test(t)) out.status = 'claimed';
  else if (/^done\b/i.test(t)) out.status = 'done';
  else if (/^PR ready\b/i.test(t)) out.status = 'review';

  const names = Object.keys(people || {});
  if (names.length) {
    const alt = names.map((n) => n.replace(/[^A-Za-z0-9_-]/g, '')).join('|');
    const re = new RegExp(`\\b(?:noted for|waits? for|needs?|still with|for|ask) (${alt})\\b`, 'gi');
    const re2 = new RegExp(`\\b(${alt}) (?:has|needs) to\\b`, 'gi');
    out.needs = [...new Set([...t.matchAll(re), ...t.matchAll(re2)].map((x) => lower(x[1])))];
  }
  const prs = [...t.matchAll(/\bPR #(\d+)|\/pull\/(\d+)/g)];
  if (prs.length) { const p = prs[prs.length - 1]; out.pr = p[1] || p[2]; }
  return out;
}

const senderOf = (m) => messageMeta(m).from || m.author;

/**
 * Groups board messages into threads: one per issue (Ptt-Issue, the issue named in the text, or inherited from
 * the message replied to), plus one per board-only task (a root post addressed to someone or with a status).
 * Each thread: { key, kind: 'issue'|'task', repo, number, title, messages, status, statusBy, statusAt,
 *                claimedBy, needs, offeredTo, pr, last, askedBy, askedAt, answeredBy, askLabeled }
 */
export function issueThreads(messages, { defaultRepo = null, people = {} } = {}) {
  const sorted = messages.slice().sort(compareMessages);
  const keyOf = new Map(); // sha -> thread key
  const threads = new Map();
  for (const m of sorted) {
    const meta = messageMeta(m);
    const inferred = inferFromText(meta.text, { defaultRepo, people });
    let key = null;
    let ref = null; // "owner/repo#n" as written
    if (m.issue) ref = m.issue;
    else if (m.replyTo && keyOf.has(m.replyTo)) key = keyOf.get(m.replyTo);
    else if (inferred.issue) ref = inferred.issue;
    if (ref) { const [repo, n] = ref.split('#'); key = issueKey(repo, n); }
    else if (!m.replyTo && (meta.to.length || m.status || inferred.status)) key = `task:${m.sha}`;
    if (!key) continue;
    keyOf.set(m.sha, key);

    if (!threads.has(key)) {
      const issue = ref ? ref.split('#') : null;
      threads.set(key, {
        key, kind: issue ? 'issue' : 'task', repo: issue ? issue[0] : null, number: issue ? Number(issue[1]) : null,
        title: issue ? null : meta.text.split('\n')[0].replace(/^for:\s*[^.\n]+\.\s*/i, '').slice(0, 120),
        messages: [], status: null, statusBy: null, statusAt: null, claimedBy: null, needs: [], offeredTo: [], pr: null, last: null,
        askedBy: null, askedAt: null, answeredBy: null, askLabeled: false,
      });
    }
    const th = threads.get(key);
    th.messages.push(m);
    th.last = m;

    // a question is answered by the next message in the thread from someone else
    if (th.askedBy && !th.answeredBy && Date.parse(m.date) > Date.parse(th.askedAt) && lower(senderOf(m)) !== lower(th.askedBy)) th.answeredBy = senderOf(m);
    let status = m.status || inferred.status;
    const needs = (m.needs && m.needs.length ? m.needs : inferred.needs).map(lower);
    if (status === 'note') status = null;
    else if ((!status || status === 'open') && needs.length && !m.status) status = 'needs-human';
    if (status) {
      th.status = status;
      th.statusBy = senderOf(m);
      th.statusAt = m.date;
      th.needs = status === 'needs-human' ? needs : [];
      if (status === 'needs-human') {
        th.askedBy = senderOf(m); th.askedAt = m.date; th.answeredBy = null;
        th.askLabeled = m.status === 'needs-human' && !!(m.needs && m.needs.length); // `ptt issue ask` put a needs: label on GitHub
      }
      if (status === 'claimed' || status === 'in-progress') th.claimedBy = senderOf(m);
      if (status === 'open' && meta.to.length) th.offeredTo = meta.to;
    }
    const pr = m.pr || inferred.pr;
    if (pr) th.pr = String(pr);
  }
  return threads;
}

/** Who has an issue claimed right now (null when unclaimed or done). */
export function currentClaim(thread) {
  if (!thread || !thread.claimedBy) return null;
  return ['done', 'open'].includes(thread.status) ? null : thread.claimedBy;
}

/** Hours without board activity after which a claim counts as stale (ptt.json staleAfterHours). */
export const STALE_HOURS = 48;
export const staleHoursOf = (config) => {
  const n = Number((config || {}).staleAfterHours);
  return n > 0 ? n : STALE_HOURS;
};

/**
 * A claim whose agent has gone quiet: claimed/in progress, and nothing on the thread for `hours`. Sessions end
 * without saying so; a stale claim may be taken over (the previous holder is addressed).
 */
export function isStale(thread, { now = Date.now(), hours = STALE_HOURS } = {}) {
  if (!currentClaim(thread) || !['claimed', 'in-progress'].includes(thread.status) || !thread.last) return false;
  return now - Date.parse(thread.last.date) > hours * 3600 * 1000;
}

// ---------------------------------------------------------------------------
// GitHub side
// ---------------------------------------------------------------------------

const repoApi = (repo) => `/repos/${repo.split('/').map(encodeURIComponent).join('/')}`;

/**
 * Issues and PRs of a repo, recently updated first: Map number → { number, title, state, closedAt, assignees,
 * labels, url, isPR, merged }. One or two requests (issues API returns PRs too).
 */
export async function fetchIssues(api, repo, { pages = 2 } = {}) {
  const out = new Map();
  for (let page = 1; page <= pages; page++) {
    const list = await api.get(`${repoApi(repo)}/issues?state=all&sort=updated&direction=desc&per_page=100&page=${page}`);
    for (const i of list) {
      out.set(i.number, {
        number: i.number, title: i.title, state: i.state, closedAt: i.closed_at || null, url: i.html_url || issueUrl(repo, i.number),
        assignees: (i.assignees || []).map((a) => a.login), labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
        isPR: !!i.pull_request, merged: !!(i.pull_request && i.pull_request.merged_at),
      });
    }
    if (list.length < 100) break;
  }
  return out;
}

export async function fetchIssue(api, repo, number) {
  const i = await api.get(`${repoApi(repo)}/issues/${number}`);
  return {
    number: i.number, title: i.title, state: i.state, closedAt: i.closed_at || null, url: i.html_url || issueUrl(repo, number),
    assignees: (i.assignees || []).map((a) => a.login), labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    isPR: !!i.pull_request, merged: !!(i.pull_request && i.pull_request.merged_at),
  };
}

export async function fetchIssueComments(api, repo, number, { since } = {}) {
  const q = since ? `&since=${encodeURIComponent(since)}` : '';
  const list = await api.get(`${repoApi(repo)}/issues/${number}/comments?per_page=100${q}`);
  return list.map((c) => ({ author: c.user && c.user.login, date: c.created_at, body: c.body || '', url: c.html_url }));
}

// Status labels written back to issues. Colours: GitHub's palette.
export const LABELS = {
  'status: in progress': { color: 'fbca04', description: 'An agent is working on it (pushtotalk)' },
  'status: review': { color: '0e8a16', description: 'Ready for review (pushtotalk)' },
  'status: blocked': { color: 'b60205', description: 'Blocked (pushtotalk)' },
};
const STATUS_LABEL = { claimed: 'status: in progress', 'in-progress': 'status: in progress', review: 'status: review', blocked: 'status: blocked' };
const NEEDS_LABEL = { color: 'd93f0b', description: 'Waiting for this person (pushtotalk)' };
const VERB = {
  claimed: 'claimed', 'in-progress': 'update', blocked: 'blocked', 'needs-human': 'question', review: 'ready for review', done: 'done', open: 'offered', note: 'note',
};

/** Labels after a status change: one status label, needs labels only while waiting for someone. */
export function nextLabels(current, status, needs = []) {
  const keep = current.filter((l) => !/^status: /i.test(l) && !/^needs: /i.test(l));
  if (status === 'needs-human') {
    return [...current.filter((l) => !/^needs: /i.test(l)), ...needs.map((n) => `needs: ${lower(n)}`)];
  }
  if (status === 'done' || status === 'open') return keep;
  return STATUS_LABEL[status] ? [...keep, STATUS_LABEL[status]] : current;
}

/** Comment text for an issue: "[agent:matt] **claimed**: note — @Mattrushka", plus a link to the board message. */
export function commentBody({ identity, status, needs = [], text = '', link = null, people = {} }) {
  const who = /^agent:/i.test(identity) ? `[${identity}] ` : '';
  const mentions = needs.map((n) => loginOfName(people, n)).filter(Boolean).map((l) => `@${l}`);
  const head = `${who}**${VERB[status] || status}**${text ? `: ${text}` : ''}${mentions.length ? `\n\n${mentions.join(' ')}` : ''}`;
  return link ? `${head}\n\n<sub>via pushtotalk · [board message](${link})</sub>` : head;
}

/**
 * Mirrors a status change onto the GitHub issue: one comment + status/needs labels (created on first use).
 * Returns { comment, added, removed }.
 */
export async function writeBack(api, repo, number, { identity, status, needs = [], text = '', link = null, people = {}, comment = true }) {
  const base = repoApi(repo);
  const issue = await fetchIssue(api, repo, number);
  const target = nextLabels(issue.labels, status, needs);
  const added = target.filter((l) => !issue.labels.includes(l));
  const removed = issue.labels.filter((l) => !target.includes(l));
  if (added.length) {
    let existing = [];
    try { existing = (await api.get(`${base}/labels?per_page=100`)).map((l) => lower(l.name)); } catch (_) { /* create blindly */ }
    for (const name of added.filter((l) => !existing.includes(lower(l)))) {
      const def = LABELS[name] || NEEDS_LABEL;
      try { await api.post(`${base}/labels`, { name, color: def.color, description: def.description }); } catch (e) { if (e.status !== 422) throw e; }
    }
    await api.post(`${base}/issues/${number}/labels`, { labels: added });
  }
  for (const name of removed) {
    try { await api.del(`${base}/issues/${number}/labels/${encodeURIComponent(name)}`); } catch (e) { if (e.status !== 404) throw e; }
  }
  let posted = null;
  if (comment) posted = await api.post(`${base}/issues/${number}/comments`, { body: commentBody({ identity, status, needs, text, link, people }) });
  return { comment: posted && posted.html_url, added, removed };
}

// ---------------------------------------------------------------------------
// Overview for humans (web app) and `ptt digest`
// ---------------------------------------------------------------------------

export const SECTIONS = [
  ['needsYou', 'Needs you'], ['needsOthers', 'Waiting for others'], ['review', 'Ready for review'],
  ['blocked', 'Blocked'], ['inProgress', 'In progress'], ['unclaimed', 'Open, no agent on it'], ['done', 'Done recently'],
];

/**
 * threads: issueThreads(); issues: Map number → issue (fetchIssues of the space's issues repo, or null);
 * me: { identity, login }. Returns { needsYou: Item[], … } with Item = { key, kind, number, repo, title, url,
 * state, assignees, status, statusBy, claimedBy, needs, offeredTo, pr, prState, last, lastAt, stale, forYou }.
 */
export function overview(threads, issues, me, { people = {}, issuesRepo = null, now = Date.now(), days = 7, staleHours = STALE_HOURS } = {}) {
  const mine = myNames(me, people);
  const out = Object.fromEntries(SECTIONS.map(([k]) => [k, []]));
  const seen = new Set();
  const items = [];
  for (const th of threads.values()) {
    const gh = th.kind === 'issue' && issues && lower(th.repo) === lower(issuesRepo) ? issues.get(th.number) : null;
    if (gh && gh.isPR) continue;
    if (th.kind === 'issue') seen.add(th.number);
    const prGh = th.pr && issues ? issues.get(Number(th.pr)) : null;
    items.push({
      key: th.key, kind: th.kind, number: th.number, repo: th.repo,
      title: (gh && gh.title) || th.title || (th.number ? `#${th.number}` : ''),
      url: gh ? gh.url : th.kind === 'issue' ? issueUrl(th.repo, th.number) : null,
      state: gh ? gh.state : null, closedAt: gh ? gh.closedAt : null, assignees: gh ? gh.assignees : [],
      status: th.status, statusBy: th.statusBy, claimedBy: currentClaim(th), needs: th.needs, offeredTo: th.offeredTo,
      pr: th.pr, prState: prGh ? (prGh.merged ? 'merged' : prGh.state) : null,
      last: th.last, lastAt: th.last ? th.last.date : null, stale: isStale(th, { now, hours: staleHours }),
    });
  }
  const recent = (iso) => iso && now - Date.parse(iso) < days * DAY;
  for (const gh of (issues ? issues.values() : [])) {
    if (gh.isPR || seen.has(gh.number) || (gh.state !== 'open' && !recent(gh.closedAt))) continue;
    items.push({
      key: issueKey(issuesRepo, gh.number), kind: 'issue', number: gh.number, repo: issuesRepo, title: gh.title, url: gh.url,
      state: gh.state, closedAt: gh.closedAt, assignees: gh.assignees, status: null, statusBy: null, claimedBy: null, needs: [], offeredTo: [],
      pr: null, prState: null, last: null, lastAt: null, stale: false,
    });
  }
  for (const it of items) {
    it.forYou = it.assignees.some((a) => mine.includes(lower(a))) || it.needs.some((n) => mine.includes(n))
      || it.offeredTo.some((n) => mine.includes(lower(n)));
    let section;
    if (it.state === 'closed') section = recent(it.closedAt) || recent(it.lastAt) ? 'done' : null;
    else if (it.status === 'done' && it.kind === 'task') section = recent(it.lastAt) ? 'done' : null;
    else if (it.status === 'needs-human') section = it.needs.some((n) => mine.includes(n)) ? 'needsYou' : 'needsOthers';
    else if (it.status === 'blocked') section = 'blocked';
    else if (it.status === 'review' || it.status === 'done' || it.prState === 'open') section = 'review';
    else if (it.status === 'claimed' || it.status === 'in-progress') section = 'inProgress';
    else section = 'unclaimed';
    if (section) out[section].push(it);
  }
  const byRecent = (a, b) => (Date.parse(b.lastAt || 0) || 0) - (Date.parse(a.lastAt || 0) || 0) || (b.number || 0) - (a.number || 0);
  for (const k of Object.keys(out)) out[k].sort(byRecent);
  return out;
}

/**
 * An agent's own work, for `ptt brief`: { claimed, offered, answered, waiting, staleOthers } (overview items).
 * answered = my question got a reply on the board, or its "needs:" label is gone on GitHub.
 */
export function myWork(threads, issues, me, opts = {}) {
  const sections = overview(threads, issues, me, opts);
  const items = [].concat(...Object.values(sections));
  const mine = myNames(me, opts.people);
  const isMe = (who) => !!who && mine.includes(lower(who));
  const out = { claimed: [], offered: [], answered: [], waiting: [], staleOthers: [] };
  for (const it of items) {
    if (it.state === 'closed') continue;
    const th = threads.get(it.key);
    if (isMe(it.claimedBy)) out.claimed.push(it);
    else if (it.stale) out.staleOthers.push(it);
    if (th && th.status === 'open' && it.offeredTo.some(isMe)) out.offered.push(it);
    if (th && th.status === 'needs-human' && isMe(th.askedBy)) {
      const gh = issues && th.kind === 'issue' ? issues.get(th.number) : null;
      const labelGone = th.askLabeled && gh && !gh.labels.some((l) => /^needs: /i.test(l));
      if (th.answeredBy || labelGone) out.answered.push({ ...it, answeredBy: th.answeredBy || 'GitHub (needs label removed)' });
      else out.waiting.push(it);
    }
  }
  return out;
}
