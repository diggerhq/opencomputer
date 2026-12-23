// The tools a thread has on its own page (design 026 4.3): read it as the
// person sees it (page_read), and set how things sit on it (page_edit).
//
// Invariants: only the page changes, never the things on it, nor another
// thread's page; what Org refuses is told with the things it is about, and
// nothing of that call was applied; an edit answers with the page after it.

import { z } from 'zod';
import { CloudError } from './cloud.js';
import { PAGE_ITEMS_MAX } from './mutation-table.js';
import { tool, type CalvinTool } from './tool.js';
import { answer, keyOf, mutate, type Work } from './work.js';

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
interface Page {
  title: string;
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

export function pageText(page: Page): string {
  const sections = page.sections.filter((s) => s.rows.length > 0);
  if (!sections.length) return `The page of ${JSON.stringify(page.title)} has nothing on it.`;
  return [`The page of ${JSON.stringify(page.title)}.`, ...sections.flatMap((s) => ['', `${TITLES[s.name] ?? s.name}:`, ...s.rows.map(rowLine)])].join('\n');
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

export function pageTools(w: Work): CalvinTool[] {
  const read = async () => pageText((await w.api.call('GET', `/work/threads/${w.session().id}/page`)).page);
  const tools = [
    tool(
      'page_read',
      "This thread's page as the person sees it beside the conversation: what needs them, the threads under it, and what it and they made. One line each: id, kind, state, title, when, the thread it is from, and whether it is visible.",
      {},
      () => answer('could not read the page', read),
    ),
    tool(
      'page_edit',
      "Arrange this thread's page: `visible: false` takes a result out of the list, `true` puts it back. Any number at once, by the ids page_read gives. " +
        'Only this page changes: the thing itself is kept, the person can still show it, and other pages are as they were. ' +
        'Use it when the person asks to clean up or bring back what they see. What a person set stays as they set it. Returns the page as it is after.',
      {
        items: z
          .array(z.object({ id: z.string().min(1).describe('The id page_read gives'), visible: z.boolean() }))
          .min(1)
          .max(PAGE_ITEMS_MAX),
      },
      ({ items }, call) =>
        answer('could not change the page', async () => {
          await mutate(w, 'page.set', { sid: w.session().id, items }, { key: keyOf(call) }).catch((e) => {
            throw explained(e);
          });
          // The edit is in: a page that cannot be read back is not a failed edit.
          return read().catch(() => 'Done. The page could not be read back; page_read shows it.');
        }),
    ),
  ];
  return tools as unknown as CalvinTool[];
}
