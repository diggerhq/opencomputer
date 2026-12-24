// start_thread (work 047, then design 026 5.5): a session starts another
// thread to run work in parallel. It is `POST /sessions` on the public API
// with the session's own key (cloud.ts), so the new thread is owned by the
// same person, under the caller unless `under` says the top level or another
// top-level thread of the owner. Org caps how many an agent starts
// (`AGENT_THREADS_MAX`); a server from before `parent` starts it under the
// caller, which is the default, so only `under` is refused there.
//
// The brief lives in a repository, not in the message: before asking, the
// tool fetches the brief's repository and checks the file is on its default
// branch, which is what the new thread's fork starts from.

import path from 'node:path';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { tool } from './tool.js';
import { z } from 'zod';
import { CloudError } from './cloud.js';
import { underOf } from './threads.js';
import { refusal, said, type Work } from './work.js';
import { NAME_RULE } from './harness/title.js';

export const START_THREAD_TOOL = 'mcp__calvin__start_thread';

const git = (cwd: string, ...args: string[]) =>
  promisify(execFile)('git', ['-C', cwd, ...args], { encoding: 'utf8' }).then((r) => r.stdout.trim());

/** Checks the brief is on its repository's fetched default branch; returns its GitHub URL when there is one. */
export async function checkBrief(cwd: string, brief: string): Promise<string | undefined> {
  const [file, anchor] = brief.split('#', 2);
  if (!file.endsWith('.md')) throw new Error(`brief must be a Markdown file: ${brief}`);
  const abs = path.resolve(cwd, file);
  if (!abs.startsWith(cwd + path.sep)) throw new Error(`brief must be inside the workspace: ${brief}`);
  if (!existsSync(path.dirname(abs))) throw new Error(`no such directory for the brief: ${brief}`);
  const top = await git(path.dirname(abs), 'rev-parse', '--show-toplevel').catch(() => {
    throw new Error(`brief is not in a git repository: ${brief}`);
  });
  const rel = path.relative(top, abs);
  await git(top, 'fetch', '--quiet', 'origin').catch((e) => {
    throw new Error(`could not fetch ${path.basename(top)}: ${e?.stderr?.trim() || e?.message}`);
  });
  const head = await git(top, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => 'origin/main');
  await git(top, 'cat-file', '-e', `${head}:${rel}`).catch(() => {
    throw new Error(`${rel} is not on ${head}. Commit and push the brief to the default branch first; the new thread forks from it.`);
  });
  const remote = await git(top, 'remote', 'get-url', 'origin').catch(() => '');
  const gh = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/)?.[1];
  return gh && `https://github.com/${gh}/blob/${head.replace(/^origin\//, '')}/${rel}${anchor ? `#${anchor}` : ''}`;
}

/** The Idempotency-Key of a start: the same caller, place, input and name are the same thread. */
export const startKey = (own: string, parent: string | null, input: string, title: string | undefined): string =>
  `start_thread:${createHash('sha256').update(JSON.stringify([own, parent, input, title ?? null])).digest('hex').slice(0, 32)}`;

/** A server that does not yet take `parent` on `POST /sessions` (before 026): it refuses the field by name. */
const noParent = (e: unknown) => e instanceof CloudError && e.code === 'invalid_request' && e.body?.error?.field === 'parent';

export function startThreadTool(cwd: () => string, w: Work) {
  return tool(
    'start_thread',
    'Start a new thread that works on a task in parallel, as the same person, in its own fresh workspace fork. ' +
      'For anything beyond a one-line task, put what the thread needs (goal, constraints, sources, done criteria, where to report) in a ' +
      'Markdown brief in the knowledge repository work doc that owns the topic, commit and push it to the default branch, and pass its path: ' +
      'the new thread gets the task and a link to the brief, and claims and reports there. Give it a short `name`, which is what the person sees in their list. It starts under this thread, and you are told when it stops; ' +
      '`under: "top"` starts it at the top level, `under: <cs_…>` under another top-level thread of the person\'s, for work that belongs there. ' +
      'Returns the new thread\'s id, which read_thread reads.',
    {
      task: z.string().min(3).max(150).describe('One line, imperative: what the new thread should do'),
      name: z.string().min(1).max(40).describe(`The thread's name in the person's list. ${NAME_RULE} Leave out what its parent's name already says.`),
      brief: z.string().optional().describe('Workspace-relative path of the brief, with an optional anchor, e.g. docs/work/047-x.md#item-2'),
      under: z.string().optional().describe('Where it starts: omit for under this thread, "top" for the top level, or a top-level thread (cs_…)'),
    },
    async ({ task, name, brief, under }) => {
      if (/\n/.test(task.trim())) return said('task must be one line; the brief holds the rest', true);
      let briefUrl: string | undefined;
      try {
        if (brief?.trim()) briefUrl = (await checkBrief(cwd(), brief.trim())) ?? brief.trim();
        const own = w.session().id;
        const parent = under?.trim() ? await underOf(w, under) : own;
        // The task opens the input with no label: without a name, a server names the thread from its first line.
        const input = briefUrl ? `${task.trim()}\nBrief: ${brief!.trim()} (${briefUrl})\nRead the brief first; claim and report there.` : task.trim();
        const title = name?.trim() || undefined;
        // Keyed on what is started, not on the tool call: an agent that calls again with the same thread (a
        // retry, a doubled call) gets the one it started, not a second thread and a second Slack announcement.
        const key = startKey(own, parent, input, title);
        const start = (withParent: boolean) =>
          w.api.call('POST', '/sessions', { body: { input, ...(title ? { title } : {}), ...(withParent ? { parent } : {}) }, key: withParent ? key : `${key}:unparented` });
        const r = await start(true).catch((e) => {
          if (parent === own && noParent(e)) return start(false);
          if (noParent(e)) throw new Error('this server starts threads only under the caller yet; start it without `under`');
          throw e;
        });
        const where = parent === own ? '' : parent ? ` under ${parent}` : ' at the top level';
        if (r?.duplicate) return said(`Already started ${r?.session?.id ?? 'this thread'}${where}; no new thread.`);
        return said(`Started ${r?.session?.id ?? 'the thread'}${where}.${briefUrl ? ' It reads the brief and reports there.' : ''}`);
      } catch (e) {
        return said(`could not start the thread: ${refusal(e)}`, true);
      }
    },
    { alwaysLoad: true },
  );
}
