// Session runner (work 045): one process per active session, started by the
// host agent outside its own process tree. Runs one Session (Agent SDK query)
// in the session's fork and renders straight to Slack with the bot token. It
// listens on a unix socket for the host (HostToRunner / RunnerToHost, one JSON
// per line) and outlives the host: when the host restarts it reconnects here
// and gets the current report.
//
// A spare runner (work 069) starts with no session: it parks a Claude Code
// (spare.ts) and reports `spare` until the host `claim`s it for a session,
// whose fork is complete by then; from there it is that session's runner.
// Its socket, unit and secrets are named by its id, not the session.
// A spare's kind (model-key.ts `spareKind`) is the route it parked on's.
//
// The session's harness is its spec's (work 082): Claude Code, or Codex for
// `harness: 'codex'`. harness/codex/ is imported only then, so a Claude
// runner neither loads nor parses it. A spare parks Claude Code; claimed for
// a Codex session it closes it, drops the model route it parked with, and
// starts Codex as a cold runner would, minus the runner's launch.
//
//   RUNNER_SPEC='<RunnerSpec JSON>' node --import tsx src/runner/main.ts
//
// Credentials arrive as a `credentials` message (or SLACK_BOT_TOKEN in the
// environment) and are kept in memory only. The model's never reach a runner:
// the message's `model` names the session's route through the host's model
// proxy (model-access.ts, work 097). Secrets people give the
// session (work 046) arrive as `secrets` before deliveries and on change; see
// session-secrets.ts for how they reach commands and stay out of Slack.
// Work 084: with RunnerSpec.api or claim.api it is the session's API writer too (api/attach.ts).
// SP_FAKE_SLACK=1 renders to a fake client that prints every call; SP_SLACK_API_URL points the real client
// at another Slack API base URL (a local fake, in dev checks).

import net from 'node:net';
import './clean-env.js'; // first: before any module reads the environment
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WebClient } from '@slack/web-api';
import { Session, type SessionHooks } from './session.js';
import { attachmentsDir, fetchAttachments, interruptDownloads, restoreAttachments } from './attachments.js';
import { linkedFiles, slackLinked, withLinked } from '../links.js';
import { commandAction, commandWord } from '../access.js';
import type { Authority, SlackTurn } from './api/api.js';
import type { SentFrom } from './api/tap.js';
import { SessionSecrets, redactingClient, sessionVars } from './session-secrets.js';
import { PromptGuard } from './prompt-guard.js';
import { codexBin } from '../runner-env.js';
import { fakeSlack } from '../dev/fake-slack.js';
import { lines, pidFileFor, secretsFor, send, tokenSocketFor } from '../ipc.js';
import { type ApiAttachment, HOST_RUN, type RunnerApi } from '../protocol.js';
import { type AttachedApi, attachApi } from './api/attach.js';
import { NullSurface } from './api/surface.js';
import { RunningSubagents } from './api/running.js';
import { workspacesEnabled } from '../workspaces/index.js';
import type {
  HostCredentials,
  TraceContext,
  HostToRunner,
  RunnerSpec,
  RunnerToHost,
  SecretRequest,
  ConnectionRequest,
  SessionReport,
  PreviewToolResult,
} from '../protocol.js';
import { log } from '../log.js';
import { askKey, cloudApi } from './cloud.js';
import { anchoredApi } from './anchor.js';
import { redriveSent } from './sent-redrive.js';
import { copyPersonFiles as copySlackFiles, withPersonFiles } from './slack-files.js';
import { StartBlock } from './start-block.js';
import { renderTarget, sessionInfo, specView } from './spec-view.js';
import { type Work, workSession } from './work.js';
import { endDevices } from './device.js';
import { createTelemetry } from '../telemetry/emitter.js';
import type { Dimensions } from '../telemetry/envelope.js';
import { TIERS, tierOf } from '../tiers.js';
import { codexRoot } from '../codex-home.js';
import { meteredClient } from './surface-meter.js';
import { serveFiles } from './send-file-socket.js';
import { servedPreviews } from './preview-socket.js';
import { Waiters } from './waiters.js';
import { depsAvailable, depsRequests } from './deps-add.js';
import { checkoutRequests } from './checkout-requests.js';
import { TurnEvents } from './turn-events.js';
import { sampleLoopLag } from './loop-lag.js';
import { presetTtls } from './cache-ttl.js';
import { configureCompaction } from './harness/claude/shadow.js';
import { Ordered } from './ordered.js';
import { Spare } from './harness/claude/spare.js';
import { claudeSpare } from './harness/claude/harness.js';
import { effortOf, speedOf } from './model-switch.js';
import { ensureSkills } from './skills.js';
import { runnerModelAccess } from './model-access.js';
import type { Harness, HarnessKind } from './harness/types.js';
import { resumable } from './harness/claude/resume.js';
import { nameSession } from './harness/claude/title.js';

const env = process.env;
type Bound = NonNullable<RunnerSpec['session']> & { began?: boolean };
const spec: RunnerSpec = JSON.parse(env.RUNNER_SPEC ?? '');
/** The session: from the start, or once a spare is claimed. */
let ss: Bound | undefined = spec.session;
const ROOT = path.resolve(import.meta.dirname, '..', '..');
// Named as the socket is: the runner's id, or its session key from a host before work 069.
const secrets = new SessionSecrets(secretsFor(HOST_RUN, path.basename(spec.socket, '.sock')));

// Commits are authored by the initiator (sessionVars) and committed by the app identity.
Object.assign(env, {
  GIT_COMMITTER_NAME: env.SP_COMMITTER_NAME ?? 'Computer',
  GIT_COMMITTER_EMAIL: env.SP_COMMITTER_EMAIL ?? 'computer@users.noreply.opencomputer.dev',
  // What bin/git-credential-slack-presence and bin/gh need to find the host: this runner's own
  // token socket, where the host knows which session asks (work 080).
  SP_RUN: HOST_RUN,
  SP_TOKEN_SOCKET: tokenSocketFor(HOST_RUN, path.basename(spec.socket, '.sock')),
  // bin/calvin-send-file: scripts post files into the thread (send-file-socket.ts). Not
  // `.sock`: the host takes every `*.sock` in the runners directory for a runner.
  SP_FILES_SOCKET: spec.socket.replace(/\.sock$/, '.files'),
  // Sourced by Claude Code before Bash commands: the session's secrets, current at each command.
  CLAUDE_ENV_FILE: secrets.envFile,
});
configureCompaction(env); // between turns in a fork (shadow.ts), Claude Code's own as the backstop
// The gh shim (this release's bin/) goes first on PATH: gh gets a GitHub App
// token from the host's token socket, or runs as is when there is none. With a
// workspace definition (VM), git gets the same tokens through the credential
// helper; on a laptop the person's own git credentials stay.
const bin = path.join(ROOT, 'bin');
const helper = path.join(bin, 'git-credential-slack-presence');
if (existsSync(helper)) {
  // Work 183: then the thread's Nix toolchain (deps_add), a link the host points at its env; absent until it has one.
  const toolchain = depsAvailable() ? [path.join(HOST_RUN, 'toolchain', 'bin')] : [];
  env.PATH = [bin, ...toolchain, env.PATH ?? ''].join(path.delimiter);
  if (workspacesEnabled()) {
    // Appended to any GIT_CONFIG_* already set. The empty value drops other helpers;
    // useHttpPath sends owner/name, so the token can be narrowed to the repository.
    let n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
    for (const [k, v] of [
      ['credential.https://github.com.helper', ''],
      ['credential.https://github.com.helper', helper],
      ['credential.https://github.com.useHttpPath', 'true'],
    ]) {
      env[`GIT_CONFIG_KEY_${n}`] = k;
      env[`GIT_CONFIG_VALUE_${n}`] = v;
      n++;
    }
    env.GIT_CONFIG_COUNT = String(n);
  }
}

// Telemetry (work 054): batches go to the host, which validates and ships them;
// while no host is connected they wait in the emitter's bounded buffer.
// A spare's events carry the session from its claim on.
const telemetryBase: Dimensions = { harness: 'claude-agent-sdk', ...(env.SP_SUBSTRATE ? { substrate: env.SP_SUBSTRATE } : {}) };
const telemetry = createTelemetry({
  service: 'runner',
  version: spec.version,
  region: env.SP_REGION || 'unknown',
  send: (batch) => out({ t: 'telemetry', batch }),
  base: telemetryBase,
});
const flushTelemetry = () => void (host && telemetry.flush());
setInterval(flushTelemetry, 2000).unref();
const turns = new TurnEvents(telemetry, {
  model: () => s?.info.model,
  tierOf, apiClients: () => api?.api.log.hub.clients, // Q1: turn.started splits by protocol and clients
  provider: () => sub.profile(), steersUnreported: () => s?.kind.id === 'codex',
});
sampleLoopLag((l) => turns.loopLag(l));
// Work 097: the session's route through the host's model proxy; the prompt cache TTL (cache-ttl.ts) comes with it.
const sub = runnerModelAccess({ env, cacheTtl: { explicit: env.SP_PROMPT_CACHE_TTL, preset: presetTtls(env) }, hooks: {
  session: () => s,
  harness: () => ss?.harness ?? 'claude',
  out: (m) => out(m),
  downgraded: (from, to) => telemetry.emit('model.downgraded', { data: { from, to } }),
} });

const guard = new PromptGuard(env.SP_PROMPT_GUARD !== 'off', (words, where) => turns.promptWithheld(words, where));
const makeClient = (token?: string) =>
  meteredClient(
    redactingClient(
      env.SP_FAKE_SLACK === '1'
        ? fakeSlack((l) => log.info(l))
        : new WebClient(token, env.SP_SLACK_API_URL ? { slackApiUrl: env.SP_SLACK_API_URL } : {}),
      (t) => guard.redact(secrets.redact(t)),
    ),
    (c) => turns.surfaceCall(c),
  );
let botToken = env.SLACK_BOT_TOKEN;

function applyCredentials(c: HostCredentials) {
  const route = sub.apply(c.model);
  if (route === 'switch') hooks.restart?.(); // another harness environment: finish the turn, exit
  if (c.slack && c.slack.botToken !== botToken) { // null may be a read that failed at the gateway: a live thread keeps its token
    botToken = c.slack.botToken;
    if (s?.thread.slack) s.client = makeClient(botToken);
  }
  // The host sends credentials on connect, so Claude Code starts before the first
  // message, replacing one no message went into yet. A spare parks one with them,
  // and parks again on another kind. Codex starts at its first message.
  if (route !== 'set') return;
  if (s) s.kind.id === 'claude' && s.prewarm(true);
  else spare?.warm(sub.kind()!);
}

// ---- the session

let host: net.Socket | undefined;
let exiting = false; // idle exit: new work cancels it
let restarting = false; // !restart: exits after the turn, whatever arrives
let quitting = false;
const tasks = new RunningSubagents(); // reported; no idle exit until they end (work 084)
let uploads = 0; // a shared file's uploads (design 022 5.1): the same
const working = () => tasks.size + uploads;
const out = (m: RunnerToHost) => send(host, m);
let writes: string | undefined; // the `cs_` id this runner is the API writer of, once it is (`link`): said with every report, for a host that finds it running

const report = (status: SessionReport['status'] = s!.isBusy ? 'busy' : 'idle'): SessionReport => ({
  sessionId: ss!.sessionId,
  status,
  sdkSessionId: s!.info.sdkSessionId,
  forkPath: s!.info.cwd,
  runnerVersion: spec.version, ...(process.env.SP_RUNNER_WIRE && { runnerWire: process.env.SP_RUNNER_WIRE }), // wire: host/release.ts
  model: s!.info.model,
  effort: s!.info.effort,
  speed: s!.info.speed,
  mode: s!.info.mode,
  ...(ss!.harness === 'codex' && { harness: 'codex' as const }), // absent for Claude: its report is unchanged
  ...(tasks.size > 0 && { subagents: tasks.size }), // absent: none (work 084)
  ...(uploads > 0 && { uploads }),
  delivery: { mode: ss!.delivery.mode, generation: ss!.delivery.generation, surfaceId: ss!.delivery.surfaceId },
  features: [...FEATURES],
});
/** What this runner takes, by FEATURES_9's names (contracts/host/frames.ts). */
const FEATURES = ['previews'];
const sendSpare = () => spare && out({ t: 'spare', spare: { id: spec.id!, ready: spare.ready, version: spec.version, kind: spare.kind } });

const previews = servedPreviews(env.SP_PREVIEW_SOCKET, {
  preview: (req) => askGateway<PreviewToolResult>((id) => ({ t: 'preview', id, req })),
  unpreview: (name) => askGateway<unknown>((id) => ({ t: 'unpreview', id, req: { name } })).then(() => {}),
});
// The public API as this session's agent (section 41): the key is the token socket's, bound to the session. What a
// tool call sends carries that call's anchor (design 026 5.1), from the tap of the session's API writer.
const work: Work = {
  api: anchoredApi(cloudApi({ key: () => askKey(env.SP_TOKEN_SOCKET!) }), () => api?.api.tap.anchors),
  role: () => ss?.role,
  session: () => workSession(ss),
};
const start = new StartBlock(work);
const hooks: SessionHooks = {
  busy: (busy) => {
    out({ t: 'report', report: report(), writes });
    if (!busy) flushTelemetry(); // the turn row leaves before an idle exit can
    if (!busy && ((exiting && !working()) || restarting)) quit();
    else if (!busy) sub.idle(); // a turn refused its model: retried on the one below (work 077)
  },
  output: () => clearFeedback(),
  uploading: (d) => {
    uploads += d;
    out({ t: 'report', report: report(), writes });
    if (exiting && !working() && !s?.isBusy) setImmediate(quit);
  },
  work, start, page: start.page, previews,
  ...(workspacesEnabled() && { checkout: (repos: string[]) => checkouts.ask(repos) }),
  ...(depsAvailable() && { depsAdd: (p: string[]) => deps.add(p) }),
  restart: () => {
    restarting = true;
    if (!s!.isBusy) setImmediate(quit); // after the reply to this `!restart` goes out
  },
  event: (e) => {
    if (e.t === 'task' && tasks.seen(e)) out({ t: 'report', report: report(), writes }), exiting && !working() && !s?.isBusy && setImmediate(quit);
    if (e.t === 'limit' && e.kind === 'credits') out({ t: 'out-of-credits' });
    void sub.event(e), start.page.event(e);
    if (e.t === 'turn_ended' && e.reason === 'done') void retitle();
  },
  secrets,
  guard,
  requestSecret,
  requestConnection,
  turns,
};

/** The session's title after a turn (work 093), in Slack and the API: one try at a time, none once it is final. */
let titling = false;
let titled = false;
/** The Codex harness running, for a Codex session. */
let codex: Harness | undefined;
async function retitle() {
  const sid = s?.info.sdkSessionId;
  if (ss?.role?.name === 'actor' || titling || titled || !sid || !s || !(s.thread.slack || api) || api?.api.renamed) return;
  titling = true;
  const named = ss?.harness === 'codex' ? codex?.name?.(s.info.title) : nameSession(sid, s.info.cwd, s.info.title);
  const r = await Promise.resolve(named).finally(() => (titling = false));
  titled = !!r?.done;
  if (!r?.title || r.title === s.info.title || api?.api.renamed) return;
  api?.api.named(s.info.title, r.title);
  s.info.title = r.title;
  s.persist();
  if (s.thread.slack) await s.thread.rename(r.title);
}

/** Codex for a session whose spec names it (work 082), loaded here and only then; undefined is Claude. */
async function codexFor(b: Bound): Promise<HarnessKind | undefined> {
  if (b.harness !== 'codex') return undefined;
  const { codexKind } = await import('./harness/codex/index.js');
  telemetryBase.harness = 'codex-app-server';
  return codexKind(
    {
      bin: codexBin(env),
      endpoint: sub.endpoint,
      // Under the runner user's own home: /data is root's, and $SP_DATA/state is the host's after sp-host.sh's migration.
      root: codexRoot(env.HOME || os.homedir()),
      peerCheck: env.SP_CODEX_PEER_CHECK !== 'off',
      env,
      envFile: secrets.envFile,
      defaults: [TIERS.codex.default, TIERS.claude.default],
      version: spec.version,
      rpcFailed: (method, code) => turns.rpcFailed(method, code),
      peerChecked: (c) => turns.peerChecked(c),
    },
    specView(b).storage.codex,
    (h) => (codex = h),
  );
}

let s: Session | undefined;
let files: ReturnType<typeof serveFiles> | undefined;
/** This runner becomes the session's: from the start, or at its claim. `kind` absent: Claude. */
function bind(b: Bound, kind?: HarnessKind) {
  ss = b;
  telemetryBase.session_key = b.sessionId;
  secrets.base(sessionVars(b));
  s = new Session(
    sessionInfo(b),
    renderTarget(b) ? makeClient(botToken) : new NullSurface(),
    () => out({ t: 'report', report: report(), writes }),
    hooks,
    kind,
  );
  files = serveFiles(env.SP_FILES_SOCKET!, s.sendFile);
  sub.cap(); // a claimed spare's route arrived before its session
  if (s.info.kind === 'channel') void s.updateContextBar();
  return s;
}

let api: AttachedApi | undefined;
/** The session's API writer (work 084): takes the journal's lock, serves the API socket. */
async function link(b: Bound, a: RunnerApi | undefined = spec.api) {
  if (!a?.token || !s || api) return;
  // A suspend ends the session, so its devices stop first (device.ts endDevices). An idle exit or a restart
  // does not: Limrun's inactivity timeout ends an unused device, and the edge stops them when the thread is done.
  api = await attachApi(a, s, { owner: b.owner, ownerSlackId: renderTarget(b)?.ownerSlackId, spec: b, redact: (t) => guard.redact(secrets.redact(t)), suspend: () => ((exiting = true), void endDevices(work).finally(quit)), slack: slackMessage, copyPersonFiles: (t) => void copySlackFiles(t, { cwd: () => s!.info.cwd, sessionId: () => ss?.sessionId, api: () => work.api, slackToken: () => botToken, dir: () => attachmentsOf(ss!), uploading: (d) => hooks.uploading?.(d) }), attachments: apiAttachments, refusal: () => sub.refusal(), telemetry });
  writes = a.sessionId;
  // Files shared before a stop whose store upload did not finish (design 022 5.1), off the turn.
  void redriveSent(s.info.cwd, api.api.tap.files, work.api, (d) => hooks.uploading?.(d), (l) => s?.notes.add(l)).catch((e) => log.warn('send_file: re-drive failed:', e?.message ?? e));
  // A resume on a machine without them: the API attachments the conversation named come back at their paths, off the turn.
  void restoreAttachments(b.sessionId, { api: work.api }, attachmentsOf(b)).catch((e) => log.warn('attachments: not restored:', e?.message ?? e));
}

// A spare's Claude Code starts with what a session's would, reaching the session late-bound.
const parked = ss
  ? undefined
  : claudeSpare({
      gate: (name, input, ask) => s!.gate(name, input, ask),
      tools: { cwd: () => ss!.forkPath, hooks, sendFile: (...a) => s!.sendFile(...a), postCard: (...a) => s!.postCard(...a), remind: (last) => s!.remind(last) },
    });
const spare = parked && new Spare(parked.prewarm, { changed: sendSpare, died: (why) => (log.warn('spare harness:', why), quit()) });

/**
 * `claim`: the parked Claude Code becomes the session's harness. Throws when it
 * refused (the host then starts the session cold, and this runner exits); the
 * claim is answered within ~40 ms, before any message goes in.
 */
async function claim(b: Bound, a?: RunnerApi) {
  if (b.harness === 'codex' || b.role?.name === 'actor') return claimCold(b, a); // neither can use the parked process
  const p = spare?.take();
  if (!p || s) throw new Error(s ? 'already claimed' : 'no spare is parked');
  ensureSkills(b.forkPath); // project skills must be on disk before the claim scans them
  const session = bind(b);
  const run = parked!.claim(p, { cwd: b.forkPath, mode: session.info.mode, model: session.model, effort: effortOf(session.info), speed: speedOf(session.info) });
  // `option_not_applied`: the model was refused, the session runs regardless; anything else did not take.
  const c = await p.claimed.catch((e) => {
    if (String(e?.message).startsWith('option_not_applied')) return e.claim as { parkedMs?: number } | undefined;
    p.close();
    throw e;
  });
  session.claimed(run, c?.parkedMs);
  await link(b, a);
  out({ t: 'report', report: report(), writes });
  // The first message is labelled with these; looked up now, they are cached by then.
  if (session.info.userId) void session.thread.nameOf(session.info.userId);
  void session.thread.where();
}

/** `claim` for a Codex session or a person's actor: the parked Claude Code goes, its own harness starts now. */
async function claimCold(b: Bound, a?: RunnerApi) {
  if (!spare || s) throw new Error(s ? 'already claimed' : 'no spare is parked');
  const kind = await codexFor(b);
  spare.close();
  if (kind) sub.reset(); // Codex's route comes next; the proxy's endpoint stays. Claude's came before the claim

  const session = bind(b, kind);
  session.prewarm();
  await link(b, a);
  out({ t: 'report', report: report(), writes });
  if (session.info.userId) void session.thread.nameOf(session.info.userId);
  void session.thread.where();
}

// A cold start: Codex answers a thread it cannot resume by starting one; Claude Code is asked first (harness/claude/resume.ts).
if (ss?.harness === 'codex') bind(ss, await codexFor(ss)), await link(ss);
else if (ss) bind({ ...ss, began: !!ss.sdkSessionId, sdkSessionId: await resumable(ss.sdkSessionId, ss.forkPath) }), await link(ss);

// The gateway acknowledges a message on receipt with 👀 (or the assistant
// thread status, which Slack clears when we post). Once output starts, the 👀
// comes off messages that started a turn; messages queued into a running turn
// keep theirs, as they always have.
const awaitingOutput: string[] = [];
function clearFeedback(ts?: string) {
  const all = ts ? [ts] : awaitingOutput.splice(0);
  const channel = s?.thread.slack && s.info.channel;
  if (!s || !channel) return;
  for (const t of all) void s.client.reactions.remove({ channel, timestamp: t, name: 'eyes' }).catch(() => {});
}

// A Slack message is a `turns.send` with `slack` (work 118, section 40.11;
// api/api.ts): they are handled one at a time up to their push, so a later
// message can't overtake an earlier one. One that hangs (a stuck interrupt or
// command) holds the rest for 20 s at most.
const ordered = new Ordered(20_000, () => log.warn('a message is still being handled after 20 s; handling the next one'));
const slackMessage = (text: string, m: SlackTurn, from: SentFrom, authority: Authority) => ordered.run(() => handle(text, m, from, authority));

// Where the session's attachments land (attachment-dir.ts): under the runner's home, the sandbox's one volume. A
// download that outlasts its message's wait tells the model when it settles (late-notes.ts).
const attachmentsOf = (b: Bound) => attachmentsDir(specView(b).storage.dir, env.HOME || os.homedir());
const lateNotes = { late: (note: string) => s?.notes.add(note) };

// An API message's attachments (work 126): fetched through the session's own attachment route with its key (`work.api`),
// into the same directory and under the same rules as a Slack message's files.
function apiAttachments(atts: ApiAttachment[]) {
  if (!ss) return Promise.reject(new Error('this session has no id on the API yet'));
  const wanted = atts.map((a) => ({ ...a, source: 'api' as const, sessionId: ss!.sessionId }));
  return turns.timed('attachments', fetchAttachments(wanted, { api: work.api }, attachmentsOf(ss), lateNotes), { count: atts.length });
}

async function handle(text: string, m: SlackTurn, from: SentFrom, authority: Authority) {
  // On the way out: the host waits for this process to go and starts a new one.
  if (quitting) throw new Error('runner gone');
  if (!s || !ss) throw new Error('this runner has no session yet');
  turns.delivered(undefined, from.turnId);
  exiting = false; // new work cancels a pending idle exit
  if (text.startsWith('!') && !text.startsWith('!!')) {
    if (authority !== 'owner' && commandAction(text) === 'settings') await s.say(`<@${m.userId}> only the session's owner can use \`!${commandWord(text)}\`.`);
    else await s.command(text, m.userId);
    return clearFeedback(m.ts);
  }
  // No route this harness can run on (model-access.ts): the turn is refused; commands still run.
  const refused = sub.refusal();
  if (refused) return void (await s.say(refused), clearFeedback(m.ts));
  if (!s.isBusy) awaitingOutput.push(m.ts);
  else if (s.thread.slack) void s.client.reactions.add({ channel: s.info.channel!, timestamp: m.ts, name: 'eyes' }).catch(() => {});
  const linked = slackLinked(m);
  const files = [...(m.files ?? []), ...linkedFiles(linked)];
  const fetching = fetchAttachments(files, { slack: botToken }, attachmentsOf(ss), lateNotes);
  const atts = files.length ? turns.timed('attachments', fetching, { count: files.length }) : fetching;
  await s.send(withLinked(text, linked), m.userId, atts, m.mentioned && m.mentionedInline ? 'inline' : m.mentioned, withPersonFiles(m, from), authority);
  // The Slack actor set the status to `processing` on receipt. A reply that only
  // answered an open prompt starts no turn, and nothing would clear it.
  if (!s.isBusy) void s.setStatus('active');
}

const toHost = (m: RunnerToHost) => !!host && (out(m), true);
const answered = <T>(m: { result?: T; error?: string }, otherwise: string): T => {
  if (!m.result) throw new Error(m.error ?? otherwise);
  return m.result;
};

// preview and unpreview: the gateway answers through the host.
const gateway = new Waiters<RunnerToHost, { result?: unknown; error?: string }>({ send: toHost, ms: 30_000, late: 'no answer from the gateway within 30 s' });
const askGateway = <T>(frame: (id: string) => RunnerToHost) => gateway.ask(frame, (m) => answered(m, 'no answer') as T);

const checkouts = checkoutRequests(toHost);
const deps = depsRequests(toHost);

// request_secret and request_connection: the gateway posts a button in the thread and answers through the host.
const asks = new Waiters<RunnerToHost, { error?: string }>({ send: toHost, ms: 30_000, late: 'no answer from the gateway within 30 s' });
const refused = (m: { error?: string }) => {
  if (m.error) throw new Error(m.error);
};
function requestSecret(req: SecretRequest) {
  secrets.wanted.add(req.name);
  if (ss && !specView(ss).slack) {
    if (!api) return Promise.reject(new Error('The session API is not ready'));
    api.api.tap.asks.open({ kind: 'secret', secret: { name: req.name, purpose: req.reason, file: !!req.file } }, () => {});
    return Promise.resolve();
  }
  return asks.ask((id) => ({ t: 'secret-request', id, req }), refused);
}
function requestConnection(req: ConnectionRequest) {
  // Slack: a Grant button in the thread (work 080). An API session: an ask the app draws as a Connect card.
  if (ss && !specView(ss).slack) {
    if (!api) return Promise.reject(new Error('The session API is not ready'));
    api.api.tap.asks.open({ kind: 'connection', connection: { service: req.service, reason: req.reason } }, () => {});
    return Promise.resolve();
  }
  return asks.ask((id) => ({ t: 'connection-request', id, req }), refused);
}

async function onHost(m: HostToRunner): Promise<unknown> {
  const reply = (p: Promise<unknown>) =>
    p.then(
      () => out({ t: 'reply', id: (m as any).id, ok: true }),
      (e) => out({ t: 'reply', id: (m as any).id, ok: false, error: String(e?.message ?? e) }),
    );
  switch (m.t) {
    case 'claim':
      return reply(claim(m.session, m.api));
    case 'owner': // a name or email the gateway learned after the session started: commits from now on carry it
      return void (ss && ((ss.owner = m.owner), secrets.base(sessionVars(ss))));
    case 'api': // a cold start's API token: never in RUNNER_SPEC, which is in the unit's argv and environment
      return void ((spec.api = m.api), ss && link(ss));
    case 'credentials':
      // A host from before 9 (a rollback) takes a runner it cannot place for a spare; it would hold its session's journal.
      if (m.credentials.slack === undefined) {
        log.warn('the host is of an older release; leaving');
        return onHost({ t: 'exit', ms: 8000 });
      }
      return applyCredentials(m.credentials);
    case 'previewed':
      return gateway.answer(m.id, m);
    case 'secrets':
      if (secrets.apply(m.secrets)) s?.silence.joined();
      return api?.api.tap.asks.secretsSet(m.secrets.map((secret) => secret.name));
    case 'preview-ports': return previews.restore(m.ports); // after a resume: its previews answer again without a new `preview` (work 103)
    case 'connection-granted':
      return s?.silence.joined(), api?.api.tap.asks.connectionGranted(m.service);
    case 'secret-asked':
    case 'connection-asked':
      return asks.answer(m.id, m);
    case 'checked-out':
      return checkouts.answer(m);
    case 'deps-added':
      return deps.answer(m);
    case 'ask': // `delivery.drain` is the first there will be
      return out({ t: 'reply', id: m.id, ok: false, error: `unknown method ${m.method}` });
    case 'exit': // with `ms` (retired): its turn is interrupted, and it quits after `ms` even if busy, ending its own harness (the host may not signal it)
      exiting = true;
      if (m.ms !== undefined) void s?.interrupt().catch(() => {});
      if (!s?.isBusy && !working()) quit(); else if (m.ms !== undefined) setTimeout(quit, m.ms).unref();
      return;
  }
}

// ---- the socket

function quit() {
  if (quitting) return;
  quitting = true;
  log.info('runner exiting', ss?.sessionId ?? `spare ${spec.id}`);
  if (s) out({ t: 'report', report: report('stopped') });
  const said = s?.end().catch(() => {}); // what its turn withheld from Slack
  void api?.close();
  spare?.close();
  server.close();
  files?.close();
  rmSync(spec.socket, { force: true });
  rmSync(env.SP_FILES_SOCKET!, { force: true });
  rmSync(pidFileFor(spec.socket), { force: true });
  secrets.cleanup();
  host?.end();
  // Interrupted downloads leave `<path>.error` for the next runner's model to find.
  void Promise.race([Promise.all([interruptDownloads(), said]), new Promise((r) => setTimeout(r, 2000))]).then(() => setTimeout(() => process.exit(0), 200));
}

mkdirSync(path.dirname(spec.socket), { recursive: true });
rmSync(spec.socket, { force: true });
const server = net.createServer((sock) => {
  // One host at a time: a reconnecting host replaces the old connection.
  host?.destroy();
  host = sock;
  sock.on('error', () => {});
  sock.on('close', () => {
    if (host === sock) host = undefined;
    checkouts.hostGone();
    deps.hostGone();
  });
  lines(sock, onHost);
  if (s) out({ t: 'report', report: report(), writes });
  else sendSpare();
  flushTelemetry();
});
server.listen(spec.socket, () => {
  chmodSync(spec.socket, 0o660); // the host may run as another user in this socket's group (work 077)
  writeFileSync(pidFileFor(spec.socket), String(process.pid));
  log.info(ss ? `runner ${ss.sessionId} (${spec.version}) in ${ss.forkPath}, pid ${process.pid}` : `spare runner ${spec.id} (${spec.version}), pid ${process.pid}`);
});
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
