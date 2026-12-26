// The two tools a thread's agent has on its own page (design 026 4.3, 8.1):
// page_edit writes the summary above the text box and the replies a person can
// press (work 189), and hides or shows what is listed beside the conversation
// (work 176); page_read says what they see of both now. What the app adds itself (questions, Merge, Done, the state of what is linked) comes
// from the records and is never written here.
//
// Invariants: Org checks the text (summary-text.ts), and its refusal says
// what to change; the limits are said here from the same constants. Hiding
// changes only this page, never the thing; a refused call applied nothing.

import { z } from 'zod';
import { CloudError } from './cloud.js';
import { PAGE_ITEMS_MAX, REPLIES_MAX, SUMMARY_MAX } from './mutation-table.js';
import type { Page } from './page.js';
import { overview } from './reach-tools.js';
import { type CalvinTool, tool } from './tool.js';
import { answer, keyOf, mutate, type Work } from './work.js';

const always = { alwaysLoad: true };
/** How long a turn's summary may be (work 204). */
const TURN_MAX = 700;

/** What `page_read` says, from the session's row and its open needs. */
export function pageText(page: { summary?: string | null; at?: string | null; replies?: string[] } | undefined, needs: Array<{ id?: string; what?: string }> = []): string {
  if (!page?.summary) return 'There is no summary above the text box yet.';
  const lines = [`The summary, as of ${page.at ?? 'an unknown time'}:`, '', page.summary];
  if (needs.length) lines.push('', 'Under it, what waits on them:', ...needs.map((n) => `- ${n.id ?? ''} ${n.what ?? ''}`.trimEnd()));
  else if (page.replies?.length) lines.push('', `Under it, replies they can press: ${page.replies.map((r) => JSON.stringify(r)).join(', ')}`);
  return lines.join('\n');
}

/** `GET /work/threads/{sid}/page`, as far as it is shown here. */
interface PageRow {
  id: string;
  kind: string;
  title: string;
  state?: string | null;
  createdAt?: string | null;
  thread?: { id: string; title: string } | null;
  visible: boolean;
  setBy?: string | null;
}
interface Lists {
  sections: Array<{ name: string; rows: PageRow[] }>;
}

const TITLES: Record<string, string> = { needs: 'Needs you', threads: 'Threads', made: 'Made' };

/** One line: id, kind, state, title, when, the thread it is from, and whether it is visible. */
function rowLine(r: PageRow): string {
  const parts = [r.id, r.kind, ...(r.state ? [`[${r.state}]`] : []), JSON.stringify(r.title)];
  if (r.createdAt) parts.push(r.createdAt.slice(0, 16).replace('T', ' '));
  if (r.thread) parts.push(`from ${r.thread.id} ${JSON.stringify(r.thread.title)}`);
  parts.push(r.visible ? 'visible' : 'not visible');
  if (r.setBy?.startsWith('user:')) parts.push('(set by a person)');
  return parts.join('  ');
}

/** What is listed beside the conversation, in the page's sections. */
export function listsText(page: Lists): string {
  const sections = page.sections.filter((s) => s.rows.length > 0);
  if (!sections.length) return 'Nothing is listed beside the conversation.';
  return ['Beside the conversation:', ...sections.flatMap((s) => ['', `${TITLES[s.name] ?? s.name}:`, ...s.rows.map(rowLine)])].join('\n');
}

const WHY: Record<string, string> = {
  always_visible: 'a need or a thread is always visible; a need goes when it is answered or withdrawn (withdraw_need)',
  user_set: 'a person set these, so they stay as they are; leave them out, or ask the person',
  not_on_page: 'these are not on this page; page_read lists what is',
};

/** A refusal of an edit, with the things it is about; anything else as it was. */
function explained(e: unknown): unknown {
  const why = e instanceof CloudError && e.reason ? WHY[e.reason] : undefined;
  if (!why) return e;
  const body = (e as CloudError).body;
  const items: unknown = body?.error?.items ?? body?.items;
  return new Error(`${why}${Array.isArray(items) ? `: ${items.join(', ')}` : ''}. Nothing was changed.`);
}

export function pageTools(w: Work, page?: Page): CalvinTool[] {
  const own = () => w.session().id;
  const lists = async () => listsText((await w.api.call('GET', `/work/threads/${own()}/page`)).page);
  const tools = [
    tool(
      'page_edit',
      'Keep the summary above the text box, the first thing the person reads when they come back to this thread, perhaps days later, having forgotten it. From it alone they should know what the ' +
        'thread is about, where it stands and what is left. Write it as soon as a message changes what the thread is about or what comes next, and before you end a turn that changed any of that; call this with no arguments when it still holds.\n' +
        '`summary` replaces the whole text. Usually a line or two; when there is more to know at a glance (several parts, a status they asked for), the same with bullets under it. ' +
        `It opens with a paragraph that is enough alone (at most ${SUMMARY_MAX.first} characters). Then, only if it helps: \`- text\` bullets; \`- **Name** text\` for every bullet, set in columns; ` +
        '`- [**Name**](link) text` for a thread, a pull request or a result, which shows its live state, so do not write the state; `### Label` over a group of bullets. Bold, `code` and links work in the text; nothing else does. ' +
        `At most ${SUMMARY_MAX.characters} characters, ${SUMMARY_MAX.bullets} bullets and ${SUMMARY_MAX.labels} labels. Say where things are, not what you did step by step.\n` +
        'Under it the app shows the one next step itself: a question you raised with need_you, Merge, or Done. Do not write those in the summary. ' +
        `\`replies\`: when there is none of those and you can tell what they would likely say next, up to ${REPLIES_MAX.count} short replies in their words (at most ${REPLIES_MAX.characters} characters each); pressing one sends it to you. ` +
        'They go once the person writes.\n' +
        '`items` hides or shows results listed beside the conversation, any number at once, by the ids page_read gives: use it when the person asks to clean up or bring back what they see there. ' +
        'A hidden one is kept, stays on other pages, and the person can still show it. What a person set stays as they set it.\n' +
        `\`turn\`: what this turn came to, when your messages in it are long (a report, findings, a walk through options). Once the turn is an older one, the person reads this in place of its messages, the originals one press away; ` +
        `so say what was found, decided or made, with the names and numbers that matter, in plain sentences (at most ${TURN_MAX} characters; bold, \`code\` and links work). Not for a short turn, or one that failed. It can be given alone.`,
      {
        turn: z.string().max(TURN_MAX).optional().describe('What this turn came to, for reading back later; only for a turn that said a lot'),
        summary: z.string().optional().describe('The whole summary; omit to leave it as it is'),
        replies: z.array(z.string()).optional().describe('What they would likely answer, in their words; [] takes them away'),
        items: z
          .array(z.object({ id: z.string().min(1).describe('The id page_read gives'), visible: z.boolean() }))
          .min(1)
          .max(PAGE_ITEMS_MAX)
          .optional()
          .describe('`visible: false` takes a result out of the list, `true` puts it back'),
      },
      ({ summary, replies, items, turn }, call) =>
        answer('not saved', async () => {
          // The turn's summary lives in this call's own record, which the app reads (work 204): nothing to save for it alone.
          if (turn !== undefined && summary === undefined && replies === undefined && !items) {
            page?.summed(turn);
            return 'Kept for when this turn is an older one.';
          }
          await mutate(w, 'page.set', { sid: own(), ...(summary !== undefined ? { summary } : {}), ...(replies !== undefined ? { replies } : {}), ...(items ? { items } : {}) }, { key: keyOf(call) }).catch((e) => {
            throw explained(e);
          });
          // Items alone say nothing of whether the summary holds.
          if (!items || summary !== undefined || replies !== undefined) page?.wrote(summary);
          if (turn !== undefined) page?.summed(turn);
          // The edit is in: lists that cannot be read back are not a failed edit.
          if (items) return lists().catch(() => 'Done. The lists could not be read back; page_read shows them.');
          return summary === undefined && replies === undefined ? 'Kept: the summary still holds.' : 'Saved above the text box.';
        }),
      always,
    ),
    tool(
      'page_read',
      "What the person sees on this thread's page now. Above the text box: your summary and when you wrote it, what waits on them, and the replies they can press. " +
        'Beside the conversation: what needs them, the threads under this one, and what it and they made, one line each: id, kind, state, title, when, the thread it is from, and whether it is visible.',
      {},
      () => answer('could not read it', async () => {
        const [got, rows, beside] = await Promise.all([w.api.call('GET', `/sessions/${own()}`), overview(w), lists()]);
        return `${pageText(got?.session?.page, rows.find((t) => t.id === own())?.needs)}\n\n${beside}`;
      }),
    ),
  ];
  return tools as CalvinTool[];
}
