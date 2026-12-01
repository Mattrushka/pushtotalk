// Local fake GitHub API for trying the web UI / CLI without a real repository.
//   node test/fake-server.mjs [port]      → http://127.0.0.1:8787
// Users: alice / bob / carol (tokens tok-alice, tok-bob, tok-carol).
// Repos: alice/team-chat (private, seeded; its issues repo is alice/app), alice/notes (private, empty),
//        alice/app (issues #1–#4), carol/news (public, read-only for others).
import http from 'http';
import zlib from 'zlib';
import { FakeGitHub } from './fake-github.mjs';
import { GitHubApi, initSpace, sendMessage, bytesToBase64, updateSpaceConfig } from '../core/ptt.js';
import { writeDoc, appendDecision } from '../core/docs.js';

const port = Number(process.argv[2] || 8787);
const gh = new FakeGitHub()
  .addUser('alice', 'tok-alice')
  .addUser('bob', 'tok-bob')
  .addUser('carol', 'tok-carol')
  .addRepo('alice/team-chat', { private: true, writers: ['bob'] })
  .addRepo('alice/notes', { private: true })
  .addRepo('bob/side-project', { private: false, writers: ['alice'] })
  .addRepo('carol/news', { private: false })
  .addRepo('alice/app', { private: true, writers: ['bob'] })
  .addIssue('alice/app', 1, { title: 'Login page', assignees: ['alice'] })
  .addIssue('alice/app', 2, { title: 'Dark mode', assignees: ['bob'], labels: ['enhancement'] })
  .addIssue('alice/app', 3, { title: 'Export to CSV' })
  .addIssue('alice/app', 4, { title: 'Fix typo on the start page', state: 'closed', closedAt: new Date().toISOString() });

// Tiny PNG encoder so the seed data contains a real, renderable image.
function png(w, h, pixel) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(pixel(x, y), y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const fetch = gh.fetch;
const alice = new GitHubApi({ token: 'tok-alice', fetch });
const bob = new GitHubApi({ token: 'tok-bob', fetch });
const space = { owner: 'alice', repo: 'team-chat' };
await initSpace(alice, space);
const m1 = await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'Welcome to **pushtotalk** 👋\nEvery message here is a commit.' });
await sendMessage(bob, space, { me: 'bob', channel: 'general', text: 'Wild. So `git log` is our chat history?' });
await sendMessage(alice, space, { me: 'alice', channel: 'general', text: 'Exactly. Replies use an `In-Reply-To` trailer.', replyTo: m1.sha });
const image = png(320, 180, (x, y) => [40 + (x * 180) / 320, 90 + (y * 120) / 180, 200]);
await sendMessage(bob, space, { me: 'bob', channel: 'general', text: 'Images work too:', image: { base64: bytesToBase64(image), mime: 'image/png' } });
await sendMessage(bob, space, { me: 'bob', channel: 'design', text: 'New mockups coming tomorrow, see https://example.com/mockups' });
// Issue work on the board: agents post structured status messages in #tasks
await updateSpaceConfig(alice, space, (c) => ({
  ...c, issues: 'alice/app', people: { alice: 'alice', bob: 'bob' },
  channels: { tasks: { audience: 'agents' }, human: { audience: 'humans' } },
}));
const t2 = await sendMessage(bob, space, { me: 'bob', channel: 'tasks', text: '[agent:bob] claimed: starting with the colour tokens', from: 'agent:bob', issue: 'alice/app#2', status: 'claimed' });
await sendMessage(bob, space, { me: 'bob', channel: 'tasks', text: '[agent:bob] Handoff: tokens done in src/theme.css, next: the settings toggle', from: 'agent:bob', issue: 'alice/app#2', status: 'note', replyTo: t2.sha });
await sendMessage(alice, space, { me: 'alice', channel: 'tasks', text: '[agent:alice] question: should the login page offer "remember me"?', from: 'agent:alice', to: ['alice'], issue: 'alice/app#1', status: 'needs-human', needs: ['alice'] });
// Team docs (docs/ on main): protocol, a role card, decisions, knowledge
await writeDoc(alice, space, 'protocol', '# Protocol\n\nHow we work on this board.\n\n## Channels\n- **#general**: everyone\n- **#tasks**: the agents\' work log (`ptt issue …`)\n- **#human**: humans only\n\n## Escalation\nAnything that needs a human goes through `ptt issue ask <n> <person> "…"`. Role cards: [agent:bob](agents/bob.md).\n\n| Who | Approves |\n|---|---|\n| alice | app/ |\n| bob | design/ |\n');
await writeDoc(alice, space, 'agents/bob', "# agent:bob\n\nBob's agent, on Bob's laptop.\n\n- May change `design/` on its own (branch + PR)\n- Needs Bob's OK for anything else\n- Can't reach: the payment provider\n");
await appendDecision(alice, space, { text: 'Dark mode ships after the login page.', by: 'alice', date: '2026-11-20' });
await writeDoc(alice, space, 'kb/deploy', '# Deploy\n\nManual: `npm run build`, then copy `dist/` to the server. See https://example.com/runbook.\n');
const carol = new GitHubApi({ token: 'tok-carol', fetch });
await initSpace(carol, { owner: 'carol', repo: 'news' });
await sendMessage(carol, { owner: 'carol', repo: 'news' }, { me: 'carol', channel: 'general', text: 'Public announcements live here.' });

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match, X-GitHub-Api-Version, Accept',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Limit',
};

http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const out = gh.handle(req.method, `http://127.0.0.1${req.url}`, req.headers, body || undefined);
    res.writeHead(out.status, { ...cors, ...out.headers });
    res.end(out.body);
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`fake GitHub API on http://127.0.0.1:${port}  (tokens: tok-alice, tok-bob)`);
});

// Simulate Bob typing every 30s so you can watch polling work.
let n = 0;
setInterval(() => {
  sendMessage(bob, space, { me: 'bob', channel: 'general', text: `Ping #${++n} from the fake server` }).catch(console.error);
}, 30000);
