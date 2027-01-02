// What a `podman` host is made of (work 103): the runners' user, the image of
// its release, the records, the containers, the starts, the virtual preview
// ports, the spares and where a session's terminal and files are, put together
// from the host's environment. host/main.ts makes one when SP_LAUNCH=podman and
// asks it for nothing else.
//
// It also turns the workspaces' two seams its way, once, when it is made: the
// scripts that work on a person's clones with no session run in a helper
// container (scripts.ts), and housekeeping prunes a thread's build
// directories without host git (artifacts.ts), then prunes the threads idle
// beyond retention (prune.ts).
//
// Invariant: a sandbox whose container was removed, by whichever path, has
// its named previews unpreviewed at the gateway before its virtual ports are
// freed; a name the gateway did not hear of stays owed (previews.ts). While
// Podman still has the container (a Remove that failed) it keeps both.
//
// Invariant: a `podman` host that cannot sandbox every session does not start.
// Without a runners' user it would run sessions as itself, without SP_IMAGE
// and SP_IMAGE_ABI it has nothing to run them in; each of these throws here,
// at boot, never at a first message.
//
// Invariant: a container's token socket asks for the thread of its record,
// whatever the runner behind it is taken for, and a container with no record
// (a spare, step 10) is refused: with no session named, the gateway would
// answer with a token of the organization.
//
// Invariant: the helpers' token socket gives GitHub tokens for the
// definition's repositories only, for no session (tokens.ts `serveHelper`),
// and the organization memory's credential when the definition has one. A
// published bot's helpers have their own (helper-runs.ts): for the bot's
// repositories on GitHub, in the name of a live session of the bot.

import type net from 'node:net';
import path from 'node:path';
import type { Person, SessionSpec } from '../../protocol.js';
import type { RunnerApi } from '../../protocol-api.js';
import { type RunRoot, sandboxRunFor, socketFor } from '../../ipc.js';
import { log } from '../../log.js';
import { runnerVars } from '../../runner-env.js';
import type { Telemetry } from '../../telemetry/emitter.js';
import { definitionOf, definitionText, forkDir, isMemory, isOnGitHub, loadDefinition, repoSlug, starts as startGate, useForkKeeper, useScripts, workspacesEnabled } from '../../workspaces/index.js';
import { launch } from '../launch.js';
import { legacyMigration } from '../legacy-migration/migrate.js'; // ONE-TIME systemd->podman migration (work 103): delete in step 11
import { dialSocket } from '../runner-sockets.js';
import { runnerUser } from '../runner-user.js';
import type { SessionNames } from '../session-index.js';
import { sandboxArtifacts } from './artifacts.js';
import { sandboxBots } from './bots.js';
import { HISTORY_OBJECT, sandboxSnapshots } from './snapshots.js';
import { containers } from './containers.js';
import { helperRuns, sharedHelperRun } from './helper-runs.js';
import { mounts } from './mounts.js';
import { asRunner } from './podman.js';
import { terminalHangUpArgs, volumeName } from './podman-args.js';
import { previewPorts } from './preview-ports.js';
import { type SandboxRecord, sandboxRecords, sessionIn, sessionOf } from './records.js';
import { type SandboxPlace, sandboxScripts } from './scripts.js';
import { type SpareDeps, sandboxSpares } from './spares.js';
import { sandboxPrune } from './prune.js';
import { sandboxStarts } from './start.js';
import { SWEEP_AGE_MS, sandboxSweep } from './sweep.js';
import { threadLocks } from './thread-lock.js';
import { findNix, sandboxToolchains } from './toolchains.js';
import { sandboxUses } from './use.js';
import { sandboxWorkspaces } from './workspace.js';

export interface SandboxHostDeps {
  /** The host's environment: the runners' user and the variables passed to runners (runner-env.ts). */
  env: NodeJS.ProcessEnv;
  /** SP_IMAGE and SP_IMAGE_ABI of the host's release (host-config.ts). */
  image?: string;
  abi?: string;
  /** The prefix of the containers' units (host-config.ts). */
  systemdRun: string;
  /** HOST_RUN and HOST_DATA. */
  run: string;
  data: string;
  /** The release the host runs from, and its version. */
  root: string;
  version: string;
  /** Where runners reach the model proxy's API (SP_MODEL_SOCKET or its default). */
  modelSocket: string;
  /** The host's model access (model-access.ts): a spare is bound at the model proxy before its container starts. */
  models: SpareDeps['models'];
  tm: Telemetry;
  /** Both are asked for at a start, not here: the host builds what answers them after this. */
  mint(spec: SessionSpec, runnerId: string, run: RunRoot): Promise<RunnerApi | undefined>;
  /** `tokens.serveRunner`, with the runner's offload socket when the host serves one (main.ts; `offload`: its path). */
  serveTokens(run: RunRoot, id: string, session: () => string | undefined): { close(): void; offload?: string };
  /** `tokens.serveHelper`. */
  serveHelper(socket: string, allowed: () => string[], memory: () => boolean): net.Server;
  /** `tokens.serveBotHelper`. */
  serveBotHelper(socket: string, allowed: () => string[], session: () => string | undefined): net.Server;
  /** `tokens.request` of kind 'thread-history' (work 183): presigned URLs of `<person>/<thread>/<object>` in the organization's bucket. */
  historyUrls?(object: string): Promise<{ putUrl?: string; getUrl?: string }>;
  /** True while the runner with this id is connected. */
  running(id: string): boolean;
  /** The sessions a runner is being started for (session-index.ts). */
  starting: { find(s: SessionNames): unknown };
  /** Take a runner found running at the host's start on as its record's (start-runner.ts `adopt`, verified). */
  adopt(record: SandboxRecord, run: RunRoot, sock: net.Socket): Promise<unknown>;
  /** A removed sandbox's preview name: tell the gateway (previews.ts `forget`). `from`: its thread, '' when it had no record. */
  unpreview(name: string, from: string): void;
  /** SP_SWEEP_AGE_MS: how old an object without a thread must be for the sweep (10 minutes). */
  sweepAgeMs?: number;
}

/** A sandboxed thread's workspace on the host, from its record: the runner itself knows it as `/workspace`. */
export const sandboxWorkspace = (r: SandboxRecord) => forkDir({ dir: r.person } as Person, r.key);

/** On a `podman` host every thread runs in its own container, and nothing runs outside one. */
export function sandboxHost(d: SandboxHostDeps) {
  const { env } = d;
  const user = runnerUser(env);
  if (!user) throw new Error('SP_LAUNCH=podman needs a runner user (SP_RUNNER_USER): this host would run sessions as itself. deploy/vm/sp-host.sh sets one up.');
  const { image, abi } = d;
  if (!image || !abi) throw new Error("SP_LAUNCH=podman needs SP_IMAGE and SP_IMAGE_ABI; the release's .sp-version.env sets both");
  const runRoot = (id: string) => sandboxRunFor(d.run, id);
  // Work 183: the threads' toolchains, built by the host's Nix; none on a host without it.
  const toolchains = sandboxToolchains({ dir: path.join(d.data, 'state', 'toolchains'), nix: findNix(), runRoot,
    urls: d.historyUrls && ((object) => d.historyUrls!(object)) });
  // A folder's last thread is gone: so is a published bot's token socket (helper-runs.ts).
  const records = sandboxRecords(path.join(d.data, 'state', 'sandboxes'), (person) => helpers.forget(person));
  const locks = threadLocks();
  const ports = previewPorts(path.join(d.data, 'state', 'previews.json'));
  const as = asRunner(user.sudo);
  // A container's token (and offload) socket asks for its record's thread; one with no record (a spare) is refused.
  const serveTokens: SandboxHostDeps['serveTokens'] = (run, id, session) => d.serveTokens(run, id, () => {
    const r = records.get(id);
    const own = session() || (r && sessionOf(r));
    if (!own) throw new Error('this runner serves no thread'); // a spare: nothing to ask a token for
    return own;
  });
  const all = containers({
    as, runRoot, dataDir: d.data, root: d.root, image, abi, modelSocket: d.modelSocket, nixStore: toolchains.available(),
    start: (id, ms) => launch({ id, socket: socketFor(runRoot(id), id), version: d.version }, 'podman', env, d.root, d.systemdRun, ms),
    vars: () => runnerVars(env), definition: (id) => definitionText(records.get(id)?.person),
    serveTokens,
    removed: (id) => {
      for (const e of ports.all()) if (e.id === id && e.name) d.unpreview(e.name, records.get(id)?.key ?? '');
      ports.releaseAll(id);
    },
  });
  const helpers = helperRuns({
    run: d.run,
    serve: (socket) => d.serveHelper(
      socket,
      () => (workspacesEnabled() ? loadDefinition().repos.map((r) => repoSlug(r.remote)) : []),
      () => workspacesEnabled() && loadDefinition().repos.some(isMemory),
    ),
    serveBot: (socket, dir) => d.serveBotHelper(socket, () => definitionOf({ dir }).repos.filter(isOnGitHub).map((r) => repoSlug(r.remote)), () => sessionIn(records.all(), dir, d.running, (sessionId) => !!d.starting.find({ sessionId }))),
  });
  const mnt = mounts({ as, root: d.root, dataDir: d.data });
  const uses = sandboxUses({ as, records, workspace: mnt.workspace, unitActive: all.unitActive });
  const scripts = sandboxScripts({ as, sudo: user.sudo, tm: d.tm, root: d.root, dataDir: d.data, helperRun: helpers.of, image, execIn: all.execIn, enter: uses.enter, running: all.unitActive });
  const workspace = sandboxWorkspaces({ as, records, mounts: mnt, scripts: scripts.sessionScripts, pid: all.pid, restore: (id, r, names) => snapshots.restore(id, r, names) });
  const artifacts = sandboxArtifacts({ as, records, locks, mounts: mnt, helper: scripts.helperScripts, running: d.running, claim: uses.claim, quiet: startGate.quiet,
    prunedFile: path.join(d.data, 'state', 'artifacts-pruned.json') });
  const snapshots = sandboxSnapshots({ records, mounts: mnt, helper: scripts.helperScripts, scripts: scripts.sessionScripts, dir: path.join(d.data, 'state', 'snapshots'),
    home: volumeName, history: d.historyUrls && ((person, thread, object = HISTORY_OBJECT) => d.historyUrls!(`${person}/${thread}/${object}`)),
    toolchain: (person, key) => toolchains.last(person, key),
    remote: (name) => loadDefinition().repos.find((x) => x.name === name)?.remote ?? '' });
  // Threads last snapshotted before turns.json held their repositories: theirs there now, in the background.
  void snapshots.backfill();
  // A clones directory is `<people>/<person>/ws`: the helper is that person's.
  useScripts((clonesDir) => scripts.helperScripts(path.basename(path.dirname(clonesDir))));
  const dial = (socket: string) => dialSocket(socket, { uid: user.uid });
  const sweep = sandboxSweep({ as, tm: d.tm, records, locks, containers: all, runDir: path.join(d.run, 'sandbox'), runRoot, dataDir: d.data,
    serveTokens, dial, adopt: d.adopt, ageMs: d.sweepAgeMs,
    // A spare is this host's from before its Create, though its runner connects only seconds later: never swept meanwhile.
    running: (id) => d.running(id) || spares.has(id) });
  /** Step 10: spares are containers too (spares.ts); pool.ts decides how many. */
  const spares = sandboxSpares({ tm: d.tm, records, locks, containers: all, models: d.models, runRoot, version: d.version, mint: d.mint, workspace, dial, deleteRun: sweep.deleteRun, saved: (p, k) => !!snapshots.last(p, k) });
  const prune = sandboxPrune({ as, records, locks, mounts: mnt, helper: scripts.helperScripts, running: d.running, claim: uses.claim, lastUsed: artifacts.lastUsed,
    remove: all.remove, deleteRun: sweep.deleteRun, captured: async (r, since) => (await snapshots.verify(r, since)) ?? toolchains.verify(r), quiet: startGate.quiet });
  useForkKeeper(async (person) => (await artifacts.pruneIdle(person.dir), prune.pruneIdle(person.dir)));
  /** The definition in effect changed: every running container reads the new one. `ids`: the runners connected. */
  const definitionChanged = (ids: string[]) => {
    for (const id of ids)
      try {
        all.rewriteDefinition(id);
      } catch (e) {
        log.warn(`sandbox ${id}: definition not rewritten: ${(e as Error)?.message ?? e}`);
      }
  };
  return {
    stop: all.stop,
    /** Published bots' folders (bots.ts). */
    bots: sandboxBots({ as, records, mounts: mnt, definitionChanged, running: d.running }),
    spares,
    starts: sandboxStarts({ tm: d.tm, during: startGate.during, records, locks, containers: all, runRoot, image, abi, version: d.version, mint: d.mint, pullHistory: (r) => snapshots.pullHistory(r),
      toolchain: (id, r) => void toolchains.ensure(id, r), workspace, workspaces: workspacesEnabled, dial,
      legacy: legacyMigration({ as, records, mounts: mnt, root: d.root, image, helperRun: sharedHelperRun(d.run), runRoot, agentHome: user.env.HOME, there: workspace.there }) }), // ONE-TIME systemd->podman migration (work 103): delete in step 11
    /** Host restart: the running containers taken back, by id (sweep.ts). */
    reconcile: sweep.reconcile,
    /** One sweep of what belongs to no thread; never rejects. */
    sweep: sweep.sweep,
    /** Containers by state and the disk, as of the last sweep (`host.sample`). */
    health: sweep.health,
    /** Sweep now and from then on, one pass at a time: every half of the age an object must have, at most every 5 minutes. */
    sweeping() {
      let busy = false;
      const pass = () => !busy && ((busy = true), void sweep.sweep().finally(() => (busy = false)));
      pass();
      return setInterval(pass, Math.min(5 * 60_000, Math.max(1000, (d.sweepAgeMs ?? SWEEP_AGE_MS) / 2))).unref();
    },
    /**
     * Work 224: the machine is about to sleep, and a thread may resume on another. Every thread here is put in the
     * thread mirror as it is now (snapshots.verify, the toolchain's too); `not` says why each one that is not is not.
     * The gateway sleeps the machine only when `not` is empty.
     */
    async capture(): Promise<{ not: string[] }> {
      const not: string[] = [];
      for (const r of records.all()) {
        // A runner still up between turns is captured as its last turn left it; the gateway asks only when none is busy.
        const why = await (async () => {
          const used = await artifacts.lastUsed(r);
          return (await snapshots.verify(r, used)) ?? toolchains.verify(r);
        })().catch((e) => `not verified: ${(e as Error)?.message ?? e}`);
        if (why) not.push(`${r.key} (${r.person}): ${why}`);
      }
      return { not };
    },
    /** Where a session's terminal and files are (api-host `sandbox`): from its record, never from what a runner said. */
    async place(spec: SessionSpec): Promise<SandboxPlace | undefined> {
      const r = records.find(spec);
      return r && { id: r.id, person: r.person, workspace: mnt.workspace(r), running: await all.unitActive(r.id) };
    },
    /** Where the `/files` scripts of a place run (api-wire.ts). */
    files: scripts.filesPlace,
    /** How a terminal enters a session's sandbox, and hangs up a helper its unit left there (terminal.ts `inside`). */
    terminal: {
      enter: (id: string) => uses.enter(id).then((u) => ({ running: u.place.running, leave: u.leave })),
      hangUp: (id: string, unit: string) => void as.podman(terminalHangUpArgs(id, unit), { timeoutMs: 20_000 }).catch(() => {}),
    },
    /** The virtual ports, and how a container's preview socket is reached (previews.ts). */
    previews: { ports, run: runRoot, uid: user.uid },
    /** `deps_add` of a sandboxed session (work 183). */
    toolchains,
    /** `checkout_repo` of a sandboxed session, by its runner id. */
    checkout: workspace.checkout,
    /** Work 183: a sandboxed thread's turn ended (its runner reported busy, then not); its worktrees go to the thread mirror. */
    turnEnded: (id: string) => void snapshots.turnEnded(id),
    /** A delivery to a sandboxed session: its record is used now. */
    touch: workspace.touch,
    definitionChanged,
    /** Open the helpers' token socket; `close`, when the host stops, ends the bots' too. */
    serveHelpers: helpers.serve,
  };
}
