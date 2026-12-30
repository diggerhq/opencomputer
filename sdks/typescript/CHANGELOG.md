# Changelog

## Unreleased

- `@opencomputer/sdk/computer`: `work.done` (`{ items: [{ sid, outcome }] }`):
  an agent marks up to 50 threads under its own Done as one change with one
  Undo, and each is answered on its own. `thread.reopen` is also an agent's,
  for a thread it marked Done itself.
- `@opencomputer/sdk/computer`: `client.bots.cards` lists the published bots
  you can talk to, a teammate's too, each as its `BotCard`. `BotCard.slack`
  is the Slack workspace the bot is in and the address of its app there.
- `@opencomputer/sdk/computer`: a published bot's own Slack app.
  `client.bots.slack` reads, adds and removes it (`BotSlack`,
  `BotSlackFailure`, `BotSlackLeft`).
- `@opencomputer/sdk/computer`: a published bot can hold secrets of its own.
  `BotGrant.kind` can be `secret`. `client.bots.grants` puts one by name with
  its `value` (`file` for one a tool reads as a file) and takes it away; no
  answer holds a value. `grant.ask` takes `secret`: the owner answers by
  giving it, or with a no.
- `@opencomputer/sdk/computer`: `SessionRow.holder` is the member a thread is
  for: of a published bot's conversation, the person who has it. It is null
  for a thread in a Slack channel, which is on nobody's Home, and
  `derive.holderOf` goes by it.
- `@opencomputer/sdk/computer`: a published bot can write to a repository.
  `BotGrant.rights` and `BotGrantEntry.rights` can be `write`, and so can
  what `client.bots.grants` puts; `grant.ask` takes `rights`.
- `@opencomputer/sdk/computer`: a refused `client.bots.publish` makes
  nothing, unless its error names a `bot`. `client.bots.delete` removes a bot
  that is still `publishing`. An audience of people takes members of the
  organization only (`unknown_member`).
- `@opencomputer/sdk/computer`: `client.bots.publish` makes a published bot
  from a private one, with the Doc's text, who can talk to it and what it can
  use (`PublishBotBody`, `BotGrantEntry`). The private bot's feed has a new
  event, `bot.published`. `BotState` has `publishing`: a bot whose publish
  has not finished, which takes no messages yet.
- `@opencomputer/sdk/computer`: a proposed change to a Doc is on the thread
  whose Doc it is, and `ProposalRow.what` says that it changes the Doc or the
  bot's instructions. Its author's own words are `args.said`, as plain text.
- `@opencomputer/sdk/computer`: what a published bot can use.
  `client.bots.grants` lists, gives and takes away connections and
  repositories (`BotGrant`, `BotGrants`); `client.bots.card` is the bot as
  those it talks to see it (`BotCard`); `update` takes `audience`. The feed
  has a new event, `bot.grants.changed`. `grant.ask` takes `repository`.
  `SessionRow.published` says that a bot is a published one.
- `@opencomputer/sdk/computer`: a published bot asks its owner for what it
  cannot reach. The need says what a yes gives (`BotNeed.proposal`,
  `NeedRow.proposal`: `BotProposal`), and is answered by a choice, never in
  words. The mutation `grant.ask` (`POST /work/threads/{sid}/asks`) raises it.
  A connector's names every tool a yes gives (`tools`); approved ones too many
  to show are not given, and counted in `toolsLeftOut`.
- `@opencomputer/sdk/computer`: `derive.homeOf` lists a question whose session
  row the person is not sent, as in a conversation with another member's bot:
  one that names them (`NeedRow.asks`), and no other.
- Breaking, `@opencomputer/sdk/computer`: a bot has no `access`, and
  `BotSettings.access` is gone: a bot is its owner's alone. `Bot` says its
  `state`, `audience`, `maker`, `publishedFrom` and `publishedAs`.
- `@opencomputer/sdk/computer`: `client.bots`, the bots API (`/bots`): make
  one, open a conversation with it by a key of yours or `me`, send messages,
  read its feed from a cursor, answer what it asks and read or write its Doc.
  An ended bot can still be read (`Bot.endedAt`; `list({ archived })`).
  A session that is a conversation says its key (`Session.conversation`).
- Breaking: removed the `@opencomputer/sdk/agents` entry point (the
  Serverless Agents management client). `@opencomputer/sdk/computer` is
  unchanged. Code that needs `/agents` pins 3.9.0 or earlier.
- `@opencomputer/sdk/computer`: schedules (design 027), an instruction a
  session runs at set times. `client.schedules` sets, lists, changes, ends and
  runs them (`Schedule`, `ScheduleRun`); the feed has a new kind, `schedule`
  (`ScheduleRow`), and `SessionRow.runOf` names the run a session was started
  for. A turn a schedule started has the cause `run:<id>`.
- `@opencomputer/sdk/computer`: a thread's page can be arranged (design 026
  4.3). Mutation `page.set` (`PUT /work/threads/{sid}/page`) takes
  `items`, which set what is `visible` on it, and the new row `arrangement` (`ArrangementRow`) says how a
  page differs from the default. The things themselves do not change.
- `@opencomputer/sdk/computer`: a new feed kind, `highlight` (`HighlightRow`):
  a passage of a message kept marked in its thread, by the message's `seq` and
  its words. The mutation `highlight.set` marks one and takes it away.
- A client that asks for a feed kind its stored cursor was not read for reads
  the feed again from the start, once, showing what it holds until then. It
  used to go on from the cursor, without the rows of that kind from before.

## 3.6.0

- `@opencomputer/sdk/computer`: `events(sessionId)` is a window on the end of
  the session's log. Its first value is the last 200 events, read in one
  request and told in one update with `reset: { seq: null }`, however long
  the log is; it was the last 20 turns, read and told a page at a time.
  Every `EventsUpdate` carries `hasEarlier`.
- New `earlier(sessionId)`: extends the window back by a page of up to 500
  events, told through `events()` and by the promise, which resolves with
  the update or null when nothing was read. Calls made while one runs share
  it.
- New `prefetch(sessionId)`: reads the window without following it, so a
  later `events()` has it at once. It resolves with the window, or null when
  it could not be read.
- New `held(sessionId)`: the window as memory or storage has it, or null,
  without a request.
- A reader more than 500 events behind, or reset below everything it holds,
  is given the log's end again in one update instead of reading its way
  there.
- An event whose stored data is gone comes with `data: null`; it used to fail
  every read of its page.
- Needs a server that reads `GET /sessions/{id}/events?before` (3.4's).
- Breaking for TypeScript callers: `events()` no longer takes `tailTurns`
  (a second argument does not compile), and `hasEarlier` is required on
  `EventsUpdate`. A subscriber that joins a window already held gets it with
  `reset: { seq: null }`.
- With `keepEvents`, a session's window is kept as one value in `ev/<session>`:
  its last 500 events, for the 50 sessions last written (`ev/recent`). It is
  removed when the server refuses the session. Events kept by an earlier
  version are not read.

## 3.5.0

- `@opencomputer/sdk/computer`: threads with parents (design 026). A `session`
  row carries what its `place` row held (`parentSession`, `position`,
  `placedBy`, `doneAt`, `doneBy`, `outcome`, `keep`, `broughtBackAt`,
  `earlierAt`) with `thingSince` and `wasTrack`; new rows `need` (`NeedRow`)
  and `note` (`NoteRow`), each with where it was raised (`Anchor`). A server
  sends them to a client that sets `ClientOptions.things`; one that does not is
  sent the rows from before (`track` and `place`), so a client built on 3.3 or
  3.4 keeps working after the server's copy.

- `@opencomputer/sdk/computer`: `derive`, what is computed from rows and never
  stored: which threads are things, what needs the person, a thread's state,
  the sections of home and the order of the list (`derive.index(rows)`, then
  `derive.homeOf`, `derive.listOf`, `derive.stateOf`, ...).

- `@opencomputer/sdk/computer`: mutations `need.answer`, `need.withdraw` and
  `say`. `thread.place` takes `parent`, `thread.attention` takes `options`,
  `recommend` and `holds`, `thread.delete` takes `threads`, and `doc.save`
  takes `sid` (`PUT /work/threads/{sid}/doc`); the shapes from before
  (`trackId`, `tid`) are still taken. `MutationValues` types the value of a
  reply. Also exported: `MUTATION_TABLE`, `MUTATION_ROUTES`,
  `MUTATION_ROUTES_ALSO`, `EDGE_MUTATIONS`, `matchMutation`,
  `mutationRequest`, `NEED_OPTIONS_MAX`, `NEEDS_OPEN_MAX`, `THREAD_DEPTH_MAX`,
  `ThingRefusal`. `makeId` takes `nd` and `nt`.

- `@opencomputer/sdk/computer`: `CreateSessionBody.parent`, the thread a new
  one starts under; `parent` on `GET /sessions`; `OpRow.cause` and the op name
  `route`; a Doc row's `sessionId`.

- `@opencomputer/sdk/computer`: `FeedFrame.counts.parentEarlier` and
  `doneEarlier` (how many of the top-level threads out of the snapshot are
  Done), and `done=1|0` on `GET /work/threads`, so a list counts and reads
  Earlier and Done apart.

## 3.4.0

- `@opencomputer/sdk/computer`: the bodies of Inspect's reads (design 026).
  `EventPage` gains `earlier`, `gaps` (`EventGap`: an event whose stored data
  is gone, sent with `data: null`) and `raw`, for `GET /sessions/{id}/events`
  with `callId`, `before` and `raw`. New `UsageReply` (`GET /sessions/{id}/usage`,
  tokens per turn and in total), `ComputerReply` (`GET /sessions/{id}/computer`,
  never waking the machine) and `SessionsPage` (`GET /sessions`, now also with
  `archived=all`). `TurnSummary.cause` (`TurnCause`): what caused a turn.

- `@opencomputer/sdk/computer`: `mutate()` also returns `op`, the id of the
  operation the server wrote for it (`MutateOk.opId`), or null: what `undo`
  takes back. Result, proposal and op rows carry the call that made them
  (`atCall`, `turnId` beside `atSeq`; a result's `createdAt`).

- `@opencomputer/sdk/computer`: `ClientOptions.things`, off by default. A
  client that sets it says it reads threads with parents: `things: true` in
  its `hello`, and `things=1` on its reads of `/feed`, `/work/threads` and
  `/work/search`. Today's server ignores both.

## 3.3.0

- `@opencomputer/sdk/computer`: files attached to a message.
  `attach(sessionId, file)` uploads a file ahead of its message, straight to
  a signed URL, and answers its id and a `Signal<PendingAttachment>` with the
  progress; `send` and `createSession` take the ids in `attachments` (at most
  `ATTACHMENTS_PER_MESSAGE`) and wait until every one is `ready`.
  `attachments()` lists the pending ones, `removeAttachment(id)` drops one,
  and `attachmentUrl(sessionId, id, { download })` answers a signed URL of a
  sent one. `ClientOptions.uploadTo(url, req)` sends the bytes with progress
  (default: `fetch`, without credentials and without progress).
- `Capabilities.features.attachments`: false when the deployment has no
  store for files (missing on an older server: read it as true).

## 3.2.0

- `@opencomputer/sdk/computer`: a `pr` result carries `pull` (`PullRecord`),
  what the platform knows of its pull request: `head`, `draft`, `checks`, a
  merge or revert under way (`merging`, `reverting`), and the merge and revert
  made of it (`merge`, `revert`). It is null until GitHub has said anything.
- Changed: a pull request's check conclusion is `pull.checks`. It was
  `meta.checks`; `meta` is now only what the agent wrote.
- New mutations `result.merge` (`{ resultId, head?, at? }`) and
  `result.revert` (`{ resultId }`): a person merges a thread's pull request,
  and reverts the merge. `head` is the commit they saw and `at` when they
  clicked; a merge of another head, or of a click older than five minutes, is
  refused.

## 3.1.3

- New entry point `@opencomputer/sdk/computer`: the client of Computer's
  tracks and threads. `createClient({ principal, fetch, connect, storage })`
  returns a `Client` with the feed (`feed(kinds)`), a session's events and
  live deltas (`events`, `deltas`), and writes that are applied at once and
  queued in `storage` until the server takes them (`mutate`,
  `createSession`, `send`, `answer`, `dismiss`, `interrupt`, `settings`).
  `pending()` lists the queued writes and `failures` reports refused ones.
  `setSecret` is sent at once, never queued. `read(path)` is a one-off read;
  an error reply throws `Refused`. The caller supplies `fetch` (with the
  API prefix and credential), the `/live` socket (`connect`) and `storage`;
  `memoryStorage()` keeps it in memory.
- Also exported from it: the row, HTTP body and socket frame types, the
  mutation names and arguments (`MutationName`, `MutationArgs`), `makeId`,
  and the review summary schema (`ReviewSummary` and its parts as zod
  schemas, `REVIEW_SCHEMA_ID`, `reviewJsonSchema()`).
- `zod` is now a runtime dependency, used by `@opencomputer/sdk/computer`.
- `@opencomputer/sdk/agents` is unchanged.

## 3.0.0

Breaking. The sandbox client is removed; the package keeps only the
Serverless Agents management client at `@opencomputer/sdk/agents`, which is
unchanged from 2.3.1.

- The package root (`@opencomputer/sdk`) and `@opencomputer/sdk/node` are no
  longer exports; importing either fails to resolve. Removed with them:
  `Sandbox`, `ScalingLockedError`, `PlanLimitError`,
  `SandboxFamilyLimitError`, `Browser`, `BrowserProfile`,
  `BrowserProfileAuthCheck`, `SandboxAgent`, `Filesystem`, `Exec`,
  `ExecTimeoutError`, `Mounts`, `Shell` (`ShellBusyError`,
  `ShellClosedError`), `Pty`, `Templates`, `Image`, `Snapshots`, the sandbox
  `Webhooks` and `WebhookDeliveries`, `verifyWebhook` and
  `WebhookVerificationError`, `SecretStore`, `Usage`, `Tags`,
  `prewarmConnections`, `SDK_VERSION`, `SDK_VERSION_HEADER`, and their types.
- The `undici` dependency is dropped; the package has no runtime
  dependencies.
- Code that still uses the sandbox client pins `@opencomputer/sdk@2`.

## 2.3.0

- `@opencomputer/sdk/agents`: questions. `Session.question` is the question
  the agent asked with `ask`, or `null` (`SessionQuestion`); a turn that
  ended by asking completes with `outcome: "question"` (`TurnOutcome`).
  `turns.send(id, { input, answers: questionId })` answers it; naming a
  question that is not the open one is `409 question_stale`.
  `sessions.questions.dismiss(id, questionId)` closes it without an answer.
- `TurnReceipt` is now a union: `AdmittedTurnReceipt` (`turnId`, `status`,
  `duplicate`) or `HeldTurnReceipt` (`status: "held" | "discarded"`,
  `questionId`, `duplicate`, no `turnId`) for input sent while a question is
  open without answering it. Code that read `receipt.turnId` as a string
  narrows on it first (`if (receipt.turnId !== undefined)`); a session that
  never asks returns only admitted receipts. The React hook's matching
  change is `@opencomputer/react` 0.4.0, where `SendReceipt.turnId` becomes
  optional and `questionId` is set on a held receipt.
- A turn queued when a question was asked settles as `cancelled` with
  `reason: "held"` and `questionId`, on the turn and on its `turn.cancelled`
  event (`discarded: true` when a stop dropped its input).
- Events: `question.asked`, `question.answered`, `question.closed` with
  `reason` `stopped | dismissed | ended | undeliverable`
  (`QuestionClosedReason`); `message.held`, then `message.delivered` or
  `message.discarded`, for each held input; `delivery.failed` for a channel
  activity the platform could not post.

## 2.2.0

- `@opencomputer/sdk/agents`: `sessions.list` takes exact filters
  (`SessionFilters`: `projectId`, `environment`, `agentId`, `status`, `deploymentId`,
  `externalReference`, `createdAfter`, `createdBefore`, `updatedAfter`,
  `labels`) and a `cursor`, and returns `nextCursor` (`null` on the last
  page); `sessions.iterate` walks every page. `externalReference` on
  `sessions.create` is your opaque reference to the session, returned on
  the session, its list row and its `session.*` events, and part of the
  creation identity.

## 2.1.2

- `@opencomputer/sdk/agents`: the transport called `fetch` as a method of the client, which a native fetch refuses with `Illegal invocation` in workerd; it is now called as a plain function. Found by the Development proof of a Worker without Node compatibility. No API change.

## 2.0.0

Breaking. The `OpenComputer` class that wrapped the Durable Agent Sessions
API at `api.opencomputer.dev/v3`, `connectSession`, and their agents,
sessions, credentials, repos, GitHub apps, hooks, watches, schedules and
destinations resources are removed. Customers of that API pin the last
published version that has it, `1.1.1`.

- `@opencomputer/sdk/agents` is a new subpath export: the
  `OpenComputer` client for the Serverless Agents management API at
  `app.opencomputer.dev/api/managed-agents`, mirroring the documented routes
  (`sessions`, `sessions.turns`, `sessions.events`, `projects`,
  `projects.memory`, `projects.webhooks`, `projects.eventSubscriptions`,
  `projects.github`, `agents`, `deployments`), with one `OpenComputerError`
  of `{ code, status, message }`, plus `retryAfter` from a `429` and
  `sessionId` when the API tied the failure to a session
  (`session_publication_unconfirmed`). The client retries nothing and follows
  no redirect. Its module graph has no Node dependency and runs nothing at
  import, so it loads in Cloudflare Workers without Node compatibility.
- `startSessionOnDocument`, the memory types and the event subscription types
  move to that subpath; `oc.sessions.startOnDocument` is the same call on the
  client. Its `NotFoundError` and `ConflictError` become `OpenComputerError`
  with codes `memory_document_deleted` and `idempotency_key_reused`.
- The package root keeps the sandbox client and `verifyWebhook`. Importing it
  no longer replaces Node's global fetch dispatcher and no longer opens
  connections: the sandbox client owns its HTTP/2 pool and passes it to each
  request, creates it on the first request, and warms it on the first
  `Sandbox.create`. Programs that measured creates after a bare import call the
  exported `prewarmConnections()` before their loop.
