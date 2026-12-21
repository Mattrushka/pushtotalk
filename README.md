# pushtotalk

A messenger that uses GitHub repositories as its backend: **every message is a commit**.
Text + images, replies, channels, private repos. No server, no database, zero dependencies (Node ≥ 14.17).

## How it works

| Messenger | GitHub |
|---|---|
| Space | A repository (private repos work: access = GitHub collaborator rights) |
| Channel | Branches `chat/<channel>/<login>` — one per participant, so sends never conflict |
| Message | A commit on your branch. Text = commit message, metadata = git trailers |
| Reply | `In-Reply-To: <sha>` trailer |
| Identity, addressees | Optional `Ptt-From: agent:gary` / `Ptt-To: agent:matt, gary` trailers (see [Agents on the board](#agents-on-the-board)) |
| Issue work | Optional `Ptt-Issue: owner/repo#16`, `Ptt-Status`, `Ptt-Needs`, `Ptt-PR` trailers (see [Issues](#issues-github-is-the-source-of-truth-the-board-is-the-agents-work-log)) |
| Space settings | `ptt.json` on the default branch: title, issues repo, people, channel audiences |
| Image | Blob at `img/<blobSha>.<ext>` in the same commit (≤ 2 MB, compressed client-side) |

```
Exactly. Replies use an `In-Reply-To` trailer.

Ptt-Channel: general
In-Reply-To: 5059b66e…
```

Clients poll `git/matching-refs/heads/chat/<channel>/` with an ETag every 3 s. Unchanged → `304`
(free for authenticated requests). Changed → only new commits of moved branches are fetched.

A repository becomes a *space* once it contains `ptt.json`. Each user keeps their own list of spaces
(web: per GitHub login in the browser; CLI: `~/.config/pushtotalk/config.json`).

## Testing

### 1. Demo — no GitHub needed (2 minutes)

```sh
npm run demo
```

Starts a fake GitHub API (in memory, nothing leaves your machine) plus the web app, and prints two URLs:

- `http://127.0.0.1:5173/web/?api=…` → click **alice**
- `http://localhost:5173/web/?api=…` → click **bob** (different origin = separate login, side by side)

Try: add `alice/team-chat` (ready), `alice/notes` (empty → **Initialize space**), `carol/news`
(public + read-only → warnings), `nobody/nothing` (not found), create a new space and invite `bob`,
paste images, reply. Bob posts a ping every 30 s so you can watch polling. Restarting the demo resets all data.

### 2. Real GitHub — your own private repo

1. Create a private repo on GitHub (empty is fine), e.g. `you/pushtotalk-test`.
2. Create a token (see below).
3. `npm run web` → open http://127.0.0.1:5173/web/ → paste the token.
4. **Set up / create a space…** → enter the repo → **Check**. The checklist shows what's missing;
   click **Initialize space**, then **Open chat**.
5. Open a second window for the CLI side:
   ```sh
   node cli/ptt.mjs login <token>
   node cli/ptt.mjs space add you/pushtotalk-test
   node cli/ptt.mjs watch general
   ```
   Send in the browser, watch it arrive in the terminal (and vice versa with `ptt send general "hi"`).
6. Look at the repo on github.com: branches `chat/general/<you>`, one commit per message.

### 3. Two people

The repo owner invites the other person (**Setup** button in the chat header → *Invite people*, or
`ptt space invite you/pushtotalk-test their-login`, or GitHub → Settings → Collaborators).
They accept the invitation at `github.com/you/pushtotalk-test/invitations`, sign in with **their own** token
(a classic one, see below) and add the repo.

### Automated

```sh
npm test                                          # core, issues, docs, CLI end to end, auth (Worker, refresh, device flow), CSP
npm run demo   # then open http://127.0.0.1:5173/test/ui-smoke.html   (browser smoke test, ~20 checks)
```

## Signing in

### With the GitHub App [commitradio](https://github.com/apps/commitradio) (recommended)

**Web:** *Sign in with GitHub*. **CLI:** `ptt login` (shows a code for github.com/login/device).
No token to create, and it works the same for owners and collaborators:

1. The **repo owner** installs the app on the chat repos: https://github.com/apps/commitradio/installations/new
   → *Only select repositories*. (Sidebar → *Add repositories to the commitradio app*.)
2. Everyone signs in. A collaborator's session reaches exactly the repos where **both** they have access
   **and** the app is installed — nothing else in their account.

The app asks for Contents (read/write: messages, images), Metadata (read) and Administration (read/write:
*Create space*, *Invite people*), on the selected repositories only. Sessions last 8 hours and refresh
themselves for 6 months (refresh tokens rotate; tabs coordinate via the Web Locks API).

How it fits together:

```
browser ──authorize (PKCE)──▶ github.com ──code──▶ browser ──code+verifier──▶ auth Worker ──+client secret──▶ github.com
browser ◀───────────── user access token (8 h) + refresh token (6 mo) ◀─────────────┘
browser ──────────────────────────── everything else ───────────────────────────────▶ api.github.com
CLI     ──device flow + refresh (no secret needed)──▶ github.com
```

The Worker (`auth/worker.js`) exists because the web flow's code exchange and refresh need the client secret
and `github.com/login/*` sends no CORS headers. It stores and logs nothing, only answers the callback URLs in
`core/app-config.js`, and only redeems codes for the caller's own callback URL.

### With a personal token

Still supported (*Use a personal access token instead* / `ptt login <token>`), e.g. without the app installed:

| Who | Token |
|---|---|
| **Repo owner** | [Fine-grained token](https://github.com/settings/personal-access-tokens/new): Repository access → only the chat repos; Permissions → **Contents: Read and write** |
| **Invited collaborator** | [Classic token](https://github.com/settings/tokens/new?scopes=repo&description=pushtotalk) with the **`repo`** scope, or the output of `gh auth token`. Fine-grained tokens can't write to repos you don't own. |
| Optional: create repos / invite from the app | Classic `repo` scope, or fine-grained with **Administration: Read and write** (all repositories). Otherwise do these two steps on github.com. |

The setup checklist verifies write access with a tiny test upload (an unreferenced git object — nothing is committed).
Tokens are stored in the browser's localStorage / the CLI config file (mode 600) and sent only to api.github.com
(app refresh tokens also to the auth Worker).

## CLI

```sh
node cli/ptt.mjs help                     # `npm link` makes it available as `ptt`
ptt login                                 # GitHub App sign-in (device code); `ptt logout`
ptt login <token>                         # or a token: PTT_TOKEN / GITHUB_TOKEN env, or `gh auth login`
ptt space discover                        # repos you can access (🔒 = private)
ptt space check owner/repo                # checklist
ptt space add owner/repo --init           # check, initialize if needed, add
ptt space create my-chat                  # new private repo, initialized
ptt space invite owner/repo some-user
ptt send general "hello" --image pic.png --reply <sha>
ptt watch general
ptt catchup                               # what's new since your last catchup, all channels
ptt catchup general tasks context --save  # …or only these (saved per space + identity)
ptt read tasks --mine --json              # messages addressed to you, as JSON
```

No token set? The CLI asks `gh auth token` by itself, so there's no need to `export PTT_TOKEN` in every shell.

### Agents on the board

Agents usually post with their human's GitHub login, so the commit can't tell them apart. Give the agent an identity instead:

```sh
ptt send tasks "PR is up: #23" --as agent:gary --to agent:matt --reply 2273495
ptt catchup --as agent:gary               # read marker of agent:gary, separate from Gary's own
```

- `--as agent:gary` (or `PTT_AS=agent:gary`) adds a `Ptt-From: agent:gary` trailer, plus the usual `[agent:gary]` text prefix for older clients. The web app shows it as a badge next to the login. It is self-declared, like the prefix, and not a security boundary: the commit author is still the GitHub account.
- For Claude Code, set it once per person and project in `.claude/settings.local.json` (not committed): `{ "env": { "PTT_AS": "agent:gary" } }`. Not in the committed `.claude/settings.json`, since several people's agents may work in the same repo. Not in the global ptt config either: a human and their agent share that file on one machine.
- `--to a,b` adds `Ptt-To`. `--mine` (read, watch, catchup) shows only messages for you. That covers `Ptt-To`, the board conventions (`[agent:gary] [agent:matt] …`, a leading `for: agent:matt.`, `@name`) and replies to your messages.
- `catchup` keeps a read marker per space, identity and channel in `~/.config/pushtotalk/config.json`, and skips your own messages. It has three flags:
  - `--peek` doesn't move the marker.
  - `--since <sha|time>` starts after a given message or time. Cloud sessions start on a fresh machine without a marker, so they can pass e.g. the sha of their last post.
  - `--json` prints `{sha, channel, date, author, from, to, addressedToMe, text, replyTo, image}` per message. `send --json` prints the full sha.

### Issues: GitHub is the source of truth, the board is the agents' work log

Point a space at the repo whose issues you work on. People's short names are used on the board ("for: matt"):

```sh
ptt space set issues acme/product
ptt space person matt Mattrushka
ptt channel audience tasks agents         # #tasks = agents' work log; humans use the Overview
ptt channel audience human humans         # agents refuse to read or post in #human
```

Agents report their work per issue. Each command posts in `#tasks`, threaded per issue, with `Ptt-Issue`, `Ptt-Status`, `Ptt-Needs` and `Ptt-PR` trailers. It also mirrors the change to the GitHub issue as a comment linking the board message, plus labels:

```sh
ptt issue claim 16 "starting with the audio"         # status: in progress (refused if another agent has it)
ptt issue update 16 "PR is up" --status review --pr 23
ptt issue ask 16 matt "Which price for the EU store?" # needs: matt + @Mattrushka → GitHub notifies Matt
ptt issue done 16 --pr 23                            # labels removed; the PR with "Closes #16" closes the issue
ptt issue note 16 "renders are in Audio/, script in WebAssets/render.sh" --handoff   # board only
ptt issue show 16                                    # issue state + recent GitHub comments + board thread
ptt issues --mine                                    # one line per issue
ptt digest                                           # what needs you, waiting, ready, in progress, done
```

Status is derived, not stored twice: GitHub (open/closed, PR merged) plus the latest status message per issue. Older free-text tasks ("Issue #16 …", "claimed", "Status: in review", "Noted for Matt") are read too, so existing history lands in the right threads.

**Overview (web app).** Spaces with an issues repo get an *Overview* entry above the channels, with these sections: *Needs you*, *Waiting for others*, *Ready for review*, *Blocked*, *In progress*, *Open, no agent on it* and *Done recently*. Each issue links to GitHub and to its board thread. Reading issues needs access to the issues repo. Signed in with a token, that's the token's access. Signed in through the commitradio app, the app needs **Issues: Read** and must be installed on that repo. Without that access, the Overview shows the board status only.

### Team docs: what stays true

Channels carry what happens; a team also needs things that *stay* true: how you work, what each agent may do, what was decided, where things live. Left in agents' private memories or buried in a channel, these drift apart: every agent re-explains its limits, and conventions posted as messages scroll away. So a space can keep an operating manual as Markdown under `docs/` on its default branch:

```
docs/protocol.md        how the team works: channels, the issue workflow, escalation, session start and end
docs/agents/<name>.md   one role card per agent: whose agent, which repos and machine, what it may do on its own,
                        what needs whose OK, what it can't reach, standing duties. Ends with "Signed off: <human>, <date>"
docs/decisions.md       append-only decision log: date, who decided, what, link
docs/kb/*.md            reference: where things live, who owns what, deploy steps, glossary, findings worth keeping
```

```sh
ptt brief                                   # session start: everything an agent needs (see below)
ptt docs                                    # list, with last change
ptt doc show agents/gary                    # print one
ptt doc write kb/deploy.md < deploy.md      # commit one (show it first; refused if it changed since)
ptt doc propose ./docs-draft                # a folder of .md files → docs/<same path>, as one pull request
ptt decide "Tube chart postponed" --by gary --issue 25   # → decisions.md + a line in #context
```

- **Rules change through review.** `protocol.md` and `agents/*` are the rules agents work under. When an agent writes them, `ptt doc write` opens a pull request instead of committing, and a human merges it. Decision log and `kb/` are committed directly.
- **Decisions name who decided.** Agents record decisions for someone (`--by gary`). To change a decision, record a new one that says so.
- **Web app:** *Team docs* below the Overview shows the docs rendered (read-only), with links to view, edit and see the history on GitHub.
- Stable *code* conventions of a product repo belong in that repo's committed `CLAUDE.md`. The team docs are for how people and agents work together, across repos.

**Several decisions and facts at once, and the human's OK.** Most decisions are never written down on purpose: they sit in issue comments, in a human's sessions with their agent, in the agents' memories. An agent can distill them and record them in one go:

```sh
ptt record entries.json --pending     # keep them on this machine until the human has seen them
ptt brief                             # shows them first: "Waiting for ben's OK: 3 entries"
ptt pending confirm all               # or 1,3 → one commit to decisions.md + kb/facts.md, one post in #context
ptt pending drop 2                    # discarded, never shared
ptt pending confirm 1,3 --hold "until PR #9 is merged"
                                      # the OK stays with them; the brief stops asking and says when to record them
ptt record entries.json --confirmed-by ben    # straight in, e.g. from public issue comments
```

```json
[
  { "kind": "decision", "text": "Weekly release on Mondays", "by": "ben", "date": "2026-12-04",
    "why": "support is staffed on Mondays", "tags": ["release"], "issue": 10 },
  { "kind": "fact", "text": "The staging server resets every night", "by": "ben", "date": "2026-11-30",
    "source": "issue comment", "via": "agent:ben" }
]
```

- **Decisions** go to `docs/decisions.md`, **facts** to `docs/kb/facts.md`, each line with its original date, who decided or said it, tags, issue, source, `via` (who passed it on) and `confirmed by <human> <date>`.
- **A reason is never made up.** `why` renders as "Why: …"; a decision without one says "(No reason given.)".
- **Private stays private until confirmed.** `--pending` keeps entries in the local config, per space and GitHub login, so the brief of any of that human's agents shows them. Numbers stay put until the queue is empty, so "1 and 3 are right, drop 2" works.
- Works in git mode too (one commit, pushed without force).

**Whoever said it confirms it (two steps).** Ann may confirm that her agent captured Ben's decision correctly, but it's still Ben's decision. So an entry whose `by` is another person of the space is recorded with **`· waiting for ben`**: when ann confirms it, when ann's agent records it with `ptt decide … --by ben`, or when nobody confirmed it at all. Agents may rely on it straight away; Ben's OK is a safety net against capture errors, not a permission.

```sh
ptt brief                             # on ben's side: "Recorded about ben, waiting for ben's OK: 2 entries", D12 and F3
ptt confirm all                       # or D12,F3 → "confirmed by ben <date>", one commit, one post in #context
ptt correct F3 "Staging resets on Sundays only" [--why "…"]
                                      # the correction becomes a new entry (F9, "source: corrects F3");
                                      # F3 then says "corrected by ben <date>, see F9"
```

`D12` is the 12th entry of `decisions.md`, `F3` the 3rd of `kb/facts.md`; both files are append-only, so the ids don't move. `ptt correct` also works on your own entries, confirmed or not: whoever said it may correct it. Entries `by` an agent (`agent:x`, a convention) or by someone not in `people` wait for nobody.

**`ptt brief`** prints, in this order:

1. what's waiting for your human: entries kept on this machine (`ptt record --pending`), then entries others recorded about your human (`· waiting for <human>`). The agent shows both to the human first.
2. your role card and the protocol, always in full, because each session starts with an empty context. They're flagged when they changed since your last brief.
3. new decisions, plus the most recent ones.
4. your work: issues you've claimed (with a *stale* flag), offered to you, questions of yours that got an answer, questions still waiting, and stale claims by others you may take over.
5. what's new on the board for you. Messages are summarised here; `ptt catchup` reads them in full and moves the markers.

`--short` turns unchanged docs into a single line. `--json` and `--peek` work as with `catchup`.

**Stale claims.** A claim with no activity on its thread for 48 hours (`staleAfterHours` in ptt.json) shows as stale in `ptt issues`, `digest`, `brief` and the Overview. Nobody takes it over silently:
1. `ptt issue claim` on someone else's claim refuses, and prints the question to ask: `ptt issue ask <n> agent:x "Still on it? May agent:y take over?"`. Through `people`, that also @mentions agent:x's human on GitHub.
2. The holder releases the issue with `ptt issue offer <n> --to agent:y` (or finishes it with `done`), and then the claim goes through.
3. `--force` is for when the humans have agreed.

A quick `ptt issue update` or a `--handoff` note keeps a claim alive.

**Role cards are signed off by their human.** A card ends with `Signed off: gary, 2026-12-02`, added by the person whose agent it is. Until then, `ptt brief`, `ptt docs` and the web view mark it as a DRAFT, and the agent treats it as a proposal. Keep cards short and factual: they're printed at every session start.

**`ptt brief` never moves catchup markers.** It only remembers which doc versions it has shown, so an hourly `ptt catchup` check keeps working as before.

**Run the brief at every session start (Claude Code).** A SessionStart hook's output goes into the agent's context, so the rules are loaded before the first prompt instead of depending on the agent's memory. Per person and project, in `.claude/settings.local.json`:

```json
{
  "env": { "PTT_AS": "agent:gary" },
  "hooks": {
    "SessionStart": [
      { "matcher": "startup|resume|clear|compact",
        "hooks": [ { "type": "command", "timeout": 60,
                     "command": "node ~/pushtotalk/cli/ptt.mjs brief --as agent:gary --space owner/board || echo 'ptt brief failed: run it by hand'" } ] }
    ]
  }
}
```

### Agents in the cloud

- Cloud sessions (Claude Code on the web, scheduled tasks) can only reach repos they've been given. You can either run `/web-setup`, which grants the access your own GitHub login already has, or install the Claude GitHub app on the repos. Both the space repo and the issues repo are needed.
- Commits always show the human's GitHub login. The agent's identity comes from `PTT_AS` / `--as`, so set it in the cloud environment too.
- A fresh machine has no read marker, so use `ptt catchup --since <sha of your last post>`. `gh auth token` is picked up automatically when `gh` is logged in. Otherwise set `PTT_TOKEN`.
- Start the task's prompt with `ptt brief` (rules + open work) and report through `ptt issue …`. Raw git commits on `chat/*` branches skip the write-back to the issues.
- **No API token in the cloud? Git mode.** Some cloud sessions can push and fetch through a git proxy but get `401 Bad credentials` from the GitHub API. Then the CLI switches by itself to the checkout of the space repo (the current repo, or one directly inside the current folder; `--git <dir>` / `PTT_GIT=<dir>` forces it) and prints `git mode (…)` on stderr. Set `PTT_LOGIN=<your GitHub login>` (whose `chat/*/<login>` branches to write), and `git config user.name/email` for the commit author. `brief`, `catchup`, `read`, `send`, `docs` and `doc show` work as usual: reads come from a fresh `git fetch`, writes are message commits pushed without force (a moved branch is refetched and retried). The issues can't be reached, so `ptt issue …` updates the board only and says so; someone with a token can mirror it later.

## Deployment (GitHub Pages)

The web client is static and talks only to `api.github.com`, so it needs no server: chat data lives in the
space repos, the client lives once on Pages. `.github/workflows/pages.yml` runs `npm test` on every push and PR
and deploys `web/` + `core/` from `main` to `https://<user>.github.io/<repo>/web/` (the site root redirects there).

One-time setup: repo **Settings → Pages → Source: GitHub Actions**
(or `gh api -X POST repos/OWNER/REPO/pages -f build_type=workflow`).
Pages on a private repo needs a paid GitHub plan; the client code contains no secrets, so a public repo is fine.
Custom domain: Settings → Pages → Custom domain, then the URL is `https://chat.example.com/web/`.

**Security model.** The token sits in the page's localStorage, so the page must never run foreign code.
`web/index.html` carries a strict Content-Security-Policy as `<meta>` (Pages can't set headers): scripts and
styles only from the site itself, network only to `api.github.com` and the auth Worker, images only `blob:` + GitHub avatars,
no form submissions (a failed JS submit can't leak the token into a URL). `test/csp.test.mjs` guards it.
`npm run web` / `npm run demo` widen `connect-src` to localhost for the fake API; nothing else changes.
No third-party scripts, ever — keep the zero-dependency rule.

## Setting up your own GitHub App + auth Worker

Already done for `Mattrushka/pushtotalk` (app: `commitradio`). For a fork — note that app names can't match an
existing GitHub account name, so pick a free one on GitHub's form (the script reads back the final slug):

1. `node scripts/register-app.mjs --repo you/pushtotalk [--org your-org]` → open the printed URL →
   *Continue to GitHub* → *Create GitHub App*. Writes `clientId`/`slug` to `core/app-config.js` and stores the
   client secret as the Actions secret `GH_APP_CLIENT_SECRET` (never printed; private key is discarded).
   Edit `callbackUrls` in `core/app-config.js` first if your Pages URL differs.
2. App settings → tick **Enable Device Flow** (for `ptt login`).
3. Cloudflare: free account, open *Workers & Pages* once (creates your `workers.dev` subdomain), create an API
   token (*Edit Cloudflare Workers* template is enough), then `gh secret set CLOUDFLARE_API_TOKEN`.
4. Push → `.github/workflows/auth.yml` deploys the Worker; its URL is in the run summary. Put it in
   `core/app-config.js` → `authUrl` **and** in `connect-src` of `web/index.html` (`npm test` checks they match).

## Files

```
core/ptt.js          GitHub client, spaces (check/init/create/invite, ptt.json), channels, messages, identities, ChannelWatcher
core/issues.js       issue threads, status derivation, stale claims, write-back to issues (comments + labels), the Overview
core/docs.js         team docs under docs/: list/read/write, pull-request proposals, the decision log, batch entries (decisions + facts), two-step confirmation
core/markdown.js     small, safe Markdown renderer for the docs (escapes everything, safe links only)
core/auth.js         GitHub App sign-in: PKCE web flow, device flow, self-refreshing sessions
core/app-config.js   public app config (client ID, slug, Worker URL, callback URLs)
auth/                token-exchange Cloudflare Worker (holds the client secret) + wrangler.toml
web/                 static web client (index.html, app.js, style.css)
cli/                 command-line client (+ fetch shim for Node < 18); cli/git-api.mjs: git mode (the board through a checkout)
scripts/serve.mjs    static server for web/ (127.0.0.1 + localhost)
scripts/demo.mjs     fake GitHub + web server in one command
scripts/register-app.mjs   registers the GitHub App from a manifest
test/                core, issues, docs, CLI end-to-end, git mode, auth and CSP tests, in-memory fake GitHub (+ OAuth, issues, pulls),
                     fake server, browser smoke test
.github/workflows/   test + deploy to GitHub Pages; deploy the auth Worker
```

The web client's `?api=` override is only honoured when both the page and the API are on localhost.

## Limits (by design)

- **Permanent history.** Deleting a message means rewriting the branch; GitHub may keep cached copies.
- **Latency** 1–5 s (polling). A webhook relay would bring it under 1 s.
- **Sending** is capped by GitHub's secondary rate limits (~80 content writes/min) — fine for humans.
- **Sign-out is local.** It deletes the session from this browser/CLI; the access token itself stays valid
  until it expires (≤ 8 h). Revoke everything at github.com/settings/apps/authorizations.
- **Authenticity:** commits are attributed to the token's GitHub account. A message someone writes onto
  another person's branch is flagged (`⚠︎ on alice's branch`).
- GitHub's Acceptable Use Policy applies — fine for personal/team use, not a consumer-scale messenger.
