// deps_add (work 183, after Beam's deps.ex): a sandboxed thread asks for the
// system tools it needs by nixpkgs name instead of installing them with apt,
// pip or npm -g. The request goes runner → host, which builds the thread's
// toolchain with its own Nix (host/sandbox/toolchains.ts) and links it at
// `<run>/toolchain`, first on this runner's PATH; the declaration goes to the
// organization's bucket, so the tools come back wherever the thread moves.
// Offered only in a container that sees the host's Nix store.

import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { DepsResult, HostToRunner, RunnerToHost } from '../protocol.js';
import { tool } from './tool.js';
import { Waiters } from './waiters.js';

/** True in a sandbox container whose host shares its Nix store. */
export const depsAvailable = () => existsSync('/run/.containerenv') && existsSync('/nix/store');

/** The runner's side of `deps-add`: a first build fetches from the binary cache, a cold one may compile. */
export function depsRequests(send: (m: RunnerToHost) => boolean) {
  const w = new Waiters<RunnerToHost, { result?: DepsResult; error?: string }>({
    send,
    ms: 25 * 60_000,
    late: 'no answer from the host within 25 minutes; the build may still finish, try again shortly',
  });
  return {
    add: (packages: string[]) =>
      w.ask((id) => ({ t: 'deps-add', id, packages }), (m) => {
        if (!m.result) throw new Error(m.error ?? 'deps_add failed');
        return m.result;
      }),
    answer: (m: Extract<HostToRunner, { t: 'deps-added' }>) => w.answer(m.id, m),
    /** The host went away: its answer never comes. */
    hostGone: () => w.answerAll({ error: 'the host restarted during the build; run deps_add again' }),
  };
}

/** Plain text for the model. Exported for the test. */
export function depsText(r: DepsResult): string {
  return (
    `Toolchain: ${r.packages.join(', ')}. On PATH for every command from now on.` +
    (r.saved ? '' : ' Not saved off this computer: it may need deps_add again after the thread moves.')
  );
}

export function depsAddTool(add: (packages: string[]) => Promise<DepsResult>) {
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  return tool(
    'deps_add',
    'Add system tools and libraries to this thread\'s toolchain, by nixpkgs attribute name (ripgrep, postgresql_16, ' +
      'python312, python312Packages.numpy, nodejs_22). They are on PATH for every later command and come back on any ' +
      'machine the thread moves to. Use this instead of apt, brew, pip install --user, npm -g or curl | sh: what those ' +
      'install is lost when the thread is moved or cleaned up. Project dependencies stay in the project (package.json, ' +
      'requirements.txt). A first build can take a minute or more; packages already added are kept.',
    {
      packages: z.array(z.string().min(1).max(100)).min(1).max(20).describe('nixpkgs attribute names'),
    },
    async ({ packages }) => {
      try {
        return { content: [{ type: 'text' as const, text: depsText(await add(packages)) }] };
      } catch (e) {
        return fail(`nothing added: ${e instanceof Error ? e.message : e}`);
      }
    },
    { alwaysLoad: true },
  );
}
