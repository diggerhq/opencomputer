// What a thread says about itself (design 026 5.2, 5.4, 8.1): it needs the
// person (need_you, withdraw_need), it has something for them (mark_ready),
// it is finished (propose_done), and what it made (add_result,
// review_summary). Each is one call to the public API (work.ts, cloud.ts),
// anchored to the tool call that made it (anchor.ts); Org decides what
// applies, and a refusal comes back as the tool's failed result.
//
// Invariants: an agent proposes and marks, it never decides for a person: a
// refusal is told, never worked around; every write carries the tool call's
// id; each acts on the caller's own thread, never on another.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import reviewJson from '../../schema/review.v1.json' with { type: 'json' };
import { mintId } from '../session-ids.js';
import { type MutationArgs, NEED_OPTIONS_MAX } from './mutation-table.js';
import { tool, type CalvinTool } from './tool.js';
import { answer, keyOf, mutate, type Work } from './work.js';

/** `{ head, parts }` of a review summary: the SDK's schema (sdks/typescript/src/computer/review.ts), from the copy its `npm run schema` writes here. */
export const reviewSummary = z.fromJSONSchema(reviewJson as z.core.JSONSchema.JSONSchema) as z.ZodObject;

const always = { alwaysLoad: true };

/** need_you's arguments as `thread.attention` takes them: `recommend` named by its label, sent as its index. */
export function needArgs(sid: string, a: { what: string; options?: Array<{ label: string; then?: string }>; recommend?: string; holds?: string }): MutationArgs['thread.attention'] {
  const options = a.options?.length
    ? // biome-ignore lint/suspicious/noThenProperty: a need option's `then` is the mutation table's field (NeedOption)
      a.options.map((o) => ({ label: o.label.trim(), ...(o.then?.trim() ? { then: o.then.trim() } : {}) }))
    : undefined;
  let recommend: number | undefined;
  if (a.recommend?.trim()) {
    recommend = options?.findIndex((o) => o.label === a.recommend!.trim()) ?? -1;
    if (recommend < 0) throw new Error('`recommend` is the label of one of the options');
  }
  return { sid, what: a.what, ...(options ? { options } : {}), ...(recommend !== undefined ? { recommend } : {}), ...(a.holds?.trim() ? { holds: a.holds.trim() } : {}) };
}

export function workTools(w: Work): CalvinTool[] {
  const own = () => w.session().id;
  const tools = [
    tool(
      'need_you',
      'Say this thread cannot go on with something until the person decides or does it: `what`, in one line, as they read it on their home. Call it before you end a turn that asks them to ' +
        'approve, choose or answer (a spec or plan to approve, a question): nothing else raises it, and a question left only in your reply goes unseen. ' +
        `Give up to ${NEED_OPTIONS_MAX} \`options\` when the answer is a choice (each a short label and, optionally, what it leads to), \`recommend\` the one you would pick, and say in \`holds\` what waits on the answer. ` +
        'Do not go on with what it holds until they answer. You may have more than one open; each stays open until they answer or you withdraw it (withdraw_need). Returns the need\'s id.',
      {
        what: z.string().min(1).max(500).describe('One line: what you need from the person'),
        options: z
          .array(
            z.object({
              label: z.string().min(1).max(80).describe('The choice, as a button reads'),
              // biome-ignore lint/suspicious/noThenProperty: a need option's `then` is the mutation table's field (NeedOption)
              then: z.string().max(300).optional().describe('What choosing it leads to'),
            }),
          )
          .max(NEED_OPTIONS_MAX)
          .optional()
          .describe('The choices, when the answer is one; omit for a free reply. A free reply is always possible.'),
        recommend: z.string().optional().describe('The label of the option you recommend'),
        holds: z.string().max(300).optional().describe('What does not proceed until this is answered'),
      },
      (a, call) =>
        answer('not raised', async () => {
          const r = await mutate(w, 'thread.attention', needArgs(own(), a), { key: keyOf(call) });
          const id = r?.value?.needId;
          return typeof id === 'string' ? `Raised the need ${id}; it stays open until the person answers or you withdraw it.` : 'Marked as needing the person.';
        }),
      always,
    ),
    tool(
      'withdraw_need',
      'Withdraw a need you raised that no longer matters (you found the answer, or the work it held went another way). `why` in one line, shown to the person.',
      { need: z.string().describe('The need\'s id (nd_…), as need_you returned it'), why: z.string().max(300).optional() },
      ({ need, why }, call) =>
        answer('not withdrawn', async () => {
          await mutate(w, 'need.withdraw', { needId: need.trim(), ...(why?.trim() ? { why: why.trim() } : {}) }, { key: keyOf(call) });
          return `Withdrew ${need.trim()}.`;
        }),
    ),
    tool(
      'mark_ready',
      'Tell the person this thread has something for them to look at: the work is done, or you found something they should review (a bug, a risk, an answer to check). `what` in one line, as they will read it. Name the result (from add_result) when there is one; a pull request result marks the thread ready by itself.',
      { what: z.string().min(1).max(500).describe('One line: what is ready'), result: z.string().optional().describe('The result\'s id (res_…)') },
      ({ what, result }, call) =>
        answer('not marked ready', async () => {
          await mutate(w, 'thread.ready', { sid: own(), what, ...(result ? { resultId: result } : {}) }, { key: keyOf(call) });
          return 'Marked ready.';
        }),
      always,
    ),
    tool(
      'propose_done',
      'Say this thread\'s work is finished: it shows as finished, not confirmed, and the person marks it Done or tells you more. `outcome`: what was achieved, in one line. Done is theirs; you never mark it yourself.',
      { outcome: z.string().min(1).max(500).optional().describe('One line: what was done') },
      ({ outcome }, call) =>
        answer('not proposed', async () => {
          await mutate(w, 'proposal.create', { proposalId: mintId('prp'), kind: 'done', target: own(), what: outcome?.trim() || 'Finished' }, { key: keyOf(call) });
          return 'Proposed done; the person decides.';
        }),
      always,
    ),
    tool(
      'add_result',
      'Record what this thread produced, so it shows on the thread: a pull request (`pr`, ref its URL), changed files (`changes`, ref the branch or commit range), ' +
        'a `preview` (its URL), a `file` or a `document` (its workspace path or URL). The same kind and ref again updates the title.',
      { kind: z.enum(['pr', 'changes', 'preview', 'file', 'document']), ref: z.string().min(1).max(2000), title: z.string().min(1).max(300) },
      ({ kind, ref, title }, call) =>
        answer('result not added', async () => {
          const id = mintId('res');
          const r = await mutate(w, 'result.add', { resultId: id, sid: own(), kind, ref, title }, { key: keyOf(call) });
          return `Added the result ${r?.value?.resultId ?? id}.`;
        }),
      always,
    ),
    tool(
      'review_summary',
      'Write the summary a person reads first when they review a pull request this thread made (add_result with kind `pr`); the full diff is one key away from it. ' +
        'Read the change as a few parts, in the order a reviewer should take them, the part that carries the change first and rote parts (renames, generated files, ' +
        'tests that follow) last; every file of the diff in one part. For each part: a claim of what changed and why that the reader can check, short points only ' +
        'where they add to the claim, the excerpts (file and line range of the hunks worth reading, not whole files), a note on a file whose change is not obvious, ' +
        'and what deserves the reviewer\'s eye: a risk, a judgement call, a behaviour that changed, something you did not test. Leave out what is merely true. ' +
        'Write it from the diff at `head`, and again when you push a new head.',
      { result: z.string().describe('The result\'s id (res_…) of the pull request'), ...reviewSummary.shape },
      ({ result, ...summary }, call) =>
        answer('summary not saved', async () => {
          await mutate(w, 'review.save', { resultId: result, ...summary } as MutationArgs['review.save'], { key: keyOf(call) });
          return 'Saved the review summary.';
        }),
    ),
  ];
  return tools as CalvinTool[];
}

/**
 * `send_file` on a session with no Slack surface (section 41): the file is a result on the thread,
 * which the dashboard reads from the workspace by its path. A file outside the workspace (the temp
 * directory, where render scripts write) is copied into `.sent/` at the workspace's root, beside
 * the repositories and in none of them, under its content's hash: sending it again is the same result.
 */
export async function fileResult(w: Work, cwd: string, f: { path: string; title?: string; filename: string }): Promise<void> {
  const ref = f.path.startsWith(`${cwd}/`) ? f.path.slice(cwd.length + 1) : await keep(cwd, f.path, f.filename);
  const kind = /\.(md|mdx|txt|pdf|docx?|html?)$/i.test(f.filename) ? 'document' : 'file';
  await mutate(w, 'result.add', { resultId: mintId('res'), sid: w.session().id, kind, ref, title: f.title ?? f.filename }, { key: `file:${kind}:${ref}` });
}

/** A copy of `file` in the workspace's `.sent/`; its path there, relative to `cwd`. */
async function keep(cwd: string, file: string, filename: string): Promise<string> {
  const data = await readFile(file);
  const ref = path.join('.sent', createHash('sha256').update(data).digest('hex').slice(0, 16), filename);
  await mkdir(path.dirname(path.join(cwd, ref)), { recursive: true });
  // Kept for the dashboard, not the person's repository: git ignores the whole directory.
  await writeFile(path.join(cwd, '.sent', '.gitignore'), '*\n');
  await writeFile(path.join(cwd, ref), data);
  return ref;
}
