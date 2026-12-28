// Host agent (work 045): one per machine. Dials the gateway over one
// WebSocket, forks sessions, starts runners outside its own process tree,
// hands them the session API's calls, relays GitHub tokens, and finds its runners again
// after a restart: by their sockets, or on a `podman` host from its records
// and Podman's inventory (sandbox/sweep.ts). Restarting it on the same release
// never ends a turn; a runner of another release is stopped (release.ts).
//
//   SP_GATEWAY_URL=ws://…/host SP_HOST_TOKEN=… [SP_HOST_ID] [SP_DATA] [SP_RUN]
//   [SP_DEFINITION]            workspace definition: fork with src/workspaces (VM); unset: ensureWorkdir (laptop).
//                              A definition in the gateway's welcome replaces it (<SP_DATA>/definition.json).
//   [SP_IDLE_MS=7200000]       tell a runner to exit after this long without use
//   [SP_LAUNCH=systemd|podman|detached]  default systemd on Linux, detached elsewhere. podman (work 103): every
//                              thread in its own container (sandbox/), spares too; needs SP_RUNNER_USER
//   [SP_IMAGE] [SP_IMAGE_ABI]  the session image and its ABI, from the release's .sp-version.env; required by podman
//   [SP_SWEEP_AGE_MS=600000]   podman: how old a container, home or run directory of no thread must be before the
//                              sweep removes it (sandbox/sweep.ts); the sweep runs every half of it, at most every 5 minutes
//   [SP_SYSTEMD_RUN="systemd-run --user --slice=slack-presence-runners.slice -p MemoryHigh=12G -p MemoryMax=16G"]
//                              prefix for the transient unit (--unit, --collect, --setenv are added; a container's
//                              unit gets no --setenv); the
//                              default sizes MemoryHigh/MemoryMax from the machine (runner-limits.ts)
//   [SP_RUNNER_MEMORY_MAX=16G] the default prefix's MemoryMax cap (MemoryHigh's is 75% of it); still at most 75% of RAM.
//                              Bytes or K/M/G/T (powers of 1024), at least 1G; else 16G and a warning. Ignored with SP_SYSTEMD_RUN
//   [SP_POOL_SIZE=2]           spare runners kept parked for new sessions (work 069, pool.ts); 0: off
//   [SP_VERSION]               code version (the release's commit); else `git rev-parse`
//   [SP_TELEMETRY_URL]         telemetry collector (work 054); unset: telemetry is validated and discarded
//   [SP_TELEMETRY_CREDENTIAL]  the collector credential the gateway signed for this host; a `welcome` renews it
//   [SP_REGION] [SP_SUBSTRATE] telemetry dimensions (`westus2`, `vm`)
//   SP_MODEL_PROXY             the model proxy's control socket (work 097, model-access.ts); unset: the proxy is down, no session starts
//   [SP_MODEL_SOCKET=/run/oc-modelproxy/api.sock]  where runners reach the proxy's API (sent to them, C4); a container mounts it
//   [SP_RUNNER_USER=agent]     run runners as this user, through sudo (work 077, runner-user.ts); the host then runs as another
//   [SP_RUNNER_PATH=...]       the PATH runners and workspace commands get then (the host's own has no agent-owned directory)
//   (host-config.ts reads and checks these once; a bad tunable is a warning and its default. Identity: identity.ts.)
//   node --import tsx src/host/main.ts
//
// Code paths come only from import.meta.dirname, so a versioned release
// (/opt/slack-presence/releases/<sha>, reached through the `current` symlink)
// starts its runners from its own files.
//
// Credentials from the gateway's `welcome` live in memory only and reach
// runners over their sockets, as do the secrets people give sessions (046):
// with each start, and when they change; never to a runner whose fork is
// incomplete (cold-start.ts, adoption.ts).

import { AsyncLocalStorage } from 'node:async_hooks';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { HOST_DATA, HOST_RUN, HOST_TOKEN_SOCKET, MODEL_SOCKET, PROTOCOL_VERSION } from '../protocol.js';
import { askCi } from '../ci-protocol.js';
import { ciLink } from './ci-link.js';
import { madeFork } from './cold-start.js';
import { codexBin } from '../runner-env.js';
import { prereadCodex } from './codex-preread.js';
import type { HostCredentials, HostToRunner, RunnerToHost, SessionSpec } from '../protocol.js';
import { type DrainState, type GatewayToHost, type HostToGateway, gatewayReport } from '../gateway-protocol.js';
import {
  applyGatewayDefinition,
  checkedOutFromGitHub,
  checkoutRepos,
  configureAsRunner,
  prepareInBackground,
  refreshClones,
  observeWorkspaces,
  oldestFetchAgeS,
  startHousekeeping,
  touchFork,
  workspacesEnabled,
} from '../workspaces/index.js';
import { send, socketFor } from '../ipc.js';
import { log } from '../log.js';
import { closed, rediscover, retire } from './runner-sockets.js';
import { checkedDial } from './remote-port.js';
import { type Runner, runnerStarts } from './start-runner.js';
import { Pool } from './pool.js';
import { freshTokenDir, tokenRelay } from './tokens.js';
import { offloadRelay } from './offload-relay.js';
import { hostPreviews } from './previews.js';
import { startHostTelemetry, workspaceTelemetry } from './telemetry.js';
import { diskReport, hostSampler } from './sample.js';
import { blindness, CHECK_MS, memoryRelief, readCgroupMemory, runnersSlice, sliceFigures as mb } from './memory-pressure.js';
import { unitName } from './sandbox/podman-args.js';
import { runnerGone, traceFields } from './trace.js';
import { startGate } from './start-gate.js';
import { type SessionNames, sessionIndex } from './session-index.js';
import type { Dimensions } from '../telemetry/envelope.js';
import { assignedIdentity, codeVersion, identityFile, loadIdentity, saveIdentity } from './identity.js';
import { hostModelAccess } from './model-access.js';
import { unitExists } from './launch.js';
import { loadHostConfig } from './host-config.js';
import { runnerUser } from './runner-user.js';
import { gatewayLink } from './gateway-link.js';
import { OLD_RELEASE_IDLE_MS, OLD_RELEASE_JITTER_MS, Fenced, ofAnotherRelease, runnerWire, updateOnClose, updateOnWelcome } from './release.js';
import { gatewayUpdates } from './gateway-updates.js';
import { callRunner as call } from './runner-call.js';
import { relayed } from './spare-frames.js';
import { apiHost, type StartOptions } from './api-host.js';
import { wireFor } from './api-wire.js';
import { sandboxHost, sandboxWorkspace } from './sandbox/host.js';
import { sessionOf } from './sandbox/records.js';
import { legacyDrain } from './legacy-migration/drain.js'; // ONE-TIME systemd->podman migration (work 103): delete in step 11

const env = process.env;
// The host's settings, read and checked once (host-config.ts): a bad tunable is a warning and its default.
const { config, warnings } = loadHostConfig(env, os.totalmem());
for (const w of warnings) log.warn(w);
const IDENTITY_FILE = identityFile(HOST_DATA);
// The gateway URL, token and id; replaced when a pool host is assigned (052).
let identity = loadIdentity(env, IDENTITY_FILE, os.hostname());
const IDLE_MS = config.idleMs;
const POOL_SIZE = config.poolSize;
const LAUNCH = config.launch;
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const VERSION = codeVersion(config.version, ROOT);
/** This release's host-runner frames (release.ts); the runners it starts report it back, so the next release can keep them. */
const WIRE = runnerWire(ROOT);
if (WIRE) env.SP_RUNNER_WIRE = WIRE;
else delete env.SP_RUNNER_WIRE;
const HOST_STARTED = Date.now();
/** Runners of another release kept at start (release.ts), by id: the idle time after which each is asked to exit. */
const keptIdleMs = new Map<string, number>();
const RUNNER_USER = { SP_RUNNER_USER: config.runnerUser, SP_RUNNER_PATH: config.runnerPath };

// Workspace writes as the runners' user (077): `people` stays theirs on a computer whose host is sp-host.
configureAsRunner(runnerUser(RUNNER_USER), env);

// ---------------------------------------------------------------- telemetry (work 054)

const telemetryBase: Dimensions = { host_id: identity.hostId, substrate: config.telemetry.substrate };
const telemetry = startHostTelemetry({ dataDir: HOST_DATA, url: config.telemetry.url, credential: config.telemetry.credential,
  version: VERSION, region: config.telemetry.region, base: telemetryBase });
const tm = telemetry.t;
/** The session a cold start is for, so workspace events carry its key. */
type Fields = ReturnType<typeof traceFields>;
const forkContext = new AsyncLocalStorage<Fields>();
observeWorkspaces(workspaceTelemetry(tm, () => forkContext.getStore()));

/** The organization's credentials and people, as the gateway last sent them. */
const org = gatewayUpdates({ runners: () => runners.values(), spares: () => pool.spares, forRunner: (s, c) => subs.forRunner(s, c),
  fillPool: () => fillPool(), prepare: (p) => workspacesEnabled() && prepareInBackground(p) });
const subs = hostModelAccess({ controlSocket: config.modelProxy, modelSocket: config.modelSocket, single: LAUNCH !== 'systemd' && LAUNCH !== 'podman',
  toGateway, tm, runner: (s) => runners.find(s), creds: () => org.creds, exit: switchRunner, unitExists: (id) => unitExists(id, LAUNCH, env),
  rehello: () => link.redial(), codexBin: codexBin(env) });

// ---------------------------------------------------------------- runners

/** The sessions' runners, by `cs_` id (session-index.ts). */
const runners = sessionIndex<Runner>();
const pool = new Pool<Runner>({
  size: POOL_SIZE,
  version: VERSION,
  launch: () => starts.launchSpare(),
  failed: () => tm.emit('pool.spare_failed', {}),
  evict: (r, reason) => {
    tm.emit('pool.spare_evicted', { data: { reason } });
    starts.evict(r);
  },
});
/** Every connected runner: the sessions' and the spares. */
const allRunners = () => [...runners.values(), ...pool.spares];
// ONE-TIME systemd->podman migration (work 103): delete in step 11. SIGUSR2 (provision.sh): drain, exit, come back as `podman`.
const drain = LAUNCH === 'systemd' ? legacyDrain({ runners: allRunners, send, exit: () => void shutdown() }) : undefined;
if (drain) process.on('SIGUSR2', () => drain.start());
const fillPool = () => !stopping && !drain?.draining && pool.fill(subs.canSpare());
function exitRunner(sock: net.Socket) {
  send(sock, { t: 'exit' } satisfies HostToRunner);
  sock.end();
}
/** A busy one is only told to go (its turn ends at its next model call); an idle one is closed as well. */
function switchRunner(s: SessionNames, r = runners.find(s)) {
  if (r) (r.switching = true), r.report?.status === 'busy' ? send(r.sock, { t: 'exit' } satisfies HostToRunner) : exitRunner(r.sock);
}
/** Its session's epoch moved on (api-host `epoch`): end its turn now, then exit; killed after 10 s (a container: stopped with no grace). */
const retireRunner = async (id: string, r = [...runners.values()].find((x) => x.id === id)) =>
  r && ((r.exiting = true), retire(r.sock, socketFor(r.sandbox?.run ?? HOST_RUN, r.id),
    { kill: r.sandbox && (() => sandbox!.stop(r.id, 0)) }));
/** spawn, secret and thread requests in flight to the gateway, by id: the runner that asked. */
const spawning = new Map<string, Runner>();
const starting = sessionIndex<SessionNames & { runner: Promise<Runner> }>();
/** What a start waits for (start-gate.ts). */
const gate = startGate({ runners: () => runners.values(), exit: (r) => switchRunner(r, r) });
let fenced = 0;
/** Set on SIGTERM: runner sockets closing then are the host leaving, not the runners. */
let stopping = false;

/** Build offload (work 136, offload-relay.ts): a `podman` host with SP_OFFLOAD_CONTROL serves each runner an offload socket while the service is ready. */
const offload = LAUNCH === 'podman' && config.offloadSocket ? offloadRelay({ control: config.offloadSocket, org: () => identity.hostId }) : undefined;
if (offload) void offload.refresh(), setInterval(() => void offload.refresh(), 30_000).unref();
/** A runner's token socket, and its offload socket when served; one handle closes both (the runner gone, retired, its sandbox removed: cancelFence). */
function runnerSockets(run: string, id: string, session: () => string | undefined): { close(): void; offload?: string } {
  const t = tokens.serveRunner(run, id, session);
  const o = offload?.serveRunner(run, id, session);
  return o ? { offload: o.socket, close: () => (t.close(), o.close()) } : t;
}

/** Work 103: on a `podman` host every thread runs in its own container (sandbox/host.ts); `api` and `tokens` below are there by a start. */
const sandbox = LAUNCH === 'podman'
  ? sandboxHost({ env, image: config.image, abi: config.imageAbi, systemdRun: config.systemdRun, run: HOST_RUN, data: HOST_DATA, root: ROOT, version: VERSION, tm,
      modelSocket: config.modelSocket ?? MODEL_SOCKET, models: subs,
      mint: (spec, id, run) => api.mint(spec, id, run), serveTokens: runnerSockets,
      serveHelper: (socket, allowed, memory) => tokens.serveHelper(socket, allowed, memory), historyUrls: (object) => tokens.request('', undefined, 'thread-history', object), running: (id) => allRunners().some((r) => r.id === id),
      adopt: (record, run, sock) => starts.adopt(record.id, sock, { verify: true, sandbox: { record, run } }),
      unpreview: (name, from) => previews.forget(name, from), sweepAgeMs: config.sweepAgeMs })
  : undefined;

/** Starting and adopting runners (start-runner.ts); what it asks for is looked up when used, so `api` and `tokens` below are there by then. */
const starts = runnerStarts({
  tm, launch: { tm, mode: LAUNCH, env, root: ROOT, systemdRun: config.systemdRun }, run: HOST_RUN, version: VERSION, wire: WIRE, pool,
  creds: () => org.creds, models: subs,
  mint: (spec, id) => api.mint(spec, id), serveTokens: runnerSockets,
  sandbox: sandbox?.starts, spares: sandbox?.spares, image: config.image, stopSandbox: (id) => sandbox!.stop(id, 0),
  fillPool: () => fillPool(), inFork: (f, fn) => forkContext.run(f, fn),
  // Its session's calls, journal and start wait until it is gone (api-host.ts, start-gate.ts); then the proxy lets its caller go.
  fenced: (r, gone) => (fenced++, gate.fence(r, api.fence(r.sessionId, gone).then(() => subs.closed(r.id)))),
  register, closed: runnerClosed, message: onRunner, exit: exitRunner, toGateway,
});

/**
 * The session a runner found running is the API writer of: its record's word in a container (records.ts, trust rule 2), which the
 * runner must say too; else its own. Undefined: neither names one (a session off the API). False: they disagree.
 */
function writerOf(r: Runner, writes: string | undefined) {
  if (!r.sandbox) return writes;
  const own = sessionOf(r.sandbox.record);
  return own === writes ? own : false;
}

/**
 * The runner serves its session from now on; one already there for it (found twice after a restart) is told to go.
 * One registry, in effect: a runner of an API session is in `runners` only if the API side has it as the session's writer
 * (api-host.ts `up`), so "a runner is there" and "a call reaches it" cannot disagree. A runner found running that cannot be
 * the writer is refused, with why, and start-runner.ts stops it; the session's next call cold-starts.
 */
function register(r: Runner, found?: { writes?: string }) {
  const writer = found && writerOf(r, found.writes);
  if (writer === false || (writer && !api.up(r.id, { sessionId: writer, run: r.sandbox?.run }))) {
    tm.emit('runner.unattached', { ...traceFields(r), data: { said: !!found?.writes } });
    return `it is not the API writer of its session as the host knows it (it says ${found?.writes ?? 'none'})`;
  }
  const old = runners.add(r);
  if (old) exitRunner(old.sock);
  subs.registered(r, r.id, r.harness, !!found);
  if (!found) api.up(r.id);
}

function runnerClosed(r: Runner) {
  keptIdleMs.delete(r.id);
  for (const c of r.calls.values()) c({ ok: false, error: 'runner gone' });
  if (!stopping) api.down(r.id), subs.closed(r.id);
  if (!r.sessionId) {
    pool.gone(r);
    // A spare that leaves a `podman` host is Removed (sandbox/spares.ts), whatever made it go; the next host removes what this one leaves.
    if (stopping) return;
    void (sandbox?.spares.gone(r.id) ?? Promise.resolve()).then(fillPool);
    return;
  }
  if (!runners.has(r)) return;
  if (!stopping) runnerGone(tm, r);
  runners.remove(r);
  if (r.report && r.report.status !== 'stopped') toGateway({ t: 'session', report: gatewayReport({ ...r.report, status: 'error', error: 'runner exited' }) });
}

async function onRunner(r: Runner, m: RunnerToHost) {
  switch (m.t) {
    case 'telemetry':
      return telemetry.relay(m.batch);
    case 'report':
      if (r.sandbox) m.report.forkPath = sandboxWorkspace(r.sandbox.record); // the runner says /workspace; the host works with host paths
      // Work 183: busy, then not: a turn ended, and what it left in the worktrees goes to the thread mirror.
      if (r.sandbox && r.sessionId && r.report?.status === 'busy' && m.report.status !== 'busy') sandbox?.turnEnded(r.id);
      r.report = m.report;
      // A spare reports as it is claimed, before the host has it as the session's runner (startRunner forwards it then).
      return runners.has(r) && toGateway({ t: 'session', report: gatewayReport(m.report) });
    case 'spare':
      r.spare = m.spare;
      return pool.changed(r);
    case 'reply':
      return r.calls.get(m.id)?.(m);
    case 'secret-request':
    case 'connection-request': {
      // The ids are UUIDs, so the runner's id carries through to the gateway and back.
      const answer = m.t === 'secret-request' ? 'secret-asked' : 'connection-asked';
      if (!link.connected) return send(r.sock, { t: answer, id: m.id, error: 'gateway not connected' } satisfies HostToRunner);
      spawning.set(m.id, r);
      setTimeout(() => spawning.delete(m.id), 60_000).unref();
      return toGateway(relayed(m, r.sessionId));
    }
    case 'preview': // the host probes the port between the gateway's answer and the runner's (previews.ts)
    case 'unpreview': return previews.request(r.sessionId, m, r.sandbox?.record.id).then((a) => send(r.sock, a satisfies HostToRunner));
    case 'out-of-credits': return runners.has(r) && toGateway({ t: 'out-of-credits', sessionId: r.sessionId });
    case 'model-denied': return toGateway({ t: 'model-denied', sessionId: r.sessionId, model: m.model, fallbackTo: m.fallbackTo });
    case 'checkout': {
      const forkPath = r.report?.forkPath;
      const fail = (error: string) => send(r.sock, { t: 'checked-out', id: m.id, error } satisfies HostToRunner);
      if (!workspacesEnabled()) return fail('this host has no workspace definition; there is nothing to check out');
      if (!r.sandbox && !forkPath) return fail('the session has not reported its fork yet');
      // A container's worktrees are added inside it, from its record (sandbox/workspace.ts); the reported path is never used.
      return (r.sandbox ? sandbox!.checkout(r.id, m.repos) : checkoutRepos(forkPath!, m.repos)).then(
        (result) => {
          send(r.sock, { t: 'checked-out', id: m.id, result } satisfies HostToRunner);
          // For what a bot is seen to use (design 031 3.4). Said once: with the gateway away, it is not known.
          const repos = checkedOutFromGitHub(result);
          if (r.sessionId && repos.length) link.ask({ t: 'checked-out', sessionId: r.sessionId, repos });
        },
        (e) => fail(String(e?.message ?? e)),
      );
    }
    case 'deps-add': {
      const fail = (error: string) => send(r.sock, { t: 'deps-added', id: m.id, error } satisfies HostToRunner);
      if (!r.sandbox) return fail('only a sandboxed thread has a toolchain');
      return sandbox!.toolchains.add(r.id, r.sandbox.record, m.packages).then(
        ({ packages, saved }) => send(r.sock, { t: 'deps-added', id: m.id, result: { packages, saved } } satisfies HostToRunner),
        (e) => fail(String(e?.message ?? e)),
      );
    }
    case 'token':
      return tokens.request(r.sessionId, m.repos).then(
        (result) => send(r.sock, { t: 'token', id: m.id, result } satisfies HostToRunner),
        (e) => send(r.sock, { t: 'token', id: m.id, error: String(e?.message ?? e) } satisfies HostToRunner),
      );
  }
}

function ensureRunner(spec: SessionSpec, f: Fields, first?: HostCredentials): Promise<Runner> {
  if (drain?.draining) return drain.held(); // ONE-TIME systemd->podman migration (work 103): delete in step 11
  const live = runners.find(spec);
  if (live) return Promise.resolve(live);
  let s = starting.find(spec);
  if (!s) {
    // Until here nobody opens the session's journal beside the start (api-host.ts `mint`): its end, whichever, is what frees it.
    const mine = (s = { sessionId: spec.sessionId,
      runner: gate.clear(spec).then(() => starts.startRunner(spec, f, first)).finally(() => (starting.remove(mine), api.startEnded(spec))) });
    starting.add(mine);
  }
  return s.runner;
}

/** Runners that may be asked to exit for idleness, with how long each has been idle. */
function idleRunners() {
  const out: { r: Runner; idleMs: number; kept?: number }[] = [];
  for (const r of runners.values()) {
    if (api.workRunning(r.report)) r.lastDelivery = Date.now(); // idle counts from the end of the last subagent or upload
    // A kept runner of another release (release.ts) goes sooner, idle counted from this host's start at the earliest.
    const kept = keptIdleMs.get(r.id);
    const idleMs = Date.now() - (kept === undefined ? r.lastDelivery : Math.max(r.lastDelivery, HOST_STARTED));
    if (!r.exiting && r.report?.status !== 'busy' && !api.terminalsOpen(api.sessionOf(r.id))) out.push({ r, idleMs, kept });
  }
  return out;
}
const exitIdle = (r: Runner) => ((r.exiting = true), send(r.sock, { t: 'exit' } satisfies HostToRunner));
setInterval(() => {
  for (const { r, idleMs, kept } of idleRunners()) {
    if (idleMs <= (kept ?? IDLE_MS)) continue;
    log.info(kept === undefined ? 'idle, asking runner to exit' : 'idle runner of the release before, asking it to exit', r.sessionId);
    exitIdle(r);
  }
}, Math.min(60_000, Math.max(1000, IDLE_MS / 4))).unref();
// Work 216: the runners slice near its MemoryHigh stalls the whole host; idle runners go early (memory-pressure.ts).
const RUNNERS_SLICE = runnersSlice(runnerUser(RUNNER_USER)?.uid ?? process.getuid?.() ?? 0);
const sliceExpected = () => LAUNCH === 'podman' && runners.size > 0; // the slice may be missing before the first runner
setInterval(memoryRelief({
  slice: RUNNERS_SLICE, unit: (id) => (LAUNCH === 'podman' ? unitName(id) : undefined),
  idle: () => idleRunners().map(({ r, idleMs }) => ({ id: r.id, r, idleMs, used: undefined as number | undefined, background: !!r.report?.background,
    previewing: !!sandbox?.previews.ports.all().some((e) => e.id === r.id && e.name) })),
  stop: ({ r, idleMs, used, previewing, background }, m) => {
    log.info(`runners slice at ${mb(m).runners_mem_mb} of ${mb(m).runners_high_mb} MiB: asking an idle runner to exit`, r.sessionId);
    tm.emit('runner.reclaimed', { ...traceFields(r), data: { idle_s: Math.round(idleMs / 1000), previewing, background,
      ...(used !== undefined && { runner_mem_mb: Math.round(used / 2 ** 20) }), ...mb(m) } });
    exitIdle(r);
  },
  unrelieved: (bytes, m) => (log.warn(`runners slice at ${mb(m).runners_mem_mb} of ${mb(m).runners_high_mb} MiB and no idle runner left to ask`),
    tm.emit('runner.reclaim_unrelieved', { data: { short_mb: Math.round(bytes / 2 ** 20), ...mb(m) } })),
  expected: sliceExpected, blind: (why) => log.warn(`runners slice ${RUNNERS_SLICE} ${why}: idle runners are not stopped under memory pressure`),
}), CHECK_MS).unref();

// ---------------------------------------------------------------- gateway link (gateway-link.ts)

const link = gatewayLink({
  url: () => identity.gatewayUrl,
  token: () => identity.token,
  hello: () => ({ t: 'hello', protocol: PROTOCOL_VERSION, features: ['previews', 'delivery-handover', 'typed-input'], hostId: identity.hostId, version: VERSION,
    sessions: [...runners.values()].flatMap((r) => (r.report ? [gatewayReport(r.report)] : [])), profiles: subs.profiles(), journals: api.journals() }),
  message: (m) => void onGateway(m).catch((e) => log.error('gateway message', m.t, e)),
  closed: (code) => void updateOnClose(code, HOST_RUN),
});
function toGateway(m: HostToGateway) {
  link.send(m);
}
const ci = ciLink({ ask: (req) => askCi(req), send: toGateway, want: (state) => writeFileSync(path.join(HOST_RUN, 'ci-want'), `${state}\n`), warn: (m) => log.warn(m) });
const api = apiHost({ dataDir: HOST_DATA, stateDir: path.join(HOST_DATA, 'state', 'host-api'), // the host's own (`/data` is root's)
  send: (m) => link.open && (link.send(m), true), buffered: () => link.buffered, start: startSession, retire: retireRunner,
  // A runner of the session the API side does not hold (kept across a restart) is retired too when the session's epoch moves on.
  retireSession: async (sessionId, skip) => {
    const found = [...runners.values()].filter((r) => !skip.has(r.id) && (api.sessionOf(r.id) === sessionId || r.sessionId === sessionId));
    await Promise.all(found.map((r) => retireRunner(r.id, r)));
    return found.map((r) => r.id);
  },
  stopSandbox: async (spec) => {
    const place = await sandbox?.place(spec);
    if (!place?.running) return false;
    await sandbox!.stop(place.id, 0);
    return true;
  },
  dial: LAUNCH === 'podman' ? checkedDial({ uid: runnerUser(RUNNER_USER)?.uid }) : undefined, // a container's sockets are its user's (checked-socket.ts)
  forkPath: (spec) => runners.find(spec)?.report?.forkPath ?? madeFork(spec),
  routed: async (id) => { const r = [...runners.values()].find((x) => x.id === id); if (r) await subs.called(r); }, // model-access.ts `called`
  wire: wireFor({ launch: LAUNCH, user: runnerUser(RUNNER_USER), systemdRun: config.systemdRun, path: config.runnerPath,
    stateDir: path.join(HOST_DATA, 'state', 'uploads'), files: sandbox?.files, terminal: sandbox?.terminal }), sandbox: sandbox?.place, telemetry: tm });
setInterval(() => {
  const disk = diskReport(HOST_DATA);
  if (disk) toGateway(disk);
}, 5 * 60_000).unref(); // the gateway grows /data near capacity (work 071)

async function onGateway(m: GatewayToHost) {
  if (m.t === 'welcome' && updateOnWelcome(m.protocol, PROTOCOL_VERSION, HOST_RUN)) return link.refuse();
  if (ci.onGateway(m)) return; // `ci-assign`, `ci-status`, `ci-drain`, `ci-marker` (work 168, ci-link.ts)
  if (subs.onGateway(m)) return; // `model`, `model-request` (work 097); reads `models` from `welcome` and `credentials`
  if (await api.onGateway(m)) return; // `start`, `api`, `open-blocks`, `journal-ack`, `access`, `revoked` (work 084, api-host.ts)
  switch (m.t) {
    case 'welcome':
      org.welcome(m);
      if (m.definition !== undefined && applyGatewayDefinition(m.definition)) (sandbox?.definitionChanged([...runners.values()].flatMap((r) => (r.sandbox ? r.id : []))), housekeeper?.now());
      if (m.telemetryCredential) telemetry.renew(m.telemetryCredential, m.telemetryUrl);
      (previews.configure(m.preview), previews.connected());
      return housekeeping();
    case 'previews': return previews.configure(m.preview);
    case 'previewed':
    case 'preview-cleaned': return previews.answer(m);
    case 'credentials': return org.credentials(m);
    case 'assign': {
      const next = assignedIdentity(identity, m);
      if ('error' in next) {
        log.error(`refusing assign to ${m.organizationId}: ${next.error}`);
        return;
      }
      saveIdentity(IDENTITY_FILE, next);
      log.info(`assigned to ${next.hostId}; reconnecting as it`);
      identity = next;
      telemetryBase.host_id = next.hostId;
      return link.redial(); // the next dial is as the new identity
    }
    case 'people': return org.peopleChanged(m);
    case 'secrets': {
      // A session without a runner gets them with its next start.
      const r = runners.find(m);
      if (r) send(r.sock, { t: 'secrets', secrets: m.secrets } satisfies HostToRunner);
      return;
    }
    case 'connection-granted': {
      const r = runners.find(m);
      if (r) send(r.sock, { t: 'connection-granted', service: m.service } satisfies HostToRunner);
      return;
    }
    case 'delivery-drain': {
      const { t: _, ...of } = m;
      const r = runners.find(m);
      // Nobody takes over on `blocked`: what a writer that cannot be asked left behind is not known here.
      const unknown = (reason: string): DrainState => ({ state: 'blocked', through: 0, reason, receipts: null });
      const state = r
        ? await call(r, { t: 'ask', method: 'delivery.drain', body: { generation: m.generation } }).then((x) => x as DrainState, (e) => unknown(e?.message ?? String(e)))
        : unknown('no runner');
      return toGateway({ t: 'delivery-drained', ...of, ...state });
    }
    case 'refresh-clones':
      // Someone is typing a new thread's first message: their clones are fetched now, not once it is sent.
      if (!workspacesEnabled()) return;
      return void refreshClones({ dir: m.person }).catch((e) => log.warn('refresh-clones:', e?.message ?? e));
    case 'token':
      return tokens.answer(m);
    case 'secret-asked':
    case 'connection-asked': {
      const r = spawning.get(m.id);
      spawning.delete(m.id);
      if (r) send(r.sock, m satisfies HostToRunner);
      return;
    }
    default: // model-access.ts and api-host.ts took theirs above: anything here is a frame this protocol does not have
      log.warn(`gateway frame ${m.t}: unknown, ignored`);
  }
}

/** Work 084: start the session's runner for the API (`start`, an `api` call that needs the agent), or find it running; tell it the credentials, secrets and preview ports; its status. */
async function startSession(spec: SessionSpec, o: StartOptions) {
  const f = traceFields(spec);
  const credentials = await subs.delivered(spec, o.model, spec.harness);
  for (let attempt = 0; ; attempt++) {
    let r = await ensureRunner(spec, f, credentials);
    if (r.switching || (r.harness ?? 'claude') !== (spec.harness ?? 'claude')) {
      // On the other harness or route still (busy past the switch's wait, or started before it): not told this start.
      if (attempt) throw new Error(`session ${spec.sessionId}: its runner is still on its previous agent or model; try again when its turn ends`);
      switchRunner(spec, r);
      await closed(r.sock); // at most 5 s
      continue;
    }
    // Reported `stopped` (idle exit, !restart): let it go, then start a new one from the current release.
    if (r.report?.status === 'stopped') {
      await closed(r.sock);
      r = await ensureRunner(spec, f, credentials);
    }
    await subs.ready(r); // its bind answered: its first model request finds it
    const cold = r.cold;
    r.cold = undefined;
    if (credentials) send(r.sock, { t: 'credentials', credentials } satisfies HostToRunner);
    // Ahead of its calls on the same socket, so the turn starts with them.
    if (o.secrets) send(r.sock, { t: 'secrets', secrets: o.secrets } satisfies HostToRunner);
    // A container that started for this call serves no preview yet: its runner is told the ports its thread had (work 103, "Previews").
    const ports = cold && r.sandbox ? sandbox!.previews.ports.all().flatMap((e) => (e.id === r.id && e.name ? [{ port: e.port, name: e.name }] : [])) : [];
    if (ports.length) send(r.sock, { t: 'preview-ports', ports } satisfies HostToRunner);
    r.lastDelivery = Date.now();
    r.owner = spec.owner;
    // Retention counts from the latest use; never awaited, so the start doesn't wait on the disk.
    const { forkPath } = r.report ?? {};
    if (r.sandbox) sandbox!.touch(r.id); // its record is its fork record
    else if (forkPath && workspacesEnabled()) void touchFork(forkPath);
    r.exiting = false;
    return runners.find(spec)?.report?.status; // its turns come through the session's writer (`api`)
  }
}

let housekeeper: { now(): void; stop(): void } | undefined;
function housekeeping() {
  if (!workspacesEnabled() || housekeeper) return;
  try {
    housekeeper = startHousekeeping(() => org.people, (status) => toGateway({ t: 'workspace', status }),
      () => new Set([...runners.values()].flatMap((r) => r.report?.forkPath ?? [])));
  } catch (e: any) {
    log.warn('housekeeping not started:', e?.message ?? e);
  }
}

// ---------------------------------------------------------------- GitHub tokens

freshTokenDir(HOST_RUN); // no runner's token socket outlives the host that served it
const tokens = tokenRelay(link.ask, tm);
const previews = hostPreviews({ ask: link.ask, sandbox: sandbox?.previews });

// ---------------------------------------------------------------- start

mkdirSync(HOST_RUN, { recursive: true });
const tokenServer = tokens.serve(path.join(HOST_RUN, HOST_TOKEN_SOCKET));
const helperTokens = sandbox?.serveHelpers(); // workspace scripts in helper containers (sandbox/scripts.ts)
await api.boot(); // settles the journals no runner holds (work 084); none on a host that never had a v4 gateway
// A `podman` host never scans `runners/`, which its sessions' user can write: it takes back the running containers of its records.
if (sandbox) await sandbox.reconcile();
else await rediscover(HOST_RUN, (id, sock) => starts.adopt(id, sock, { verify: true }).then((r) => log.info('rediscovered runner', id, r.sessionId || 'spare')),
  (e) => (e instanceof Fenced ? e.gone : undefined));
sandbox?.sweeping();
// A runner another release started that speaks this one's frames (release.ts) is kept, its turn running to its end, and asked to exit once
// idle (the interval above); one that speaks others was fenced when it was found, and its next delivery cold-starts it on this one.
for (const r of ofAnotherRelease(runners.values(), VERSION)) {
  keptIdleMs.set(r.id, OLD_RELEASE_IDLE_MS + Math.floor(Math.random() * OLD_RELEASE_JITTER_MS));
  log.info(`runner ${r.id} (${r.sessionId}) is of release ${r.report?.runnerVersion}, same frames; keeping it until idle`);
}
tm.emit('host.release_runners', { data: { kept: keptIdleMs.size, stopped: fenced, wire: WIRE ?? '' } });
log.info(`host ${identity.hostId} (${VERSION}) run=${HOST_RUN} launch=${LAUNCH} ${workspacesEnabled() ? 'workspaces' : 'laptop'} mode, ${runners.size} live runner(s), pool ${POOL_SIZE}`);
link.dial();
setInterval(fillPool, 30_000).unref();
// The first Codex session after a boot would page in Codex's binaries as it starts (codex-preread.ts).
const t0Preread = Date.now();
void prereadCodex(codexBin(env)).then(
  (bytes) => bytes && log.info(`codex binaries read: ${Math.round(bytes / 2 ** 20)} MB in ${Date.now() - t0Preread} ms`),
  (e) => log.warn('codex pre-read:', e?.message ?? e),
);

// Every minute from every host, gateway or not: absence and `gateway_connected` are the signals.
const sample = hostSampler(HOST_DATA);
const emitSample = () =>
  tm.emit('host.sample', { data: sample({
    runners: runners.size,
    spares: pool.spares.size,
    busy_runners: [...runners.values()].filter((r) => r.report?.status === 'busy').length,
    oldest_fetch_age_s: oldestFetchAgeS(),
    gateway_connected: link.open,
    since_gateway_message_s: link.seenAt ? Math.round((Date.now() - link.seenAt) / 1000) : undefined,
    telemetry_spooled_bytes: telemetry.spooledBytes,
    telemetry_dropped: telemetry.dropped,
    ...sandbox?.health(),
    model_proxy_down_s: subs.downS(),
    ...((m) => ({ ...mb(m), ...(sliceExpected() && { runners_slice_blind: blindness(m) }) }))(readCgroupMemory(RUNNERS_SLICE)),
  }) });
emitSample();
setInterval(emitSample, 60_000).unref();

const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  // Runners keep going; the next host finds them by their sockets.
  log.info('host stopping');
  for (const r of allRunners()) r.sock.destroy();
  // A spare's container serves nobody and no host finds it again: each is stopped and Removed, within what the unit's stop allows (15 s in all).
  const spares = sandbox && Promise.race([sandbox.spares.close(), new Promise((r) => setTimeout(r, 8000).unref())]);
  tokenServer.close();
  helperTokens?.close();
  previews.stop();
  subs.stop(); // tokenServer.close() unlinked the socket; the next host replaces it anyway
  await api.stop();
  // One last send within 5 s; what is left stays in the spool for the next start.
  await telemetry.close(5000);
  await spares;
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
