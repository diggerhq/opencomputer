# Changelog

## 3.4.0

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
- A reader more than 500 events behind, or reset below everything it holds,
  is given the log's end again in one update instead of reading its way
  there.
- Breaking for TypeScript callers: `events()` no longer takes `tailTurns`
  (a second argument does not compile), and `hasEarlier` is required on
  `EventsUpdate`. A subscriber that joins a window already held gets it with
  `reset: { seq: null }`.
- With `keepEvents`, the window's older edge is kept in `ev/<session>/prev`;
  events kept by an earlier version without it are read again.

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
