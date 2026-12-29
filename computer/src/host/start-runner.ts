// Starting runners and taking them on (work 045, 069; split out of host/main.ts
// for work 103): `adopt` makes a connected runner the host's (its session's, or
// a spare), `startRunner` gets a session its runner (a claimed spare, else a
// cold start in its fork; on a `podman` host its thread's container,
// sandbox/start.ts), `launchSpare` starts one for the pool.
// host/main.ts keeps the registry (`runners`), what a runner's messages mean,
// and delivery; it passes those in as `StartDeps`.
//
// Invariants:
// - A runner gets `credentials` only once adoption took it (adoption.ts):
//   never one whose fork is incomplete.
// - A new session in a prepared workspace may take a spare; a resumed one
//   always starts cold, to resume.
// - The API token of a cold-started runner goes over its socket, never in
//   argv or the environment.
// - A sandboxed runner serves the thread of its record (work 103): the
//   session is the record's, and a report naming another stops the runner, before or
//   after it was taken on. It is not asked to go, which it could ignore: its
//   socket is destroyed, so nothing it sends is read again, and its container
//   is stopped.
// - A runner found running is taken back as its session's API writer or not
//   at all: one the host cannot reach as the writer (`register` says why) is
//   stopped like one whose fork is incomplete, and the session's next call
//   cold-starts. It is never registered without being the writer: it would
//   hold the journal's lock, and every call would find a runner and no way
//   to it.
// - A runner found running that speaks another release's frames is fenced:
//   told to go before anything it reports is used, and never registered,
//   served a token or taken as a spare (`Fenced`). Its session starts again
//   once it is gone (start-gate.ts), so two writers never meet.
// - A sandboxed runner that started and was not adopted (it exited meanwhile,
//   or adoption refused it) leaves no container running and no token socket.
// - On a `podman` host a spare is a container (step 10, sandbox/spares.ts). It
//   is made its thread's (record, mounts, worktrees) before `claim` is sent,
//   and from then on it is held to that record like any sandboxed runner. One
//   that reports a session while it is nobody's is stopped, as any container's
//   runner is: its socket destroyed, its container stopped. The claim is made
//   in the thread's turn (sandbox/thread-lock.ts), as a start is.
// - On a `podman` host a runner's session is '' exactly while it has no record:
//   the two are set together when a spare is bound, before `claim` is sent.
//   Until then nothing it asks for is handled (spare-frames.ts); after, it is
//   asked for the record's thread, whether or not the claim was answered yet.
// - A published bot's thread takes no spare: one was started with the organization's list of repositories and its
//   credentials, which nothing a bot runs in is given (design 031).
// - A spare in a container that leaves is never only asked to: one the pool
//   evicts has its socket destroyed and is stopped and Removed by container.
// - A spare taken and not claimed, for whatever reason, is told to exit and
//   Removed, and the delivery starts cold under the record's id: a failed
//   claim loses no delivery.
// - On a `podman` host the pool is topped up once the start that took a spare
//   has ended, not beside it, unless starts kept coming for 10 s
//   (sandbox/spares.ts `quiet`).

import type net from 'node:net';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type {
  HarnessName,
  HostCredentials,
  HostToRunner,
  Owner,
  RunnerToHost,
  SessionReport,
  SessionSpec,
  SpareReport,
} from '../protocol.js';
import type { RunnerApi } from '../protocol-api.js';
import { isBotDir } from '../../contracts/host/subject.js';
import { type HostToGateway, gatewayReport } from '../gateway-protocol.js';
import { forkDir, forkInfo, mkdirAsRunner, workspacePrepared, workspacesEnabled } from '../workspaces/index.js';
import { type RunRoot, lines, send, socketFor } from '../ipc.js';
import { log } from '../log.js';
import type { Telemetry } from '../telemetry/emitter.js';
import type { Dimensions } from '../telemetry/envelope.js';
import { adoption, type First } from './adoption.js';
import { claimSpare } from './claim.js';
import { coldStart, forkFor } from './cold-start.js';
import { type HostModelAccess, PROXY_DOWN } from './model-access.js';
import type { Pool } from './pool.js';
import { Fenced, speaksAnotherRelease } from './release.js';
import { type Reply, callRunner as call } from './runner-call.js';
import { awaitRunner, launchProcess, launchRunner, retire } from './runner-sockets.js';
import type { SessionNames } from './session-index.js';
import { refusal, spareMay } from './spare-frames.js';
import { type SandboxRecord, sessionOf } from './sandbox/records.js';
import type { Bound, SandboxSpares } from './sandbox/spares.js';
import { type SandboxStarts, WORKSPACE, imageTag } from './sandbox/start.js';
import type { ColdStart } from './trace.js';

export interface Runner {
  /** Its socket's name (work 069). */
  id: string;
  /** The session it serves, which the host finds it by (session-index.ts); '' while it is a spare. */
  sessionId: string;
  sock: net.Socket;
  spare?: SpareReport;
  /** The session's owner as last sent, so a `people` update reaches its commits. */
  owner?: Owner;
  report?: SessionReport;
  /** Work 082: what it runs, from its launch's spec or its first report; absent = claude. */
  harness?: HarnessName;
  lastDelivery: number;
  connectedAt: number;
  exiting?: boolean;
  /** Told to exit for its session's new route (model-access.ts): a delivery waits for it to go and starts another. */
  switching?: boolean;
  /** Set by a launch, taken by the delivery that caused it: the path is not `warm`. */
  cold?: ColdStart;
  calls: Map<string, (r: Reply) => void>;
  /** Work 103: the thread's record and run root, for a runner in a container. */
  sandbox?: Sandboxed;
}

export interface Sandboxed { record: SandboxRecord; run: RunRoot }

/** What host/main.ts owns and a start needs. Everything is asked for when used, so main.ts may wire it before its parts exist. */
export interface StartDeps {
  tm: Telemetry;
  /** How runners are launched (launch.ts): the mode, the host's environment, its release and the units' prefix. */
  launch: { tm: Telemetry; mode: string; env: NodeJS.ProcessEnv; root: string; systemdRun: string };
  /** The run root runners are started under (ipc.ts). */
  run: RunRoot;
  version: string;
  /** This release's host-runner frames (release.ts `runnerWire`). */
  wire?: string;
  pool: Pool<Runner>;
  /** The organization's credentials as the gateway last sent them. */
  creds(): HostCredentials | undefined;
  /** The host's model access (model-access.ts, work 097): every runner and spare is bound at the model proxy through it. */
  models: Pick<HostModelAccess, 'up' | 'canSpare' | 'kind' | 'spare' | 'claim' | 'closed' | 'forRunner'>;
  /** Work 084: the session's journal, socket and token for this runner; undefined off the API. */
  mint(spec: SessionSpec, runnerId: string): Promise<RunnerApi | undefined>;
  /** The runner's own token socket below its run root, naming the session it serves now (tokens.ts). */
  serveTokens(run: RunRoot, id: string, session: () => string | undefined): { close(): void };
  /** Work 103: on a `podman` host, how a thread's runner starts; every session then starts through it. */
  sandbox?: SandboxStarts;
  /** Step 10: its spares, and the image they are made from (for telemetry). */
  spares?: SandboxSpares;
  image?: string;
  /** Work 103: stop a runner's container with no grace (sandbox/containers.ts `stop`). */
  stopSandbox?(id: string): Promise<void>;
  fillPool(): void;
  /** Run a fork so its workspace events join the delivery's trace. */
  inFork<T>(f: Dimensions, fn: () => Promise<T>): Promise<T>;
  /**
   * The runner serves its session from now on. `found`: it was running already when the host started, and `writes` is the
   * session it says it is the API writer of. Answers why when the host does not take it (a found runner that is not its
   * session's writer here): it is then stopped, never kept.
   */
  register(r: Runner, found?: { writes?: string }): string | void;
  /** A runner found running was fenced: `gone` settles once its process (its container) is. */
  fenced(r: { id: string; sessionId?: string; record?: SandboxRecord }, gone: Promise<void>): void;
  /** Its socket closed. */
  closed(r: Runner): void;
  /** A message from an adopted runner. */
  message(r: Runner, m: RunnerToHost): unknown;
  /** Tell a runner to go and close its socket. */
  exit(sock: net.Socket): void;
  toGateway(m: HostToGateway): void;
}

const newRunnerId = () => randomBytes(8).toString('hex');

/** A workspace fork is complete once .fork.json is written (the last step of forkSession). */
const forkComplete = (forkPath: string | undefined) => !workspacesEnabled() || !forkPath || !!forkInfo(forkPath);

export function runnerStarts(d: StartDeps) {
  const { tm } = d;

  /** Take a connected runner on (adoption.ts): register it as its session's, or as a spare, follow its messages, send it `credentials`.
   * `session`: the session it was launched for; a verified runner names it in its first report, and one with no session is a spare.
   * `first`: the delivery's credentials, sent instead of the welcome ones, since the runner starts its harness with the first it gets. */
  function adopt(id: string, sock: net.Socket, o: { session?: SessionNames; verify?: boolean; first?: HostCredentials; harness?: HarnessName; sandbox?: Sandboxed; run?: RunRoot } = {}): Promise<Runner> {
    const sessionId = (o.sandbox ? sessionOf(o.sandbox.record) : o.session?.sessionId) ?? '';
    const r: Runner = { id, sessionId, sock, lastDelivery: Date.now(), connectedAt: Date.now(), calls: new Map(), harness: o.harness, sandbox: o.sandbox };
    // Its own token socket names the session it serves now (work 080). A container's is open since before its start (the same one: idempotent).
    // `run`: the run root of a spare in a container, which has no record yet.
    /** Its socket serves nobody before the runner is taken on, nor once it is refused: a refused one may take 8 s to go. */
    let serves = false;
    const tokens = d.serveTokens(o.sandbox?.run ?? o.run ?? d.run, id, () => {
      if (!serves) throw new Error('this runner serves no session here');
      return r.sessionId;
    });
    sock.once('close', () => tokens.close()); // gone with the runner
    return new Promise((resolve, reject) => {
      const take = (m?: First) => {
        if (m?.t === 'report') (r.sessionId ||= m.report.sessionId), (r.harness ??= m.report.harness);
        if (m?.t === 'spare') r.spare = m.spare;
        // All or nothing: a runner the host cannot have as its session's writer is not its runner either (2026-12-25).
        const no = r.sessionId ? d.register(r, o.verify ? { writes: m?.t === 'report' ? m.writes : undefined } : undefined) : undefined;
        if (no) {
          // It holds its session's journal: its turn is interrupted and it goes within 8 s, busy or not (a container is stopped outright).
          if (!d.sandbox) send(sock, { t: 'exit', ms: 8000 } satisfies HostToRunner);
          return stop(no);
        }
        serves = true;
        if (!r.sessionId) {
          d.pool.add(r);
          d.pool.changed(r);
        }
        sock.on('close', () => d.closed(r));
        const c = o.first ?? d.models.forRunner(r, d.creds(), r.harness);
        if (c) send(sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
        resolve(r);
      };
      /** Set when the runner was stopped: what it had already sent is not read either. */
      let refused = false;
      const stopped = (why: string) => {
        log.warn(`runner ${id}: ${why}; stopping it`);
        refused = true;
        serves = false;
        if (!d.sandbox) return d.exit(sock);
        sock.destroy();
        void d.stopSandbox?.(id).catch((e) => log.warn(`sandbox ${id} not stopped: ${e?.message ?? e}`));
      };
      const stop = (why: string) => {
        stopped(why);
        reject(new Error(why));
      };
      /**
       * Its frames are another release's: whatever it says of itself is not read. Its turn is interrupted and it goes within 8 s,
       * then it is killed; the host's start does not wait for that, the session's next start does (`gone`).
       */
      const fence = (report: { sessionId?: string; runnerVersion?: string }, writes?: string) => {
        refused = true;
        const record = o.sandbox?.record;
        const stopSandbox = async () => void (await d.stopSandbox?.(id));
        const gone = retire(sock, socketFor(d.run, id), { kill: o.sandbox && stopSandbox })
          .then(() => o.sandbox && stopSandbox())
          .catch((e) => log.warn(`runner ${id} of another release not stopped: ${e?.message ?? e}`))
          .then(() => void sock.destroy());
        d.fenced({ id, record, sessionId: record ? sessionOf(record) : (report.sessionId ?? writes) }, gone);
        reject(new Fenced(report.runnerVersion, gone));
      };
      // A container's fork record is its sandbox record: complete once it has `repos`.
      const complete = o.sandbox ? () => !workspacesEnabled() || !!o.sandbox!.record.repos : forkComplete;
      const a = adoption({ verify: !!o.verify, complete, take, stop, gone: () => reject(new Error('runner gone')) });
      lines(sock, (m: RunnerToHost) => {
        if (refused) return;
        if (o.verify && a.state === 'pending' && m.t === 'report' && speaksAnotherRelease(m.report, d.version, d.wire)) return fence(m.report, m.writes);
        // Which thread a container serves is the record's word, never the runner's; a spare's container has none until it is bound.
        if (r.sandbox && m.t === 'report' && m.report.sessionId !== r.sessionId) return stop(`it reports ${m.report.sessionId}, not its record's ${r.sessionId}`);
        if (d.sandbox && !r.sandbox && m.t === 'report') return stop(`it reports ${m.report.sessionId} and has no record`);
        // Outside a container the host's word is the session it was launched, claimed or found for; '' until then.
        if (r.sessionId && m.t === 'report' && m.report.sessionId !== r.sessionId) return stop(`it reports ${m.report.sessionId}, not its session's ${r.sessionId}`);
        // With no record it serves no thread: nothing it asks for is handled, for the session '' or any other (spare-frames.ts).
        if (d.sandbox && !r.sandbox && !spareMay(m)) {
          const no = refusal(m);
          return no && send(sock, no);
        }
        // Found running after a restart, a record's container serves its thread or nothing: never taken on as a spare.
        if (o.sandbox && o.verify && m.t === 'spare' && a.state === 'pending') return stop(`it says it is a spare, not ${r.sessionId}'s runner`);
        return a.message(m) && void d.message(r, m);
      });
      sock.once('close', () => a.closed());
    });
  }

  /**
   * Step 10: a new thread takes a spare container when today's pool rule lets it. Undefined when it took none, or took one and
   * could not make it the thread's: that spare is gone by then (exit, Remove) and the caller starts cold, under the record's id
   * when the record was written.
   */
  async function claimSandboxed(spares: SandboxSpares, spec: SessionSpec, f: Dimensions, first?: HostCredentials): Promise<Runner | undefined> {
    const codex = spec.harness === 'codex';
    if (isBotDir(spec.owner.dir) || !d.pool.enabled || spares.known(spec) || !workspacesEnabled() || !workspacePrepared(spec.owner)) return;
    if (!d.models.canSpare()) return;
    const t0 = Date.now();
    const data: Record<string, string | number | boolean> = { launch_mode: 'podman', ...(d.image && { image: imageTag(d.image) }) };
    let taken: Runner | undefined;
    let bound: Bound | undefined;
    const got = await claimSpare<Runner>({
      take: () => {
        const t = d.pool.take(d.models.kind(spec, 'claude'), codex); // of its route's spare kind (C6); Codex any
        if (typeof t !== 'string') taken = t;
        return t;
      },
      fork: async (r) => {
        const b = (bound = await spares.bind(r.id, spec, f));
        // From here on it is the record's thread's: its reports are held to the record, and what it asks for is asked for that thread.
        r.sandbox = { record: b.record, run: b.run };
        r.sessionId = spec.sessionId;
        data['container.mount_ms'] = b.mountMs;
        data['container.add_ms'] = b.addMs;
        return WORKSPACE;
      },
      claim: async (r, forkPath) => {
        // As a claim outside a container: bound to the session at the model proxy first (C6), then Claude's credentials before the claim, Codex's after.
        await d.models.claim(r.id, spec, spec.harness ?? 'claude');
        const c = first ?? d.models.forRunner(spec, d.creds(), spec.harness ?? 'claude');
        if (c && !codex) send(r.sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
        const t1 = Date.now();
        await call(r, { t: 'claim', session: { ...bound!.session, forkPath }, api: bound!.api }, 5000);
        data['container.claim_ms'] = Date.now() - t1;
        if (c && codex) send(r.sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
      },
      discard: (r) => d.exit(r.sock),
    }).catch((e) => {
      log.warn(`spare ${taken?.id} not made ${spec.sessionId}'s: ${e?.message ?? e}`);
      return { missed: 'bind' as const };
    });
    if ('runner' in got) {
      const r = got.runner;
      r.sandbox = { record: spares.claimed(r.id), run: bound!.run }; // the record no longer says `unclaimed`
      r.harness = spec.harness;
      r.lastDelivery = Date.now();
      d.register(r);
      if (r.report) d.toGateway({ t: 'session', report: gatewayReport(r.report) });
      r.cold = { resumed: false, prewarmed: true };
      tm.emit('runner.claimed', { ...f, duration_ms: Date.now() - t0, data });
      log.info(`spare ${r.id} claimed for ${spec.sessionId} in ${Date.now() - t0} ms (record and directories ${bound?.readyMs} ms, mounts ${data['container.mount_ms']} ms, worktrees ${data['container.add_ms']} ms, claim ${data['container.claim_ms']} ms)`);
      return r;
    }
    tm.emit('pool.spare_missed', { ...f, data: { reason: got.missed } });
    if (!taken) return;
    // A spare leaves: `exit` went with the discard; Remove, and its connection closed (its token socket with it) before the
    // cold start opens the same paths again under the same id.
    await spares.discard(taken.id);
    const { sock } = taken;
    await new Promise<void>((done) => {
      if (sock.closed) return done();
      sock.once('close', () => done()); // after adopt's own listeners, which close its token socket
      sock.destroy();
    });
  }

  /** Work 103: the thread's runner in its container; a new thread and a resume alike. A new thread may take a spare (step 10). */
  async function startSandboxed(sandbox: SandboxStarts, spec: SessionSpec, f: Dimensions, first?: HostCredentials): Promise<Runner> {
    const { spares } = d;
    // In the thread's turn, which the cold start below takes after it.
    const claimed = spares && (await spares.turn(spec, () => claimSandboxed(spares, spec, f, first)));
    if (claimed) return claimed;
    const s = await sandbox.start(spec, f);
    try {
      if (s.sock.destroyed) throw new Error('runner exited while it started');
      const r = await adopt(s.record.id, s.sock, { first, harness: spec.harness, sandbox: { record: s.record, run: s.run } });
      if (s.api) send(s.sock, { t: 'api', api: s.api } satisfies HostToRunner); // the token stays out of boot.env
      r.cold = { resumed: !!s.session.sdkSessionId };
      return r;
    } catch (e) {
      // Not taken on: nothing of the start stays (its container may still run, its token socket is open).
      s.sock.destroy();
      await s.abandon();
      throw e;
    }
  }

  async function startRunner(spec: SessionSpec, f: Dimensions, first?: HostCredentials): Promise<Runner> {
    if (!d.models.up) throw new Error(PROXY_DOWN);
    if (d.sandbox) {
      const sandbox = d.sandbox;
      const go = () => startSandboxed(sandbox, spec, f, first);
      // No spare is made beside a start; the pool is topped up once this one settled.
      return d.spares ? d.spares.during(go).finally(() => d.fillPool()) : go();
    }
    const place = workspacesEnabled() ? forkDir(spec.owner, spec.storage.dir) : undefined;
    let existing = place && existsSync(place) && forkComplete(place) ? place : undefined;
    // A new session in a prepared workspace may take a spare (work 069); a resumed one starts cold, to resume.
    // Claude takes one of its route's spare kind (C6); Codex (work 082) any.
    const codex = spec.harness === 'codex';
    if (d.pool.enabled && !spec.sdkSessionId && workspacesEnabled() && workspacePrepared(spec.owner) && d.models.canSpare()) {
      const t0 = Date.now();
      const got = await claimSpare<Runner>({
        // Refill as soon as the spare is ours: the fork and the claim take seconds, in which another session may arrive.
        take: () => { const t = d.pool.take(d.models.kind(spec, 'claude'), codex); d.fillPool(); return t; },
        fork: async () => existing ?? d.inFork(f, () => forkFor(tm, spec, f)),
        claim: async (r, forkPath) => {
          // Bound to the session first (C6); Claude's credentials go before the claim, Codex's after (its claim drops the spare's).
          r.sessionId = spec.sessionId; // before the claim: the runner asks for the session's key as it is claimed (a refused one is discarded)
          await d.models.claim(r.id, spec, spec.harness ?? 'claude');
          const c = first ?? d.models.forRunner(spec, d.creds(), spec.harness ?? 'claude');
          if (c && !codex) send(r.sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
          await call(r, { t: 'claim', session: { ...spec, forkPath }, api: await d.mint(spec, r.id) }, 5000);
          if (c && codex) send(r.sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
        },
        discard: (r) => d.exit(r.sock),
        release: (r) => r.sock.destroyed || d.pool.add(r),
      });
      if ('runner' in got) {
        const r = got.runner;
        r.sessionId = spec.sessionId;
        r.harness = spec.harness;
        r.lastDelivery = Date.now();
        d.register(r);
        if (r.report) d.toGateway({ t: 'session', report: gatewayReport(r.report) });
        r.cold = { resumed: false, prewarmed: true };
        tm.emit('runner.claimed', { ...f, duration_ms: Date.now() - t0 });
        log.info(`runner ${r.id} claimed for ${spec.sessionId} in ${Date.now() - t0} ms`);
        return r;
      }
      tm.emit('pool.spare_missed', { ...f, data: { reason: got.missed } });
      existing ??= got.forkPath;
    }
    // A workspace fork's directory is known before forking: the runner boots in it while the worktrees are added.
    // Elsewhere (a laptop) the fork says where it is, so it comes first.
    const fork = () => d.inFork(f, () => forkFor(tm, spec, f));
    const dir = existing ?? place ?? (await fork());
    const forking = !existing && workspacesEnabled();
    if (forking) await mkdirAsRunner(dir);
    const id = newRunnerId();
    const runnerApi = await d.mint(spec, id); // work 084: the session's journal, socket and token; undefined off the API
    const rs = { id, session: { ...spec, forkPath: dir }, socket: socketFor(d.run, id), api: runnerApi && { ...runnerApi, token: '' }, version: d.version };
    let t0 = Date.now();
    let ready: Promise<net.Socket> | undefined;
    const sock = await coldStart({
      up: async () => void (t0 = await launchProcess(rs, { ...d.launch, f })),
      prepare: forking
        ? async () => {
            const at = await fork();
            if (at !== dir) throw new Error(`fork landed in ${at}, not in ${dir} where the runner was started`);
          }
        : undefined,
      ready: () => (ready = awaitRunner(rs, { tm, f, t0 })),
      // The fork failed: the runner goes once it is up (it only listens until then).
      abandon: async () => {
        const up = await ready?.catch(() => undefined);
        if (up) d.exit(up);
      },
    });
    if (sock.destroyed) throw new Error('runner exited while its fork was made');
    const r = await adopt(id, sock, { session: spec, first, harness: spec.harness });
    if (runnerApi) send(sock, { t: 'api', api: runnerApi } satisfies HostToRunner); // the token stays out of argv and env
    r.cold = { resumed: !!spec.sdkSessionId };
    return r;
  }

  /** Start a spare for the pool, bound to `models.claude` first: a runner with no session, which parks a Claude Code once it has credentials. */
  async function launchSpare() {
    if (d.spares) {
      // A container with no thread (sandbox/spares.ts): adopted as a spare under its own run root.
      // It is taken on at once (not verified), so this does not reject; when it goes, its close Removes it (`closed`).
      const s = await d.spares.launch();
      await adopt(s.id, s.sock, { run: s.run });
      tm.emit('pool.spare_started', { data: { launch_mode: d.launch.mode, ...(d.image && { image: imageTag(d.image) }), 'container.create_ms': s.createMs, 'container.start_ms': s.startMs } });
      return;
    }
    const id = newRunnerId();
    await d.models.spare(id);
    await launchRunner({ id, socket: socketFor(d.run, id), version: d.version }, d.launch).then((sock) => adopt(id, sock))
      .catch((e) => (d.models.closed(id), Promise.reject(e)));
    tm.emit('pool.spare_started', { data: { launch_mode: d.launch.mode } });
  }

  /** The pool lets a spare go (pool.ts). A container's is not asked, which it could ignore: its socket is destroyed and it is Removed (sandbox/spares.ts). */
  function evict(r: Runner) {
    if (!d.spares) return d.exit(r.sock);
    r.sock.destroy();
    void d.spares.gone(r.id);
  }

  return { adopt, startRunner, launchSpare, evict };
}
