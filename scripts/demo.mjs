// One command to try pushtotalk without a GitHub repository:
//   npm run demo
// Starts the fake GitHub API (:8787) and the web client (:5173), and prints two login URLs
// (127.0.0.1 and localhost are different origins, so you can be alice and bob side by side).
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { startStaticServer } from './serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'http://127.0.0.1:8787';

const fake = spawn(process.execPath, [path.join(ROOT, 'test/fake-server.mjs'), '8787'], { stdio: ['ignore', 'pipe', 'inherit'] });
fake.on('exit', (code) => { console.error(`fake API exited (${code})`); process.exit(code || 1); });
process.on('SIGINT', () => { fake.kill(); process.exit(0); });

await new Promise((resolve) => fake.stdout.once('data', resolve));
await startStaticServer(5173);

const q = `?api=${encodeURIComponent(API)}`;
console.log(`
  pushtotalk demo — fake GitHub, nothing leaves this machine

  Window 1 (alice):  http://127.0.0.1:5173/web/${q}
  Window 2 (bob):    http://localhost:5173/web/${q}

  Click "alice" / "bob" on the sign-in screen. Things to try:
    • add  alice/team-chat   → ready, opens straight away
    • add  alice/notes       → empty private repo → "Initialize space"
    • add  carol/news        → public + read-only → warnings in the checklist
    • add  nobody/nothing    → not found + token hints
    • create a new space, invite "bob" or "carol", paste images, reply
  bob posts a ping into #general every 30 s so you can watch polling.

  CLI against the demo:
    PTT_API_URL=${API} node cli/ptt.mjs login tok-alice

  Ctrl-C to stop.
`);
