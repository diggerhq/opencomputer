// The two tools by which a thread's agent keeps what stands above the text
// box (design 026 4.3, 8.1; work 189): page_edit writes the summary and the
// replies a person can press, page_read says what they see there now. What the
// app adds itself (questions, Merge, Done, the state of what is linked) comes
// from the records and is never written here.
//
// Invariants: Org checks the text (summary-text.ts), and its refusal says
// what to change; the limits are said here from the same constants.

import { z } from 'zod';
import { REPLIES_MAX, SUMMARY_MAX } from './mutation-table.js';
import type { Page } from './page.js';
import { overview } from './reach-tools.js';
import { type CalvinTool, tool } from './tool.js';
import { answer, keyOf, mutate, type Work } from './work.js';

const always = { alwaysLoad: true };

/** What `page_read` says, from the session's row and its open needs. */
export function pageText(page: { summary?: string | null; at?: string | null; replies?: string[]; hiddenAt?: string | null } | undefined, needs: Array<{ id?: string; what?: string }> = []): string {
  if (!page?.summary) return 'There is no summary above the text box yet.';
  const lines = [`The summary, as of ${page.at ?? 'an unknown time'}:`, '', page.summary];
  if (needs.length) lines.push('', 'Under it, what waits on them:', ...needs.map((n) => `- ${n.id ?? ''} ${n.what ?? ''}`.trimEnd()));
  else if (page.replies?.length) lines.push('', `Under it, replies they can press: ${page.replies.map((r) => JSON.stringify(r)).join(', ')}`);
  if (page.hiddenAt) lines.push('', 'The person has put this away; it comes back when you write something new.');
  return lines.join('\n');
}

export function pageTools(w: Work, page?: Page): CalvinTool[] {
  const own = () => w.session().id;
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
        'They go once the person writes.',
      {
        summary: z.string().optional().describe('The whole summary; omit to leave it as it is'),
        replies: z.array(z.string()).optional().describe('What they would likely answer, in their words; [] takes them away'),
      },
      ({ summary, replies }, call) =>
        answer('not saved', async () => {
          await mutate(w, 'page.set', { sid: own(), ...(summary !== undefined ? { summary } : {}), ...(replies !== undefined ? { replies } : {}) }, { key: keyOf(call) });
          page?.wrote(summary);
          return summary === undefined && replies === undefined ? 'Kept: the summary still holds.' : 'Saved above the text box.';
        }),
      always,
    ),
    tool('page_read', 'What the person sees above the text box now: your summary and when you wrote it, what waits on them, and the replies they can press.', {}, () =>
      answer('could not read it', async () => {
        const [got, rows] = await Promise.all([w.api.call('GET', `/sessions/${own()}`), overview(w)]);
        return pageText(got?.session?.page, rows.find((t) => t.id === own())?.needs);
      }),
    ),
  ];
  return tools as CalvinTool[];
}
