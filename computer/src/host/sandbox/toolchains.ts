// A sandboxed thread's toolchain from Nix (work 183, after Beam's deps.ex): the
// system tools it asked for with `deps_add`, by nixpkgs name, built by the
// host's Nix into its /nix/store, which every container sees read-only. The
// runner puts `<run>/toolchain/bin` first on PATH; the host points
// `<run>/toolchain` at the thread's env. What the thread declared is the
// host's own file, `state/toolchains/<person>/<thread>.json` (packages and the
// lock pinning nixpkgs), copied to the thread's object in the organization's
// Tigris bucket after every change: a thread whose sandbox was pruned, or
// that moves to another computer, gets the same toolchain back at its start,
// from the binary cache.
//
// Invariants:
// - Nothing a session wrote is read or evaluated: the host writes the flake it
//   builds from its own state, a nixpkgs package list checked name by name
//   (PACKAGE). Evaluation is restricted to nixpkgs on GitHub, with no flake
//   configuration and no import-from-derivation (FLAGS), and runs with none
//   of the host's environment.
// - A failed build changes nothing: the state and the link stay as they were.
// - One build at a time per thread.
// - The state's `saved` is true only when the bucket holds what the state says.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../../log.js';
import { storageNames } from '../../workspaces/clones.js';
import type { SandboxRecord } from './records.js';

/** A nixpkgs attribute path: `ripgrep`, `python312Packages.numpy`. */
export const PACKAGE = /^[A-Za-z_][A-Za-z0-9_+-]*(\.[A-Za-z_][A-Za-z0-9_+-]*)*$/;
const NIXPKGS_REF = 'nixos-26.11';
const FEATURES = ['--extra-experimental-features', 'nix-command flakes'];
export const FLAGS = [
  ...FEATURES,
  '--option', 'accept-flake-config', 'false',
  '--option', 'allow-import-from-derivation', 'false',
  '--option', 'restrict-eval', 'true',
  '--option', 'allowed-uris', 'github:NixOS/nixpkgs/ https://github.com/NixOS/nixpkgs/',
];
const BUILD_TIMEOUT_MS = 20 * 60_000;
/** The object's name under `<person>/<thread>/` in the bucket. */
export const TOOLCHAIN_OBJECT = 'toolchain.json';
const ENV = /^\/nix\/store\/[0-9a-z]{32}-oc-toolchain$/;

export interface ToolchainState {
  key: string;
  person: string;
  packages: string[];
  /** flake.lock as nix wrote it at the first build: nixpkgs pinned. */
  lock?: string;
  /** The env's store path on this computer, when built here. */
  env?: string;
  /** True when the bucket holds these packages and this lock. */
  saved?: boolean;
}

export interface ToolchainDeps {
  /** `$SP_DATA/state/toolchains`. */
  dir: string;
  /** The `nix` command, or undefined when the host has none. */
  nix?: string;
  /** The thread's run root (`<run>/toolchain` is the link the runner has on PATH). */
  runRoot(id: string): string;
  /** Presigned URLs of `<person>/<thread>/<object>` in the organization's bucket; absent: the toolchain stays on this computer. */
  urls?(object: string): Promise<{ putUrl?: string; getUrl?: string }>;
  /** Run nix; tests replace it. Resolves with stdout, rejects with the end of its output. */
  run?(argv: string[], cwd: string): Promise<string>;
  fetch?: typeof fetch;
}

/** `pkgs."a"."b"`: always an attribute of nixpkgs, never a builtin; PACKAGE leaves nothing to escape. */
const attr = (p: string) => `pkgs.${p.split('.').map((a) => `"${a}"`).join('.')}`;

/** The flake the host builds for a package list: nixpkgs and those names, nothing else. */
export function template(packages: string[]): string {
  return `{
  # A thread's toolchain (deps_add), written by the host from its own state.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/${NIXPKGS_REF}";
  outputs = { nixpkgs, ... }:
    let pkgs = import nixpkgs { system = "x86_64-linux"; config.allowUnfree = true; }; in {
      packages.x86_64-linux.default = pkgs.buildEnv {
        name = "oc-toolchain";
        paths = [ ${packages.map(attr).join(' ')} ];
        ignoreCollisions = true;
      };
    };
}
`;
}

/** A lock that pins nixpkgs alone, to a revision of GitHub's NixOS/nixpkgs, as the host writes it; undefined for anything else. */
export function cleanLock(body: string): string | undefined {
  try {
    const l = JSON.parse(body);
    const n = l?.nodes?.nixpkgs?.locked;
    if (l?.root !== 'root' || Object.keys(l.nodes ?? {}).sort().join() !== 'nixpkgs,root') return undefined;
    if (l.nodes.root?.inputs?.nixpkgs !== 'nixpkgs' || Object.keys(l.nodes.root.inputs).length !== 1) return undefined;
    if (n?.type !== 'github' || n.owner !== 'NixOS' || n.repo !== 'nixpkgs') return undefined;
    if (!/^[0-9a-f]{40}$/.test(n.rev ?? '') || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(n.narHash ?? '')) return undefined;
    const locked = { type: 'github', owner: 'NixOS', repo: 'nixpkgs', rev: n.rev, narHash: n.narHash, ...(Number.isInteger(n.lastModified) && { lastModified: n.lastModified }) };
    const original = { type: 'github', owner: 'NixOS', repo: 'nixpkgs', ref: NIXPKGS_REF };
    return JSON.stringify({ nodes: { nixpkgs: { locked, original }, root: { inputs: { nixpkgs: 'nixpkgs' } } }, root: 'root', version: 7 }, null, 2);
  } catch {
    return undefined;
  }
}

/** The nix command of a host, from its default profile (a daemon install) or PATH. */
export function findNix(): string | undefined {
  for (const p of ['/nix/var/nix/profiles/default/bin/nix', `${process.env.HOME}/.nix-profile/bin/nix`]) if (existsSync(p)) return p;
  return undefined;
}

export type SandboxToolchains = ReturnType<typeof sandboxToolchains>;

/** Whose toolchain it is: a record, or as much of one as names it. */
type Thread = Pick<SandboxRecord, 'person' | 'key'>;

export function sandboxToolchains(d: ToolchainDeps) {
  const available = () => !!d.nix && existsSync('/nix/store');
  const busy = new Map<string, Promise<unknown>>();
  const doFetch = d.fetch ?? fetch;

  const file = (r: Thread) => {
    if (!/^[A-Za-z0-9._-]+$/.test(r.person) || r.person.startsWith('.')) throw new Error(`bad person: ${r.person}`);
    return path.join(d.dir, r.person, `${storageNames(r).dir}.json`);
  };
  const root = (r: Thread) => path.join(d.dir, 'roots', r.person, storageNames(r).dir);

  function read(r: Thread): ToolchainState | undefined {
    try {
      return JSON.parse(readFileSync(file(r), 'utf8')) as ToolchainState;
    } catch {
      return undefined;
    }
  }
  function write(r: Thread, s: ToolchainState) {
    const f = file(r);
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(`${f}.tmp`, JSON.stringify(s) + '\n', { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }

  const run =
    d.run ??
    ((argv: string[], cwd: string) =>
      new Promise<string>((resolve, reject) => {
        // None of the host's environment: its secrets stay out of a build.
        const env = { HOME: process.env.HOME ?? '/tmp', PATH: `${path.dirname(d.nix!)}:/usr/bin:/bin`, ...(process.env.NIX_REMOTE && { NIX_REMOTE: process.env.NIX_REMOTE }),
          ...(process.env.NIX_SSL_CERT_FILE && { NIX_SSL_CERT_FILE: process.env.NIX_SSL_CERT_FILE }) };
        execFile(d.nix!, argv, { cwd, env, timeout: BUILD_TIMEOUT_MS, maxBuffer: 16 << 20 }, (e, out, err) => {
          if (!e) return resolve(out);
          // nix's own reason, without the trace that leads to it.
          const lines = `${err}`.trim().split('\n');
          const at = lines.findLastIndex((l) => l.trimStart().startsWith('error:'));
          const tail = (at >= 0 ? lines.slice(at, at + 3) : lines.slice(-5)).map((l) => l.trim()).join('\n');
          reject(new Error(e.killed ? `nix build took more than ${BUILD_TIMEOUT_MS / 60_000} minutes` : tail || String(e.message)));
        });
      }));

  /** Build `packages` with `lock` (none: pin nixpkgs now); the env and the lock it was built with. */
  async function build(r: Thread, packages: string[], lock: string | undefined): Promise<{ env: string; lock: string }> {
    const dir = path.join(d.dir, 'build', `${storageNames(r).dir}-${randomBytes(6).toString('hex')}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path.join(dir, 'flake.nix'), template(packages));
      if (lock) writeFileSync(path.join(dir, 'flake.lock'), lock);
      const out = root(r);
      mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
      const next = `${out}.next`;
      await run([...FLAGS, 'build', '--out-link', next, `path:${dir}`, ...(lock ? ['--no-update-lock-file', '--no-write-lock-file'] : [])], dir);
      const env = readlinkSync(next);
      if (!ENV.test(env)) throw new Error(`nix built ${env}, not a toolchain`);
      const kept = lock ?? cleanLock(readFileSync(path.join(dir, 'flake.lock'), 'utf8'));
      if (!kept) throw new Error('nix wrote no lock of nixpkgs alone');
      renameSync(next, out); // the GC root, moved over the last one
      return { env, lock: kept };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** `<run>/toolchain` → the env, for the runner's PATH. */
  function link(id: string, env: string) {
    const l = path.join(d.runRoot(id), 'toolchain');
    const tmp = `${l}.${randomBytes(4).toString('hex')}`;
    symlinkSync(env, tmp);
    renameSync(tmp, l);
  }

  /** The state to the bucket; returns it with `saved`. Never rejects. */
  async function save(r: Thread, s: ToolchainState): Promise<ToolchainState> {
    if (!d.urls) return s;
    try {
      const { putUrl } = await d.urls(`${r.person}/${storageNames(r).dir}/${TOOLCHAIN_OBJECT}`);
      if (!putUrl) throw new Error('the gateway gave no upload URL');
      const body = JSON.stringify({ packages: s.packages, lock: s.lock });
      const res = await doFetch(putUrl, { method: 'PUT', body, headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
      const saved = { ...s, saved: true };
      write(r, saved);
      return saved;
    } catch (e) {
      log.warn(`toolchain of thread ${r.key} (${r.person}) not saved: ${(e as Error)?.message ?? e}`);
      write(r, { ...s, saved: false });
      return { ...s, saved: false };
    }
  }

  /** The thread's declaration from the bucket, when this computer has none. Undefined: none anywhere, or not reachable. */
  async function pull(r: Thread): Promise<ToolchainState | undefined> {
    if (!d.urls) return undefined;
    try {
      const { getUrl } = await d.urls(`${r.person}/${storageNames(r).dir}/${TOOLCHAIN_OBJECT}`);
      if (!getUrl) return undefined;
      const res = await doFetch(getUrl, { signal: AbortSignal.timeout(60_000) });
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`download: HTTP ${res.status}`);
      const j = (await res.json()) as { packages?: unknown; lock?: unknown };
      const packages = Array.isArray(j.packages) ? j.packages.filter((p): p is string => typeof p === 'string' && PACKAGE.test(p)) : [];
      const lock = typeof j.lock === 'string' ? cleanLock(j.lock) : undefined;
      if (!packages.length) return undefined;
      const s: ToolchainState = { key: r.key, person: r.person, packages, ...(lock && { lock }), saved: true };
      write(r, s);
      return s;
    } catch (e) {
      log.warn(`toolchain of thread ${r.key} (${r.person}) not read from the bucket: ${(e as Error)?.message ?? e}`);
      return undefined;
    }
  }

  function serial<T>(r: SandboxRecord, f: () => Promise<T>): Promise<T> {
    const k = `${r.person}/${r.key}`;
    const p = (busy.get(k) ?? Promise.resolve()).then(f, f);
    busy.set(k, p.catch(() => {}));
    return p;
  }

  /**
   * deps_add: `packages` added to the thread's toolchain, built and linked. Resolves with what the agent is told;
   * rejects with why nothing changed.
   */
  function add(id: string, r: SandboxRecord, packages: string[]): Promise<{ env: string; packages: string[]; saved: boolean }> {
    return serial(r, async () => {
      if (!available()) throw new Error('this computer has no Nix: install the tool for this thread only (it will not survive a prune)');
      const bad = packages.filter((p) => !PACKAGE.test(p));
      if (bad.length || !packages.length) throw new Error(bad.length ? `not a nixpkgs attribute: ${bad.join(', ')}` : 'name at least one package');
      const was = read(r);
      const all = [...new Set([...(was?.packages ?? []), ...packages])];
      const { env, lock } = await build(r, all, was?.lock);
      link(id, env);
      write(r, { key: r.key, person: r.person, packages: all, lock, env, saved: false });
      const s = await save(r, { key: r.key, person: r.person, packages: all, lock, env, saved: false });
      log.info(`toolchain of thread ${r.key} (${r.person}): ${all.join(' ')} → ${env}`);
      return { env, packages: all, saved: !!s.saved || !d.urls };
    });
  }

  /**
   * At a start: the thread's toolchain linked, built first when this computer lacks it (from the bucket's
   * declaration when it has none). Resolves when linked or not to be; never rejects. Callers need not wait.
   */
  function ensure(id: string, r: SandboxRecord): Promise<string | undefined> {
    return serial(r, async () => {
      if (!available()) return undefined;
      try {
        const s = read(r) ?? (await pull(r));
        if (!s?.packages.length) return undefined;
        if (s.env && existsSync(s.env)) {
          link(id, s.env);
          return 'linked';
        }
        const { env, lock } = await build(r, s.packages, s.lock);
        link(id, env);
        write(r, { ...s, env, lock });
        if (!s.saved) await save(r, { ...s, env, lock });
        return 'built';
      } catch (e) {
        log.warn(`toolchain of thread ${r.key} (${r.person}) not built: ${(e as Error)?.message ?? e}`);
        return `failed: ${(e as Error)?.message ?? e}`;
      }
    });
  }

  /** Why the thread's toolchain is not known to be in the bucket; undefined when it is, or the thread has none. */
  function verify(r: SandboxRecord): string | undefined {
    const s = read(r);
    if (!s?.packages.length || !d.urls) return undefined;
    return s.saved ? undefined : 'its toolchain is not saved';
  }

  return { available, add, ensure, verify, last: (person: string, key: string) => read({ person, key }) };
}
