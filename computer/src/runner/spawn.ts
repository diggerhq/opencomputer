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
import { promisify } from 'node:util';
import { tool } from './tool.js';
import { z } from 'zod';
import { CloudError } from './cloud.js';
import type { StartBlock } from './start-block.js';
import { underOf } from './threads.js';
import { keyOf, refusal, said, type Work } from './work.js';
import { NAME_RULE } from './harness/title.js';
import { capabilities } from '../api/capabilities.js';

export { START_THREAD_TOOL } from '../../contracts/slack/ask-prompts.js';
import { START_THREAD_TOOL } from '../../contracts/slack/ask-prompts.js';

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

/** A server that does not yet take `parent` on `POST /sessions` (before 026): it refuses the field by name. */
/** The models a thread may start on: the list the app's model picker shows, which the server checks create against. */
const MODELS = capabilities().models;

/** A model and effort the app would refuse, as the refusal; undefined when they are fine. */
export function checkModel(model?: string, effort?: string): string | undefined {
  const m = model === undefined ? MODELS.find((x) => x.default)! : MODELS.find((x) => x.id === model);
  if (!m) return `${model} is not a model a thread can run; one of ${MODELS.map((x) => x.id).join(', ')}`;
  if (effort !== undefined && !m.efforts.includes(effort)) return `${m.id} takes effort ${m.efforts.join(', ')}, not ${effort}`;
}

const noParent = (e: unknown) => e instanceof CloudError && e.code === 'invalid_request' && e.body?.error?.field === 'parent';

export function startThreadTool(cwd: () => string, w: Work, from?: StartBlock) {
  return tool(
    'start_thread',
    'Start a new thread: a piece of the person\'s work that they see in their list, can follow and steer on its own, and hold until they mark it done. ' +
      'It runs as the same person in a fresh workspace fork, without your uncommitted files. ' +
      'For anything beyond a one-line task, put what the thread needs (goal, constraints, sources, done criteria, where to report) in a ' +
      'Markdown brief in the knowledge repository work doc that owns the topic, commit and push it to the default branch, and pass its path: ' +
      'the new thread gets the task and a link to the brief, and claims and reports there. Give it a short `name`, which is what the person sees in their list. Its parent is told when it stops; ' +
      'without `under` that is this thread, or the bot whose conversation this is; `under: "top"` starts it at the top level, `under: <cs_…>` under another top-level thread of the person\'s, for work that belongs there. ' +
      'Give `model` (and `effort`) when the person asks for one, e.g. a Fable thread; without them it runs on the default, as a thread started in the app does. ' +
      'When the person asks for a thread, start one, on the model they named. ' +
      'Returns the new thread\'s id, which read_thread reads.',
    {
      task: z.string().min(3).max(150).describe('One line, imperative: what the new thread should do'),
      name: z.string().min(1).max(40).describe(`The thread's name in the person's list. ${NAME_RULE} Leave out what its parent's name already says.`),
      brief: z.string().optional().describe('Workspace-relative path of the brief, with an optional anchor, e.g. docs/work/047-x.md#item-2'),
      under: z.string().optional().describe('Where it starts: omit unless it belongs elsewhere, "top" for the top level, or a top-level thread (cs_…)'),
      model: z.string().optional().describe(`The model it runs on: one of ${MODELS.map((m) => `${m.id} (${m.name})`).join(', ')}. Omit for the default.`),
      effort: z.string().optional().describe('Its reasoning effort (low, medium, high, xhigh, max; what the model takes). Omit for the default.'),
    },
    async ({ task, name, brief, under, model, effort }, call) => {
      if (/\n/.test(task.trim())) return said('task must be one line; the brief holds the rest', true);
      model = model?.trim() || undefined;
      effort = effort?.trim() || undefined;
      const wrong = checkModel(model, effort);
      if (wrong) return said(`could not start the thread: ${wrong}`, true);
      const settings = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      let briefUrl: string | undefined;
      try {
        if (brief?.trim()) briefUrl = (await checkBrief(cwd(), brief.trim())) ?? brief.trim();
        const own = w.session().id;
        const parent = under?.trim() ? await underOf(w, under) : own;
        // The task opens the input with no label: without a name, a server names the thread from its first line.
        const asked = briefUrl ? `${task.trim()}\nBrief: ${brief!.trim()} (${briefUrl})\nRead the brief first; claim and report there.` : task.trim();
        const input = [from?.startedBy(), asked].filter(Boolean).join('\n');
        const title = name?.trim() || undefined;
        const start = (withParent: boolean) =>
          w.api.call('POST', '/sessions', { body: { input, ...(title ? { title } : {}), ...settings, ...(withParent ? { parent } : {}) }, key: keyOf(call, withParent ? '' : 'unparented') });
        const r = await start(true).catch((e) => {
          if (parent === own && noParent(e)) return start(false);
          if (noParent(e)) throw new Error('this server starts threads only under the caller yet; start it without `under`');
          throw e;
        });
        const where = parent === own ? '' : parent ? ` under ${parent}` : ' at the top level';
        const on = model ? ` on ${model}${effort ? ` at ${effort} effort` : ''}` : effort ? ` at ${effort} effort` : '';
        return said(`Started ${r?.session?.id ?? 'the thread'}${where}${on}.${briefUrl ? ' It reads the brief and reports there.' : ''}`);
      } catch (e) {
        return said(`could not start the thread: ${refusal(e)}`, true);
      }
    },
    { alwaysLoad: true },
  );
}
