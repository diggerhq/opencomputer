import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from './harness/types.js';
import { harnessHooks } from './harness/claude/hooks.js';
import { Page } from './page.js';
import { pageText, pageTools } from './page-tools.js';
import { prefaced } from './role-notes.js';
import { invoke } from './tool.js';
import type { Work } from './work.js';

type Sent = [string, string, unknown];
function setup(summary: string | null | 'fails' = null) {
  const sent: Sent[] = [];
  const row = { page: { summary, at: '2026-12-25T10:00:00Z', replies: [], hiddenAt: null } };
  const api = {
    call: async (method: string, path: string, o?: { body?: unknown }) => {
      sent.push([method, path, o?.body]);
      if (method === 'GET' && summary === 'fails') throw new Error('no answer');
      return method === 'GET' ? { session: row, page: { sections: [] } } : {};
    },
  };
  const work: Work = { api: api as never, session: () => ({ id: 'cs_1' }), role: () => null };
  const page = new Page(work);
  const tools = pageTools(work, page);
  return { page, work, sent, edit: (a: unknown) => invoke(tools[0], a, { id: 'c1' }), read: () => invoke(tools[1], {}, { id: 'c2' }) };
}
const said: HarnessEvent = { t: 'text', delta: 'Done.' };
const ran = (name: string, parent?: string): HarnessEvent => ({ t: 'tool', id: 'x', name, input: {}, ...(parent && { parent }) });
const ended: HarnessEvent = { t: 'turn_ended', reason: 'done' };

describe('the reminder to keep the summary', () => {
  it('still asks when only the lists were arranged', async () => {
    const { page, edit } = setup('Moving the sidebar.');
    page.event(said);
    await edit({ items: [{ id: 'res_1', visible: false }] });
    expect(await page.reminder('Done.')).toContain('Moving the sidebar.');
  });

  it('asks a turn that worked and left it, once, with what it says now', async () => {
    const { page } = setup('Moving the sidebar.');
    page.event(ran('Bash')), page.event(said);
    expect(await page.reminder('Done.')).toContain('Moving the sidebar.');
    expect(await page.reminder('Done.')).toBeUndefined();
    page.event(ended), page.event(ran('Bash'));
    expect(await page.reminder('Done.')).toContain('page_edit');
  });

  it('asks any turn of a thread that has none', async () => {
    const { page } = setup(null);
    page.event(said);
    expect(await page.reminder('Hello.')).toContain('no summary');
  });

  it('asks a turn that only talked: a decision changes where the thread stands too', async () => {
    const { page } = setup('Moving the sidebar.');
    page.event(said);
    expect(await page.reminder('Then we drop it.')).toContain('Moving the sidebar.');
  });

  it('lets a turn end that kept it after its work, whatever it then said of the work', async () => {
    const { page, edit } = setup('Moving the sidebar.');
    page.event(ran('Bash')), await edit({}), page.event(ran('mcp__calvin__mark_ready')), page.event(ran('Bash', 'p1')), page.event(said);
    expect(await page.reminder('Done.')).toBeUndefined();
  });

  it('asks a turn that wrote it first and then worked', async () => {
    const { page, edit } = setup('Moving the sidebar.');
    await edit({ summary: 'Now the export.' }), page.event(ran('Bash')), page.event(said);
    expect(await page.reminder('Done.')).toContain('Now the export.');
  });

  it('never asks about a message that was not for the agent, or when it cannot tell', async () => {
    const quiet = setup(null).page;
    quiet.event(said);
    expect(await quiet.reminder('<no-reply/>')).toBeUndefined();
    const lost = setup('fails').page;
    lost.event(ran('Bash'));
    expect(await lost.reminder('Done.')).toBeUndefined();
  });

  it('never asks a person’s actor, which has no page', async () => {
    const { page, work } = setup(null);
    work.session = () => ({ id: 'cs_1', role: { name: 'actor' } });
    page.event(ran('mcp__calvin__send'));
    expect(await page.reminder('')).toBeUndefined();
  });

  it('is the Stop hook’s reason, never twice in a row', async () => {
    const { page } = setup(null);
    page.event(ran('Bash'));
    const stop = harnessHooks(() => {}, (last) => page.reminder(last)).Stop![0].hooks[0];
    const at = (stop_hook_active: boolean) =>
      stop({ hook_event_name: 'Stop', stop_hook_active, last_assistant_message: 'Done.' } as HookInput, undefined, { signal: new AbortController().signal });
    expect(await at(true)).toEqual({});
    expect(await at(false)).toMatchObject({ decision: 'block', reason: expect.stringContaining('page_edit') });
  });
});

describe('the page tools', () => {
  it('writes only what was given, and gives the summary back after a compaction', async () => {
    const { page, work, sent, edit } = setup(null);
    expect(prefaced(work, 'hi', page.note())).not.toContain('The summary you keep');
    await edit({ summary: 'Sidebar moved; the pull request is open.' });
    await edit({ replies: ['Ship it'] });
    await edit({});
    expect(sent).toEqual([
      ['PUT', '/work/threads/cs_1/page', { summary: 'Sidebar moved; the pull request is open.' }],
      ['PUT', '/work/threads/cs_1/page', { replies: ['Ship it'] }],
      ['PUT', '/work/threads/cs_1/page', {}],
    ]);
    expect(prefaced(work, 'hi', page.note())).toMatch(/Sidebar moved; the pull request is open\.\]\n\nhi$/);
  });

  it('says what the person sees', async () => {
    expect((await setup('Moving it.').read()).content[0].text).toContain('Moving it.');
    expect(pageText(undefined)).toBe('There is no summary above the text box yet.');
    const page = { summary: 'S', at: 't', replies: ['Go'] };
    expect(pageText(page)).toContain('replies they can press: "Go"');
    expect(pageText(page, [{ id: 'nd_1', what: 'Which one?' }])).toMatch(/nd_1 Which one\?$/);
  });
});
