#!/usr/bin/env node
// pushtotalk CLI — chat through a GitHub repository.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fetchImpl } from './node-fetch.mjs';
import {
  GitHubApi, getViewer, parseSpace, spaceName, checkSpace, initSpace, createSpace, inviteMember, discoverSpaces,
  listChannels, sendMessage, ChannelWatcher, IMAGE_TYPES, MAX_IMAGE_BYTES,
  validateIdentity, messageMeta, isFromMe, isAddressedTo, selectNew, readSpaceConfig, updateSpaceConfig, channelAudience,
} from '../core/ptt.js';
import {
  parseIssueRef, issueThreads, currentClaim, fetchIssues, fetchIssue, fetchIssueComments, writeBack, overview, SECTIONS,
  isStale, staleHoursOf, myWork,
} from '../core/issues.js';
import {
  docPath, roleCardPath, isProtectedDoc, listDocs, readDoc, writeDoc, proposeDocs, lastChange, appendDecision,
  decisionLines, signOff, PROTOCOL, DECISIONS, normalizeEntries, recordEntries, FACTS,
  waitingForOf, waitingEntries, confirmEntries, correctEntry, parseEntryId,
} from '../core/docs.js';
import { GITHUB_APP } from '../core/app-config.js';
import { FallbackApi } from './git-api.mjs';
import { createTokenAuth, startDeviceFlow, pollDeviceFlow, refreshDeviceToken } from '../core/auth.js';

const CONFIG_DIR = process.env.PTT_CONFIG_DIR || path.join(os.homedir(), '.config', 'pushtotalk');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const API_URL = process.env.PTT_API_URL || 'https://api.github.com'; // override only for local testing
const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2); const bold = c(1); const cyan = c(36); const yellow = c(33); const red = c(31); const green = c(32); const magenta = c(35);

const HELP = `${bold('ptt')} — a messenger on top of a GitHub repository

${bold('Setup')}
  ptt login                    Sign in with GitHub (shows a code to enter at github.com/login/device)
  ptt login <token>            Use a personal token instead (or PTT_TOKEN / GITHUB_TOKEN, or \`gh auth login\`)
  ptt logout
  ptt whoami

${bold('Spaces')} (repositories, private ones included)
  ptt space check owner/repo          Checklist: found? private? write access? token can write? initialized?
  ptt space add owner/repo [--init]   Check + add a repo to your spaces (--init initializes it if needed)
  ptt space init owner/repo [--title "Team chat"]
                                      Initialize a repo (also works on a brand-new, empty repo)
  ptt space create <name> [--public] [--owner org] [--title "..."]
                                      Create a new (private) repo and initialize it
  ptt space invite owner/repo <user>  Invite a GitHub user with write access (repo admins only)
  ptt space use owner/repo            Set the default space
  ptt space rm owner/repo
  ptt space discover                  List repos you can access
  ptt spaces                          List your spaces

${bold('Chat')}
  ptt channels
  ptt send <channel> <text...> [--image file] [--reply <sha>] [--to a,b] [--json]
  ptt read <channel> [-n 30] [--mine] [--json]
  ptt watch <channel> [--interval 3] [--mine]
  ptt catchup [channel...] [--since <sha|time>] [--mine] [--peek] [--save] [--json] [-n 20]
                                      What's new since your last catchup, across channels (default: all,
                                      or the list saved with --save). Your own messages are skipped.
                                      --since overrides the marker (e.g. your last post, for cloud runs);
                                      --peek doesn't move it.

${bold('Issues')} (the space's issues repo is the source of truth: \`ptt space set issues owner/repo\`)
  ptt issue claim <n> [note]              Claim an issue (refused if another agent has it: ask them, they release it
                                          with offer/done; --force once the humans agreed). Claims without activity
                                          for 48h (ptt.json staleAfterHours) are flagged stale
  ptt issue update <n> <text> [--status in-progress|blocked|review] [--pr 23]
  ptt issue ask <n> <person> <question>   Needs a human: label "needs: <person>" + @mention on GitHub
  ptt issue done <n> [note] [--pr 23]     Done (the PR with "Closes #n" closes the issue)
  ptt issue offer <n> --to agent:x [note] Hand an issue to someone
  ptt issue note <n> <text> [--handoff]   Context for other agents: findings, methods, where things are (board only;
                                          --github also comments). --handoff: what's done / where / next step
  ptt issue show <n> [--json]             GitHub state + recent issue comments + the board thread
  ptt issues [--mine] [--json]            One line per issue: status, who, PR, needs
  ptt digest [--json]                     For humans: what needs you, what's in progress, ready, done
  Each status change posts in #tasks and mirrors to the issue (comment + "status: …" labels); --board-only skips that.

${bold('Team docs')} (docs/ in the space repo: what stays true, while channels carry what happens)
  ptt brief [--short] [--json] [--peek]   Session start, for agents: your role card + protocol (in full; flagged when
                                          changed), new decisions, your claimed/offered/answered issues, stale claims,
                                          what's new for you. Run it from a SessionStart hook (README → "Team docs").
                                          --short: unchanged docs as one line (re-check within a session)
  ptt docs                                List docs/protocol.md, docs/agents/*.md, docs/decisions.md, docs/kb/*.md
  ptt doc show <path>                     Print a doc (e.g. protocol, agents/gary, kb/deploy)
  ptt doc write <path> [--message "…"] < file
                                          Commit a doc (read it with show first; refused if it changed since).
                                          protocol.md and agents/* from an agent become a pull request (--propose: always)
  ptt doc propose <folder> [--title "…"]  Propose a folder of .md files as docs/<same path> in one pull request
  ptt decide "<text>" --by <person> [--issue 25]
                                          Append to docs/decisions.md and post it in #context
  ptt record <file.json|-> [--pending] [--confirmed-by <person>]
                                          Several decisions/facts at once (e.g. distilled from sessions and issues):
                                          one commit to docs/decisions.md + docs/kb/facts.md, one post in #context.
                                          Each entry: {kind: decision|fact, text, by, date, why, tags, issue, source, via}.
                                          --pending: keep them on this machine until the human confirms (ptt brief shows them)
  ptt pending [--json]                    Entries waiting for your human's OK (numbers stay put)
  ptt pending confirm <all|1,3>           Record them, marked "confirmed by <your human>"
  ptt pending drop <all|2,4>              Discard them
  ptt pending confirm <ids> --hold "until PR #6 is merged"
                                          Keep the human's OK with them, record them later without asking again
  ptt confirm <all|D12,F3>                Entries someone else recorded about you ("· waiting for <you>", listed by
                                          ptt brief): mark them "confirmed by <you>"
  ptt correct <D12|F3> "<what's right>" [--why "…"]
                                          Record the correction as a new entry; the old one says "corrected by <you>".
                                          Works on entries waiting for you and on your own entries

${bold('Space settings')} (ptt.json in the space repo)
  ptt space set issues owner/repo         Default repo for issue numbers
  ptt space person <name> <login>         Short names as used on the board ("matt" → Mattrushka)
  ptt channel audience <channel> humans|agents|all
                                          humans: agents may not read/post; agents: work log, skipped in humans' catchup

${bold('Agents')}
  --as agent:gary  (or PTT_AS=agent:gary)  Post and read as an identity besides your GitHub login. Messages get a
                   Ptt-From field and the usual "[agent:gary]" prefix; catchup markers and --mine use the identity.
  --to a,b         Address people/agents (Ptt-To). --mine shows only messages for you: --to, "[agent:x]" after
                   the sender prefix, "for: x" at the start, @mentions, and replies to your messages.

  Global: --space owner/repo  (overrides the default space)
  Token: \`ptt login\`, PTT_TOKEN/GITHUB_TOKEN, or — with nothing set — \`gh auth token\` automatically.
  Git mode (no API token, e.g. in a cloud session): with no token, or when GitHub answers 401, the board is read
  and written through a git checkout of the space repo (the current repo, one directly inside the current folder,
  or --git <dir> / PTT_GIT=<dir> to force it). Set PTT_LOGIN to your GitHub login. Issues stay out of reach:
  \`ptt issue …\` posts on the board only.
`;

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n') args.n = argv[++i];
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (['init', 'help', 'public', 'json', 'mine', 'peek', 'save', 'force', 'handoff', 'board-only', 'github', 'all', 'propose', 'short', 'pending'].includes(key)) args[key] = true;
      else { args[key] = next; i++; }
    } else args._.push(a);
  }
  return args;
}

function loadConfig() {
  try { return { spaces: [], ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch (_) { return { spaces: [] }; }
}
function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

function resolveToken(cfg) {
  if (process.env.PTT_TOKEN) return process.env.PTT_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (cfg.token) return cfg.token;
  try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (_) { return null; }
}

/** GitHub App session from `ptt login` (device flow). Refreshes itself; no client secret involved. */
function appAuth(cfg) {
  return createTokenAuth({
    load: () => loadConfig().auth || null, // re-read: a parallel `ptt watch` may have refreshed already
    save: (set) => {
      const cur = loadConfig();
      if (set) cur.auth = set; else delete cur.auth;
      saveConfig(cur);
      // keep the in-memory copy current, or a later saveConfig(cfg) would write back the rotated-away pair
      if (set) cfg.auth = set; else delete cfg.auth;
    },
    refresh: (refreshToken) => refreshDeviceToken({ clientId: GITHUB_APP.clientId, refreshToken, fetch: fetchImpl }),
  });
}

function githubApi(cfg) {
  const envToken = process.env.PTT_TOKEN || process.env.GITHUB_TOKEN;
  if (!envToken && cfg.auth && GITHUB_APP.clientId) {
    return new GitHubApi({ auth: appAuth(cfg), app: { slug: GITHUB_APP.slug }, fetch: fetchImpl, baseUrl: API_URL });
  }
  const token = resolveToken(cfg);
  return token ? new GitHubApi({ token, fetch: fetchImpl, baseUrl: API_URL }) : null;
}

/**
 * The GitHub API, or git mode (cli/git-api.mjs): the board through a local checkout of the space repo when there
 * is no token or GitHub answers 401, or always with --git <dir> / PTT_GIT. Git mode can't reach issues.
 */
let gitNoticeShown = false;
function api(cfg) {
  const forceGit = !!process.env.PTT_GIT;
  const primary = forceGit ? null : githubApi(cfg);
  return new FallbackApi({
    primary,
    forceGit,
    login: process.env.PTT_LOGIN || cfg.login || null,
    onSwitch: ({ dir, slug, reason }) => {
      if (gitNoticeShown) return;
      gitNoticeShown = true;
      console.error(dim(`git mode (${reason}): ${slug} through the checkout at ${dir}. GitHub issues can't be read or updated.`));
    },
  });
}

async function deviceLogin(cfg) {
  if (!GITHUB_APP.clientId) throw new Error('GitHub sign-in is not configured yet. Use `ptt login <token>`.');
  const start = await startDeviceFlow({ clientId: GITHUB_APP.clientId, fetch: fetchImpl });
  console.log(`Open ${bold(start.verificationUri)} and enter the code ${bold(cyan(start.userCode))}`);
  console.log(dim('Waiting for you to approve on GitHub…'));
  const set = await pollDeviceFlow({
    clientId: GITHUB_APP.clientId, deviceCode: start.deviceCode, interval: start.interval, expiresIn: start.expiresIn, fetch: fetchImpl,
  });
  const viewer = await getViewer(new GitHubApi({ token: set.access, fetch: fetchImpl, baseUrl: API_URL }));
  const next = { ...cfg, auth: set, login: viewer.login };
  delete next.token;
  saveConfig(next);
  console.log(green(`Logged in as ${viewer.login}. Session saved to ${CONFIG_FILE}`));
  console.log(dim(`Chat repos must have the ${GITHUB_APP.slug} app installed: https://github.com/apps/${GITHUB_APP.slug}/installations/new`));
}

async function me(cfg, gh) {
  if (!cfg.login) {
    cfg.login = (await getViewer(gh)).login;
    saveConfig(cfg);
  }
  return cfg.login;
}

function currentSpace(cfg, args) {
  const name = args.space || cfg.current;
  if (!name) throw new Error('No space selected. Run `ptt space add owner/repo` or pass --space owner/repo.');
  return parseSpace(name);
}

function fmtTime(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

// Names @mentions may refer to (message authors + the space's people), so "@mentions" in prose isn't a person.
let KNOWN = null;
function learnNames(messages, config = {}) {
  KNOWN = KNOWN || new Set();
  for (const m of messages) KNOWN.add(m.author.toLowerCase());
  for (const [name, login] of Object.entries((config && config.people) || {})) { KNOWN.add(name.toLowerCase()); KNOWN.add(String(login).toLowerCase()); }
}
const metaOf = (m) => messageMeta(m, KNOWN);

/** Who's speaking, as shown: "garygru · agent:gary", or just the login. */
function sender(m, meta = metaOf(m)) {
  return meta.from && meta.from.toLowerCase() !== m.author.toLowerCase() ? `${m.author} · ${meta.from}` : m.author;
}

function printMessage(m, byId, me = null) {
  const meta = metaOf(m);
  const forMe = me && isAddressedTo(m, me, byId);
  const who = meta.from && meta.from.toLowerCase() !== m.author.toLowerCase()
    ? `${cyan(bold(m.author))} ${magenta(meta.from)}` : cyan(bold(m.author));
  const head = `${forMe ? yellow('● ') : ''}${dim(m.sha.slice(0, 7))} ${dim(fmtTime(m.date))} ${who}`
    + `${meta.to.length ? dim(` → ${meta.to.join(', ')}`) : ''}${m.spoofed ? red(` (on ${m.branchUser}'s branch!)`) : ''}`;
  const lines = [];
  if (m.replyTo) {
    const parent = byId.get(m.replyTo);
    const snippet = parent ? `${sender(parent)}: ${metaOf(parent).text.split('\n')[0].slice(0, 60)}` : m.replyTo.slice(0, 7);
    lines.push(dim(`  ↪ ${snippet}`));
  }
  if (meta.text) lines.push(...meta.text.split('\n').map((l) => `  ${l}`));
  if (m.image) lines.push(yellow(`  [image ${m.image}]`));
  console.log(`${head}\n${lines.join('\n')}`);
}

function toJson(m, me, byId) {
  const meta = metaOf(m);
  return {
    sha: m.sha, channel: m.channel, date: m.date, author: m.author, from: meta.from, to: meta.to,
    addressedToMe: isAddressedTo(m, me, byId), text: meta.text, replyTo: m.replyTo, image: m.image,
  };
}

/** The identity this CLI acts as: --as / PTT_AS, otherwise the GitHub login. */
async function identity(cfg, gh, args) {
  const as = args.as || process.env.PTT_AS || null;
  const login = await me(cfg, gh);
  return { identity: as ? validateIdentity(as) : login, login, as };
}

/** Read markers: cfg.read[space][identity][channel] = { sha, date }. Re-read before writing (parallel CLIs). */
function saveMarkers(space, who, markers) {
  const cur = loadConfig();
  cur.read = cur.read || {};
  cur.read[space] = cur.read[space] || {};
  cur.read[space][who] = { ...(cur.read[space][who] || {}), ...markers };
  saveConfig(cur);
}

/** What's new per channel since the identity's markers: { out: [{ ch, fresh, byId }], channels, nextMarkers, … }. */
async function collectNew(cfg, args, channelArgs) {
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const name = spaceName(space);
  const me = await identity(cfg, gh, args);
  const saved = (((cfg.catchup || {})[name]) || {})[me.identity];
  if (args.save) {
    if (!channelArgs.length) throw new Error('--save needs the channel list, e.g. `ptt catchup general tasks context --save`.');
    const cur = loadConfig();
    cur.catchup = cur.catchup || {};
    cur.catchup[name] = { ...(cur.catchup[name] || {}), [me.identity]: channelArgs };
    saveConfig(cur);
  }
  const all = (await listChannels(gh, space)).map((ch) => ch.name);
  const { config } = await readSpaceConfig(gh, space);
  for (const ch of channelArgs) guardAudience(config, ch, me);
  const agent = isAgent(me);
  const channels = channelArgs.length ? channelArgs : (saved || all).filter((ch) => {
    const a = channelAudience(config, ch);
    return agent ? a !== 'humans' : a !== 'agents';
  });

  const loaded = new Map(); // channel -> messages
  const load = async (ch) => {
    if (!loaded.has(ch)) loaded.set(ch, (await new ChannelWatcher(gh, space, ch).poll()).messages);
    return loaded.get(ch);
  };
  for (const ch of channels) await load(ch);
  learnNames([].concat(...loaded.values()), config);

  let since = null;
  if (args.since) {
    if (/^[0-9a-f]{4,40}$/i.test(args.since)) {
      let hit = null;
      for (const ch of [...channels, ...all.filter((c) => !channels.includes(c))]) {
        hit = (await load(ch)).find((m) => m.sha.startsWith(args.since.toLowerCase()));
        if (hit) break;
      }
      if (!hit) throw new Error(`No message ${args.since} in ${name}.`);
      since = { sha: hit.sha, date: hit.date };
    } else if (!Number.isNaN(Date.parse(args.since))) {
      since = { sha: '', date: new Date(args.since).toISOString() };
    } else throw new Error(`--since takes a message sha or a time (e.g. 2026-11-30T09:00Z), not "${args.since}".`);
  }

  const markers = (((cfg.read || {})[name]) || {})[me.identity] || {};
  const n = Number(args.n || 20);
  const out = [];
  const nextMarkers = {};
  for (const ch of channels) {
    const messages = loaded.get(ch);
    const byId = new Map(messages.map((m) => [m.sha, m]));
    const marker = since || markers[ch] || null;
    let fresh = selectNew(messages, marker).filter((m) => !isFromMe(m, me));
    if (!marker) fresh = fresh.slice(-n); // first catchup: recent history only
    if (args.mine) fresh = fresh.filter((m) => isAddressedTo(m, me, byId));
    out.push({ ch, fresh, byId });
    const last = messages[messages.length - 1];
    if (last) nextMarkers[ch] = { sha: last.sha, date: last.date };
  }
  return { gh, space, name, me, config, channels, out, nextMarkers, loaded };
}

async function catchup(cfg, args, channelArgs) {
  const { name, me, channels, out, nextMarkers } = await collectNew(cfg, args, channelArgs);
  if (args.json) {
    console.log(JSON.stringify(out.flatMap(({ fresh, byId }) => fresh.map((m) => toJson(m, me, byId))), null, 2));
  } else {
    for (const { ch, fresh, byId } of out) {
      if (!fresh.length) continue;
      console.log(bold(`\n#${ch}`) + dim(` · ${fresh.length} new`));
      for (const m of fresh) printMessage(m, byId, me);
    }
    const counts = out.filter((o) => o.fresh.length).map((o) => `${o.fresh.length} in #${o.ch}`);
    const forMe = out.reduce((k, o) => k + o.fresh.filter((m) => isAddressedTo(m, me, o.byId)).length, 0);
    console.log(counts.length
      ? dim(`\n${counts.join(', ')}${forMe ? ` · ${forMe} for ${me.identity}` : ''}${args.peek ? ' (marker not moved: --peek)' : ''}`)
      : dim(`Nothing new for ${me.identity} in ${channels.map((c) => `#${c}`).join(', ')}.`));
  }
  if (!args.peek) saveMarkers(name, me.identity, nextMarkers);
}

function printChecks(result) {
  const icon = { ok: green('✓'), warn: yellow('!'), fail: red('✕') };
  for (const ch of result.checks) {
    console.log(`  ${icon[ch.level]} ${ch.label}`);
    if (ch.detail && ch.level !== 'ok') console.log(dim(`    ${ch.detail}`));
  }
  console.log(result.ready ? green('  Ready to chat.') : yellow('  Not ready yet.'));
}

function readImage(file) {
  const ext = path.extname(file).slice(1).toLowerCase().replace('jpeg', 'jpg');
  const mime = Object.keys(IMAGE_TYPES).find((k) => IMAGE_TYPES[k] === ext);
  if (!mime) throw new Error(`Unsupported image "${file}". Use .png, .jpg, .gif or .webp.`);
  const buf = fs.readFileSync(file);
  if (buf.length > MAX_IMAGE_BYTES) throw new Error(`Image is ${(buf.length / 1048576).toFixed(1)} MB; the limit is 2 MB. Resize it first.`);
  return { base64: buf.toString('base64'), mime };
}

const isAgent = (me) => /^agent:/i.test(me.identity) && me.identity.toLowerCase() !== me.login.toLowerCase();

/** ptt.json channel audiences: agents may not use "humans" channels at all. */
function guardAudience(config, channel, me) {
  if (channelAudience(config, channel) === 'humans' && isAgent(me)) {
    throw new Error(`#${channel} is for humans only (ptt.json); ${me.identity} doesn't read or post there.`);
  }
}

/** Text with the "[agent:x]" prefix (kept for older clients and the board convention). */
function withPrefix(who, text) {
  const prefix = who.as && /^agent:/i.test(who.as) ? `[${who.as}]` : null;
  return prefix && text && !text.toLowerCase().startsWith(prefix.toLowerCase()) ? `${prefix} ${text}` : text;
}

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Everything the issue commands need: space config, the #tasks threads and (if reachable) the GitHub issues. */
async function issueContext(cfg, args, { github = true } = {}) {
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const who = await identity(cfg, gh, args);
  const { config } = await readSpaceConfig(gh, space);
  const people = config.people || {};
  const issuesRepo = config.issues || null;
  const channel = config.tasksChannel || 'tasks';
  const { messages } = await new ChannelWatcher(gh, space, channel).poll();
  learnNames(messages, config);
  const threads = issueThreads(messages, { defaultRepo: issuesRepo, people });
  let issues = null;
  let issuesError = null;
  if (github && issuesRepo) {
    try { issues = await fetchIssues(gh, issuesRepo); } catch (e) { issuesError = e; }
  }
  return { gh, space, who, config, people, issuesRepo, channel, messages, threads, issues, issuesError };
}

const STATUS_TEXT = {
  open: 'open', claimed: 'claimed', 'in-progress': 'in progress', blocked: 'blocked', 'needs-human': 'needs human', review: 'review', done: 'done',
};
const statusColor = (st) => ({ 'needs-human': yellow, blocked: red, review: green, done: green }[st] || cyan);

function printItem(it) {
  const id = it.number ? `#${it.number}` : 'task';
  const st = it.state === 'closed' ? green('closed') : it.status ? statusColor(it.status)(STATUS_TEXT[it.status]) : dim('—');
  const who = it.claimedBy || (it.status ? it.statusBy : null);
  const parts = [
    bold(id.padEnd(5)), st, who ? magenta(who) : null, it.needs.length ? yellow(`needs ${it.needs.join(', ')}`) : null,
    it.stale ? red(`stale (${ago(it.lastAt)})`) : null,
    it.pr ? dim(`PR #${it.pr}${it.prState ? ` ${it.prState}` : ''}`) : null, it.offeredTo.length && !who ? dim(`for ${it.offeredTo.join(', ')}`) : null,
  ].filter(Boolean);
  console.log(`${it.forYou ? yellow('● ') : '  '}${parts.join('  ')}  ${it.title}${it.lastAt ? dim(` · ${ago(it.lastAt)}`) : ''}`);
}

async function issuesCmd(cfg, args, { digest }) {
  const ctx = await issueContext(cfg, args);
  if (!ctx.issuesRepo) console.error(yellow('No issues repo set for this space (ptt space set issues owner/repo): showing board tasks only.'));
  if (ctx.issuesError) console.error(yellow(`Can't read issues of ${ctx.issuesRepo} (${ctx.issuesError.message}); showing the board status only.`));
  const me = ctx.who;
  const ov = overview(ctx.threads, ctx.issues, me, { people: ctx.people, issuesRepo: ctx.issuesRepo, staleHours: staleHoursOf(ctx.config) });
  if (args.json) {
    const strip = (it) => ({ ...it, last: it.last ? { sha: it.last.sha, author: it.last.author, date: it.last.date, text: messageMeta(it.last).text } : null });
    return console.log(JSON.stringify(Object.fromEntries(Object.entries(ov).map(([k, v]) => [k, v.map(strip)])), null, 2));
  }
  let printed = 0;
  for (const [key, label] of SECTIONS) {
    let list = ov[key];
    if (args.mine) list = list.filter((it) => it.forYou || (it.claimedBy || '').toLowerCase() === ctx.who.identity.toLowerCase());
    if (!digest && key === 'done' && !args.all) list = list.slice(0, 5);
    if (!list.length) continue;
    console.log(`\n${bold(label)} ${dim(`(${list.length})`)}`);
    for (const it of list) {
      printItem(it);
      if (digest && it.last) console.log(dim(`        ${messageMeta(it.last).from || it.last.author}: ${messageMeta(it.last).text.split('\n')[0].slice(0, 110)}`));
    }
    printed += list.length;
  }
  if (!printed) console.log(dim('Nothing to show.'));
}

const ISSUE_VERBS = ['claim', 'update', 'ask', 'done', 'offer', 'note', 'show'];

async function issueCmd(cfg, args, verb, rest) {
  if (!ISSUE_VERBS.includes(verb)) throw new Error(`Usage: ptt issue ${ISSUE_VERBS.join('|')} <n> …  (see ptt help)`);
  const [refArg, ...words] = rest;
  if (!refArg) throw new Error(`Usage: ptt issue ${verb} <issue number> …`);
  const ctx = await issueContext(cfg, args, { github: false });
  const ref = parseIssueRef(refArg, ctx.issuesRepo);
  const thread = ctx.threads.get(ref.key);
  const { gh, space, who, people } = ctx;

  if (verb === 'show') {
    let issue = null;
    let comments = [];
    try {
      issue = await fetchIssue(gh, ref.repo, ref.number);
      comments = (await fetchIssueComments(gh, ref.repo, ref.number)).slice(-Number(args.n || 10));
    } catch (e) { console.error(yellow(`Can't read ${ref.repo}#${ref.number} on GitHub: ${e.message}`)); }
    const board = thread ? thread.messages : [];
    if (args.json) {
      return console.log(JSON.stringify({
        issue, comments, status: thread ? thread.status : null, claimedBy: currentClaim(thread), needs: thread ? thread.needs : [],
        pr: thread ? thread.pr : null, board: board.map((m) => toJson(m, who, new Map(board.map((x) => [x.sha, x])))),
      }, null, 2));
    }
    if (issue) {
      console.log(`${bold(`${ref.repo}#${ref.number}`)} ${issue.title} ${dim(`[${issue.state}]`)} ${dim(issue.url)}`);
      console.log(dim(`assignees: ${issue.assignees.join(', ') || '—'} · labels: ${issue.labels.join(', ') || '—'}`));
    }
    if (thread) console.log(`board: ${statusColor(thread.status)(STATUS_TEXT[thread.status] || '—')}${currentClaim(thread) ? ` · ${magenta(currentClaim(thread))}` : ''}${thread.needs.length ? yellow(` · needs ${thread.needs.join(', ')}`) : ''}${thread.pr ? dim(` · PR #${thread.pr}`) : ''}`);
    if (comments.length) {
      console.log(bold('\nGitHub comments'));
      for (const c of comments) console.log(`${dim(fmtTime(c.date))} ${cyan(bold(c.author))}\n${c.body.split('\n').map((l) => `  ${l}`).join('\n')}`);
    }
    if (board.length) {
      console.log(bold(`\nBoard (#${ctx.channel})`));
      const byId = new Map(ctx.messages.map((m) => [m.sha, m]));
      for (const m of board) printMessage(m, byId, who);
    } else console.log(dim('\nNothing about this issue on the board yet.'));
    return;
  }

  let status;
  let needs = [];
  let to = args.to ? String(args.to).split(',').map((t) => t.trim()).filter(Boolean) : [];
  let text = words.join(' ').trim();
  if (verb === 'claim') {
    const holder = currentClaim(thread);
    if (holder && holder.toLowerCase() !== who.identity.toLowerCase()) {
      const hours = staleHoursOf(ctx.config);
      // Never take over silently, even a stale claim: ask the holder first; they release it with offer/done.
      if (!args.force) {
        const ask = `ptt issue ask ${ref.number} ${holder} "Still on it? May ${who.identity} take over?"`;
        throw new Error(isStale(thread, { hours })
          ? `${holder}'s claim on #${ref.number} is stale (no activity for ${ago(thread.last.date).replace(' ago', '')}). Ask first: ${ask}\n`
            + `Claim it once they release it (ptt issue offer ${ref.number} --to ${who.identity}, or done), or with --force if the humans agreed.`
          : `${ref.repo}#${ref.number} is claimed by ${holder} (last activity ${ago(thread.last.date)}). Coordinate on the board (${ask}), or --force if the humans agreed.`);
      }
    }
    status = 'claimed';
  } else if (verb === 'update') {
    status = args.status || 'in-progress';
    if (!['in-progress', 'blocked', 'review'].includes(status)) throw new Error('--status must be in-progress, blocked or review.');
    if (!text) throw new Error('Usage: ptt issue update <n> <text> [--status …]');
  } else if (verb === 'ask') {
    const [person, ...q] = words;
    if (!person || !q.length) throw new Error('Usage: ptt issue ask <n> <person> <question>');
    status = 'needs-human';
    needs = [validateIdentity(person)];
    to = [...new Set([...to, person])];
    text = q.join(' ');
  } else if (verb === 'done') {
    status = 'done';
  } else if (verb === 'offer') {
    if (!to.length) throw new Error('Usage: ptt issue offer <n> --to agent:x [note]');
    status = 'open';
  } else if (verb === 'note') {
    if (!text) throw new Error('Usage: ptt issue note <n> <text> [--handoff]');
    status = 'note';
    if (args.handoff) text = `Handoff: ${text}`;
  }

  const label = { claim: 'claimed', done: 'done', offer: `offered to ${to.join(', ')}` }[verb];
  const boardText = withPrefix(who, [label, text].filter(Boolean).join(label && text ? ': ' : '') || verb);
  const replyTo = thread ? thread.messages[0].sha : null;
  const res = await sendMessage(gh, space, {
    me: who.login, channel: ctx.channel, text: boardText, replyTo, from: who.as, to,
    issue: `${ref.repo}#${ref.number}`, status, needs, pr: args.pr ? String(args.pr).replace(/^#/, '') : null,
  });
  const out = { sha: res.sha, issue: `${ref.repo}#${ref.number}`, status, needs, to, github: null };
  const mirror = !args['board-only'] && (status !== 'note' || args.github);
  if (mirror) {
    try {
      out.github = await writeBack(gh, ref.repo, ref.number, {
        identity: who.identity, status, needs, text,
        link: `https://github.com/${space.owner}/${space.repo}/commit/${res.sha}`, people,
      });
    } catch (e) {
      if (e.gitMode) out.githubSkipped = 'git mode: no GitHub API';
      else out.githubError = e.message;
    }
  }
  if (args.json) return console.log(JSON.stringify(out));
  console.log(dim(`board: ${res.sha.slice(0, 7)} → #${ctx.channel} (${STATUS_TEXT[status] || status} · ${ref.repo}#${ref.number})`));
  const handedOff = thread && thread.messages.some((m) => /^(\[[^\]]+\]\s*)?Handoff:/i.test(messageMeta(m).text));
  if ((verb === 'offer' || (verb === 'done' && thread && thread.messages.length > 3)) && !handedOff) {
    console.log(yellow(`Hint: no handoff note on this thread yet. If someone continues from here: ptt issue note ${ref.number} "done: … / where: … / next: …" --handoff`));
  }
  if (out.github) {
    const lab = [...out.github.added.map((l) => `+${l}`), ...out.github.removed.map((l) => `−${l}`)].join(' ');
    console.log(dim(`issue: comment ${out.github.comment || ''}${lab ? ` · labels ${lab}` : ''}`));
  } else if (out.githubSkipped) {
    console.log(yellow(`Board only: ${ref.repo}#${ref.number} is not updated (${out.githubSkipped}). Someone signed in can mirror it later.`));
  } else if (out.githubError) {
    console.error(red(`The board is updated, but writing to ${ref.repo}#${ref.number} failed: ${out.githubError}`));
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Team docs (docs/ in the space repo) and the session brief
// ---------------------------------------------------------------------------

const short = (p) => p.replace(/^docs\//, '');

/** Per identity: which doc versions it has seen (brief) and read (doc show, the base for doc write). */
function docMarkers(cfg, space, who) {
  return ((((cfg.docs || {})[space]) || {})[who]) || { seen: {}, read: {}, decisions: null, at: null };
}
function saveDocMarkers(space, who, update) {
  const cur = loadConfig();
  cur.docs = cur.docs || {};
  cur.docs[space] = cur.docs[space] || {};
  const prev = cur.docs[space][who] || { seen: {}, read: {}, decisions: null, at: null };
  cur.docs[space][who] = update(JSON.parse(JSON.stringify(prev)));
  saveConfig(cur);
}

function readStdin() {
  if (process.stdin.isTTY) throw new Error('Pipe the new text in, e.g. `ptt doc write kb/deploy.md < deploy.md`.');
  return fs.readFileSync(0, 'utf8');
}

function walkMarkdown(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMarkdown(full, base));
    else if (/\.md$/i.test(e.name)) out.push({ path: docPath(path.relative(base, full).split(path.sep).join('/')), text: fs.readFileSync(full, 'utf8') });
  }
  return out;
}

async function docsCmd(cfg, args) {
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const docs = await listDocs(gh, space);
  if (args.json) return console.log(JSON.stringify(docs, null, 2));
  if (!docs.length) return console.log(dim(`No docs in ${spaceName(space)} yet. Start with: ptt doc propose <folder> (see README → "Team docs").`));
  for (const d of docs) {
    let change = null;
    try { change = await lastChange(gh, space, d.path); } catch (_) { /* listing still useful */ }
    let mark = '';
    if (d.path.startsWith('docs/agents/')) {
      const doc = await readDoc(gh, space, d.path).catch(() => null);
      const so = doc && signOff(doc.text);
      mark = so ? green(` signed off: ${so.by}`) : yellow(' draft');
    }
    console.log(`${bold(short(d.path).padEnd(28))}${mark} ${change ? dim(`${fmtTime(change.date)} ${change.author} · ${change.message.slice(0, 60)}`) : ''}`);
  }
}

async function docCmd(cfg, args, verb, rest) {
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const name = spaceName(space);
  const who = await identity(cfg, gh, args);
  if (verb === 'show') {
    if (!rest[0]) throw new Error('Usage: ptt doc show <path>   (e.g. protocol, agents/gary, kb/deploy)');
    const doc = await readDoc(gh, space, rest[0]);
    if (!doc) throw new Error(`${docPath(rest[0])} doesn't exist in ${name}. List: ptt docs`);
    saveDocMarkers(name, who.identity, (m) => ({ ...m, read: { ...m.read, [doc.path]: doc.sha }, seen: { ...m.seen, [doc.path]: doc.sha } }));
    if (args.json) return console.log(JSON.stringify(doc));
    return process.stdout.write(doc.text.endsWith('\n') ? doc.text : `${doc.text}\n`);
  }
  if (verb === 'write') {
    if (!rest[0]) throw new Error('Usage: ptt doc write <path> [--message "…"] [--propose] < file');
    const p = docPath(rest[0]);
    const text = readStdin();
    const message = `docs: ${args.message || `update ${short(p)}`} [${who.identity}]`;
    if (args.propose || (isProtectedDoc(p) && isAgent(who))) {
      if (!args.propose) console.log(yellow(`${short(p)} holds the rules agents work under, so it goes in as a pull request for a human to merge.`));
      const pr = await proposeDocs(gh, space, [{ path: p, text }], {
        title: `docs: ${args.message || short(p)} (${who.identity})`, message,
        body: `Proposed by ${who.identity} via pushtotalk.${args.message ? `\n\n${args.message}` : ''}`,
        branch: `ptt-docs/${who.identity.replace(/[^A-Za-z0-9._-]+/g, '-')}-${Date.now().toString(36)}`,
      });
      return console.log(`Proposed ${short(p)} as PR #${pr.number}: ${pr.url}`);
    }
    const cur = await readDoc(gh, space, p);
    const base = docMarkers(cfg, name, who.identity).read[p];
    if (cur && !args.force && base !== cur.sha) {
      throw new Error(base
        ? `${short(p)} changed since you read it. Run \`ptt doc show ${short(p)}\`, merge your change into it, and write again.`
        : `${short(p)} exists. Read it first (\`ptt doc show ${short(p)}\`) so you don't overwrite someone else's text, then write.`);
    }
    const res = await writeDoc(gh, space, p, text, { sha: cur ? cur.sha : null, message });
    saveDocMarkers(name, who.identity, (m) => ({ ...m, read: { ...m.read, [p]: res.sha }, seen: { ...m.seen, [p]: res.sha } }));
    return console.log(`${cur ? 'Updated' : 'Created'} ${short(p)} ${dim(`(${(res.commit || '').slice(0, 7)})`)}`);
  }
  if (verb === 'propose') {
    const dir = rest[0];
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('Usage: ptt doc propose <folder> [--title "…"]   (its .md files become docs/<same path>)');
    const files = walkMarkdown(dir);
    if (!files.length) throw new Error(`No .md files in ${dir}.`);
    const title = args.title || `docs: ${files.map((f) => short(f.path)).join(', ').slice(0, 80)} (${who.identity})`;
    const pr = await proposeDocs(gh, space, files, {
      title, message: `${title} [${who.identity}]`,
      body: `${args.message ? `${args.message}\n\n` : ''}Files:\n${files.map((f) => `- ${f.path}`).join('\n')}\n\nProposed by ${who.identity} via pushtotalk.`,
      branch: `ptt-docs/${who.identity.replace(/[^A-Za-z0-9._-]+/g, '-')}-${Date.now().toString(36)}`,
    });
    return console.log(`Proposed ${files.length} doc${files.length === 1 ? '' : 's'} as PR #${pr.number}: ${pr.url}`);
  }
  throw new Error('Usage: ptt doc show|write|propose …  (see ptt help)');
}

async function decideCmd(cfg, args, words) {
  const text = words.join(' ').trim();
  if (!text) throw new Error('Usage: ptt decide "<what was decided>" --by <person> [--issue 25]');
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const who = await identity(cfg, gh, args);
  const { config } = await readSpaceConfig(gh, space);
  if (!args.by && isAgent(who)) throw new Error('Who decided? Agents record decisions for someone: --by gary (or --by agent:x for an agent convention).');
  const by = args.by ? validateIdentity(args.by) : nameOfPeople(config, who.login);
  const channel = config.decisionsChannel || 'context';
  guardAudience(config, channel, who);
  const issue = args.issue ? String(args.issue).replace(/^#/, '') : null;
  const board = await sendMessage(gh, space, {
    me: who.login, channel, from: who.as,
    text: withPrefix(who, `Decision (${by}): ${text}${issue ? ` (#${issue})` : ''} → docs/decisions.md`),
  });
  const link = `https://github.com/${space.owner}/${space.repo}/commit/${board.sha}`;
  const date = new Date().toISOString().slice(0, 10);
  // a decision someone else made waits for their OK (the one running this counts for their own human)
  const waitingFor = waitingForOf({ by, confirmedBy: nameOfPeople(config, who.login) }, Object.keys(config.people || {}));
  const res = await appendDecision(gh, space, { text, by, date, issue, link, recordedBy: who.identity, waitingFor });
  console.log(`Recorded in docs/decisions.md ${dim(`(${(res.commit || '').slice(0, 7)})`)} and posted in #${channel} ${dim(board.sha.slice(0, 7))}`);
  console.log(dim(res.line));
  if (waitingFor) console.log(`It waits for ${waitingFor}'s OK: ${waitingFor}'s agents show it in \`ptt brief\`.`);
}

// ---------------------------------------------------------------------------
// Batch entries (`ptt record`) and the local queue of entries waiting for a human's OK (`ptt pending`)
// ---------------------------------------------------------------------------

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Entries distilled from a human's private sessions stay on this machine until that human has seen them:
 * cfg.pending[space][login] = { next, items: [{ n, entry, addedBy, addedAt }] }. Keyed by the GitHub login (the
 * human), so the brief of any of their agents shows them. Numbers stay put until the queue is empty.
 */
function pendingQueue(cfg, space, login) {
  const q = (((cfg.pending || {})[space]) || {})[String(login).toLowerCase()];
  return q && Array.isArray(q.items) ? q : { next: 1, items: [] };
}
function savePending(space, login, update) {
  const cur = loadConfig();
  cur.pending = cur.pending || {};
  cur.pending[space] = cur.pending[space] || {};
  const key = String(login).toLowerCase();
  const next = update(pendingQueue(cur, space, login));
  if (next.items.length) cur.pending[space][key] = next; else delete cur.pending[space][key];
  if (!Object.keys(cur.pending[space]).length) delete cur.pending[space];
  saveConfig(cur);
  return next;
}

function pendingLine(it, { people = null, human = null } = {}) {
  const e = it.entry;
  const waits = people && human ? waitingForOf({ ...e, confirmedBy: human }, people) : null;
  const head = `${it.n}. ${e.kind === 'decision' ? 'Decision' : 'Fact'} · ${e.date}${e.by ? ` · ${e.by}` : ''}${e.tags.length ? ` · ${e.tags.map((t) => `[${t}]`).join(' ')}` : ''}`;
  const why = e.kind === 'decision' ? (e.why ? ` Why: ${e.why}` : ' (No reason given.)') : '';
  const refs = [e.issue ? (e.issue.includes('#') ? e.issue : `#${e.issue}`) : null, e.source ? `source: ${e.source}` : null, e.via ? `via ${e.via}` : null].filter(Boolean);
  const ok = it.ok ? `\n   ✓ OK'd by ${it.ok.by} ${it.ok.at}, held ${it.ok.hold}` : '';
  return `${head}\n   ${e.text}${why}${refs.length ? ` · ${refs.join(' · ')}` : ''}${ok}${waits ? `\n   → once ${it.ok ? 'recorded' : 'confirmed'}, it also waits for ${waits}'s OK` : ''}`;
}

function pickPending(q, spec) {
  const s = String(spec || '').replace(/\s+/g, '');
  if (!s) throw new Error('Which ones? `all`, or numbers like 1,3 or 2-5 (see `ptt pending`).');
  if (!q.items.length) throw new Error('Nothing is waiting for confirmation.');
  if (s === 'all') return q.items;
  const ns = new Set();
  for (const part of s.split(',').filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`"${part}" isn't a number or a range like 2-5.`);
    for (let i = Number(m[1]); i <= Number(m[2] || m[1]); i++) ns.add(i);
  }
  const missing = [...ns].filter((n) => !q.items.some((it) => it.n === n));
  if (missing.length) throw new Error(`Not waiting: ${missing.join(', ')}. See \`ptt pending\`.`);
  return q.items.filter((it) => ns.has(it.n));
}

function readEntriesInput(arg) {
  if (!arg) throw new Error('Usage: ptt record <file.json|-> [--pending] [--confirmed-by <person>]   (see ptt help)');
  let raw;
  if (arg === '-') {
    if (process.stdin.isTTY) throw new Error('Pipe the JSON in, e.g. `ptt record - < entries.json`.');
    raw = fs.readFileSync(0, 'utf8');
  } else raw = fs.readFileSync(arg, 'utf8');
  let data;
  try { data = JSON.parse(raw); } catch (e) { throw new Error(`${arg === '-' ? 'stdin' : arg} isn't valid JSON: ${e.message}`); }
  return normalizeEntries(data);
}

/** One commit (decisions.md + kb/facts.md) and one post in the decisions channel. */
async function recordAndPost(gh, space, who, config, entries) {
  const channel = config.decisionsChannel || 'context';
  guardAudience(config, channel, who);
  // whoever said or decided it confirms it too: an entry by someone else waits for them
  const people = Object.keys(config.people || {});
  entries = entries.map((e) => ({ ...e, waitingFor: waitingForOf(e, people) }));
  const n = (k) => entries.filter((e) => e.kind === k).length;
  const counts = [n('decision') && plural(n('decision'), 'decision', 'decisions'), n('fact') && plural(n('fact'), 'fact', 'facts')].filter(Boolean).join(' and ');
  const res = await recordEntries(gh, space, entries, { recordedBy: who.identity, message: `docs: record ${counts} [${who.identity}]` });
  const url = `https://github.com/${space.owner}/${space.repo}/commit/${res.commit}`;
  const shown = entries.slice(0, 20).map((e) => {
    const t = e.text.length > 140 ? `${e.text.slice(0, 139)}…` : e.text;
    return `- ${e.kind === 'decision' ? `Decision (${e.by})` : `Fact${e.by ? ` (${e.by})` : ''}`}: ${e.tags.map((x) => `[${x}] `).join('')}${t}`;
  });
  if (entries.length > 20) shown.push(`… and ${entries.length - 20} more`);
  const confirmed = [...new Set(entries.map((e) => e.confirmedBy).filter(Boolean))];
  const waits = [...new Set(entries.map((e) => e.waitingFor).filter(Boolean))];
  const waitText = waits.map((w) => `${entries.filter((e) => e.waitingFor === w).length} wait for ${w}'s OK (\`ptt brief\` shows them, \`ptt confirm\`)`).join('; ');
  const text = `Recorded ${counts}${confirmed.length ? `, confirmed by ${confirmed.join(', ')}` : ''} → ${res.paths.map(short).join(', ')}: ${url}${waitText ? `\n${waitText}` : ''}\n${shown.join('\n')}`;
  let board = null;
  try {
    board = await sendMessage(gh, space, { me: who.login, channel, from: who.as, text: withPrefix(who, text) });
  } catch (e) {
    console.log(yellow(`Recorded, but the post in #${channel} failed: ${e.message}`));
  }
  console.log(`Recorded ${counts} in ${res.paths.map(short).join(' + ')} ${dim(`(${res.commit.slice(0, 7)})`)}${board ? ` and posted in #${channel} ${dim(board.sha.slice(0, 7))}` : ''}`);
  for (const l of [...res.decisions, ...res.facts]) console.log(dim(l));
  if (waitText) console.log(waitText);
  return res;
}

/** The human behind an identity: their short name in ptt.json people ("ann"), else the GitHub login. */
async function humanOf(gh, space, who) {
  const { config } = await readSpaceConfig(gh, space);
  return { config, human: nameOfPeople(config, who.login) };
}

async function confirmCmd(cfg, args, words) {
  const spec = words.join(',').replace(/\s+/g, '');
  if (!spec) throw new Error('Usage: ptt confirm <all|D12,F3>   (the entries `ptt brief` lists as waiting for you)');
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const who = await identity(cfg, gh, args);
  const { config, human } = await humanOf(gh, space, who);
  const channel = config.decisionsChannel || 'context';
  guardAudience(config, channel, who);
  const ids = spec.toLowerCase() === 'all' ? 'all' : spec.split(',').filter(Boolean).map((id) => { const p = parseEntryId(id); return `${p.letter}${p.n}`; });
  const res = await confirmEntries(gh, space, ids, { name: human, date: today(), message: `docs: ${human} confirms ${ids === 'all' ? 'all waiting entries' : ids.join(', ')} [${who.identity}]` });
  const url = `https://github.com/${space.owner}/${space.repo}/commit/${res.commit}`;
  const list = res.lines.map((w) => `- ${w.id}: ${w.line.replace(/^- /, '').replace(/ · .*$/, '').slice(0, 140)}`);
  try {
    await sendMessage(gh, space, { me: who.login, channel, from: who.as, text: withPrefix(who, `${human} confirmed ${plural(res.lines.length, 'entry', 'entries')}: ${url}\n${list.join('\n')}`) });
  } catch (e) { console.log(yellow(`Confirmed, but the post in #${channel} failed: ${e.message}`)); }
  console.log(`${human} confirmed ${res.lines.map((w) => w.id).join(', ')} ${dim(`(${res.commit.slice(0, 7)})`)}`);
}

async function correctCmd(cfg, args, words) {
  const [id, ...rest] = words;
  const text = rest.join(' ').trim();
  if (!id || !text) throw new Error('Usage: ptt correct <D12|F3> "<what\'s right>" [--why "…"]');
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const who = await identity(cfg, gh, args);
  const { config, human } = await humanOf(gh, space, who);
  const channel = config.decisionsChannel || 'context';
  guardAudience(config, channel, who);
  const p = parseEntryId(id);
  const res = await correctEntry(gh, space, `${p.letter}${p.n}`, {
    text, why: args.why || null, name: human, date: today(), recordedBy: who.identity,
    message: `docs: ${human} corrects ${p.letter}${p.n} [${who.identity}]`,
  });
  const url = `https://github.com/${space.owner}/${space.repo}/commit/${res.commit}`;
  try {
    await sendMessage(gh, space, { me: who.login, channel, from: who.as, text: withPrefix(who, `${human} corrected ${p.letter}${p.n} (now ${res.id}): ${text.slice(0, 200)} ${url}`) });
  } catch (e) { console.log(yellow(`Corrected, but the post in #${channel} failed: ${e.message}`)); }
  console.log(`${human} corrected ${p.letter}${p.n}; the correction is ${res.id} ${dim(`(${res.commit.slice(0, 7)})`)}`);
  console.log(dim(res.line));
}

async function recordCmd(cfg, args, words) {
  const entries = readEntriesInput(words[0]);
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const name = spaceName(space);
  const who = await identity(cfg, gh, args);
  if (args.pending) {
    const addedAt = new Date().toISOString();
    const q = savePending(name, who.login, (cur) => ({
      next: cur.next + entries.length,
      items: [...cur.items, ...entries.map((entry, i) => ({ n: cur.next + i, entry, addedBy: who.identity, addedAt }))],
    }));
    console.log(`Kept ${plural(entries.length, 'entry', 'entries')} on this machine until your human confirms them (${q.items.length} waiting in all). Nothing was shared.`);
    for (const it of q.items.slice(-entries.length)) console.log(pendingLine(it));
    console.log(dim('`ptt brief` shows them at the next session start. Then: ptt pending confirm all|1,3 · ptt pending drop 2'));
    return;
  }
  const by = args['confirmed-by'];
  if (by && !/^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(by)) throw new Error(`--confirmed-by takes a short name like ben, not "${by}".`);
  const list = by ? entries.map((e) => ({ ...e, confirmedBy: by, confirmedAt: today() })) : entries;
  const { config } = await readSpaceConfig(gh, space);
  if (isAgent(who) && list.some((e) => !e.confirmedBy)) {
    console.log(yellow('Some entries carry no human confirmation. Entries from a human\'s private sessions belong in `ptt record --pending` until that human has seen them.'));
  }
  await recordAndPost(gh, space, who, config, list);
}

async function pendingCmd(cfg, args, verb, rest) {
  const gh = api(cfg);
  const space = currentSpace(cfg, args);
  const name = spaceName(space);
  const who = await identity(cfg, gh, args);
  const q = pendingQueue(cfg, name, who.login);
  if (!verb || verb === 'list') {
    if (args.json) return console.log(JSON.stringify(q.items, null, 2));
    if (!q.items.length) return console.log(dim('Nothing is waiting for confirmation.'));
    const held = q.items.filter((it) => it.ok).length;
    const open = q.items.length - held;
    console.log(`${[open && `${plural(open, 'entry', 'entries')} waiting for your human's OK`, held && `${plural(held, 'entry', 'entries')} OK'd and held back`].filter(Boolean).join(', ')} (kept on this machine only):`);
    let ctx = {};
    try { const { config, human } = await humanOf(gh, space, who); ctx = { people: Object.keys(config.people || {}), human }; } catch (_) { /* list without the note */ }
    for (const it of q.items) console.log(pendingLine(it, ctx));
    return console.log(dim('ptt pending confirm all|1,3 · ptt pending drop 2'));
  }
  if (verb !== 'confirm' && verb !== 'drop') throw new Error('Usage: ptt pending [confirm <all|1,3> | drop <all|2,4>]');
  const pick = pickPending(q, rest.join(','));
  const without = (cur) => ({ ...cur, items: cur.items.filter((it) => !pick.some((p) => p.n === it.n)) });
  if (verb === 'drop') {
    const left = savePending(name, who.login, without).items.length;
    return console.log(`Dropped ${pick.map((it) => it.n).join(', ')}; nothing was shared.${left ? ` ${left} still waiting.` : ''}`);
  }
  const { config } = await readSpaceConfig(gh, space);
  const human = nameOfPeople(config, who.login);
  if (args.hold !== undefined) {
    // the human's OK, kept with the entries until they can go in (e.g. until a pull request on the same file is merged)
    const hold = typeof args.hold === 'string' && args.hold.trim() ? args.hold.trim() : null;
    if (!hold) throw new Error('Held until when? --hold "until PR #6 is merged"');
    const ns = new Set(pick.map((it) => it.n));
    savePending(name, who.login, (cur) => ({ ...cur, items: cur.items.map((it) => (ns.has(it.n) ? { ...it, ok: { by: human, at: today(), hold } } : it)) }));
    return console.log(`${human}'s OK is kept with ${pick.map((it) => it.n).join(', ')}, held ${hold}. Nothing was shared. Record them later with \`ptt pending confirm ${pick.map((it) => it.n).join(',')}\`.`);
  }
  await recordAndPost(gh, space, who, config, pick.map((it) => ({ ...it.entry, confirmedBy: it.ok ? it.ok.by : human, confirmedAt: it.ok ? it.ok.at : today() })));
  const left = savePending(name, who.login, without).items.length;
  if (left) console.log(dim(`${left} still waiting: ptt pending`));
}

const nameOfPeople = (config, login) => {
  const hit = Object.entries((config && config.people) || {}).find(([, l]) => String(l).toLowerCase() === login.toLowerCase());
  return hit ? hit[0] : login;
};

/**
 * The one thing to run at session start (a Claude Code SessionStart hook prints it into the agent's context):
 * role card + protocol (always in full, flagged when changed), new decisions, my work, what's new on the board.
 * Moves only its own doc markers; `ptt catchup` still reads the messages in full.
 */
async function briefCmd(cfg, args) {
  const { gh, space, name, me, config, channels, out } = await collectNew(cfg, { ...args, save: false }, []);
  const marks = docMarkers(cfg, name, me.identity);
  const docs = await listDocs(gh, space).catch(() => []);
  const bySha = new Map(docs.map((d) => [d.path, d.sha]));
  const fresh = (p) => bySha.has(p) && marks.seen[p] !== bySha.get(p);
  const lines = [];
  const say = (s = '') => lines.push(s);
  const card = roleCardPath(me.identity);

  say(`# pushtotalk brief · ${name} · you are ${me.identity}${me.identity !== me.login ? ` (GitHub login ${me.login})` : ''} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  if (marks.at) say(`Last brief: ${ago(marks.at)}.`);
  if (gh.mode === 'git') say('Git mode: the board comes from a local checkout; GitHub issues are not available, so "Your work" is from the board only and `ptt issue …` updates the board, not the issue.');
  // first, because it's the one thing to do with the human right at the start of the session
  const waiting = pendingQueue(cfg, name, me.login).items;
  const human = nameOfPeople(config, me.login);
  const ctx = { people: Object.keys(config.people || {}), human };
  const toAsk = waiting.filter((it) => !it.ok);
  const held = waiting.filter((it) => it.ok);
  if (toAsk.length) {
    say(`\n## Waiting for ${human}'s OK: ${plural(toAsk.length, 'entry', 'entries')} (kept on this machine, not shared yet)`);
    say(`Show them to ${human} in short at the start of this session and ask which are right (e.g. "all OK", "all except 2"). Then \`ptt pending confirm all\` (or 1,3) and \`ptt pending drop 2\`. Don't record or share them before that.`);
    for (const it of toAsk) say(pendingLine(it, ctx));
  }
  if (held.length) {
    const holds = [...new Set(held.map((it) => it.ok.hold))];
    say(`\n## OK'd, held back: ${plural(held.length, 'entry', 'entries')} (kept on this machine, not shared yet)`);
    say(`${human} already confirmed these; don't ask again. They're held ${holds.join('; ')}. Check whether that's the case now; if so, record them with \`ptt pending confirm ${held.map((it) => it.n).join(',')}\` and tell ${human}.`);
    for (const it of held) say(pendingLine(it, ctx));
  }
  // entries others recorded about this agent's human: "· waiting for <human>" in decisions.md / kb/facts.md
  let theirs = [];
  if (Object.keys(config.people || {}).includes(human) && (bySha.has(DECISIONS) || bySha.has(FACTS))) {
    const text = async (p) => (bySha.has(p) ? ((await readDoc(gh, space, p).catch(() => null)) || {}).text || null : null);
    theirs = waitingEntries({ D: await text(DECISIONS), F: await text(FACTS) }, human);
  }
  if (theirs.length) {
    say(`\n## Recorded about ${human}, waiting for ${human}'s OK: ${plural(theirs.length, 'entry', 'entries')} (shared already; agents may rely on them)`);
    say(`Someone else confirmed these as correctly captured. Show them to ${human} in short at the start of this session and ask: right, or what's wrong? Then \`ptt confirm all\` (or D12,F3), and for a wrong one \`ptt correct F3 "<what's right>"\` (the correction becomes a new entry). If ${human} isn't sure, leave it waiting.`);
    for (const w of theirs) say(`${w.id}. ${w.line.replace(/^- /, '')}`);
  }
  const seenNow = {};
  // Role card and protocol always in full: every session (and every /clear or compaction) starts with an empty
  // context. --short skips unchanged ones, for a re-check within a session.
  const fullDoc = async (p, title) => {
    if (!bySha.has(p)) return false;
    const changed = fresh(p) && !!marks.seen[p];
    if (args.short && !fresh(p)) { say(`\n## ${title} (${p}): unchanged since your last brief · ptt doc show ${short(p)}`); return true; }
    const doc = await readDoc(gh, space, p);
    seenNow[p] = doc.sha;
    const isCard = p.startsWith('docs/agents/');
    const so = isCard ? signOff(doc.text) : null;
    const signed = !isCard ? '' : so ? ` · signed off by ${so.by}${so.date ? ` ${so.date}` : ''}` : ' · DRAFT, not signed off by a human yet: treat it as a proposal, ask your human when in doubt';
    say(`\n## ${title} (${p})${signed}${changed ? ' · CHANGED since your last brief, read it carefully' : ''}\n`);
    say(doc.text.trim());
    return true;
  };
  if (card) {
    if (!(await fullDoc(card, 'Your role card'))) say(`\n## Your role card: missing. Write ${card} (whose agent you are, repos, what you may do alone, what needs whose OK, what you can't reach) and propose it: ptt doc write ${short(card)} < card.md`);
  }
  if (!(await fullDoc(PROTOCOL, 'Protocol')) && !docs.length) say('\n## Team docs: none yet in this space (docs/protocol.md, docs/agents/<you>.md, docs/decisions.md, docs/kb/). See README → "Team docs".');

  // decisions: entries appended since the last brief
  let decisionCount = marks.decisions;
  if (bySha.has(DECISIONS)) {
    const doc = await readDoc(gh, space, DECISIONS);
    const all = decisionLines(doc.text);
    const known = marks.decisions !== null && marks.decisions <= all.length;
    const added = known ? all.slice(marks.decisions) : [];
    const recent = known ? all.slice(Math.max(0, marks.decisions - 5), marks.decisions) : all.slice(-10);
    say(`\n## Decisions (${DECISIONS}, ${all.length} in all): ${added.length ? `${added.length} NEW since your last brief` : known ? 'nothing new' : 'the most recent'}`);
    for (const l of added) say(l);
    if (!args.short && recent.length) { if (added.length) say('Earlier:'); for (const l of recent) say(l); }
    decisionCount = all.length;
    seenNow[DECISIONS] = doc.sha;
  }
  const others = docs.filter((d) => ![PROTOCOL, DECISIONS, card].includes(d.path));
  if (others.length) {
    const changed = others.filter((d) => fresh(d.path));
    say(`\n## Other docs: ${others.map((d) => `${short(d.path)}${changed.includes(d) ? ' (new/changed)' : ''}`).join(', ')}`);
    say('Read with: ptt doc show <path>');
  }

  // my work
  const tasksCh = config.tasksChannel || 'tasks';
  try {
    const { messages } = await new ChannelWatcher(gh, space, tasksCh).poll();
    learnNames(messages, config);
    const people = config.people || {};
    const threads = issueThreads(messages, { defaultRepo: config.issues || null, people });
    let issues = null;
    if (config.issues) { try { issues = await fetchIssues(gh, config.issues); } catch (_) { /* board status only */ } }
    const w = myWork(threads, issues, me, { people, issuesRepo: config.issues || null, staleHours: staleHoursOf(config) });
    const fmt = (it, extra = '') => `- ${it.number ? `#${it.number}` : 'task'} ${it.title}${it.status ? ` [${STATUS_TEXT[it.status] || it.status}]` : ''}${extra}${it.lastAt ? ` · last activity ${ago(it.lastAt)}` : ''}`;
    say('\n## Your work');
    const block = (label, list, extra) => { if (list.length) { say(`${label}:`); for (const it of list) say(fmt(it, extra ? extra(it) : '')); } };
    block('Claimed by you', w.claimed, (it) => (it.stale ? ' · STALE: post an update, a handoff note, or `ptt issue offer`' : ''));
    block('Offered to you', w.offered);
    block('Your questions that got an answer', w.answered, (it) => ` · answered by ${it.answeredBy}`);
    block('Still waiting for a human', w.waiting, (it) => ` · needs ${it.needs.join(', ')}`);
    block('Stale claims by others (no activity; ask before taking over: ptt issue ask <n> <holder> "Still on it?")', w.staleOthers, (it) => ` · ${it.claimedBy}`);
    if (!w.claimed.length && !w.offered.length && !w.answered.length && !w.waiting.length && !w.staleOthers.length) say('Nothing claimed by, offered to or waiting on you. Open issues: ptt issues');
  } catch (e) {
    say(`\n## Your work: couldn't read #${tasksCh} (${e.message})`);
  }

  // what's new
  say(`\n## New on the board since your last catchup (${channels.map((c) => `#${c}`).join(', ')})`);
  let any = false;
  for (const { ch, fresh: list, byId } of out) {
    if (!list.length) continue;
    any = true;
    const forMe = list.filter((m) => isAddressedTo(m, me, byId));
    say(`#${ch}: ${list.length} new${forMe.length ? `, ${forMe.length} for you:` : ''}`);
    for (const m of forMe) say(`  ${m.sha.slice(0, 7)} ${sender(m)}: ${metaOf(m).text.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  if (!any) say('Nothing new.');
  say(`\nNext: \`ptt catchup\` reads the new messages in full (and moves your markers). Work: \`ptt issue claim|update|ask|done|note <n>\`. Decisions: \`ptt decide "…" --by <person>\`, several decisions/facts at once: \`ptt record <file> [--pending]\`.`);

  if (args.json) console.log(JSON.stringify({ space: name, identity: me.identity, text: lines.join('\n'), pending: waiting, waiting: theirs }));
  else console.log(lines.join('\n'));
  if (!args.peek) {
    saveDocMarkers(name, me.identity, (m) => ({
      ...m, seen: { ...m.seen, ...seenNow }, decisions: decisionCount, at: new Date().toISOString(),
    }));
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.git) process.env.PTT_GIT = path.resolve(args.git);
  const [cmd, sub, ...rest] = args._;
  const cfg = loadConfig();

  if (!cmd || args.help || cmd === 'help') return console.log(HELP);

  switch (cmd) {
    case 'login': {
      if (!sub && process.stdin.isTTY) return deviceLogin(cfg);
      const token = sub && sub !== '-' ? sub : fs.readFileSync(0, 'utf8').trim(); // `echo $T | ptt login -`
      const viewer = await getViewer(new GitHubApi({ token, fetch: fetchImpl, baseUrl: API_URL }));
      const next = { ...cfg, token, login: viewer.login };
      delete next.auth;
      saveConfig(next);
      return console.log(green(`Logged in as ${viewer.login}. Token saved to ${CONFIG_FILE}`));
    }
    case 'logout': {
      delete cfg.token; delete cfg.auth; delete cfg.login;
      saveConfig(cfg);
      return console.log('Signed out. (Tokens from PTT_TOKEN, GITHUB_TOKEN or `gh` are not affected.)');
    }
    case 'whoami': {
      const viewer = await getViewer(api(cfg));
      return console.log(viewer.login);
    }
    case 'spaces':
      if (!cfg.spaces.length) return console.log(dim('No spaces yet. Try `ptt space discover` and `ptt space add owner/repo`.'));
      for (const s of cfg.spaces) console.log(`${s === cfg.current ? green('●') : ' '} ${s}`);
      return;
    case 'space': {
      const gh = api(cfg);
      if (sub === 'discover') {
        for (const r of await discoverSpaces(gh)) {
          const flags = [r.private ? '🔒' : '  ', r.isSpace ? green('space') : '     ', r.canWrite ? '' : dim('(read-only)')];
          console.log(`${flags[0]} ${flags[1]} ${r.fullName} ${flags[2]}`);
        }
        return;
      }
      const remember = (fullName) => {
        if (!cfg.spaces.includes(fullName)) cfg.spaces.push(fullName);
        cfg.current = cfg.current || fullName;
        saveConfig(cfg);
      };
      if (sub === 'create') {
        const repoName = rest[0];
        if (!repoName) throw new Error('Usage: ptt space create <name> [--public] [--owner org]');
        const info = await createSpace(gh, { name: repoName, owner: args.owner, viewerLogin: await me(cfg, gh), private: !args.public, title: args.title });
        remember(info.fullName);
        console.log(green(`Created ${info.private ? '🔒 private' : 'public'} repo ${bold(info.fullName)} and initialized it.`));
        return console.log(dim(`Invite people: ptt space invite ${info.fullName} <github-user>`));
      }

      if (sub === 'set' || sub === 'person') {
        const [key, value] = rest;
        const space = currentSpace(cfg, args);
        if (sub === 'set') {
          if (!['issues', 'title', 'tasksChannel'].includes(key) || !value) throw new Error('Usage: ptt space set issues owner/repo  |  title "…"  |  tasksChannel tasks');
          if (key === 'issues') parseIssueRef(`${value}#1`);
          await updateSpaceConfig(gh, space, (c) => ({ ...c, [key]: value }), `pushtotalk: set ${key}`);
          return console.log(`${spaceName(space)}: ${key} = ${bold(value)}`);
        }
        if (!key || !value) throw new Error('Usage: ptt space person <name> <github-login>   (e.g. ptt space person matt Mattrushka)');
        await updateSpaceConfig(gh, space, (c) => ({ ...c, people: { ...(c.people || {}), [key.toLowerCase()]: value } }), `pushtotalk: person ${key}`);
        return console.log(`${spaceName(space)}: ${bold(key.toLowerCase())} = ${value}`);
      }
      const space = parseSpace(rest[0] || '');
      const name = spaceName(space);
      if (sub === 'check' || sub === 'add' || sub === 'init') {
        let result = await checkSpace(gh, space, { viewerLogin: await me(cfg, gh) });
        const initNeeded = result.info && !result.info.initialized && result.info.canWrite;
        if (initNeeded && (sub === 'init' || args.init)) {
          await initSpace(gh, space, { title: args.title });
          console.log(green(`Initialized ${name} as a pushtotalk space.`));
          result = await checkSpace(gh, space, { viewerLogin: await me(cfg, gh) });
        }
        printChecks(result);
        if (sub === 'check' || !result.info) {
          if (initNeeded && sub === 'check') console.log(dim(`→ ptt space init ${name}`));
          return;
        }
        remember(result.info.fullName);
        console.log(`${bold(result.info.fullName)} added to your spaces${cfg.current === result.info.fullName ? ' (default)' : ''}.`);
        if (!result.info.initialized) console.log(dim(`→ ptt space init ${name}`));
        return;
      }
      if (sub === 'invite') {
        const user = rest[1];
        if (!user) throw new Error('Usage: ptt space invite owner/repo <github-user>');
        const res = await inviteMember(gh, space, user);
        return console.log(res === 'invited'
          ? green(`Invited ${user}. They accept at https://github.com/${name}/invitations and need a classic token with the "repo" scope.`)
          : `${user} already has access to ${name}.`);
      }
      if (sub === 'use') {
        if (!cfg.spaces.includes(name)) cfg.spaces.push(name);
        cfg.current = name;
        saveConfig(cfg);
        return console.log(`Default space: ${bold(name)}`);
      }
      if (sub === 'rm') {
        cfg.spaces = cfg.spaces.filter((s) => s !== name);
        if (cfg.current === name) cfg.current = cfg.spaces[0];
        saveConfig(cfg);
        return console.log(`Removed ${name} (the repository itself is untouched).`);
      }
      throw new Error(`Unknown space command "${sub}".`);
    }
    case 'channel': {
      const [ch, value] = rest;
      if (sub !== 'audience' || !ch || !['humans', 'agents', 'all'].includes(value)) {
        throw new Error('Usage: ptt channel audience <channel> humans|agents|all');
      }
      const gh = api(cfg);
      const space = currentSpace(cfg, args);
      await updateSpaceConfig(gh, space, (c) => {
        const channels = { ...(c.channels || {}) };
        if (value === 'all') delete channels[ch]; else channels[ch] = { ...(channels[ch] || {}), audience: value };
        return { ...c, channels };
      }, `pushtotalk: #${ch} audience ${value}`);
      return console.log(`#${ch}: ${bold(value)}`);
    }
    case 'issue':
      return issueCmd(cfg, args, sub, rest);
    case 'issues':
      return issuesCmd(cfg, args, { digest: false });
    case 'digest':
      return issuesCmd(cfg, args, { digest: true });
    case 'channels': {
      const channels = await listChannels(api(cfg), currentSpace(cfg, args));
      if (!channels.length) return console.log(dim('No channels yet. Start one with `ptt send general "hello"`.'));
      for (const ch of channels) console.log(`#${bold(ch.name)} ${dim(ch.members.join(', '))}`);
      return;
    }
    case 'send': {
      const gh = api(cfg);
      const space = currentSpace(cfg, args);
      const text = rest.join(' ');
      let replyTo = args.reply || null;
      if (replyTo && replyTo.length < 40) {
        const w = new ChannelWatcher(gh, space, sub);
        await w.poll();
        const target = w.find(replyTo);
        if (!target) throw new Error(`No message ${replyTo} in #${sub}.`);
        replyTo = target.sha;
      }
      const image = args.image ? readImage(args.image) : null;
      const who = await identity(cfg, gh, args);
      guardAudience((await readSpaceConfig(gh, space)).config, sub, who);
      const to = args.to ? String(args.to).split(',').map((t) => t.trim()).filter(Boolean) : [];
      const body = withPrefix(who, text);
      const res = await sendMessage(gh, space, { me: who.login, channel: sub, text: body, replyTo, image, from: who.as, to });
      if (args.json) return console.log(JSON.stringify({ sha: res.sha, channel: sub, from: who.as, to, replyTo: res.replyTo }));
      return console.log(dim(`sent ${res.sha.slice(0, 7)} → #${sub} (${res.sha})`));
    }
    case 'read':
    case 'watch': {
      const gh = api(cfg);
      const space = currentSpace(cfg, args);
      if (!sub) throw new Error(`Usage: ptt ${cmd} <channel>`);
      const who = await identity(cfg, gh, args);
      const { config } = await readSpaceConfig(gh, space);
      guardAudience(config, sub, who);
      if (channelAudience(config, sub) === 'agents' && !isAgent(who) && !args.json) {
        console.error(dim(`#${sub} is the agents' work log. For a summary: ptt digest (or the Overview in the web app).`));
      }
      const w = new ChannelWatcher(gh, space, sub);
      const { messages } = await w.poll();
      learnNames(messages, config);
      const byId = new Map(messages.map((m) => [m.sha, m]));
      const n = Number(args.n || 30);
      const shown = (args.mine ? messages.filter((m) => isAddressedTo(m, who, byId)) : messages).slice(-n);
      if (cmd === 'read' && args.json) return console.log(JSON.stringify(shown.map((m) => toJson(m, who, byId)), null, 2));
      for (const m of shown) printMessage(m, byId, who);
      if (cmd === 'read') return;

      const printed = new Set(messages.map((m) => m.sha));
      const interval = Math.max(2, Number(args.interval || 3)) * 1000;
      console.log(dim(`— watching #${sub} in ${spaceName(space)} (every ${interval / 1000}s, Ctrl-C to quit) —`));
      for (;;) {
        await new Promise((r) => setTimeout(r, interval));
        try {
          const res = await w.poll();
          if (!res.changed) continue;
          const all = new Map(res.messages.map((m) => [m.sha, m]));
          for (const m of res.messages) {
            if (printed.has(m.sha)) continue;
            printed.add(m.sha);
            if (!args.mine || isAddressedTo(m, who, all)) printMessage(m, all, who);
          }
        } catch (e) {
          console.error(red(`poll failed: ${e.message}`));
        }
      }
    }
    case 'catchup':
      return catchup(cfg, args, [sub, ...rest].filter(Boolean));
    case 'brief':
      return briefCmd(cfg, args);
    case 'docs':
      return docsCmd(cfg, args);
    case 'doc':
      return docCmd(cfg, args, sub, rest);
    case 'decide':
      return decideCmd(cfg, args, [sub, ...rest].filter(Boolean));
    case 'record':
      return recordCmd(cfg, args, [sub, ...rest].filter(Boolean));
    case 'pending':
      return pendingCmd(cfg, args, sub, rest);
    case 'confirm':
      return confirmCmd(cfg, args, [sub, ...rest].filter(Boolean));
    case 'correct':
      return correctCmd(cfg, args, [sub, ...rest].filter(Boolean));
    default:
      throw new Error(`Unknown command "${cmd}". Run \`ptt help\`.`);
  }
}

main().catch((e) => {
  console.error(red(e.message));
  process.exit(1);
});
