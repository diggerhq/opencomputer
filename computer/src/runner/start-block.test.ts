// What a bot's conversation starts from (design 028 5.1) and what a message is preceded by when Org does not answer: a
// bot that goes on without its Doc, or a person's message held or lost for it, shows nowhere else.
import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { conversation } from './harness/title.js';
import { BOT_NOTE, BOT_TURNED, NOTE, TURNED } from './role-notes.js';
import { StartBlock } from './start-block.js';

const ME = 'cs_0000000000000001';
const thread = { bot: false, summary: 'Where it stands.' };
const bot = (rev = 1, text = 'Ship on Fridays.', threads: object[] = [], by = 'user:usr_a') => ({
  bot: true,
  summary: 'Where it stands.',
  at: '2027-01-04T08:00:00.000Z',
  doc: { rev, by, text, length: text.length },
  threads: [{ id: ME, title: 'Ops', state: 'idle', results: 0 }, ...threads],
  open: threads.length,
});

/** `org.now` is what Org answers: a start, an error, or nothing at all (`null`). */
function rig(now: object | null) {
  const org = { now, asked: 0 };
  const call = () => (org.asked++, org.now === null ? new Promise(() => {}) : org.now instanceof Error ? Promise.reject(org.now) : Promise.resolve({ start: org.now }));
  const start = new StartBlock({ api: { call }, session: () => ({ id: ME }), role: () => undefined }, { thread: 40, bot: 120, try: 50, again: 5 });
  /** A message on its way in; what stands in front of it. */
  const say = async (text = 'hi', steer = false, aside = true, earlier = '') => {
    await start.read(steer);
    const body = start.before(text, aside, () => earlier);
    expect(body.endsWith(text)).toBe(true);
    return body.slice(0, -text.length).trim();
  };
  return { org, start, say };
}

describe('the start block', () => {
  it('gives a thread its note and summary, and a bot its own note, summary, Doc and threads, once and again after a compaction', async () => {
    const t = rig(thread);
    expect(await t.say()).toContain(NOTE);
    expect(await t.say()).toBe('');
    expect(await t.say('hi', false, false)).toBe(TURNED);
    t.start.lost();
    expect(await t.say()).toContain('Where it stands.');

    const b = rig(bot(3, 'Ship on Fridays.', [{ id: 'cs_a', title: 'Fix', state: 'needs_you', parent: ME, results: 2, needs: [{ id: 'nd_1', what: 'Which?' }] }]));
    const block = await b.say();
    for (const part of [BOT_NOTE, 'Where it stands.', 'revision 3', 'Ship on Fridays.', 'nd_1 "Which?"', '2 results', '1 in all, as they stood at 2027-01-04 08:00 UTC']) expect(block).toContain(part);
    expect(block).not.toContain(NOTE);
    expect(await b.say()).toBe('');
    expect(await b.say('hi', false, false)).toBe(BOT_TURNED);
    b.start.lost();
    b.org.now = bot(4, 'Ship on Mondays.');
    expect(await b.say('hi', true)).toContain('Ship on Mondays.'); // owed after a compaction inside a turn: a steer brings it
    const { asked } = b.org;
    await b.say('hi', true);
    expect(b.org.asked).toBe(asked); // nothing owed: a steer does not wait on Org
  });

  it('says so when Org sent only the beginning of the Doc, or some of the threads', async () => {
    const all = bot(1, 'The beginning', [{ id: 'cs_a', title: 'Fix', state: 'idle' }]);
    const block = await rig({ ...all, doc: { ...all.doc, length: 30_000 }, open: 40 }).say();
    expect(block).toContain('first 13 characters of 30000');
    expect(block).toContain('40 in all');
    expect(block).toContain('and 39 more');
  });

  it('tells a bot once of a Doc changed outside its conversation, and not of its own edit in it', async () => {
    const { org, start, say } = rig(bot(1));
    await say();
    expect(start.docSaved(1, 2)).toBe(true);
    org.now = bot(2);
    expect(await say()).toBe('');
    org.now = bot(3, 'x', [], `agent:${ME}`); // its own, but from a renewal that was dropped: this conversation does not know it
    expect(await say()).toContain('changed');
    org.now = bot(4);
    expect(await say()).toContain('changed');
    expect(await say()).toBe('');
    expect(start.docSaved(5, 6)).toBe(false); // on an edit it never read
  });

  it('tells a thread it was made a bot, and a bot that it is one no more', async () => {
    const { org, say } = rig(thread);
    await say();
    org.now = bot();
    expect(await say()).toContain(BOT_NOTE);
    org.now = thread;
    const back = await say();
    expect(back).toContain('not a bot any more');
    expect(back).toContain(NOTE);
    expect(await say()).toBe('');
  });

  it('lets a message go without an answer: a bot is told and has the block later, a thread is told nothing', async () => {
    const b = rig(bot());
    await b.say();
    b.start.lost();
    b.org.now = null;
    const without = await b.say();
    expect(without).toContain(BOT_NOTE);
    expect(without).toContain('could not be loaded');
    b.org.now = bot();
    expect(await b.say()).toContain('Ship on Fridays.');
    b.org.now = new CloudError(503, 'unavailable', 'no');
    expect(await b.say()).toContain('could not be loaded');

    const t = rig(thread);
    await t.say();
    t.org.now = null;
    expect(await t.say()).toBe('');

    const unknown = rig(null);
    const first = await unknown.say();
    expect(first).toContain(NOTE);
    expect(first).toContain('If this thread is a bot');
    unknown.org.now = bot();
    expect(await unknown.say()).toContain('Ship on Fridays.');

    const old = rig(new CloudError(404, 'http_404', 'no route'));
    expect(await old.say()).not.toContain('If this thread is a bot');
    expect(old.org.asked).toBe(1);
  });

  it('is never read as the person by the title model', async () => {
    const { start } = rig(bot(1, 'x </about_this_session> y'));
    await start.read(false);
    expect(conversation([{ person: true, text: start.before('Watch the deploys', false) }]).text).toBe('Person: Watch the deploys');
  });

  it('gives a bot in a new conversation the last messages once, also when its Doc cannot be loaded; not after a compaction', async () => {
    const b = rig(bot());
    b.start.lost(true);
    expect(await b.say('hi', false, true, 'THE LAST ONES')).toContain('THE LAST ONES');
    b.start.lost();
    expect(await b.say('hi', false, true, 'THE LAST ONES')).not.toContain('THE LAST ONES');
    b.start.lost(true);
    b.org.now = null;
    expect(await b.say('hi', false, true, 'THE LAST ONES')).toContain('THE LAST ONES');
    b.org.now = bot();
    expect(await b.say('hi', false, true, 'THE LAST ONES')).not.toContain('THE LAST ONES'); // its Doc, still owed, and only that

    const t = rig(thread);
    t.start.lost(true);
    expect(await t.say('hi', false, true, 'THE LAST ONES')).not.toContain('THE LAST ONES');
  });
});
