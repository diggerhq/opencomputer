import { describe, expect, it } from 'vitest';
import { askTools } from './ask-tools.js';
import { CloudError } from './cloud.js';
import { notesTools } from './notes-tools.js';
import { AR, AREA, byName, CALL, CS, fakeParts, HELPER, WK, WORK } from './org-fake.js';
import type { Parts } from './part.js';
import { routingTools } from './routing-tools.js';
import { seenTools } from './seen-tools.js';
import { standingTools } from './standing-tools.js';
import { invoke } from './tool.js';

const ASK = 'ask_0000000000000001';
const RES = 'res_0000000000000001';
const AR2 = 'ar_0000000000000002';
const CS2 = 'cs_0000000000000002';

const all = (p: Parts) => byName([...standingTools(p), ...askTools(p), ...routingTools(() => '/w', p), ...notesTools(p), ...seenTools(p)]);
const rig = (...a: Parameters<typeof fakeParts>) => {
  const f = fakeParts(...a);
  const tools = all(f.p);
  const run = async (name: string, input: unknown = {}) => {
    const r = await invoke(tools[name], input, CALL);
    return { text: r.content[0].text, failed: !!r.isError };
  };
  return { ...f, tools, run };
};
const refused = (code: string, reason: string, message: string) => () => {
  throw new CloudError(code === 'conflict' ? 409 : 422, code, message, reason);
};

describe('the tools of areas and work: what is listed', () => {
  it('the eleven of design 025 section 8.10 are always loaded, bar read_thread which threads.ts serves; the rest wait behind a search', () => {
    const { tools } = rig(WORK);
    const loaded = Object.values(tools).filter((t) => t.alwaysLoad).map((t) => t.name).sort();
    expect(loaded).toEqual(['add_result', 'ask', 'decided', 'finish', 'list_work', 'report', 'start_session', 'start_work', 'tell', 'withdraw']);
    expect(Object.keys(tools).sort()).toEqual(
      ['add_result', 'ask', 'decided', 'finish', 'hold_to', 'list_work', 'move', 'notes_edit', 'notes_read', 'rename', 'report', 'start_session', 'start_work', 'stop', 'tell', 'withdraw'].sort(),
    );
  });

  it('a session with no part is refused every one, and Org is not called', async () => {
    const t = rig(null);
    const inputs: Record<string, unknown> = {
      report: { stands: 'S', next: null, hear_next: null, wait: null },
      finish: { line: 'L' },
      decided: { line: 'L', why: 'W' },
      ask: { kind: 'provide', line: 'L', why: 'W' },
      withdraw: { ask: ASK, why: 'W' },
      start_work: { brief: 'Do it' },
      start_session: { task: 'Look at it' },
      tell: { to: AR, text: 'T' },
      move: { work: WK, area: AR },
      stop: { target: CS },
      hold_to: { line: 'L' },
      rename: { name: 'N' },
      notes_read: {},
      notes_edit: { old: '', new: 'N' },
      list_work: {},
      add_result: { kind: 'page', ref: 'https://x', title: 'X' },
    };
    for (const name of Object.keys(t.tools)) {
      const r = await t.run(name, inputs[name]);
      expect(r).toEqual({ text: `${name} is for a session of an area or of a piece of work, and this session is neither. Nothing was done.`, failed: true });
    }
    expect(t.calls).toEqual([]);
  });
});

describe('refusals by part name the right tool (025 section 8.10)', () => {
  const report = { stands: 'S', next: null, hear_next: null, wait: null };
  it.each([
    ['report', report],
    ['finish', { line: 'L' }],
    ['decided', { line: 'L', why: 'W' }],
  ])('%s: an area and a helper', async (name, input) => {
    const a = rig(AREA);
    expect(await a.run(name, input)).toEqual({ text: `${name} is for the session of a piece of work. An area has a held-to line (hold_to) and notes (notes_edit).`, failed: true });
    const h = rig(HELPER);
    expect(await h.run(name, input)).toEqual({ text: `${name} is for the work's own session. Your last words are your report; to say something sooner, tell your parent.`, failed: true });
    expect([...a.calls, ...h.calls]).toEqual([]);
  });

  it('ask by a helper; start_work by work and by a helper; hold_to and notes_edit by work and a helper; move and rename by a helper', async () => {
    const h = rig(HELPER);
    const w = rig(WORK);
    expect((await h.run('ask', { kind: 'provide', line: 'L', why: 'W' })).text).toBe(
      'A helper does not ask the person. Start your last line with BLOCKED: and say what you need, or tell your parent with blocking: true.',
    );
    expect((await w.run('start_work', { brief: 'Do it' })).text).toBe(
      `start_work is for an area's session. For labour inside this work use start_session. If this is separate work the person should see, tell your area's session (${AR}) and it will start it.`,
    );
    expect((await h.run('start_work', { brief: 'Do it' })).text).toBe("start_work is for an area's session. Tell your parent what you think should be started.");
    for (const t of [w, h]) {
      expect((await t.run('hold_to', { line: 'L' })).text).toBe(`hold_to is for the area's session. Tell it (${AR}) what should change.`);
      expect((await t.run('notes_edit', { old: '', new: 'N' })).text).toBe(`notes_edit is for the area's session. Tell it (${AR}) what should change.`);
    }
    expect((await h.run('move', { work: WK, area: AR2 })).text).toBe("move is for the area's or the work's session. Say it in your last words.");
    expect((await h.run('rename', { name: 'N' })).text).toBe("rename is for the area's or the work's session. Say it in your last words.");
    expect([...h.calls, ...w.calls]).toEqual([]);
  });
});

describe('report, finish, decided', () => {
  it('report parses the times, sends Org instants, and answers the standing with times in the person\'s zone and what was cleared', async () => {
    const t = rig(WORK);
    const r = await t.run('report', { aim: 'Totals match', stands: 'Half done', next: null, hear_next: '2h', wait: { line: 'The answer', on: { ask: ASK } } });
    expect(t.calls).toEqual([
      { method: 'report', args: [WK, { stands: 'Half done', next: null, hearNextAt: '2026-12-16T16:05:00.000Z', wait: { line: 'The answer', on: { ask: ASK } }, aim: 'Totals match' }, 'toolu_1'] },
    ]);
    expect(r.failed).toBe(false);
    expect(r.text).toBe(
      [
        'Reported. The standing the person now sees:',
        'Aim: "Totals match"',
        'Stands: "Half done"',
        'Next: none',
        'Hear next: Wed 16 Dec 16:05 Europe/Lisbon, in 2 h',
        `Waiting on: "The answer" (${ASK}), checked in 7 days if nothing changes`,
        'Cleared by this call: next.',
      ].join('\n'),
    );
  });

  it('report says the standing Org answers, when it answers one', async () => {
    const t = rig(WORK, { report: () => ({ work: { id: WK, aim: 'A', stands: 'S2', next: 'N', hearNextAt: null, wait: { line: 'W', at: '2026-12-17T09:00:00Z' } }, cleared: ['hear next'] }) });
    const r = await t.run('report', { stands: 'S', next: 'N', hear_next: null, wait: { line: 'W', at: '2026-12-17T09:00:00+00:00' } });
    expect(r.text).toBe(
      ['Reported. The standing the person now sees:', 'Aim: "A"', 'Stands: "S2"', 'Next: "N"', 'Hear next: no time given', 'Waiting on: "W", checked Thu 17 Dec 09:00 Europe/Lisbon, in 19 h', 'Cleared by this call: hear next.'].join('\n'),
    );
  });

  it('report is refused before Org for a missing line, a time with no offset, one in the past, one too far, and a wait with nothing to check', async () => {
    const t = rig(WORK);
    const base = { stands: 'S', next: null, hear_next: null, wait: null };
    expect((await t.run('report', { stands: 'S', next: null, wait: null })).text).toMatch(/^Invalid arguments for tool report: hear_next/);
    expect((await t.run('report', { stands: 'S', hear_next: null, wait: null })).text).toMatch(/^Invalid arguments for tool report: next/);
    expect((await t.run('report', { ...base, hear_next: '2026-12-18T09:00:00' })).text).toMatch(/^not reported: hear_next: "2026-12-18T09:00:00" has no offset.* It is Wed 16 Dec 2026 14:05, Europe\/Lisbon\.$/);
    expect((await t.run('report', { ...base, hear_next: '2026-12-16T09:00:00Z' })).text).toContain('is in the past');
    expect((await t.run('report', { ...base, hear_next: '5w' })).text).toContain('more than 30 days ahead');
    expect((await t.run('report', { ...base, wait: { line: 'Sam' } })).text).toContain('wait needs `at`');
    expect((await t.run('report', { ...base, steps: [] })).failed).toBe(false); // an unknown key is dropped by the schema, never sent
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].args[1]).toEqual({ stands: 'S', next: null, hearNextAt: null, wait: null });
  });

  it("Org's refusal reaches the model with its reason", async () => {
    const t = rig(WORK, { report: refused('refused', 'finished', 'The work is finished.') });
    expect(await t.run('report', { stands: 'S', next: null, hear_next: null, wait: null })).toEqual({ text: 'not reported: The work is finished. (refused: finished)', failed: true });
  });

  it('finish and decided are one mutation each, with the result text of the design', async () => {
    const t = rig(WORK);
    expect(await t.run('finish', { line: 'Rounding fixed', result: RES })).toEqual({ text: 'Finished, not confirmed. The person confirms it done; anything said to this work reopens it. End your turn.', failed: false });
    expect(await t.run('decided', { line: 'Round half up', why: 'The ledger does' })).toEqual({ text: 'Recorded. The person sees it under "Decided" with your reason. If they question it you get a message.', failed: false });
    expect((await t.run('decided', { line: 'Round half up' })).failed).toBe(true);
    expect(t.calls).toEqual([
      { method: 'finish', args: [WK, { line: 'Rounding fixed', result: RES }, 'toolu_1'] },
      { method: 'decided', args: [WK, { line: 'Round half up', why: 'The ledger does' }, 'toolu_1'] },
    ]);
  });
});

describe('ask and withdraw', () => {
  const two = [
    { id: 'go', label: 'Merge them', apply: { name: 'work.end', args: { workId: WK, as: 'done' } } },
    { id: 'no', label: 'Leave them' },
  ];

  it('a choose ask goes to Org with its options and recommendation; the result says what to do next', async () => {
    const t = rig(WORK, { ask: () => ({ open: 3, person: 'Sam' }) });
    const r = await t.run('ask', { kind: 'choose', line: 'Merge the 4 flagged pairs?', why: 'The export waits on it', options: two, recommend: 'go' });
    const [id, body, key] = t.calls[0].args as [string, unknown, string];
    expect(id).toMatch(/^ask_[0-9a-hjkmnp-tv-z]{16}$/);
    expect(body).toEqual({ kind: 'choose', line: 'Merge the 4 flagged pairs?', why: 'The export waits on it', options: two, recommend: 'go' });
    expect(key).toBe('toolu_1');
    expect(r.text).toBe(
      [
        `Asked (${id}). 3 asks are open for Sam across their work.`,
        'This does not wait for them. Go on only with what does not depend on the answer.',
        `Then report with wait: { line, on: { ask: "${id}" } } and end your turn.`,
        'The answer comes to you as a message. The ask waits until the person answers.',
      ].join('\n'),
    );
  });

  it("a provide ask takes text by default; an area's session is not told to report", async () => {
    const t = rig(AREA);
    const r = await t.run('ask', { kind: 'provide', line: 'Which ledger?', why: 'Nothing can start' });
    expect(t.calls[0].args[1]).toEqual({ kind: 'provide', line: 'Which ledger?', why: 'Nothing can start', accepts: 'text' });
    expect(r.text).toContain('Then end your turn.');
    expect(r.text).not.toContain('report');
  });

  it('is refused before Org without why, without a recommendation, with 1 or 5 options, and for the kinds and inputs that were cut', async () => {
    const t = rig(WORK);
    const base = { kind: 'choose', line: 'L', why: 'W', options: two, recommend: 'go' };
    for (const bad of [
      { ...base, why: undefined },
      { ...base, recommend: undefined },
      { ...base, recommend: 'other' },
      { ...base, options: two.slice(0, 1) },
      { ...base, options: [1, 2, 3, 4, 5].map((n) => ({ id: `o${n}`, label: `O${n}` })), recommend: 'o1' },
      { ...base, options: [two[0], { ...two[1], undoable: true }] },
      { ...base, kind: 'approve' },
      { ...base, kind: 'look' },
      { kind: 'provide', line: 'L', why: 'W', options: two },
    ])
      expect((await t.run('ask', bad)).failed).toBe(true);
    expect(t.calls).toEqual([]);
    // `ifLeft` and `quiet` are not inputs: the schema drops them and Org is sent neither.
    await t.run('ask', { ...base, ifLeft: { choice: 'go', at: '2h' }, quiet: true });
    expect(t.calls[0].args[1]).toEqual({ kind: 'choose', line: 'L', why: 'W', options: two, recommend: 'go' });
  });

  it('withdraw needs the reason', async () => {
    const t = rig(WORK);
    expect((await t.run('withdraw', { ask: ASK })).failed).toBe(true);
    expect(await t.run('withdraw', { ask: ASK, why: 'Found it in the docs' })).toEqual({ text: 'Withdrawn. It stays listed for the person for seven days with your reason.', failed: false });
    expect(t.calls).toEqual([{ method: 'withdraw', args: [ASK, { why: 'Found it in the docs' }, 'toolu_1'] }]);
  });

  it("Org's limit text goes to the model unchanged", async () => {
    const text = '5 asks from this work are already waiting on the person. Decide what is cheap to revisit and record it with decided; ask the rest when one closes.';
    const t = rig(WORK, { ask: refused('refused', 'too_many_open', text) });
    expect((await t.run('ask', { kind: 'provide', line: 'L', why: 'W' })).text).toBe(`not asked: ${text} (refused: too_many_open)`);
  });
});

describe('start_work, start_session, tell', () => {
  it('start_work makes the id, names its own area, and adds `said` from the turn it is in; `why` is optional', async () => {
    const t = rig(AREA, { startWork: (b) => ({ workId: b.workId, sessionId: CS2, title: 'Fix the export' }) });
    const r = await t.run('start_work', { brief: 'Fix the CSV export: totals are off by a cent.' });
    const body = t.calls[0].args[0] as { workId: string };
    expect(body).toEqual({ areaId: AR, workId: expect.stringMatching(/^wk_[0-9a-hjkmnp-tv-z]{16}$/), brief: 'Fix the CSV export: totals are off by a cent.', said: { session: CS, turn: 'turn_1' } });
    expect(r.text).toBe(`Started ${body.workId} "Fix the export" (session ${CS2}). It reports to the person itself; you are told when it finishes or needs something.`);
    await t.run('start_work', { brief: 'Another', title: 'T', why: 'It keeps coming up' });
    expect(t.calls[1].args[0]).toMatchObject({ title: 'T', why: 'It keeps coming up' });
  });

  it('start_session starts a helper under the caller, for every part', async () => {
    for (const spec of [AREA, WORK, HELPER]) {
      const t = rig(spec);
      const r = await t.run('start_session', { task: 'Dedupe batch 6' });
      const body = t.calls[0].args[0] as { sid: string };
      expect(body).toEqual({ sid: expect.stringMatching(/^cs_/), parent: CS, task: 'Dedupe batch 6' });
      expect(r.text).toBe(`Started ${body.sid} . You are woken with its last words when it ends a turn; do not poll it.`);
    }
    const t = rig(WORK, { startSession: refused('refused', 'too_many_helpers', '10 sessions you started are still open.') });
    expect((await t.run('start_session', { task: 'One more' })).text).toBe('no session started: 10 sessions you started are still open. (refused: too_many_helpers)');
    expect((await t.run('start_session', { task: 'two\nlines' })).failed).toBe(true);
  });

  it('tell says who it resolved to and how it went; the message id is the call id', async () => {
    const t = rig(WORK, { tell: () => ({ accepted: true, to: { kind: 'area', id: AR, name: 'Billing' }, delivery: 'queued' }) });
    expect((await t.run('tell', { to: AR, text: 'The export is separate work.' })).text).toBe(`Told the area's session ${AR} "Billing": queued behind what it is doing.`);
    expect(t.calls[0].args).toEqual([{ id: 'toolu_1', to: AR, text: 'The export is separate work.' }, 'toolu_1']);
    const h = rig(HELPER, { tell: () => ({ delivery: 'digest' }) });
    expect((await h.run('tell', { to: CS2, text: 'Half way.' })).text).toBe(`Told the session ${CS2}: goes in your parent's next digest.`);
    const b = rig(HELPER);
    await b.run('tell', { to: CS2, text: 'Stuck.', blocking: true });
    expect(b.calls[0].args[0]).toEqual({ id: 'toolu_1', to: CS2, text: 'Stuck.', blocking: true });
    expect((await b.run('tell', { to: 'trk_0000000000000001', text: 'T' })).text).toBe('not told: `to` is an area (ar_…), a piece of work (wk_…) or a session (cs_…)');
  });

  it('a hand-on carries `said`; with no turn to name it is refused not_said here, and Org\'s own refusal is passed on', async () => {
    const t = rig(AREA);
    const r = await t.run('tell', { to: WK, text: 'This is yours.', handOn: true });
    expect(t.calls[0].args[0]).toEqual({ id: 'toolu_1', to: WK, text: 'This is yours.', handOn: true, said: { session: CS, turn: 'turn_1' } });
    expect(r.text).toContain("The person's line went with it");
    const none = rig(AREA, {}, { turn: null });
    expect(await none.run('tell', { to: WK, text: 'T', handOn: true })).toEqual({ text: 'not told: refused not_said: this turn has no line of a person to hand on', failed: true });
    expect(none.calls).toEqual([]);
    const org = rig(AREA, { tell: refused('refused', 'not_said', 'No person said this.') });
    expect((await org.run('tell', { to: WK, text: 'T', handOn: true })).text).toBe('not told: No person said this. (refused: not_said)');
  });
});

describe('move, stop, rename, hold_to', () => {
  it('move: an area moves its work, a work only itself; the refusal for placed work is Org\'s', async () => {
    const a = rig(AREA);
    expect((await a.run('move', { work: WK, area: AR2, why: 'It is about hiring' })).text).toBe('Moved. Listed for the person with your reason and an undo.');
    expect(a.calls[0].args).toEqual([WK, { areaId: AR2, why: 'It is about hiring' }, 'toolu_1']);
    expect((await a.run('move', { area: AR2 })).failed).toBe(true);
    const w = rig(WORK, { move: refused('refused', 'user_set', 'A person placed this work.') });
    expect((await w.run('move', { area: AR2 })).text).toBe('not moved: A person placed this work. (refused: user_set)');
    expect(w.calls[0].args[0]).toBe(WK);
    expect((await w.run('move', { work: 'wk_0000000000000009', area: AR2 })).failed).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  it('stop takes a session or a piece of work and names what it stopped', async () => {
    const t = rig(WORK, { stop: () => ({ name: 'Dedupe batch 6' }) });
    expect((await t.run('stop', { target: CS2, why: 'No longer needed' })).text).toBe('Stopped "Dedupe batch 6". It keeps what it did and can be told to go on.');
    expect(t.calls[0].args).toEqual([CS2, { why: 'No longer needed' }, 'toolu_1']);
    expect((await t.run('stop', { target: AR })).failed).toBe(true);
    const a = rig(AREA);
    expect((await a.run('stop', { target: WK })).text).toBe(`Stopped the work's session ${WK}. It keeps what it did and can be told to go on.`);
  });

  it('rename goes by the id and holds an area to 80 characters; hold_to sets the line', async () => {
    const a = rig(AREA);
    expect((await a.run('rename', { name: 'Finance' })).text).toBe(`Renamed the area ${AR}.`);
    expect((await a.run('rename', { target: WK, name: 'Fix the cents' })).text).toBe(`Renamed the work ${WK}.`);
    expect((await a.run('rename', { name: 'x'.repeat(81) })).failed).toBe(true);
    expect((await a.run('rename', { target: AR2, name: 'Other' })).failed).toBe(true);
    expect(a.calls.map((c) => c.args.slice(0, 2))).toEqual([[AR, 'Finance'], [WK, 'Fix the cents']]);
    const w = rig(WORK);
    await w.run('rename', { name: 'Fix the cents' });
    await w.run('rename', { target: CS2, name: 'Batch 6' });
    expect((await w.run('rename', { target: AR, name: 'Finance' })).text).toBe(`not renamed: an area is renamed by its own session; tell it (${AR}) what the name should be`);
    expect(w.calls.map((c) => c.args[0])).toEqual([WK, CS2]);
    expect(await a.run('hold_to', { line: 'Close by the 5th' })).toEqual({ text: 'Set.', failed: false });
    expect(a.calls.at(-1)).toEqual({ method: 'holdTo', args: [AR, { heldTo: 'Close by the 5th' }, 'toolu_1'] });
  });
});

describe('notes_read and notes_edit', () => {
  const notes = { rev: 4, text: 'Close is on the 5th.\nSam signs off.', spans: [{ from: 2, to: 2, by: 'usr_1' }] };

  it('notes_read answers the notes in a data block, with the revision and the person\'s lines; any part reads', async () => {
    const t = rig(HELPER, { notes: () => notes });
    const r = await t.run('notes_read');
    expect(r.text).toMatch(/^Revision 4\. Written by a person \(a change to these becomes an ask, it is not made\): lines 2-2\.\n<(data_[0-9a-f]{8}) what="notes of the area">\nClose is on the 5th\.\nSam signs off\.\n<\/\1>$/);
    expect(t.calls).toEqual([{ method: 'notes', args: [AR] }]);
  });

  it('notes_edit replaces text that occurs once, saves against the revision read, and appends for an empty old', async () => {
    const t = rig(AREA, { notes: () => notes, saveNotes: () => ({ rev: 5 }) });
    expect((await t.run('notes_edit', { old: 'the 5th', new: 'the 6th' })).text).toBe('Saved revision 5.');
    expect(t.calls[1]).toEqual({ method: 'saveNotes', args: [AR, { baseRev: 4, text: 'Close is on the 6th.\nSam signs off.' }, 'toolu_1'] });
    await t.run('notes_edit', { old: '', new: 'Audit in March.' });
    expect(t.calls.at(-1)!.args[1]).toEqual({ baseRev: 5, text: 'Close is on the 6th.\nSam signs off.\nAudit in March.' });
    expect((await t.run('notes_edit', { old: 'nowhere', new: 'x' })).text).toContain('`old` is not in the notes as last read');
    expect((await t.run('notes_edit', { old: 's', new: 'x' })).text).toMatch(/`old` occurs \d+ times/);
  });

  it("a change to a person's lines becomes an ask and the result says not to retry; a conflict says to read again", async () => {
    const asked = rig(AREA, { notes: () => notes, saveNotes: refused('refused', 'asked', 'Asked.') });
    expect(await asked.run('notes_edit', { old: 'Sam signs off.', new: 'Ana signs off.' })).toEqual({
      text: "These are a person's lines: the change was not made. It became an ask to them and applies if they take it. Do not retry it.",
      failed: false,
    });
    const stale = rig(AREA, { notes: () => notes, saveNotes: refused('conflict', 'conflict', 'Stale.') });
    expect((await stale.run('notes_edit', { old: 'the 5th', new: 'the 6th' })).text).toBe('notes not edited: the notes changed since you read them; notes_read them again, then edit');
  });
});

describe('list_work and add_result', () => {
  const overview = {
    now: '2026-12-16T14:05:00Z',
    zone: 'Europe/Lisbon',
    person: 'Sam',
    asksOpen: 2,
    area: { id: AR, name: 'Billing', heldTo: 'Invoices go out on the 1st' },
    work: [
      { id: WK, title: 'Fix the rounding', sessionId: CS, state: 'working' as const, aim: 'Totals match', stands: 'Half done', next: 'The tests', hearNextAt: '2026-12-17T09:00:00Z', asks: [{ id: ASK, line: 'Merge the 4 flagged pairs?' }], helperCount: 1, helpers: [{ id: CS2, title: 'Dedupe batch 6', status: 'working', lastWords: 'Half way.\nMore.' }] },
    ],
    helpers: [{ id: CS2, title: 'Look up the ledger', status: 'idle', lastWords: 'It is ledger B.' }],
    areas: [{ id: AR2, name: 'Hiring', heldTo: 'Two engineers by March' }],
  };

  it("an area's session gets its work, its helpers and the person's other areas, inside one data block", async () => {
    const t = rig(AREA, { overview: () => overview });
    const r = await t.run('list_work', { state: 'working' });
    expect(t.calls).toEqual([{ method: 'overview', args: [{ state: 'working', limit: 50 }] }]);
    const m = r.text.match(/^It is Wed 16 Dec 2026 14:05, Europe\/Lisbon\.\n<(data_[0-9a-f]{8})>\n([\s\S]*)\n<\/\1>$/);
    expect(m?.[2]).toBe(
      [
        `Area: ${AR} "Billing". Held to: "Invoices go out on the 1st".`,
        'Asks open for the person: 2.',
        'Work, in the order the person sees it:',
        `${WK} "Fix the rounding" [working] (session ${CS}). Aim: "Totals match". Stands: "Half done". Next: "The tests". Hear next: Thu 17 Dec 09:00. Helpers: 1.`,
        `  Open asks: ${ASK} "Merge the 4 flagged pairs?".`,
        'Your helpers:',
        `  ${CS2} "Look up the ledger" (idle): "It is ledger B.".`,
        "The person's other areas:",
        `  ${AR2} "Hiring". Held to: "Two engineers by March".`,
      ].join('\n'),
    );
  });

  it("a work's session gets its work with asks and helpers; a helper itself, its parent and what it started", async () => {
    const w = rig(WORK, { overview: () => ({ ...overview, helpers: undefined, areas: undefined }) });
    const text = (await w.run('list_work')).text;
    expect(text).toContain(`${WK} "Fix the rounding" [working] (session ${CS}). Aim: "Totals match".`);
    expect(text).toContain(`  Helper: ${CS2} "Dedupe batch 6" (working): "Half way.".`);
    expect(text).not.toContain('other areas');
    const h = rig(HELPER, { overview: () => ({ self: { id: CS, title: 'Dedupe batch 6', status: 'working' }, parent: { id: CS2, title: 'Fix the rounding' }, helpers: [] }) });
    expect((await h.run('list_work')).text).toContain(`You: ${CS} "Dedupe batch 6" (working).\nYour parent: ${CS2} "Fix the rounding".\nYou started no sessions.`);
  });

  it("only an area's session names another area; a long list is cut with the way to narrow it", async () => {
    const w = rig(WORK);
    expect((await w.run('list_work', { area: AR2 })).failed).toBe(true);
    expect(w.calls).toEqual([]);
    const a = rig(AREA, { overview: () => ({ work: Array.from({ length: 900 }, (_, i) => ({ id: WK, title: `Work ${i} ${'x'.repeat(100)}` })) }) });
    const r = await a.run('list_work', { area: AR2, limit: 200 });
    expect(a.calls[0].args).toEqual([{ area: AR2, limit: 200 }]);
    expect(r.text).toMatch(/\n\[cut: narrow with state or limit\]\n<\/data_[0-9a-f]{8}>$/);
    expect(r.text.length).toBeLessThan(60_200);
  });

  it('add_result takes the kinds page and table, and answers the id', async () => {
    const t = rig(HELPER, { addResult: (id) => ({ resultId: id }) });
    const r = await t.run('add_result', { kind: 'table', ref: 'out/pairs.csv', title: 'Flagged pairs' });
    const [id, body] = t.calls[0].args as [string, unknown];
    expect(body).toEqual({ sid: CS, kind: 'table', ref: 'out/pairs.csv', title: 'Flagged pairs' });
    expect(r.text).toBe(`Added the result ${id}.`);
  });
});
