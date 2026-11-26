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
} from '../core/ptt.js';
import { GITHUB_APP } from '../core/app-config.js';
import { createTokenAuth, startDeviceFlow, pollDeviceFlow, refreshDeviceToken } from '../core/auth.js';

const CONFIG_DIR = path.join(os.homedir(), '.config', 'pushtotalk');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const API_URL = process.env.PTT_API_URL || 'https://api.github.com'; // override only for local testing
const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2); const bold = c(1); const cyan = c(36); const yellow = c(33); const red = c(31); const green = c(32);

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
  ptt send <channel> <text...> [--image file] [--reply <sha>]
  ptt read <channel> [-n 30]
  ptt watch <channel> [--interval 3]

  Global: --space owner/repo  (overrides the default space)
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
      if (['init', 'help', 'public'].includes(key)) args[key] = true;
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

function api(cfg) {
  const envToken = process.env.PTT_TOKEN || process.env.GITHUB_TOKEN;
  if (!envToken && cfg.auth && GITHUB_APP.clientId) {
    return new GitHubApi({ auth: appAuth(cfg), app: { slug: GITHUB_APP.slug }, fetch: fetchImpl, baseUrl: API_URL });
  }
  const token = resolveToken(cfg);
  if (!token) throw new Error('Not signed in. Run `ptt login` (or `ptt login <token>`, or set PTT_TOKEN).');
  return new GitHubApi({ token, fetch: fetchImpl, baseUrl: API_URL });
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

function printMessage(m, byId) {
  const head = `${dim(m.sha.slice(0, 7))} ${dim(fmtTime(m.date))} ${cyan(bold(m.author))}${m.spoofed ? red(` (on ${m.branchUser}'s branch!)`) : ''}`;
  const lines = [];
  if (m.replyTo) {
    const parent = byId.get(m.replyTo);
    const snippet = parent ? `${parent.author}: ${parent.text.split('\n')[0].slice(0, 60)}` : m.replyTo.slice(0, 7);
    lines.push(dim(`  ↪ ${snippet}`));
  }
  if (m.text) lines.push(...m.text.split('\n').map((l) => `  ${l}`));
  if (m.image) lines.push(yellow(`  [image ${m.image}]`));
  console.log(`${head}\n${lines.join('\n')}`);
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

// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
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
      const res = await sendMessage(gh, space, { me: await me(cfg, gh), channel: sub, text, replyTo, image });
      return console.log(dim(`sent ${res.sha.slice(0, 7)} → #${sub}`));
    }
    case 'read':
    case 'watch': {
      const gh = api(cfg);
      const space = currentSpace(cfg, args);
      const w = new ChannelWatcher(gh, space, sub);
      const { messages } = await w.poll();
      const byId = new Map(messages.map((m) => [m.sha, m]));
      const n = Number(args.n || 30);
      for (const m of messages.slice(-n)) printMessage(m, byId);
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
            if (!printed.has(m.sha)) { printed.add(m.sha); printMessage(m, all); }
          }
        } catch (e) {
          console.error(red(`poll failed: ${e.message}`));
        }
      }
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run \`ptt help\`.`);
  }
}

main().catch((e) => {
  console.error(red(e.message));
  process.exit(1);
});
