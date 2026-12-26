// Every Podman argv the host runs for a thread's sandbox (work 103, "Podman
// commands"), as pure functions: the arguments after `podman`. One container
// `sp-runner-<id>`, one volume `sp-home-<id>`, one run directory per runner id.
//
// Invariants:
// - Nothing here runs anything or reads the environment; containers.ts runs
//   these through podman.ts, as the runners' user.
// - Create is the same for a spare, a new thread and a recreation: what a
//   start may change goes through boot.env (boot-env.ts), never through argv.
// - The paths are the same inside and outside the container; the workspace,
//   the clones and their worktree registries are the exceptions, and Create
//   mounts none of them: the mount helper does, after every start (mounts.ts).
// - A helper container sees one person's clones, the helpers' run directory
//   and the releases, and whatever its caller binds besides; never another
//   person's files.
// - Of the host's Nix store a container gets read access, nothing else of Nix:
//   it can run what the host built and cannot build or change anything.
// - Of the model proxy a container gets its API socket alone, the file and
//   not its directory: the control socket beside it stays outside. Create
//   fails while that socket is absent, and without the proxy no session starts.

import path from 'node:path';
import { type RunRoot, previewSocketFor, tokenSocketFor } from '../../ipc.js';

/** The user every session runs as, inside and outside (the image's `agent`). */
export const SESSION_USER = '1500:1500';
/** Where releases live, mounted read-only at the same path. */
export const RELEASES_DIR = '/opt/slack-presence';
/** The host's Nix store (work 183), mounted read-only at the same path when the host has one. */
export const NIX_STORE = '/nix/store';

export const containerName = (id: string) => `sp-runner-${id}`;
export const volumeName = (id: string) => `sp-home-${id}`;
/** The transient unit a container runs in; the model proxy tells sessions apart by it. */
export const unitName = (id: string) => `sp-runner-${id}.service`;

export interface CreateSpec {
  id: string;
  /** The runner's run root, `$SP_RUN/sandbox/<id>`. */
  run: RunRoot;
  /** The host's SP_DATA. */
  dataDir: string;
  /** SP_IMAGE and SP_IMAGE_ABI. */
  image: string;
  abi: string;
  /** The model proxy's API socket (the host's SP_MODEL_SOCKET): the one thing of the proxy's a session sees. */
  modelSocket: string;
  /** Work 183: the host has Nix; its store is every container's, read-only, for the threads' toolchains (toolchains.ts). */
  nixStore?: boolean;
}

export function createArgs(c: CreateSpec): string[] {
  return [
    'create', '--name', containerName(c.id), '--hostname', 'session',
    '--label', `sp.runner=${c.id}`, '--label', `sp.abi=${c.abi}`,
    '--cgroups=split', '--userns=keep-id:uid=1500,gid=1500', '--user', SESSION_USER,
    '--network=pasta', '--pids-limit=4096',
    '--sysctl', 'net.ipv4.ip_unprivileged_port_start=0',
    // An upper bound outside the user namespace's mapping fails every start (podman#28180).
    '--sysctl', 'net.ipv4.ping_group_range=0 65536',
    // These three are for containers inside the session (rootless Podman in Podman).
    '--security-opt', 'unmask=/proc/*',
    '--device', '/dev/fuse', '--device', '/dev/net/tun',
    '--log-driver=k8s-file', '--log-opt', 'max-size=10m',
    '--stop-timeout=10',
    '--env', `SP_RUN=${c.run}`, '--env', `SP_DATA=${c.dataDir}`,
    '--env', `SP_DEFINITION=${path.join(c.run, 'definition.json')}`,
    '--env', `SP_TOKEN_SOCKET=${tokenSocketFor(c.run, c.id)}`,
    '--env', `SP_PREVIEW_SOCKET=${previewSocketFor(c.run, c.id)}`,
    '-v', `${volumeName(c.id)}:/home/agent`,
    '-v', `${c.run}:${c.run}`,
    '-v', `${c.modelSocket}:${c.modelSocket}`,
    '-v', `${RELEASES_DIR}:${RELEASES_DIR}:ro`,
    ...(c.nixStore ? ['-v', `${NIX_STORE}:${NIX_STORE}:ro`] : []),
    c.image,
  ];
}

/** The label of a home volume: the run root of its id on the host that made it, which is what says whose it is once that directory is gone (`/run` is emptied by a reboot). */
export const HOME_LABEL = 'sp.run';

/**
 * A thread's home, before its container (Create): Podman 4.9.3 gives a volume that `create --volume` names no label (measured).
 * `--ignore`: one that exists stays as it is, labels and all, so this is made at every Create and may be made twice.
 */
export const homeArgs = (id: string, run: RunRoot) => ['volume', 'create', '--ignore', '--label', `${HOME_LABEL}=${run}`, volumeName(id)];

/** What the container's unit runs (launch.ts): attached, so the unit lives as long as the container. */
export const startArgs = (id: string) => ['start', '--attach', containerName(id)];

/** The container's first process as the host sees it; 0 while it has none. */
export const pidArgs = (id: string) => ['inspect', '--format', '{{.State.Pid}}', containerName(id)];

/** A command in the running container. No `--env`: the container's own environment is complete. */
export const execArgs = (id: string, argv: string[], o: { dir: string; interactive?: boolean }) =>
  ['exec', ...(o.interactive ? ['--interactive'] : []), '--user', SESSION_USER, '--workdir', o.dir, containerName(id), ...argv];

/**
 * A terminal's helper in the running container (terminal.ts): `helper` is `python3 <ROOT>/src/host/terminal-pty.py`
 * and the terminal's unit name, which the helper ignores and `terminalHangUpArgs` matches.
 */
export const terminalArgs = (id: string, dir: string, term: string, helper: string[]) =>
  ['exec', '--interactive', '--user', SESSION_USER, '--workdir', dir, '--env', `TERM=${term}`, containerName(id), ...helper];

/** SIGHUP to the helper of one terminal (`unit`: `sp-term-<hex>`), whose `podman exec` is gone. */
export const terminalHangUpArgs = (id: string, unit: string) =>
  ['exec', '--user', SESSION_USER, containerName(id), 'pkill', '-HUP', '-f', `terminal-pty\\.py ${unit}$`];

/** What a `/files` script in the running container is started through, so that `filesEndArgs` finds it: `env` becomes the script's shell, and the tag stays in the command line of the `timeout` before it. */
export const filesTagged = (tag: string) => ['/usr/bin/env', `OPC_FILES=${tag}`];

/** SIGTERM to the `timeout` of one `/files` script, whose `podman exec` is gone: it ends its whole process group (and kills it, `--kill-after`). */
export const filesEndArgs = (id: string, tag: string) =>
  ['exec', '--user', SESSION_USER, containerName(id), 'pkill', '-TERM', '-f', `^/usr/bin/timeout .* OPC_FILES=${tag} `];

/** A helper container by its name, whose `podman run` is gone: SIGTERM, which a script with a handler acts on, then SIGKILL. */
export const helperStopArgs = (name: string) => ['stop', '--ignore', '--time', '2', name];

/** `seconds`: how long the runner gets after SIGTERM before SIGKILL. */
export const stopArgs = (id: string, seconds: number) => ['stop', '--time', String(seconds), containerName(id)];

/** The container with its anonymous volumes, then its home: two commands, in this order. */
export const removeArgs = (id: string) => [
  ['rm', '--force', '--volumes', containerName(id)],
  ['volume', 'rm', '--force', volumeName(id)],
];

/** The container alone; its home volume stays for the one created next (Recreate). */
export const recreateRemoveArgs = (id: string) => ['rm', '--force', containerName(id)];

/** A home alone, for one no container uses (the sweep): without `--force`, which removes the containers that use a volume with it. */
export const volumeRmArgs = (id: string) => ['volume', 'rm', volumeName(id)];

export const inventoryArgs = () => ({
  containers: ['ps', '--all', '--filter', 'label=sp.runner', '--format', 'json'],
  volumes: ['volume', 'ls', '--filter', 'name=sp-home-', '--format', 'json'],
});

/** Files a session made belong to subordinate uids when it made them as root: removed inside the user namespace. */
export const unshareRmArgs = (paths: string[]) => ['unshare', 'rm', '-rf', '--', ...paths];

/** Empties what a session may write in its run directory (`up`, step 1). */
export const emptyRunArgs = (run: RunRoot) => ['unshare', 'find', path.join(run, 'runners'), path.join(run, 'secrets'), '-mindepth', '1', '-delete'];

/** The end of what the container wrote to its output, for a start that never became ready. */
export const logsArgs = (id: string, lines = 50) => ['logs', '--tail', String(lines), containerName(id)];

/** A directory of the host at a path in a container. */
export interface Bind {
  src: string;
  dst: string;
  ro?: boolean;
}

/** The mount helper, inside Podman's user namespace; SP_DATA reaches it through the sudo prefix (podman.ts `env`). */
export const mountArgs = (root: string, pid: number, id: string, person: string, binds: Bind[]) =>
  ['unshare', 'python3', '-I', path.join(root, 'bin', 'sandbox-mount.py'), String(pid), id, person, ...binds.map((b) => `${b.src}:${b.dst}`)];

/** What a helper container's `podman run` is wrapped in: Podman needs a delegated cgroup of the runners' user (the host's own is not one), and it lands in the runners' slice. */
export const HELPER_SCOPE = ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--slice=slack-presence-runners.slice', '-p', 'Delegate=yes', '--'];

export interface HelperSpec {
  /** The person whose clones it sees, as `/clones`. */
  person: string;
  /** `<SP_DATA>/people`. */
  people: string;
  /** The helpers' run directory, `$SP_RUN/helper`: its token socket. */
  run: string;
  image: string;
  /** With a network (a script that fetches), or none. */
  network: boolean;
  /** Seconds after which Podman kills it. */
  timeoutS: number;
  /** Whether the script reads its stdin. */
  stdin?: boolean;
  /** What a script on a stopped thread's files needs besides: its workspace, its worktree registries. */
  binds?: Bind[];
  /** A name of its own, for a caller that may have to stop it (`helperStopArgs`). */
  name?: string;
  /** What `/bin/sh` is given: a script by its path in the release and its arguments, or `-c`, a script's text and its arguments. */
  sh: string[];
}

/** One run of a script on one person's clones, with no session. */
export function helperArgs(h: HelperSpec): string[] {
  return [
    'run', '--rm', ...(h.name ? ['--name', h.name] : []), ...(h.stdin ? ['--interactive'] : []), '--label', `sp.helper=${h.person}`, '--cgroups=split',
    '--userns=keep-id:uid=1500,gid=1500', '--user', SESSION_USER, `--network=${h.network ? 'pasta' : 'none'}`, '--pids-limit=1024',
    // The script is the container's first process, which ignores a signal it has no handler for: Podman ends it.
    '--timeout', String(h.timeoutS),
    // What it prints goes to whoever started it and nowhere else: a workspace's archive is not kept in a log.
    '--log-driver=none',
    '--env', `SP_RUN=${h.run}`, '--env', `SP_TOKEN_SOCKET=${path.join(h.run, 'token.sock')}`, '--env', 'HOME=/tmp',
    '-v', `${path.join(h.people, h.person, 'ws')}:/clones`,
    '-v', `${h.run}:${h.run}`,
    '-v', `${RELEASES_DIR}:${RELEASES_DIR}:ro`,
    ...(h.binds ?? []).flatMap((b) => ['-v', `${b.src}:${b.dst}${b.ro ? ':ro' : ''}`]),
    '--entrypoint', '/bin/sh', h.image, ...h.sh,
  ];
}
