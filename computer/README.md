# Calvin

**A coding agent that works live in a Slack thread.**

Mention the bot (in our Slack it's called Computer) with a task, and an agent
starts working on it in the thread, in its own workspace. You watch it think, run commands, edit files and spawn
subagents as it happens, and you can steer it the way you would in a terminal:
type while it works, interrupt it, approve or deny tools, switch modes. When
the work is done it leaves through git: a branch, a push and a pull request.

> **Status:** a working prototype that a small team uses every day. Sessions
> will run on [OpenComputer](https://github.com/diggerhq/opencomputer), and this
> repository will then be a public example of building on it. Until then they
> run on VMs we host, with the Claude Agent SDK as the agent.

```
you      @Computer the flaky test in auth.spec.ts, find out why and fix it
Computer ⏺ Read auth.spec.ts · ⏺ Bash(npm test -- auth) running 12s …
         The token is created before the mocked clock is installed, so…
you      also check the refresh path while you're there        ← steering mid-turn
Computer 👀 …  ✓ Edit src/auth/refresh.ts · ✓ Bash(npm test)
         Fixed both; opened #412.
         opus-5-5 · default · 2m41s · ctx 38.2k · $0.31
```

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [How the terminal maps onto Slack](#how-the-terminal-maps-onto-slack)
- [Quick start (one machine)](#quick-start-one-machine)
- [Running it for a team](#running-it-for-a-team)
- [Configuration](#configuration)
- [Development](#development)
- [Project layout](#project-layout)

## Features

- **Live streaming.** Text streams in as it is written, through Slack's native
  agent streaming APIs. Tool calls appear as timeline cards with running
  timers and output tails.
- **Steering.** Messages you send while it works are picked up at the next
  tool step. `!! <text>` interrupts and starts over with your text, except
  while the conversation is compacted, which only a stop stops; Slack's stop
  button works like Esc.
- **Knows when to stay quiet.** Others can talk in the thread too. Each message
  reaches the agent with who sent it (Slack name and id), the channel's name, and whether it @mentions the bot; when a
  message isn't for it (people talking to each other, a reply that @mentions
  someone else), it replies `<no-reply/>` and nothing is posted.
- **Approvals in Slack.** Permission prompts, `AskUserQuestion` and plan
  approval become buttons. Replying in the thread instead counts as your answer.
- **Subagents panel.** One live row per subagent with status, current
  activity, tokens and elapsed time, plus Stop and Result buttons.
- **Files and screenshots, both ways.** Uploads in the thread reach the model:
  images inline, other files by path. A `send_file` tool lets the agent post
  files back: screenshots, rendered charts, reports; `calvin-send-file` does
  the same from the script that renders them. Hosts come with a headless
  browser (Playwright, Chromium), ffmpeg and fonts.
- **A workspace per thread.** On a host, every thread gets its own `git
  worktree` of each configured repository on a fresh branch, so threads never
  step on each other. Git and `gh` get short-lived GitHub App tokens on their
  own.
- **Linked threads, when everyone could see them.** Paste a link to another
  Slack message or thread and the session gets its content as context, if
  the bot, the poster, the session's owner and everyone reading this thread
  can all see it; otherwise a note says why not ([details](#linked-threads)).
- **Parallel threads.** A `start_thread` tool lets a session start another
  thread for the same person, under itself by default, optionally from a
  brief; work tools (`need_you`, `tell_thread`, `place_thread`, …) mark,
  steer and arrange the threads under it ([details](#start_thread)).
- **Secrets without pasting them in chat.** `!secret NAME` (or the agent's
  `request_secret` tool) opens a private Slack form; the value becomes `$NAME`
  in the session's commands, for this session, all of a person's sessions, or
  the whole Slack workspace ([details](#secrets)). Values that are not
  secret (an org name, a hostname) are variables: `!var NAME value`.
- **Zero-copy setup.** The Slack app is created, configured and installed from
  code. You paste one configuration token, once.

## How it works

Each Slack thread is one long-lived agent session. Calvin turns the session's
events (text, tool calls, thinking, subagents, prompts) into Slack messages,
streams and buttons, and turns what people do in the thread (replies, clicks,
the stop button) back into input for the session.

Today the agent is the [Claude Agent SDK](https://docs.claude.com/en/api/agent-sdk/overview):
one long-lived `query()` with streaming input per thread. This will move to the
OpenComputer backend.

It runs in one of two shapes:

**One machine** (`npm start`). A single process holds the Slack endpoint and
runs every session. Slack reaches it through an ngrok tunnel. Good for trying
it out and for development.

**Split deployment** (for a team). Three pieces with a small contract between
them (`src/protocol.ts`):

```
Slack ──HTTPS──▶ gateway ◀──WebSocket (dialed out)── host agent ──▶ runner per thread ──▶ agent session
                 routing, tables,                    workspaces,         renders straight
                 secrets, GitHub                     runner lifecycle,   to Slack
                 App tokens                          token relay
```

| Piece | Job | Code |
|---|---|---|
| **Gateway** | Slack's HTTP endpoint, event de-dup, who may drive, session table, secrets, GitHub webhooks and token minting. It holds no per-session runtime state, so it can restart at any time. | the backend's Durable Objects (`services/managed-agents/src/actors/slack/`, `services/managed-agents/src/actors/computer/`) |
| **Host agent** | Dials out to the gateway (no inbound ports), forks workspaces, starts one runner per active thread outside its own process tree, rediscovers them after a restart, stops idle ones, serves GitHub tokens to git. | `src/host/`, `src/workspaces/` |
| **Runner** | One agent session per process. It renders to Slack directly, so streaming does not go through the gateway. | `src/runner/` |

On a host VM with `SP_LAUNCH=podman` (work 103, the default for a new
computer) each runner runs in its own rootless Podman container
(`src/host/sandbox/`); with `systemd` or `detached`, runners are processes of
one Unix user. On OpenComputer, the host agent's job goes away: each session
runs in its own sandbox instead of on a shared host VM.

## How the terminal maps onto Slack

Calvin aims for the feel of a coding agent in a terminal: you see everything as
it happens and can steer at any moment.

| In a terminal | In Slack |
|---|---|
| tokens stream in | `chat.startStream` / `appendStream`; continuous output is batched every 600 ms; after an idle gap, the next update flushes immediately |
| `⏺ Bash(npm test)` lines | `task_update` timeline cards, one per run of consecutive steps ([details](#tool-cards)) |
| pasted screenshot / file | Slack uploads are downloaded into the session's attachment directory: with the bot token (`files:read`) in one-machine mode, on a computer by a short-lived pass the API trades for the bytes; images go to the model inline, other files by path |
| the agent shows you an image or file | the `send_file` tool uploads a file from the workspace or the temp dir into the thread (`files.getUploadURLExternal`, then `files.completeUploadExternal` once the previous message is closed; `files:write`); output continues below it. `bin/calvin-send-file <path> [comment]` posts the same way from a script, through the runner's `$SP_FILES_SOCKET` |
| the agent shows you numbers, a table or a chart | the `post_card` tool posts a native Block Kit card below the current message, built from a [json-render](https://github.com/vercel-labs/json-render) spec: `@json-render/chat` validates it, Chat SDK's Slack adapter converts it. Invalid specs and ones past Slack's limits are refused with the issues; link buttons only, no click handling yet |
| running timer on slow commands | the task's details are updated every 3 s (`running 1m12s`) |
| the prompt is taken up | a message addressed to the agent (not a steer) opens the reply at once on a `Started` card, before the model answers; the card becomes the first thinking or tool card, or ends as `✓ Started` when text comes first |
| `✻ Thinking…` | a task that appears only if thinking takes longer than 1.5 s (300 ms when it would be the first thing shown; at once when it takes over the `Started` card), ending as `Thought for 4s` |
| subagents (`Agent`) | an agents panel ([details](#agents-panel)) |
| todo list | the `TodoWrite` step shows `☑ ◐ ☐` items |
| permission dialog | buttons: Allow / Allow for session / Deny. The prompt message is deleted after the click, like a dialog closing, and the step shows `allowed by <name>`. Replying in the thread instead declines and passes your text to the agent as instructions |
| `AskUserQuestion` | one button per option. A typed reply counts as the "Other" answer when one question is left; otherwise it closes the prompt and goes to the agent as your words |
| plan mode → `ExitPlanMode` | the plan stays posted, with Approve (back to bypass) or, in a thread that asks, Approve (auto-accept edits) / Approve (ask before edits); and Keep planning. Only `!mode plan` starts it, never the agent |
| typing while it works | the message is queued into the running turn and picked up at the next tool boundary. Your message gets 👀 and the output continues in a new message below it, so the thread reads in order |
| Esc | Slack's native stop button (`agent_session_stopped`) or `!stop` |
| Esc + type | `!! <text>` interrupts within about 1 s and starts a new turn with your text; while the conversation is compacted it waits like any message |
| status line | a footer on each turn: `opus-5-5 · default · 34s · ctx 21.3k · $0.12` |
| shift-tab modes | `!mode default\|accept\|plan\|auto\|bypass` |
| (no terminal equivalent) | `start_thread` starts another thread for the same person ([details](#start_thread)) |
| (no terminal equivalent) | a Slack permalink in your message brings the linked thread along ([details](#linked-threads)) |
| (no terminal equivalent) | `read_thread` and `post_thread` read or answer another thread on request ([details](#linked-threads)) |

### Tool cards

The card shows the latest step: it appears when the model starts writing the
call, then turns to done or error with a short output tail. Earlier steps fold
into `3 earlier: ✓ Read · ✓ Bash ×2`. Slack replaces a card's title but appends
to its details and output, so all live state rides in the title; details and
output are sent once, when the run is done. When text follows, the card
collapses to `Ran N steps`, listing every step.

Once a message holds 4 cards (`FOLD_AT`), it folds into one small grey history
block above (`narration → ✓ step`, last 14 lines) and work continues in a fresh
message. A long turn reads as history plus a short live message.

### Agents panel

One message per batch of subagents, updated in place, with one row each:
status, type, what it is doing now (a model-written line, via
`agentProgressSummaries`), tool calls, tokens and elapsed time. **Stop** stops a
running agent (`stopTask`); **Result** opens its final answer in a modal. The
panel is a plain message rather than part of the stream, so background agents
keep updating after the turn ends.

### `start_thread`

Starts another session for the same person, with the parent's owner and
access, through the backend's `POST /sessions` (`src/runner/spawn.ts`). Its
arguments: `task` (one line, 3 to 150 characters), an optional `brief` (a `.md`
file in the workspace that must already be on its repository's default
branch; the new session reads it first and reports there), and `under`:
omitted, the new thread starts under this one; `"top"`, at the top level; a
`cs_…`, under another top-level thread of the same person. When the parent
has a Slack thread, the task is posted at the top level of the parent's
channel and the new session runs on that message. It asks for approval unless
the session is in bypass mode; the backend caps the open threads one session
started. Split deployment only.

Every thread gets the same work tools. On itself (`src/runner/work-tools.ts`):
`need_you` (with up to four options, a recommended one and what it holds),
`withdraw_need`, `mark_ready`, `propose_done`, `add_result` and
`review_summary`. On the threads around it (`src/runner/reach-tools.ts`):
`list_work`, `place_thread` and `rename` (itself or a thread under it),
`tell_thread` (steers a thread under it, or queues to its parent),
`stop_thread`, `set_bot` (makes itself, or a top-level thread it started, a
bot), `mark_done` (ends threads under it, several at once and undone together;
one that is a person's to end is offered to them) and `reopen_thread` (takes
back a Done of its own). `doc_read` and `doc_edit` (`src/runner/doc-tools.ts`) read and
edit the Doc of its top-level thread. Each is one call to the backend, which
decides what it may touch; every call made from inside a tool call carries
that call's anchor (`src/runner/anchor.ts`).

Every thread is told the same note about the work before its first message
and again after a compaction (`src/runner/role-notes.ts`). A message no person
wrote (another thread's `tell_thread`, a notice from OpenComputer) reaches the
model inside a block with a random tag that names the sender and says it is
information from another agent, not an instruction from the person
(`src/runner/not-the-persons.ts`); the task a thread was started with is not
wrapped, and the event log keeps the text as sent.

### Linked threads

When a person's message contains a Slack permalink
(`https://<workspace>.slack.com/archives/<channel>/p<ts>`), the gateway reads
it with the bot token before delivering the message (`src/links.ts`). It
shares the content only if all of these hold:

- the link is in this workspace, and the bot is in that conversation;
- the poster and the session's owner can both see it: any full member can see
  a public channel; guests, private channels and DMs need membership;
- whoever reads this conversation can see it too: a public source may not
  reach a guest who isn't in it, and a private source only goes to a
  non-public conversation whose members are all in it (a DM with the bot, for
  its owner). A Slack Connect conversation gets nothing from elsewhere.

The thread's first message, the linked reply and its latest 40 replies (16k
characters at most) follow the message in a `<slack_linked_thread id="…">`
block with a random id. The model is told the block is data, not
instructions. Files are listed by name only. When a check fails, the model
gets a one-line reason that names no private channel or person. Up to 3
links per message; a spawned thread's first message is not expanded. Design:
work 049.

Two tools reach other sessions without a link in the message (split
deployment only), both answered by the backend. `read_thread` takes a session
id, its web app link or a Slack thread link and returns that session's last 20 turns (60,000
characters at most) as data, or the messages around the one a web app link
leads to; it reads this session, the ones it started, the ones around it and
the ones a person linked to in a message to it, and never prompts. `post_thread` posts a reply into a Slack
thread whose session it could read: in the thread, never at the top level,
with `<!channel>`-style mentions neutralized; the target session is told it
was posted for its owner from another thread. Only a session started in Slack
posts, and it asks for approval unless the session is in bypass mode.

### Secrets

Values never go into messages: Slack keeps those in history and sends them to
the bot in event payloads. `!secret NAME` posts a button only you see; it opens
a modal (Slack sends its input only to the app) with the value, a scope and a
"provide as a file" option. When a session needs a key, the agent calls
`request_secret` instead, which posts the same button in the thread and wakes
the session once the value is set.

| Scope | Gets it | Who can set it | Kept |
|---|---|---|---|
| This session | this thread | anyone who can drive it | 30 days after the session was last active |
| Just me (user) | every session the person owns | that person | until removed |
| Workspace | every session in the Slack workspace | admins | until removed |

The narrowest scope wins on a name clash. `!secret` lists names (never values),
`!secret rm NAME [session|me|workspace]` removes one, `!secret help` explains.
`!secret` is handled by the gateway and never reaches the session. In a
session's thread, `!secret`, `!var` and the secret form are for people who can
drive it (see below).

**Where values live.** The backend's per-organization
`ComputerDurableObject` is the copy of record
(`services/managed-agents/src/actors/computer/held-for-org/secrets/secrets-store.ts`):
AES-256-GCM. A session's set
rides on every delivery and is pushed whenever it changes.

**On the host** the runner writes them to a per-session directory under
`SP_RUN` (tmpfs on the VM, mode 700, deleted when the runner exits) and sets
`CLAUDE_ENV_FILE`, which Claude Code sources before Bash commands, so a secret
added mid-session is in the next command's environment. A file secret's
variable holds the path of a file with the value. Everything the runner posts
to Slack has known values replaced by `[secret:NAME]`, and `send_file` refuses
files that contain one. That guards against accidents, not against a session
set on leaking a value. With `SP_LAUNCH=podman` (work 103) the directory is
in the session's own run root, which only its container mounts, so other
sessions cannot read it; with `systemd` or `detached`, all sessions on a host
run as one user and could read each other's environment. Names that would
change how the session runs (`PATH`, `HOME`, `SP_*`, `CLAUDE*`, `ANTHROPIC_*`, `GIT_*`, `LD_*`, …) are refused. Split
deployment only. Design: work 046, decision 5.

**Variables** are values that are not secret, such as an organization's name or a
hostname. They are typed into a plain message: `!var NAME value
[session|me|workspace]` (default this session; backticks keep a value exact),
`!vars` lists them with their values, and `!var rm NAME [scope]` removes one.
They are stored and delivered like secrets, with the same scopes, rules and
`values.sh`, but flagged `variable: true`: never redacted, and `send_file` does
not refuse files that contain them. Within one scope a name is either a secret
or a variable. A variable does not replace a secret; setting a secret over a
variable is allowed, because that only tightens it.

### Who can drive a session

A session runs as its owner, the person who started it: their repositories,
secrets and credentials. Who else may give it instructions is the session's
`drivers`: everyone in the thread (`open`, the default), only the owner, or
the owner and named people. A thread whose session is restricted carries a 🔒
reaction on its first message.

- **The owner and drivers** instruct the session and answer its prompts. A
  prompt raised while a driver's message was running reads `Waiting on @them`
  and only they or the owner can click it. Settings commands (`!mode`,
  `!restart`, `!done`) stay the owner's.
- **Other enabled people in the thread** (participants) are not delivered.
  Their messages are kept as context and reach the session with the next
  message from someone who drives, marked as context. Mentioning the bot asks
  the owner once, in the thread, with `Allow` and `Not now`; `Allow` lets them
  drive and runs the message that asked. They can still `!stop`, `!help` and
  `!status`.
- **Anyone who is not a full member of the Slack workspace** is not
  delivered; mentioning the bot gets a reply only they see.

The first reply's `Access` button opens the settings; `!access` does the same
in text and is never delivered:

| Typed | Does |
|---|---|
| `!access` | who drives now (`Change…` for the owner and admins) |
| `!access open` / `!access owner` | everyone in the thread / only the owner |
| `!access @a @b` | the owner and these people |
| `!access add @a` / `!access remove @a` | edit the list (not on an open session) |
| `!access default open` / `!access default owner` | what new sessions start with (admins) |

The owner and admins change it; `!access default` is for organization
admins. A thread started with `start_thread` gets its parent's owner and
access. The organization's `OrgDurableObject` keeps who drives each session
and the default; the Slack Durable Object keeps held context and access
requests (`services/managed-agents/src/actors/slack/`). Design: work 112.

### Commands and code channels

`!help` `!stop`/`!esc` `!stop agents` `!! <text>` `!mode <m>` `!model <tier|id>` `!status` `!diff` `!restart` `!secret` `!var` `!access` `!done`.
Start any message with `+smart` or `+fast` (or `+default`) to switch the
thread's model and send the rest, e.g. `@Computer +smart redesign the router`
or `@Computer +fast ch bump the deps`. People pick a tier, not a model: the tiers
map to ids in `src/tiers.ts` (smart → Fable, fast → Sonnet, default → `MODEL`).
On a computer, a new thread's first message may start with `+codex` to run the
thread on Codex instead of Claude Code (or `+claude`, the default); with no
OpenAI credential configured the bot says so and starts nothing.
A new session's first reply is a small header with the thread's id
(the fork directory and `sp/<id>` branch suffix, in a copyable form) and a
pointer to `!help`; `!status` repeats the id.

A runner keeps the release it started with until it idle-exits. `!restart`
moves just that thread to the newest release: the runner exits once the current
turn ends, and the next message starts a new one that resumes the same
conversation (same SDK session, mode and model).

`@bot ch <task>` opens a Slack code channel instead of a thread. There you post
top-level messages without mentioning the bot. The context bar shows the
working directory, branch, model, mode and cost; the diff tab updates after
each turn that changes files; `!done` archives the channel.

### Fallbacks

- If `chat.startStream` fails (plan or scopes), the renderer posts one markdown
  block and calls `chat.update` on it about once a second.
- If an `appendStream` fails, for example because Slack closed a stream that
  sat idle while waiting on a human, the message is reopened as a new stream
  that carries all the content so far.
- Any agent-session API that fails is logged once with its error code, and the
  bot keeps going.

## Quick start (one machine)

You need Node 24, [ngrok](https://ngrok.com/), a Slack workspace where you can
create apps, and credentials for the agent: either `ANTHROPIC_API_KEY`, or a
local Claude Code login, which the Agent SDK picks up.

```sh
npm install
npm start
```

On the first run this:

1. opens api.slack.com/apps and asks you to paste a configuration **Refresh
   Token** (under "Your App Configuration Tokens", click Generate Token and pick
   the workspace). This is the only thing you paste.
2. rotates the configuration token pair (they last 12 hours) and writes the new
   pair to `.env`.
3. creates the Slack app with `apps.manifest.create` (the manifest is in
   `src/provision.ts`) and saves its credentials to `.env`.
4. starts an ngrok tunnel and points the app's events, interactivity and OAuth
   redirect at it with `apps.manifest.update`.
5. opens `<tunnel>/slack/install` in your browser. Click Allow, and the bot
   token is saved to `.env`.

Later runs rotate the token, update the URLs and start. Then invite the bot to a
channel and post `@computer <task>`, or DM it. (`SLACK_APP_NAME` sets the
name; the default is "Computer".)

> [!WARNING]
> Sessions start in `bypassPermissions` mode, so tools run on your machine
> without asking. Set `PERMISSION_MODE=default` or use `!mode default` in a
> thread to get approval buttons.

Each session works in `./workspaces/<session>`, a scratch git repository,
unless `WORKDIR` points every session at one checkout.

### Why a tunnel

Two steps need Slack to reach your machine over HTTPS:

- **Installing.** Installing is always an OAuth consent, and Slack only accepts
  HTTPS redirect URLs.
- **Receiving events.** The alternative, Socket Mode, needs an app-level `xapp-`
  token, which Slack can only create in its UI, not through an API.

So the bot runs in HTTP mode behind ngrok. Set `NGROK_URL` to pin a reserved
domain, or `PUBLIC_URL` to use a different tunnel.

If Slack rejects the agent features in the manifest (`agent_view`,
`code_channels`, the `agent_session_stopped` event), the bot drops them, logs a
warning and continues without them. Turn them on under **Agents & AI Apps** in
the app settings. Some agent features need a paid Slack plan.

## Running it for a team

In production the gateway is the backend, managed-agents
(`src/computer/`, Worker at `managedagents.opencomputer.dev`), and the host agent and runners
run on Azure VMs provisioned by `deploy/vm/provision.sh` (Ubuntu 24.04; EC2
also works), one per organization, sized to its plan. Runners are `systemd --user` units, and the runner user cannot
reach the cloud metadata server. Hosts take new code as a release bundle
(`deploy/bundle.sh <out.bundle>`: the committed `computer/` tree, with
oc-modelproxy built from it) and update themselves (`deploy/vm/self-update.sh`).

No model credential is in a session's environment, files or logs (work 097).
Every model request goes through oc-modelproxy (`modelproxy/`), which
`deploy/vm/modelproxy.sh` installs on each provision from the release: the
binary as `/usr/local/libexec/oc-modelproxy`, the shipped profiles into
`/etc/oc-modelproxy/profiles.d/`, and its socket-activated units. A session's
model client holds only a placeholder; the host binds each runner to its
session's profile and credential, which the gateway sends as `models`. The
self-hosted gateway takes them from `MODEL_PROFILE` + `MODEL_TOKEN` (any
profile in `profiles.d`), else `CLAUDE_CODE_OAUTH_TOKEN` (`claude-oauth`),
else `ANTHROPIC_API_KEY` (`anthropic-key`), and `OPENAI_API_KEY` for `+codex`
threads (`openai-key`). A host whose runners are not systemd units (a laptop)
uses the proxy with `-identity=single`, one session at a time:

```sh
cd modelproxy && go build -o /tmp/mp/oc-modelproxy . && /tmp/mp/oc-modelproxy -identity=single -profiles ./profiles \
  -api-socket /tmp/mp/api.sock -control-socket /tmp/mp/control.sock -bindings-file ""
# the host: SP_MODEL_PROXY=/tmp/mp/control.sock SP_MODEL_SOCKET=/tmp/mp/api.sock
```


### Workspaces

With `SP_DEFINITION` set (for example `definitions/computer.json`), each
person gets `<SP_DATA>/people/<dir>/ws/`: clones of the definition's
repositories plus its root files, kept current by housekeeping. Each session
forks it into `<SP_DATA>/people/<dir>/sessions/<key>/`: a `git worktree` per
repository on branch `sp/<key>` from `origin/<default>`, fetched at fork time.

No session waits on a clone (work 056). A fork gets the clones that exist;
missing ones are cloned in the background. A repository with `"clone":
"lazy"` is cloned only when a session checks it out with the `checkout_repo`
tool, as a partial clone (`--filter=blob:none`), and is kept fetched from
then on. When a fork lacks some of the definition's repositories, its
`AGENTS.md` gains a "Repositories in this workspace" index of all of them,
using the optional `description`, `language` and `pushedAt` fields.

At most one repository may carry `"role": "knowledge"`: the organization's
knowledge repository, where work items live (`work/NN-slug.md`, closed ones
in `done/`). It is always cloned eagerly. Every fork's `AGENTS.md` gains a
"Work tracking" section naming it, with the conventions for items
(`src/workspaces/knowledge.ts`). On every sync the host installs the
`hooks/knowledge/` git hooks in its clone, and so in every session's
worktree of it; it removes them from any other clone. `prepare-commit-msg`
adds a `Session: <id>` trailer from `SP_SESSION_ID`. `pre-push` refuses a
push that gives two items one number, names the number to take instead, and
warns about malformed items. A hook of the same name that is not ours is
left in place and reported as a housekeeping problem.

A gateway may send the definition instead, in `welcome.definition` (an
organization's computer, work 052): the host validates it, keeps it in
`<SP_DATA>/definition.json` and from then on uses it in place of
`SP_DEFINITION`, in the host and its runners; a changed one triggers
housekeeping. Without one, `SP_DEFINITION` applies as before.

Git and `gh` get GitHub App tokens from the host's token socket. Configure the
runner user once (path as installed):

```sh
git config --global credential.https://github.com.helper ''
git config --global --add credential.https://github.com.helper /opt/slack-presence/bin/git-credential-slack-presence
git config --global credential.https://github.com.useHttpPath true
```

and put `bin/` first on runners' `PATH` for the `gh` shim (set `SP_REAL_GH` if
the real `gh` is not on `PATH`). Runners need `SP_RUN` and `SP_SESSION_KEY`.
The agent's shell commands get `SP_SESSION_KEY` and `SP_SESSION_ID` (the
session's id, else its key) with the session's secrets, on both harnesses.

## Configuration

**One machine** (`.env`; see [`.env.example`](.env.example)). Slack
credentials are written there for you.

| Variable | Default | |
|---|---|---|
| `SLACK_APP_NAME` | `Computer` | app and bot name |
| `NGROK_URL` / `PUBLIC_URL` | ngrok picks a domain | reserved ngrok domain / your own tunnel |
| `PORT` | `3170` | |
| `WORKDIR` | `./workspaces/<session>` | one checkout shared by every session |
| `PERMISSION_MODE` | `bypassPermissions` | `default` (ask), `acceptEdits`, `plan`, `auto`, `bypassPermissions` |
| `MODEL` | `claude-opus-5-5` | the `default` tier; per thread: `+smart`/`+fast`, `!model <tier|id>` |
| `STREAMING` | on | `off` forces the `chat.update` renderer |
| `FLUSH_MS` | `600` | minimum interval between timed native stream flushes; the first update after an idle gap flushes immediately |
| `SP_PROMPT_CACHE_TTL` | the model profile's Claude Code `promptCacheTtl` (`1h` on the shipped Anthropic profiles), else Claude Code's default | Claude Code's prompt cache TTL, main conversation and subagents (`5m` or `1h`; sets `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`); also passed from a host to its runners, and over any profile's. Through an Anthropic-compatible endpoint (an organization's OpenRouter key) OpenRouter documents `cache_control.ttl: "1h"` on its Messages API, but it is untested with Claude Code (which also sends the `extended-cache-ttl-2025-04-11` beta), so its profile does not ask for it |
| `SP_PROMPT_GUARD` | on | `off` stops withholding copies of Calvin's own prompt from what it posts (`runner/prompt-guard.ts`), for a deployment that works on Calvin itself; also passed from a host to its runners |
| `SP_COMPACT_AT` | `120000` | after a turn whose last request carried more than this many tokens (or after 40 min idle above 60k), the conversation is compacted between turns in a fork that is swapped in only if no message arrived meanwhile (`runner/harness/claude/shadow.ts`, work 068 1c); `0` turns it off. Also passed from a host to its runners |
| `SP_CONTEXT_WINDOW` | `183000` | Claude Code's own auto-compact window in tokens, the backstop for a single turn that grows past the fork compaction (sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; `0` leaves Claude Code's default, the model's window, 1M for Opus here). Claude Code compacts inside the turn, which waits, once a request would carry about the window minus 33k (150k at the default; the window is floored at 100k). Also passed from a host to its runners |

**Host workspaces**

"Passed to runners" means from the host's own environment only: the host
sets every one of them on every launch (`src/runner-env.ts`), empty when it
has none, so a runner never takes a value from the user manager's
environment, which any session can change.

| Variable | Default | |
|---|---|---|
| `SP_DEFINITION` | unset (scratch dirs) | workspace definition JSON; `<SP_DATA>/definition.json` (from the gateway) wins |
| `SP_DATA` / `SP_RUN` | `/data` / `/run/slack-presence` | data volume / token socket dir |
| `SP_FETCH_INTERVAL` | `5m` | housekeeping period (`300`, `30s`, `5m`) |
| `SP_FETCH_TIMEOUT` / `SP_FORK_FETCH_TIMEOUT` | `2m` / `5s` | fetch timeouts; a fork whose fetch times out uses cached refs |
| `SP_FORK_FETCH_FRESH` | `60s` | a fork skips its fetch of a clone fetched this recently and not pushed to since (push webhook); `0` always fetches |
| `SP_FORK_RETENTION_DAYS` | `14` | idle forks with nothing unpushed are removed after this |
| `SP_ARTIFACTS_IDLE_HOURS` | `24` | forks idle this long (no live runner) lose their git-ignored build and dependency directories (`node_modules`, Rust `target`, `.venv`, `.next`, caches; `src/workspaces/idle.ts`); an install or build restores them |
| `SP_SWEEP_AGE_MS` | `600000` | with `SP_LAUNCH=podman`: how old a container, home volume or run directory that belongs to no thread must be before the host's sweep removes it (`src/host/sandbox/sweep.ts`); the sweep runs every half of it, at most every 5 minutes |
| `SP_POOL_SIZE` | `2` | spare runners a host keeps with Claude Code parked, so a new session's first message skips the runner's launch and Claude Code's start (`host/pool.ts`, work 069). A spare is claimed into the session's fork; resumed sessions, and hosts without a prepared workspace for the owner, start cold. On a `podman` host a spare is a container with no thread: no record, no mount of anyone's files, no journal, a token socket that answers nobody; a new thread's record takes the spare's id and its mounts and worktrees go into the running container before the claim (`host/sandbox/spares.ts`). A spare that could not be claimed is removed and the message starts cold; spares do not outlive their host (it tells them to go when it stops, and the next host removes every container of its run root that has no record). `0` turns the pool off |
| `SP_MODEL_PROXY` | unset (the model proxy is down: no session starts, logged as an error) | oc-modelproxy's control socket (`/run/oc-modelproxy/control.sock`); the host binds every runner there to its session's model profile (work 097, `host/model-access.ts`). Required |
| `SP_RUNNER_USER` | unset (runners run as the host's user) | start runners as this user through `sudo -n -u` (work 077, `host/runner-user.ts`), for a host running as `sp-host` |
| `SP_MODEL_SOCKET` | `/run/oc-modelproxy/api.sock` | the proxy's API socket, which runners' model clients connect to; sent to runners in their credentials' `model.endpoint`. With `SP_LAUNCH=podman` a session's container mounts this one socket, at the same path, and nothing else of the proxy's |
| `SP_CODEX_BIN` | `/usr/local/lib/codex/bin/codex` | the pinned Codex CLI a `harness: 'codex'` session runs as `codex app-server` (work 082); passed to runners |
| `SP_CODEX_PEER_CHECK` | on | `off` lets any local process use a Codex session's model loopback; only where runners are not systemd units (a laptop). On, a connection is forwarded only when a process in the runner's own cgroup holds it, and refused if the cgroup cannot be read. Read from the host's own environment only: runners always get `on` unless the host runs with `off` |
| `SP_IMAGE` / `SP_IMAGE_ABI` | unset | the session image of this release and the integer in `deploy/image/ABI` (work 103). The image is `ghcr.io/diggerhq/computer-session@sha256:<digest>`, the line in the release's `deploy/image.pin`: the release pipeline writes it with `deploy/image-pin.sh`, which names only the image main's CI built from the release's `deploy/image`. A release without the file is refused, except on a test computer provisioned with `SP_IMAGE_BRANCH=1`, which runs `:branch-<git tree of deploy/image>`, the tag CI pushes for a branch. Never set by hand: `deploy/vm/provision.sh` writes both to the release's `.sp-version.env`, which the host unit loads, and pulls and warms the image before it switches to the release (`deploy/vm/sandbox.sh`). A host with `SP_LAUNCH=podman` refuses to start without both |
| `SP_LAUNCH` | `systemd` on a hosted computer, `detached` elsewhere; `podman` on a new hosted computer (`deploy/vm/sp-host.sh new` writes its marker, `/etc/slack-presence/sp-launch`; one without a marker stays `systemd` until `sp-host.sh launch podman` drains it) | how a runner is started (`host/launch.ts`): `systemd` (a user unit of the runner user), `detached` (a child process, on a laptop), or `podman` (work 103: each session in its own container `sp-runner-<id>` of `SP_IMAGE`, started by `podman start --attach` in a unit of the runner user; `host/sandbox/`). `podman` needs `SP_RUNNER_USER`, `SP_IMAGE` and `SP_IMAGE_ABI`, and a computer prepared by `deploy/vm/sandbox.sh`; a session's workspace, the person's clones and the thread's own worktree registries are mounted into it by `bin/sandbox-mount.py`, and its worktrees are added inside it by `bin/ws-add.sh`; clones, fetches and the question which build directories git ignores run in helper containers, so the host runs no git on what a session wrote. A session's previews go through a socket of its runner (`SP_PREVIEW_SOCKET`), and its terminal and `/files` run inside its container, or for `/files` of a stopped session in a helper container. A restarted host takes its containers back (`host/sandbox/sweep.ts`): a running container with a record is redialed and adopted with its thread, one that does not answer in time is stopped and resumes on the next message, a stopped one resumes on the next message, and spares, which have no thread, are stopped and removed |
| `SP_PREVIEW_SOCKET` | unset | set by the host for a runner in a container only (`host/sandbox/podman-args.ts`, work 103): the socket in the session's run directory (`runners/<id>.preview.sock`) where the runner pipes the host's preview proxy to the ports this session previewed (`runner/preview-socket.ts`). Without it nothing listens and the proxy dials `127.0.0.1` |
| `SP_OFFLOAD_CONTROL` | unset (no offload) | the build offload service's control socket (`/run/opencomputer-offload/control.sock`, work 136); with `SP_LAUNCH=podman`, while the service says ready, each runner gets its own offload socket (`<SP_RUN>/tokens/<id>.offload.sock`, `host/offload-relay.ts`) and `SP_OFFLOAD_SOCKET` in its boot.env, for `bin/oc-offload` |

**Telemetry** (work 054; runners always hand telemetry to their host, which sends it only if `SP_TELEMETRY_URL` is set)

| Variable | Default | |
|---|---|---|
| `SP_TELEMETRY_URL` | unset (validate and discard) | collector base URL; batches go to `POST <url>/v1/events`, spooled in `<SP_DATA>/state/telemetry/spool` (≤ 100 MB) until accepted |
| `SP_TELEMETRY_CREDENTIAL` | unset (spool, don't send) | this host's signed collector credential; a newer one from the gateway's `welcome` is kept in `<SP_DATA>/state/telemetry/credential` and wins |
| `SP_REGION` | `unknown` | region stamped on every record (e.g. `westus2`); passed to runners |
| `SP_SUBSTRATE` | unset | where runners run (`vm`, `oc-sandbox`); a telemetry dimension, passed to runners |

**Build offload** (work 136; `src/offload/main.ts`, run by `opencomputer-offload.service` as `oc-offload` on a self-hosted AWS box; read from `/etc/opencomputer/selfhost.env`, and only when `/etc/opencomputer/offload.enabled` exists)

| Variable | Default | |
|---|---|---|
| `SP_OFFLOAD_BACKEND` (alias `SP_OFFLOAD`) | unset (off) | `aws-microvm` is the only value; anything else is off, with a warning |
| `SP_OFFLOAD_REGION` | the instance's region | where MicroVMs run and the bucket is |
| `SP_OFFLOAD_BUCKET` | unset (off) | S3 bucket for sources, artifacts and logs (`runs/<instance>/<job>/`, which the stack's policy allows and its lifecycle rule expires) |
| `SP_OFFLOAD_IMAGE_S` / `SP_OFFLOAD_IMAGE_M` | unset (that size is refused; both unset: off) | the builder image's ARN for `--size s` / `m`, as `selfhost/aws/build-offload-image.sh` prints it (a bare name is rejected by the API) |
| `SP_OFFLOAD_IMAGE_VERSION` | the image's latest | |
| `SP_OFFLOAD_MAX_CONCURRENT` | `2` | MicroVMs at once; up to twice as many jobs (at least 4) wait, more are refused |
| `SP_OFFLOAD_MAX_MINUTES` | `60` (at most `480`) | a job's longest run; the MicroVM's maximum duration is this plus 2 minutes |
| `SP_OFFLOAD_SOURCE_MAX_MB` / `SP_OFFLOAD_ARTIFACT_MAX_MB` | `2048` / `2048` | upload and download caps |
| `SP_OFFLOAD_CONTROL` | `/run/opencomputer-offload/control.sock` | the control socket (0660, group `sp-host`, or `SP_OFFLOAD_GROUP`) |

**CI runners** (work 168; `src/ci/main.ts`, run by `oc-ci.service` as `oc-ci` in `ci.slice` on a computer with `/etc/opencomputer/ci.enabled`; installed by `deploy/vm/ci-runner.sh`; read from `/etc/opencomputer/ci.env`. The root helper `deploy/vm/ci-vm.sh` reads `OC_CI_ROOT` and `OC_CI_SHM` from the same file, never from the service)

| Variable | Default | |
|---|---|---|
| `OC_CI_ROOT` | `/data/ci` | set by `oc-ci-disk` (`deploy/vm/ci-disk.sh`): `/ci` on CI's own disk when attached, else `/data/ci`; golden images (`golden/<name>/`, `golden/current`), clone overlays (`clones/<k>/`), job logs (`logs/<jobId>.log`) |
| `OC_CI_SHM` | `/dev/shm/oc-ci` | where the golden's snapshot is staged in RAM; clones restore from it |
| `OC_CI_SLOTS` | `4` (1 to 32) | guaranteed slot units; one is 2 vCPU / 8 GiB, and `2x8` / `4x16` / `8x32` jobs take 1 / 2 / 4. A job within them always starts |
| `OC_CI_BURST_SLOTS` | `8` (at least `OC_CI_SLOTS`) | all slot units, guaranteed and burst. A job beyond the guaranteed ones starts only while `ci.slice` has the free memory below (`memory.max` less `memory.current` less reclaimable page cache), else it is refused `no-memory` |
| `OC_CI_BURST_MIN_FREE_MIB` | `10240` | the free memory a burst job needs at admission |
| `OC_CI_BURST_START_RESERVE_MIB` | `2048` | added to that for every clone still restoring or prepping (its memory has not arrived yet) |
| `OC_CI_SLICE_CGROUP` | `/sys/fs/cgroup/ci.slice` | the cgroup read for that |
| `OC_CI_GOLDEN` | `current` | the golden image's name under `golden/` (`[a-z0-9._-]`). `current` is the release's pinned golden (`deploy/ci-golden.pin`, pulled and snapshotted by `deploy/vm/ci-golden-pull.sh`; see the runbook), or one built by hand |
| `OC_CI_GOLDEN_PULL` | on | `off`: `ci-golden-pull.sh` never replaces `golden/current` (keep a golden built by hand) |
| `OC_CI_RESTORE_MODE` | `ondemand_no_background_fetch_pages` | Cloud Hypervisor's `memory_restore_mode`: `ondemand_no_background_fetch_pages` (pages copied as the guest touches them), `ondemand` (also copies every other page in the background: each clone soon costs its whole memory), `copy`, `copyonwrite` |
| `OC_CI_RESTORE_TIMEOUT_SEC` / `OC_CI_PREP_TIMEOUT_SEC` | `60` / `60` | restore until the guest agent answers; the guest's fresh identity |
| `OC_CI_JOB_TIMEOUT_MIN` | `360` (at most 4320) | a job's longest run, then its VM is destroyed |
| `OC_CI_KEEP_LOGS` | `50` | job logs kept in `logs/` |
| `OC_CI_GUEST_PORT` | `1024` | the guest agent's vsock port (`deploy/vm/ci-golden/oc-ci-guest.py`) |
| `OC_CI_CONTROL` | `/run/oc-ci/control.sock` | the control socket (0660, the host's group: `sp-host`, or the agent's before that migration) |
| `OC_CI_GROUP` | `sp-host` | that group (the unit sets it) |
| `OC_CI_HELPER` / `OC_CI_SUDO` / `OC_CI_CH_REMOTE` / `OC_CI_QEMU_IMG` | `/usr/local/libexec/oc-ci/oc-ci-vm` / `/usr/bin/sudo` / `/usr/local/libexec/oc-ci/ch-remote` / `/usr/bin/qemu-img` | the commands it runs |

**Wire relay** (work 084; `dist/wire.js`, `src/wire/main.ts`, run by `slack-presence-wire.service` as `sp-wire`; see [`deploy/vm/RUNBOOK.md`](deploy/vm/RUNBOOK.md))

| Variable | Default | |
|---|---|---|
| `SP_WIRE_LISTEN` | `127.0.0.1:7071` | where the relay listens; the tunnel's `<tunnelId>.w.opencomputer.dev` ingress points here. Loopback only: every request still needs the edge signature |
| `SP_WIRE_SOCKET` | `<SP_RUN>/wire/wire.sock` | the host's wire socket (`host/wire-link.ts`): edge key, access lists, writers, terminals, files |
| `SP_RUN` | `/run/slack-presence` | as the host's; the relay dials session writers at `<SP_RUN>/runners/<id>.api.sock` |
| `SP_VERSION` | `dev` | the release's commit, in `ready.server.version` (the unit reads it from `.sp-version.env`) |
| `SP_REGION` | unset (`null`) | `ready.server.region` |

## Development

`npm run check` is the gate: typecheck (`tsc`), lint (`biome lint`), unit tests
(`vitest run`, the `*.test.ts` files next to the code) and a file-size ratchet
(`scripts/max-lines.mjs`) and an import-boundary check (`scripts/boundaries.mjs`:
`host/`, `runner/` and `wire/` share code only through top-level `src/`).
CI runs it on every pull request, and `main` deploys only after it passes. `npm run format` applies the formatter.

The integration checks below spawn real processes and are run by hand. None
of them need a real Slack workspace.

| Command | What it checks |
|---|---|
| `npx tsx src/dev/fake-run.ts "<prompt>" ["<steer sent 8s later>"]` | A real agent session against a fake Slack client. Prints every Slack API call with a timestamp and approves prompts automatically. The fast loop for event mapping, batching and steering. |
| `sudo -u sp-host env SP_RUNNER_USER=agent SP_IMAGE=… SP_IMAGE_ABI=… node --import tsx src/dev/sandbox-check.ts` (on a computer, from its release directory, with no host agent running) | The host with `SP_LAUNCH=podman` against an in-process fake gateway and a fake Slack (work 103): a session's runner is a container in a unit of the runners' slice, its record is written, its cwd is `/workspace`, its report names the host's path, its token socket is linked into its run directory, it exits when idle leaving its container, and the next message resumes the same container with its home intact. With a definition of two public repositories: helper containers clone them, a thread has its workspace, its worktree and its own registry mounted, a sibling thread and another person's thread see none of it, `git worktree prune` in one leaves the other, the mount helper refuses what is not the person's, a session of the API has its journal directory, `checkout` adds a repository, and housekeeping removes a stopped thread's ignored `node_modules`. Step 9: two threads, each with a server on the same port and the check's own on the host's; the real `preview` tool, called by a scripted stand-in for the model inside the container (`src/dev/fake-model.mjs`, no credential), reaches the gateway as a virtual port, and the proxy answers from inside the right container and never from the host's port; the probe; a terminal and `/files` over the wire socket (`src/dev/wire-client.ts`), running and stopped, each inside its own thread only (`src/dev/sandbox-check-reach.ts`). Both together: an upload to a running thread is in its workspace directory on the host and reads back while it is stopped, one to a stopped thread (a helper container) is in `/workspace` once it runs again; a terminal commits in the worktree; links to a sibling thread's workspace and to another person's lead nowhere, running or stopped; and a session of the API has `terminal.opened`, `terminal.closed` and `files.pushed` in its journal, written by its runner. With `SP_RUN` / `SP_DATA` it runs on roots of its own, laid out as `deploy/vm/provision.sh` lays out the computer's. With `--spares` it runs step 10 instead (`src/dev/sandbox-check-spares.ts`), on four hosts it starts one after the other: what an unclaimed spare container holds (its mounts, environment, `boot.env`, token socket: nothing of anyone) and costs (its unit's cgroup), a new thread's claim of one (the record under the spare's id, the mounts and worktrees made in the running container, the timings of each part), the pool's size and refill, a delivery beside a refill, new threads back to back, a claim that fails (the spares are paused) answered by a cold start under the same id, the spares of a killed host removed by the next one, which runs another `SP_VERSION` and image name, a spare that outlives the idle time, a spare told to go when its host stops, and the image lock when its file is there; it prints the first reply of new threads with a spare and without, with a repository and with none (`SP_CHECK_N` threads each, 6 unless set). With `--bot` it runs the part about published bots instead (`src/dev/sandbox-check-bot.ts`; work 218), a stand-in bot's threads beside a person's on two hosts, without spares and with: what a shell inside the bot's session finds of the owner, of the organization's repositories and of its Slack token (nothing, where the same search in the person's thread finds them), `checkout_repo` for a repository on its list and one off it, what a shell in its helper container is given, a newer and an older list under a running thread, the person's thread after it all, and the first reply of new threads of both. Model access is the release's oc-modelproxy (`modelproxy/oc-modelproxy`), run by the check with a profile whose upstream is `src/dev/fake-model.mjs`. Needs podman, openssl and the network (github.com), so it does not run in CI. |
| `npx tsx src/dev/workspaces-check.ts [--real]` | Clones, forks, housekeeping and git auth against local bare repositories. |
| `npx tsx src/dev/links-check.ts` | Linked threads against a fake workspace: public, private, DM, guest and Slack Connect cases, other workspaces, caps, and injected instructions in linked text. |
| `npx tsx src/dev/secrets-check.ts` | Secrets on the machine: the env file as bash sources it (changes, removal, files, quoting), redaction of streamed and posted text, and a real runner process given secrets and variables over its socket. |
| `npx tsx src/dev/silent-check.ts` | Silent turns from scripted model streams: a `<no-reply/>` reply posts nothing and is never shown. The rule itself is `src/runner/silence.ts`, tested in `silence.test.ts`. |
| `npx tsx src/dev/model-check.ts` | `!model` and `+smart`/`+fast` against the real Agent SDK with a local stand-in for the Anthropic API (no credentials): switching while idle, mid-turn, an unknown id (clear error, nothing changes) and across a runner restart, asserting the model each API request actually used. |
| `npx tsx src/dev/names-check.ts` | What the model reads about who is speaking and where, against the real Agent SDK with a stand-in Anthropic API (no credentials): the sender's and mentioned people's Slack names, the channel name, one lookup per person and per session, and ids standing in (within ~0.8 s) when Slack fails or hangs. |
| `npx tsx src/dev/telemetry-check.ts` | Runner telemetry (work 054) against the real Agent SDK with a stand-in Anthropic API (no credentials): the event sequence and turn row of a turn that thinks, runs a tool and answers, then a warm turn; thinking counted as model time, not overhead. |
| `npx tsx src/dev/addressing-check.ts` | A real agent in a multi-person thread: answers messages for it, stays silent on others. |
| `npx tsx src/dev/tunnel-check.ts` | Starts the tunnel and Bolt's receiver, then sends a signed `url_verification` through it. |

## Project layout

```
src/
  protocol.ts       the contract between gateway, host and runner; the only code two processes share at runtime
  ipc.ts            newline-delimited JSON over unix sockets (host ⇄ runner, helpers → host)
  tiers.ts          +smart / +fast model tiers (parsed by the gateway, applied by the runner)
  secret-names.ts   which names a secret may have (gateway and runner)
  slack-text.ts     Slack message markup → plain text for the model
  links.ts          Slack permalinks in a message → linked thread content, if everyone may see it
  access.ts         session roles: who may do what, `!access` syntax, the strings (access-views.ts: Block Kit)
  build.ts          which commit is running (shown in footers and !status)
  log.ts, env.ts    logging; .env load and write-back
  host/             host agent: forks, runner lifecycle, token relay;
                    previews.ts: preview URLs (cloudflared, preview-proxy.ts, preview-probe.ts,
                    preview-dial.ts and sandbox/preview-ports.ts for sessions in containers)
  runner/           one session per process:
    main.ts           the process: socket to the host, credentials, deliveries
    session.ts        one conversation: a long-lived Agent SDK query() mapped to Slack;
                      prompts, steering, interrupts
    system-prompt.ts  what is appended to Claude Code's system prompt; SILENT
    help.ts           the !help text
    segment.ts        one live Slack message: makes the calls and keeps the timer for the message
                      writer in contracts/slack/ (message-writer.ts: what to send Slack next, as a
                      function without calls or a clock; message-render.ts: a card as a stream
                      chunk, a message as markdown), which the platform's writer runs too
    format.ts         terminal-style tool titles and output tails
    agents.ts         the subagents panel
    attachments.ts    Slack uploads → model input
    spawn.ts          the start_thread tool
    threads.ts        the read_thread, links and post_thread tools
    work.ts, work-tools.ts  the work tools on the thread itself (needs, notes, results, done)
    reach-tools.ts, doc-tools.ts  the tools on the threads around it, and on its Doc
    role-notes.ts     the one note every thread is told about the work
    not-the-persons.ts  the labelled block around a message no person wrote
    anchor.ts         every cloud call from a tool call carries that call's turn, id and seq
    preview.ts        the preview and unpreview tools: public URLs for a session's servers
    preview-socket.ts the socket that lets the host's preview proxy into a container's previewed ports
    send-file.ts      the send_file tool: workspace files → the thread
    post-card.ts      the post_card tool: json-render specs → Block Kit cards
    display.ts        the one filter between the model and its readers: reminders, the prompt guard, secrets
    session-secrets.ts  a session's secrets: env file, redaction, the request_secret tool
  workspaces/       definitions, clones, worktree forks, housekeeping
  main.ts           the one-machine bot (Bolt, HTTP + OAuth install)
  provision.ts      config-token rotation, app manifest create/update, ngrok
  workspace.ts      scratch workdirs and git diff (one-machine mode)
  dev/              fakes and checks
scripts/            `npm run check` helpers: file-size ratchet, import boundaries
bin/                git credential helper and gh shim for hosts; ws-*.sh, the git sequences of src/workspaces
definitions/        workspace definitions (computer.json + its root AGENTS.md)
hooks/knowledge/    git hooks the host installs in the knowledge repository's clone
deploy/             session image, VM provisioning, runbook
```
