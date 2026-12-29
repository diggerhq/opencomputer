// The Doc turn's refusals (design 028 5.2): what a bot is before its conversation is cleared is what this lets it write,
// and a fork nobody watches must be able to do nothing else.
import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { DocTurn } from './doc-turn.js';
import type { CalvinTool } from './tool.js';

function rig(doc = { rev: 3, text: 'Mine.\nTheirs.\nTheirs too.', spans: [{ from: 1, to: 3, by: 'user:usr_a' }] }) {
  const org = { doc, saves: [] as { baseRev: number; text: string }[], fail: [] as Error[], ran: 0 };
  const call = async (method: string, _path: string, o?: { body?: { baseRev: number; text: string } }) => {
    if (method === 'GET') return { doc: org.doc };
    const e = org.fail.shift();
    if (e) throw e;
    org.saves.push(o!.body!);
    return { value: { rev: org.doc.rev + 1 } };
  };
  const turn = new DocTurn({ api: { call }, session: () => ({ id: 'cs_0000000000000001' }), role: () => undefined } as never);
  const tool = (name: string) => turn.limit({ name, handler: async () => (org.ran++, { content: [] }) } as unknown as CalvinTool);
  const use = async (name: string, args: object) => {
    const r = await tool(name).handler(args as never, { id: `t${Math.random()}` } as never);
    return { text: (r.content[0] as { text: string }).text, isError: !!r.isError };
  };
  const write = (text: string) => use('doc_edit', { old: '*', new: text });
  return { org, turn, use, write };
}

describe("the Doc turn's limits", () => {
  it('writes the whole Doc once, over the revision it was shown', async () => {
    const t = rig();
    expect(await t.turn.message()).toContain('Theirs.\nTheirs too.');
    expect((await t.write('New.\nTheirs.\nTheirs too.')).isError).toBe(false);
    expect(t.org.saves).toMatchObject([{ baseRev: 3, text: 'New.\nTheirs.\nTheirs too.' }]);
    expect([t.turn.saved, t.turn.over]).toEqual([true, true]);
    expect((await t.write('Again.\nTheirs.\nTheirs too.')).isError).toBe(true);
    expect(t.org.saves).toHaveLength(1);
  });

  it('refuses, in words and without asking Org, what is too long or empty or loses a person\'s lines, and is over after three', async () => {
    const t = rig();
    await t.turn.message();
    expect((await t.write(`${'x'.repeat(24_000)}\nTheirs.\nTheirs too.`)).text).toMatch(/24020 characters, 20 over/);
    expect((await t.write('Theirs too.\nTheirs.')).text).toContain('Theirs.\nTheirs too.');
    expect(t.turn.over).toBe(false);
    expect((await t.write(' ')).isError).toBe(true);
    expect([t.turn.over, t.turn.saved, t.org.saves.length]).toEqual([true, false, 0]);
  });

  it('a Doc changed meanwhile is shown again, and written over that one', async () => {
    const t = rig();
    await t.turn.message();
    t.org.fail.push(new CloudError(409, 'conflict', 'moved'));
    t.org.doc = { rev: 4, text: 'By someone.', spans: [] };
    expect((await t.write('New.\nTheirs.\nTheirs too.')).text).toContain('By someone.');
    await t.write('Both.');
    expect(t.org.saves).toMatchObject([{ baseRev: 4, text: 'Both.' }]);
  });

  it('is over, and not saved, once a write was only proposed', async () => {
    const t = rig({ rev: 3, text: 'Old.', spans: [] });
    await t.turn.message();
    t.org.fail.push(new CloudError(403, 'refused', 'proposed', 'proposed'));
    expect((await t.write('New.')).isError).toBe(true);
    expect([t.turn.saved, t.turn.proposed, t.turn.over]).toEqual([false, true, true]);
    await t.write('Again.');
    expect(t.org.saves).toEqual([]);
  });

  it('runs no other tool, by hook or by handler', async () => {
    const t = rig();
    for (const name of ['ToolSearch', 'mcp__calvin__doc_read', 'mcp__calvin__doc_edit']) expect(t.turn.allows(name)).toBe(true);
    for (const name of ['Bash', 'Write', 'Task', 'mcp__calvin__tell_thread', 'mcp__other__doc_edit']) expect(t.turn.allows(name)).toBe(false);
    expect((await t.use('tell_thread', {})).isError).toBe(true);
    expect(t.org.ran).toBe(0);
  });
});
