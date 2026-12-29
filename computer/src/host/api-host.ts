// The host's side of the Computer's session API (work 084): which process is
// each session's writer (its runner, or the host's session-writer when none
// runs), the gateway's API frames (`start`, `api`, `watch`, `block`,
// `journal-ack`, `access`, `revoked`, `welcome.wire`), the mirror
// (api-bridge.ts), what the relay is told (api-relay.ts), and the RunnerApi of
// every runner: made for a start (`mint`), made again for a runner found
// running after a restart (`up`), from nothing but its id, its session and
// the host's key (runner-api.ts).
// host/main.ts calls it at a few points and keeps everything else.
//
// Invariants:
// - Only `cs_` sessions have a writer. One protocol (9): main closes the link
//   of a gateway that says another (release.ts), so nothing here asks.
// - `api` is the only way work reaches a host (work 118, section 36.3): a call
//   that needs the agent (`NEEDS_AGENT`) first starts the session's runner, or
//   tells a running one the frame's secrets and model; a session's frames
//   keep their arrival order through it.
// - One writer per session: the host's session-writer is handed off (lock
//   released) before a runner is started or claimed for its session, and is
//   opened only when no runner serves it and none is starting. "Starting"
//   lasts from `mint` until the runner is `up` or main says the start ended
//   (`startEnded`, well or not), however long that takes: a start in a
//   container may wait minutes for the image lock (work 103), and no timer
//   stands in for its end.
// - A runner the host has is its session's writer here, or the host does not
//   have it: `up` says whether it took the runner, and main stops one it
//   refused (main.ts `register`). A call that needs the agent and still finds
//   a runner that is not the writer (the two disagree: a bug) stops that
//   runner, starts the session once more and says `api.runner_unattached`;
//   it never waits for the runner to idle out (2026-12-25).
// - Calvin never writes recovery events for a lost runner (the DO does, under
//   epoch + 1); the boot scan settles only journals no process holds.
// - Only the gateway's `epoch` frame moves a session's epoch (recovery-fix):
//   the session's runner is stopped (or the host's writer handed off), the
//   journal is cut at the epoch's first seq and gets the DO's events verbatim,
//   and the mirror restarts under it. An epoch ahead of the host's in `start`,
//   `deliver` or `api` is logged, never adopted. Writers wait for an adoption.
// - A runner is not idle-suspended while a terminal of its session is open or
//   it reports running subagents (`subagents`, 084 subagents; background ones
//   outlive the turn that launched them, so `status` alone says idle).
// - Host session-writers stay open until a runner takes their session over
//   (v1: never released for idleness; a few fds per suspended session).

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ApiSessionStatus, Owner, RunnerApi, SessionSpec, SessionStatus } from '../protocol.js';
import type { GatewayToHost, JournalReport } from '../gateway-protocol.js';
import { HOST_RUN } from '../protocol.js';
import { apiError, RECORD_METHOD } from '../api/writer.js';
import { createdOf } from '../api/created.js';
import { ensureJournalDir, ensureSessionJournalDir, forgetJournalFile, Journal, journalPath, readJournalFile } from '../api/journal.js';
import { moveFlatJournals, moveFlatSessionLogged } from './journal-flat-move.js';
import { journalReports } from './journal-reports.js';
import { type HostWriterOptions, HostSessionWriter } from './session-writer.js';
import { journalEpoch, settleJournalsIn } from './settle-journals.js';
import { isSessionId } from '../session-ids.js';
import { type RunRoot, runnersDir as runnersDirOf } from '../ipc.js';
import { log } from '../log.js';
import { RunnerLeaving } from './start-gate.js';
import { startRetrying } from './start-retry.js';
import { secretSets } from './secret-sets.js';
import { apiBridge, localPort, type WriterPort } from './api-bridge.js';
import { mirrorAcks } from './mirror-acks.js';
import { type Dial, remotePort } from './remote-port.js';
import { apiSocketFor, mintToken, runnerTokens, workRunning } from './runner-api.js';
import { apiRelay, type WireHooks, type WireLinkLike } from './api-relay.js';
import { type ApiMeter, apiMeter } from './api-meter.js';
import type { ApiHostDeps, HostWriter, StartOptions } from './api-host-deps.js';
import { subjectRefusal } from '../../contracts/host/subject.js';

export type { ApiHostDeps, StartOptions } from './api-host-deps.js';
export type { WireHooks, WireLinkLike };

/** A failed adoption is retried no sooner than this, doubling to the max (the gateway resends `epoch` every 5 s). */
const ADOPT_BACKOFF_MS = 10_000;
const ADOPT_BACKOFF_MAX_MS = 300_000;

/** The methods that need the session's agent running: the host starts it before the call. */
const NEEDS_AGENT = new Set(['turns.send', 'sessions.resume', 'sessions.compact']);

export const apiStatus = (s: SessionStatus | undefined): ApiSessionStatus =>
  s === 'idle' ? 'idle' : s === 'busy' ? 'running' : s === 'stopped' || s === 'error' ? 'suspended' : 'starting';

const ownerOf = (o: Owner | undefined) => ({ id: o?.id ?? '', name: o?.name ?? o?.gitName ?? '', email: o?.email ?? null });

export function apiHost(d: ApiHostDeps) {
  const runnersDir = d.runnersDir ?? runnersDirOf(HOST_RUN);
  const journals = path.join(d.dataDir, 'journals');
  moveFlatJournals(d.dataDir); // before anything below lists or reads a journal (work 103 C8; goes in its step 12)
  const tokenOf = runnerTokens(path.join(d.stateDir, 'runner-api.key'));
  /** The RunnerApi of every runner started or found by this host, by runner id, until it goes (`down`). */
  const apis = new Map<string, RunnerApi>();
  const acks = mirrorAcks(path.join(d.stateDir, 'mirror-acks.json'));
  const meter = d.meter ?? (d.telemetry && apiMeter(d.telemetry, { journals }));
  const openHostWriter = d.openHostWriter ?? ((o: HostWriterOptions) => HostSessionWriter.open(o));
  /** Sessions as the gateway last sent them, by `cs_` id. */
  const specs = new Map<string, SessionSpec>();
  /** The log's epoch and the DO's lastSeq, as the last frame said. */
  const logs = new Map<string, { epoch: number; lastSeq: number }>();
  const reports = journalReports(journals, (sessionId) => logs.get(sessionId)?.epoch);
  /** The runner serving each session (its RunnerApi), and a port to it. */
  const live = new Map<string, { runnerId: string; api: RunnerApi; port: ReturnType<typeof remotePort> }>();
  const sets = secretSets((sessionId) => live.has(sessionId));
  const hostWriters = new Map<string, { w: Promise<HostWriter>; socket: string; token: string; epoch: number }>();
  /** A runner is being started for the session: its writer is neither the host's nor known yet. */
  const pending = new Map<string, { done: Promise<void>; resolve(): void }>();
  /** `start` frames being served (a session created with no message, being forked): its `workspace` waits for them. */
  const forking = new Map<string, Promise<unknown>>();
  /** `epoch` frames being adopted: the session's writer, `where` and `mint` wait for them. */
  const adopting = new Map<string, Promise<void>>();
  /** Adoptions that failed, per session: retried no sooner than `next`. Runners already told to go (retired once). */
  const failed = new Map<string, { epoch: number; next: number; delay: number }>();
  const retired = new Set<string>();
  const stoppedFor = new Map<string, number>(); // sessions whose sandbox an adoption stopped, by its epoch: once per epoch
  /** Frames whose epoch is ahead of the host's, held per session until that epoch's adoption commits (review r2 P1-1). */
  const held = new Map<string, { epoch: number; go(): void }[]>();
  const heldSaid = new Set<string>();
  /** Per session with held frames: the timer asking the gateway for its `epoch` frame (review r3 P1-1). */
  const asking = new Map<string, ReturnType<typeof setInterval>>();
  /** The latest `epoch` frame per session not yet adopted: `down()` reruns it once a failed adoption's writer let go. */
  const kept = new Map<string, Extract<GatewayToHost, { t: 'epoch' }>>();
  /** Per session: the starts its `api` frames wait for, so they reach the writer in arrival order. */
  const calls = new Map<string, Promise<void>>();
  const now = d.now ?? Date.now;
  const terminals = new Map<string, number>();

  const bridge = apiBridge({
    send: (m) => d.send(m),
    buffered: d.buffered,
    writer,
    disk: (sessionId, after, limit) => readJournalFile(journalPath(d.dataDir, sessionId), after, limit).events,
    acks,
    flushMs: d.flushMs,
    meter: meter?.mirror,
  });

  const fileEpoch = (sessionId: string) => journalEpoch(journalPath(d.dataDir, sessionId));
  /** A session of this host: seen in a gateway frame, or with a journal here (one suspended before the host restarted). */
  const known = (sessionId: string) => specs.has(sessionId) || (isSessionId(sessionId) && existsSync(journalPath(d.dataDir, sessionId)));
  const logOf = (sessionId: string) => logs.get(sessionId) ?? { epoch: fileEpoch(sessionId) || 1, lastSeq: 0 };

  /** The RunnerApi of runner `runnerId` as `sessionId`'s writer: the same whenever it is asked, but for the log's position. */
  const runnerApi = (sessionId: string, runnerId: string, run?: RunRoot): RunnerApi => ({
    sessionId, journal: journalPath(d.dataDir, sessionId), ...logOf(sessionId),
    socket: apiSocketFor(runnerId, run ? runnersDirOf(run) : runnersDir), token: tokenOf(runnerId, sessionId),
  });

  function starting(sessionId: string) {
    if (pending.has(sessionId)) return;
    let resolve = () => {};
    const done = new Promise<void>((r) => (resolve = r));
    pending.set(sessionId, { done, resolve });
  }
  function settle(sessionId: string) {
    pending.get(sessionId)?.resolve();
    pending.delete(sessionId);
  }

  /** The session's writer now: its runner's, else the host's (opened only when `open`). */
  async function writer(sessionId: string, open: boolean): Promise<WriterPort | undefined> {
    await adopting.get(sessionId);
    await pending.get(sessionId)?.done;
    const r = live.get(sessionId);
    if (r && open) await d.routed?.(r.runnerId); // a call (not the mirror following it): its runner has its model first
    if (r) return r.port;
    const h = hostWriters.get(sessionId) ?? (open ? openHost(sessionId) : undefined);
    return h && localPort(await h.w);
  }

  function openHost(sessionId: string) {
    if (!isSessionId(sessionId)) return undefined;
    const spec = specs.get(sessionId);
    const journal = journalPath(d.dataDir, sessionId);
    if (!spec && !existsSync(journal)) return undefined;
    ensureSessionJournalDir(d.dataDir, sessionId);
    moveFlatSessionLogged(d.dataDir, sessionId); // what a runner from before the move left flat (goes in step 12 of work 103)
    const { epoch, lastSeq } = logOf(sessionId);
    const h = { socket: apiSocketFor(sessionId, runnersDir), token: mintToken(), epoch, w: undefined as unknown as Promise<HostWriter> };
    h.w = openHostWriter({
      sessionId, journal, epoch, lastSeq, waitMs: 2000,
      seed: { sessionId, owner: ownerOf(spec?.owner) }, created: spec && createdOf(spec),
      socket: { path: h.socket, token: h.token },
    });
    hostWriters.set(sessionId, h);
    h.w.then(
      () => {
        relay.moved(sessionId);
        void bridge.follow(sessionId);
      },
      (e) => {
        if (hostWriters.get(sessionId) === h) hostWriters.delete(sessionId);
        log.warn(`host writer for ${sessionId}: ${e?.message ?? e}`);
      },
    );
    return h;
  }

  /** The host's writer lets go of the session (a runner takes it). */
  async function handOff(sessionId: string) {
    const h = hostWriters.get(sessionId);
    if (!h) return;
    hostWriters.delete(sessionId);
    await h.w.then((w) => w.handOff()).catch((e) => log.warn(`host writer ${sessionId} hand-off: ${e?.message ?? e}`));
  }

  /** Record the session and its log's position from a gateway frame; start mirroring it. */
  function seed(spec: SessionSpec | undefined, sessionId: string | undefined, epoch?: number, lastSeq?: number) {
    if (!isSessionId(sessionId)) return;
    if (spec) specs.set(sessionId, spec);
    if (epoch === undefined && logs.has(sessionId)) return;
    const known = logs.get(sessionId)?.epoch ?? fileEpoch(sessionId);
    const l = { epoch: epoch ?? known ?? 1, lastSeq: lastSeq ?? 0 };
    if (known !== undefined && l.epoch < known) return void meter?.staleDrop(sessionId, l.epoch, known); // a lower epoch is the past: the writer refuses it too
    if (known !== undefined && l.epoch > known) {
      // Only `epoch` moves it (with the DO's events): the gateway sends one on our next stale batch.
      if (!logs.has(sessionId) && known) logs.set(sessionId, { epoch: known, lastSeq: 0 });
      return log.warn(`${sessionId}: epoch ${l.epoch} ahead without an epoch frame (host at ${known}); not adopted`);
    }
    logs.set(sessionId, l);
    bridge.open(sessionId, l.epoch, l.lastSeq);
  }

  const hooks: WireHooks = {
    async where(sessionId) {
      await adopting.get(sessionId);
      await pending.get(sessionId)?.done;
      const r = live.get(sessionId);
      if (r) await d.routed?.(r.runnerId);
      if (r) return { socket: r.api.socket, token: r.api.token, writer: 'runner', epoch: r.api.epoch };
      const h = hostWriters.get(sessionId) ?? openHost(sessionId);
      if (!h) return undefined;
      return h.w.then(
        () => ({ socket: h.socket, token: h.token, writer: 'host' as const, epoch: h.epoch }),
        () => undefined,
      );
    },
    async workspace(sessionId) {
      await forking.get(sessionId); // a push right after the create: the fork it goes to is being made
      const spec = specs.get(sessionId);
      const forkPath = spec && d.forkPath?.(spec);
      const owner = spec?.owner.id;
      if (d.sandbox) {
        const sandbox = spec && (await d.sandbox(spec));
        return sandbox && owner ? { forkPath: sandbox.workspace, owner, sandbox } : undefined;
      }
      return forkPath && owner ? { forkPath, owner } : undefined;
    },
    known,
    async record(sessionId, type, data, actor) {
      // With no runner the host's own writer records it, opened as for any call: an upload to a stopped session is in its log.
      const w = await writer(sessionId, true);
      const r = await w?.call(RECORD_METHOD, { sessionId, type, data }, { actor, member: actor.id });
      if (r?.error) log.warn(`${type} not recorded in ${sessionId}: ${r.error.code}`);
      return (r?.result as { seq?: number } | undefined)?.seq;
    },
    terminalsChanged(sessionId, open) {
      if (open > 0) terminals.set(sessionId, open);
      else terminals.delete(sessionId);
    },
    telemetry: (name, fields) => meter?.wire(name, fields),
  };
  meter?.setGauges(() => ({
    runnerWriters: live.size, hostWriters: hostWriters.size, mirrorSpooledBytes: bridge.spooledBytes,
    heldFrames: [...held.values()].reduce((n, q) => n + q.length, 0),
  }));

  const relay = apiRelay(d.wire, hooks);

  /**
   * The log moved to `m.epoch` (a recovery): stop the session's writer, take the DO's events, mirror from there. At the
   * same epoch, a journal that lacks the log's events (an adoption torn before they landed) takes them (review r2 P1-2).
   * A runner is retired once; an adoption that fails (a runner that will not die, a held lock) is said once and retried
   * on the gateway's resends with backoff, and tells the relay nothing moved (r2 P2-3).
   */
  async function adopt(m: Extract<GatewayToHost, { t: 'epoch' }>) {
    const { sessionId } = m;
    if (!isSessionId(sessionId)) return;
    await adopting.get(sessionId);
    const file = journalPath(d.dataDir, sessionId);
    const f = readJournalFile(file, Number.MAX_SAFE_INTEGER, 0);
    const at = Math.max(logs.get(sessionId)?.epoch ?? 0, f.epoch);
    // Torn: events missing at the epoch, or (a new file) events with no epoch line, whatever `logs` says (r3 P2-4).
    const torn = at === m.epoch && !live.has(sessionId) && ((f.epoch === m.epoch && f.lastSeq < m.lastSeq) || (!f.epoch && f.lastSeq > 0));
    if (at > m.epoch || (at === m.epoch && !torn)) return void (kept.get(sessionId)?.epoch === m.epoch && kept.delete(sessionId)); // already there
    if ((kept.get(sessionId)?.epoch ?? 0) <= m.epoch) kept.set(sessionId, m);
    const fail = failed.get(sessionId);
    if (fail?.epoch === m.epoch && now() < fail.next) return; // backing off
    let done = () => {};
    adopting.set(sessionId, new Promise<void>((r) => (done = r)));
    let ok = false;
    const t0 = now();
    let retiredRunner = false;
    const attempt = fail?.epoch === m.epoch ? Math.round(Math.log2(fail.delay / ADOPT_BACKOFF_MS)) + 2 : 1; // the delay doubles per failure (capped)
    try {
      await pending.get(sessionId)?.done; // a runner being started: let it register, then stop it
      const r = live.get(sessionId);
      if (r && !retired.has(r.runnerId)) retired.add(r.runnerId), (retiredRunner = true), await d.retire?.(r.runnerId);
      // A runner the API side never registered (kept across a restart: 2026-12-25) holds the journal's lock just the same.
      const others = (await d.retireSession?.(sessionId, retired)) ?? [];
      for (const id of others) retired.add(id), (retiredRunner = true);
      if (others.length) log.warn(`${sessionId}: retired runner(s) ${others.join(', ')} the API side did not hold, for epoch ${m.epoch}`);
      await handOff(sessionId);
      ensureSessionJournalDir(d.dataDir, sessionId);
      moveFlatSessionLogged(d.dataDir, sessionId); // what a runner from before the move left flat (goes in step 12 of work 103)
      const open = () => Journal.open(file, { sessionId, epoch: m.epoch, lastSeq: m.lastSeq, epochStartSeq: m.startSeq, tail: m.tail, waitMs: fail ? 0 : (d.lockWaitMs ?? 10_000) });
      const j = await open().catch(async (e: unknown) => {
        // Still locked and no writer this host knows of: whatever holds it is in the session's sandbox, which is stopped (once per epoch).
        const spec = specs.get(sessionId);
        if ((e as { code?: string })?.code !== 'locked' || live.has(sessionId) || !spec || stoppedFor.get(sessionId) === m.epoch || !d.stopSandbox) throw e;
        if (!(await d.stopSandbox(spec))) throw e;
        stoppedFor.set(sessionId, m.epoch); // only once it did stop: one that failed is tried again with the backoff
        log.warn(`${sessionId}: journal locked by no runner the host holds; its sandbox stopped for epoch ${m.epoch}`);
        retiredRunner = true;
        return open();
      });
      await j.release();
      forgetJournalFile(file);
      logs.set(sessionId, { epoch: m.epoch, lastSeq: m.lastSeq });
      bridge.open(sessionId, m.epoch, m.lastSeq);
      (ok = true), failed.delete(sessionId);
      if (kept.get(sessionId)?.epoch === m.epoch) kept.delete(sessionId);
      log.info(`${sessionId}: ${torn ? 'repaired' : 'adopted'} epoch ${m.epoch} (from seq ${m.startSeq}, ${m.tail.length} event(s) of the log's)`);
    } catch (e) {
      const delay = fail?.epoch === m.epoch ? Math.min(fail.delay * 2, ADOPT_BACKOFF_MAX_MS) : ADOPT_BACKOFF_MS;
      failed.set(sessionId, { epoch: m.epoch, next: now() + delay, delay });
      const n = held.get(sessionId)?.length ?? 0;
      if (fail?.epoch !== m.epoch)
        log.warn(`${sessionId}: epoch ${m.epoch} not adopted: ${(e as Error)?.message ?? e}; waiting for its writer to let go (retried with backoff${n ? `; ${n} frame(s) held` : ''})`);
    } finally {
      meter?.adopted({ sessionId, epoch: m.epoch, startSeq: m.startSeq, tailEvents: m.tail.length, torn, heldFrames: held.get(sessionId)?.length ?? 0,
        retiredRunner, attempt, ms: now() - t0, ok });
      adopting.delete(sessionId);
      done();
      release(sessionId);
      if (ok) relay.moved(sessionId);
      void bridge.follow(sessionId);
    }
  }

  /** The frame's epoch is ahead of the host's journal, or an adoption is under way: it waits for it. */
  const ahead = (sessionId: string | undefined, epoch: number | undefined): sessionId is string => {
    if (epoch === undefined || !isSessionId(sessionId)) return false;
    if (adopting.has(sessionId)) return true;
    const known = logs.get(sessionId)?.epoch ?? fileEpoch(sessionId);
    return known !== undefined && epoch > known;
  };

  /** Resolves once `epoch` is the host's (never under the old one): a `deliver`, `start` or `api` behind an `epoch` frame. */
  function hold(sessionId: string, epoch: number, what: string): Promise<void> {
    const key = `${sessionId}:${epoch}`;
    if (!heldSaid.has(key)) heldSaid.add(key), log.info(`${sessionId}: ${what} at epoch ${epoch} held until the epoch is adopted`);
    if (!asking.has(sessionId)) asking.set(sessionId, setInterval(() => ask(sessionId), d.holdAskMs ?? 10_000));
    const went = meter?.held(sessionId);
    return new Promise((go) => held.set(sessionId, [...(held.get(sessionId) ?? []), { epoch, go: () => (went?.(), go()) }]));
  }

  /**
   * A frame has been held past the deadline and no adoption is running: ask the gateway for the `epoch` frame with an
   * empty batch at the host's epoch (its rule 3: a batch under an older epoch gets `epoch` back; review r3 P1-1).
   */
  function ask(sessionId: string) {
    if (adopting.has(sessionId)) return;
    const k = kept.get(sessionId);
    const fail = failed.get(sessionId);
    if (k && fail?.epoch === k.epoch && now() >= fail.next) return void adopt(k); // the backoff is over: retry it ourselves
    meter?.asked(sessionId);
    d.send({ t: 'journal', sessionId, epoch: logs.get(sessionId)?.epoch ?? fileEpoch(sessionId) ?? 0, events: [] });
  }

  /** After an adoption ends: run, in order, what no longer waits; a failed one keeps the rest held under its backoff. */
  function release(sessionId: string) {
    const q = held.get(sessionId) ?? [];
    const go = q.filter((h) => !ahead(sessionId, h.epoch));
    const wait = q.filter((h) => ahead(sessionId, h.epoch));
    wait.length ? held.set(sessionId, wait) : (held.delete(sessionId), clearInterval(asking.get(sessionId)), asking.delete(sessionId));
    for (const h of go) h.go();
    for (const k of heldSaid) if (k.startsWith(`${sessionId}:`) && !wait.some((h) => k === `${sessionId}:${h.epoch}`)) heldSaid.delete(k);
  }

  /** The one way to `d.start`. `bot` is the frame's own, never one kept from before: a bot's session without it is refused. */
  async function begin(spec: SessionSpec, { secrets, model, bot }: Extract<GatewayToHost, { t: 'start' | 'api' }>) {
    const refused = subjectRefusal(spec.owner, bot);
    if (refused) throw new Error(refused);
    return startRetrying(() => d.start(spec, { secrets: () => sets.newest(spec.sessionId) ?? secrets, model, bot }), spec.sessionId);
  }

  async function start(m: Extract<GatewayToHost, { t: 'start' }>) {
    const spec = m.session;
    const { sessionId } = spec;
    seed(spec, sessionId, m.epoch, m.lastSeq);
    const started = begin(spec, m);
    if (isSessionId(sessionId)) {
      const done = started.catch(() => {});
      forking.set(sessionId, done);
      void done.then(() => forking.get(sessionId) === done && forking.delete(sessionId));
    }
    try {
      const s = await started;
      d.send({ t: 'started', id: m.id, sessionId, status: apiStatus(s) });
    } catch (e) {
      d.send({ t: 'started', id: m.id, sessionId, status: 'suspended', error: apiError('internal', e instanceof Error ? e.message : String(e), 500, { retryable: true }) });
    }
  }

  /**
   * `api`: a call that needs the agent has its runner first, with what the frame carries for it; then the session's
   * writer (api-bridge.ts). The gateway's frame is the only start: a call that needs the agent and finds no runner
   * after it is refused, retryable, never queued on the host's writer to wait for one.
   */
  function call(m: Extract<GatewayToHost, { t: 'api' }>) {
    const needs = NEEDS_AGENT.has(m.method);
    const spec = needs ? specs.get(m.sessionId) : undefined;
    const refuse = (why: string, code: 'unavailable' | 'computer_unavailable' = 'unavailable') => void d.send({ t: 'api-result', id: m.id, error: apiError(code, `The agent could not be started: ${why}`, 503, { retryable: true }) });
    const started = () => spec && begin(spec, m);
    const unattached = () => !live.has(m.sessionId) && !pending.has(m.sessionId);
    /** The start found a runner that is not the session's writer, which `up` and main's `register` rule out: stop it and start once more. */
    const restart = async () => {
      if (!spec || !unattached()) return;
      const stopped = (await d.retireSession?.(m.sessionId, new Set())) ?? [];
      log.warn(`${m.sessionId}: its runner is not its writer (${stopped.join(', ') || 'none found to stop'}); ${stopped.length ? 'stopped, starting it again' : 'refusing the call'}`);
      meter?.unattached(m.sessionId, m.method, stopped.length);
      if (stopped.length) await started();
    };
    const step = (calls.get(m.sessionId) ?? Promise.resolve())
      .then(started)
      .then(restart)
      .then(
        () => (needs && unattached() ? refuse(spec ? 'no runner came' : 'the session is not known here') : void bridge.api(m)),
        (e) => refuse(String(e?.message ?? e), e instanceof RunnerLeaving ? 'computer_unavailable' : undefined), // that code: the gateway keeps the message and asks again
      );
    calls.set(m.sessionId, step);
    return step.then(() => void (calls.get(m.sessionId) === step && calls.delete(m.sessionId)));
  }

  /**
   * A `start` or `api` frame. One whose epoch is ahead of the host's returns a promise, settled once its `epoch` frame's
   * adoption commits (main awaits it, so the turn runs under it). Its secrets count from its arrival (secret-sets.ts).
   */
  function serve(m: Extract<GatewayToHost, { t: 'start' | 'api' }>): boolean | Promise<boolean> {
    const sid = m.t === 'api' ? m.sessionId : m.session.sessionId;
    const served = sets.arrived(sid, m);
    const go = (): boolean | Promise<boolean> => {
      if (ahead(sid, m.epoch)) {
        // After a restart this frame is the first to say whose session it is: the adoption it waits for needs that to free the journal.
        if (m.session) specs.set(sid, m.session);
        return hold(sid, m.epoch!, m.t).then(go);
      }
      if (m.t === 'api') seed(m.session, sid, m.epoch, m.lastSeq);
      void (m.t === 'api' ? call(m) : start(m)).finally(served);
      return true;
    };
    return go();
  }

  /** Settle the journals no runner holds (`only`: that session's), and mirror what they hold. */
  const settleJournals = (only?: string) => settleJournalsIn(journals, { only, scan: d.scan, backlog: bridge.backlog });

  return {
    /**
     * A gateway frame. Returns true when it was the API's alone (main does nothing more); `welcome` and `previews` are
     * seen here and then go on to main, and so does `secrets`.
     */
    onGateway(m: GatewayToHost): boolean | Promise<boolean> {
      switch (m.t) {
        case 'welcome':
          ensureJournalDir(d.dataDir);
          relay.welcome(m.wire?.key);
          relay.start();
          bridge.relinked(); // a new socket: everything the DO has not acked goes again
          return false;
        case 'previews':
          return relay.previews(m.preview.key), false;
        case 'secrets':
          return sets.changed(m.sessionId, m), false;
        case 'start':
        case 'api':
          return serve(m);
        case 'watch':
          return bridge.watch(m.sessionId, m.until), true;
        case 'block':
          return bridge.block(m.sessionId, m.blockId), true;
        case 'open-blocks': // from what the mirror holds, asking no runner
          return void d.send({ t: 'open-blocks-result', id: m.id, sessionId: m.sessionId, result: bridge.openBlocks(m.sessionId) }), true;
        case 'journal-ack':
          return bridge.ack(m), true;
        case 'epoch':
          return void adopt(m), true;
        case 'access':
          return relay.access(m.access), true;
        case 'revoked':
          return relay.revoked(m.keyId), true;
        default:
          return false;
      }
    },

    /** Before a runner is launched or claimed for `spec`: its RunnerApi, with the host's writer handed off; undefined off the API. `run`: the runner's own run root, when it has one (work 103). */
    async mint(spec: SessionSpec, runnerId: string, run?: RunRoot): Promise<RunnerApi | undefined> {
      const sessionId = spec.sessionId;
      if (!isSessionId(sessionId)) return undefined;
      specs.set(sessionId, spec);
      await adopting.get(sessionId);
      starting(sessionId);
      await handOff(sessionId);
      relay.moved(sessionId);
      ensureSessionJournalDir(d.dataDir, sessionId); // the runner opens the journal there and cannot make the directory itself
      moveFlatSessionLogged(d.dataDir, sessionId); // what a runner from before the move left flat (goes in step 12 of work 103)
      const api = runnerApi(sessionId, runnerId, run);
      apis.set(runnerId, api);
      return api;
    },

    /** The start `mint` was called for is over, with a runner or without: whoever waited for it goes on (to the runner's writer, or the host's). */
    startEnded: (spec: SessionSpec) => void (isSessionId(spec.sessionId) && settle(spec.sessionId)),

    /**
     * A runner now serves its session (launched, claimed, or found after a restart): it is the session's writer from here. `found`: a
     * runner this host did not start, the session it writes (the host's word where it has one, main.ts `writerOf`) and its run root.
     * False when it is no session's writer here: one started off the API, or one found that names no session.
     */
    up(runnerId: string, found?: { sessionId?: string; run?: RunRoot }): boolean {
      let api = apis.get(runnerId);
      if (!api && found && !tokenOf.known) return false; // started under a key this host does not have: it would refuse every call
      if (!api && isSessionId(found?.sessionId)) apis.set(runnerId, (api = runnerApi(found.sessionId, runnerId, found.run)));
      if (!api) return false;
      const sessionId = api.sessionId;
      live.get(sessionId)?.port.close();
      live.set(sessionId, { runnerId, api, port: remotePort(api.socket, api.token, { dial: d.dial }) });
      settle(sessionId);
      relay.moved(sessionId);
      void bridge.follow(sessionId);
      return true;
    },

    /** The runner's socket closed (not the host stopping): its session has no writer until one is opened. */
    down(runnerId: string) {
      const api = apis.get(runnerId);
      apis.delete(runnerId);
      retired.delete(runnerId);
      if (!api) return;
      const sessionId = api.sessionId;
      const r = live.get(sessionId);
      if (r?.runnerId !== runnerId) return;
      live.delete(sessionId), sets.gone(sessionId);
      const f = failed.get(sessionId);
      if (f) f.next = 0; // the writer that held the adoption let go: adopt the kept frame now (review r3 P1-1)
      const k = kept.get(sessionId);
      if (f && k) void adopt(k);
      r.port.close();
      relay.moved(sessionId);
      void bridge.follow(sessionId); // finds the host's writer if one opened meanwhile, else stops following
    },

    /** Boot: settle the journals no runner holds (session-writer.ts), and mirror what they hold. */
    boot: () => settleJournals(),

    /**
     * A runner this release cannot speak to is on its way out (release.ts `Fenced`; `gone` never rejects): until it has gone and what its
     * turn left open is settled, whoever asks for its session's writer waits, as during a start. Never rejects.
     */
    async fence(sessionId: string | undefined, gone: Promise<void>) {
      if (!isSessionId(sessionId)) return gone;
      starting(sessionId);
      await gone;
      await settleJournals(sessionId);
      settle(sessionId);
    },

    /** For the gateway hello: every journal on disk, its epoch and last seq (so the gateway sends `epoch` where it is ahead). */
    journals: (): JournalReport[] => reports(),

    /** A terminal is open in the session: it is not suspended for idleness. */
    terminalsOpen: (sessionId: string | undefined) => !!sessionId && (terminals.get(sessionId) ?? 0) > 0,
    /** Subagents run in the runner (its report says so): it is not idle, whatever `status` says. */
    workRunning,
    /** The session's newest secrets, while a runner serves it or is being started. */
    secrets: sets.newest,
    /** The session id of a runner's session, if it is an API writer. */
    sessionOf: (runnerId: string) => apis.get(runnerId)?.sessionId,
    get spooledBytes() {
      return bridge.spooledBytes;
    },
    /** For tests. */
    bridge,
    hooks,

    async stop() {
      meter?.stop();
      for (const t of asking.values()) clearInterval(t);
      bridge.stop();
      acks.close();
      for (const r of live.values()) r.port.close();
      await relay.close();
    },
  };
}

export type ApiHost = ReturnType<typeof apiHost>;

