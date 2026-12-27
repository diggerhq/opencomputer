// What a bot's conversation starts from (design 028 5.1) and what a message is preceded by when Org does not answer: a
// bot that goes on without its Doc, or a person's message held or lost for it, shows nowhere else.
import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { conversation } from './harness/title.js';
import { BOT_NOTE, NOTE, TURNED } from './role-notes.js';
import { DOC_MAX, StartBlock } from './start-block.js';

const ME = 'cs_0000000000000001';
const thread = { bot: false, summary: 'Where it stands.' };
const bot = (rev = 1, text = 'Ship on Fridays.', threads: object[] = []) => ({ bot: true, summary: 'Where it stands.', doc: { rev, text }, threads: [{ id: ME, title: 'Ops', state: 'idle' }, ...threads] });

/** `org.now` is what Org answers: a start, an error, or nothing at all (`null`). */
function rig(now: object | null) {
  const org = { now, asked: 0 };
  const call = () => (org.asked++, org.now === null ? new Promise(() => {}) : org.now instanceof Error ? Promise.reject(org.now) : Promise.resolve({ start: org.now }));
  const start = new StartBlock({ api: { call }, session: () => ({ id: ME }), role: () => undefined }, { thread: 40, bot: 120, try: 50, again: 5 });
  /** A message on its way in; what stands in front of it. */
  const say = async (text = 'hi', steer = false, aside = true) => {
    await start.read(steer);
    const body = start.before(text, aside);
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

    const b = rig(bot(3, 'Ship on Fridays.', [{ id: 'cs_b', title: 'Idle', state: 'idle' }, { id: 'cs_a', title: 'Fix', state: 'needs_you', parent: ME, needs: [{ id: 'nd_1', what: 'Which?' }] }]));
    const block = await b.say();
    for (const part of [BOT_NOTE, 'Where it stands.', 'revision 3', 'Ship on Fridays.', 'nd_1 "Which?"']) expect(block).toContain(part);
    expect(block).not.toContain(NOTE);
    expect(block.indexOf('cs_a')).toBeLessThan(block.indexOf('cs_b'));
    expect(await b.say()).toBe('');
    b.start.lost();
    b.org.now = bot(4, 'Ship on Mondays.');
    expect(await b.say('hi', true)).toContain('Ship on Mondays.'); // owed after a compaction inside a turn: a steer brings it
    const { asked } = b.org;
    await b.say('hi', true);
    expect(b.org.asked).toBe(asked); // nothing owed: a steer does not wait on Org
  });

  it('cuts a Doc too long for the block, and says where the rest is', async () => {
    const block = await rig(bot(1, `${'a'.repeat(DOC_MAX)}TAIL`)).say();
    expect(block).not.toContain('TAIL');
    expect(block).toContain(`first ${DOC_MAX} characters of ${DOC_MAX + 4}`);
  });

  it('tells a bot once of a Doc changed by someone else, and not of its own edit', async () => {
    const { org, start, say } = rig(bot(1));
    await say();
    org.now = bot(2);
    start.docSaved(1, 2);
    expect(await say()).toBe('');
    org.now = bot(3);
    expect(await say()).toContain('changed');
    expect(await say()).toBe('');
    org.now = bot(5);
    start.docSaved(4, 5); // on a revision it never read
    expect(await say()).toContain('changed');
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
});
