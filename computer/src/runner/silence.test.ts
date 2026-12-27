// The rule a turn's silence follows (silence.ts, design 028 5.4), and what
// Slack is posted of a turn no person is in: nothing until its end is known,
// then all of it in order, or none.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent, TaskRecord } from './harness/types.js';
import { attends } from './not-the-persons.js';
import { Silence, Unmarking, unmarked } from './silence.js';
import { SILENT } from './system-prompt.js';

vi.mock('./harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const say = (delta: string): HarnessEvent => ({ t: 'text', delta });
const TOOL: HarnessEvent = { t: 'tool', id: 't1', name: 'Bash', input: {} };
const HIDDEN: HarnessEvent = { t: 'tool', id: 't2', name: 'mcp__calvin__page_edit', input: {} };

describe('Silence: the rule', () => {
  const turn = (person: boolean, events: HarnessEvent[], failed = false) => {
    const s = new Silence();
    s.sent(person, false);
    s.began();
    for (const e of events) s.event(e);
    return s.ended(failed).silent;
  };

  it('a turn a person is in: silent only when it said SILENT and nothing else, and did nothing they saw', () => {
    expect(turn(true, [say(` ${SILENT}\n`)])).toBe(true);
    expect(turn(true, [HIDDEN, say(SILENT)])).toBe(true);
    expect(turn(true, [say('Done.'), HIDDEN, say(SILENT)])).toBe(false);
    expect(turn(true, [TOOL, say(SILENT)])).toBe(false);
    expect(turn(true, [])).toBe(false);
  });

  it('a turn no person is in: silent when its last text is SILENT and nothing else, whatever came before', () => {
    expect(turn(false, [say('Checking.'), TOOL, say(SILENT)])).toBe(true);
    expect(turn(false, [TOOL, say(`Nothing new.\n\n${SILENT}`)])).toBe(false);
    expect(turn(false, [say(SILENT), say('The build broke.')])).toBe(false);
    expect(turn(false, [say('Checking.'), TOOL])).toBe(false);
    expect(turn(false, [say('The build broke.'), HIDDEN, say(SILENT)])).toBe(false); // words with no step after them are the reply
    expect(turn(false, [say('Checking.'), TOOL, HIDDEN, say(SILENT)])).toBe(true);
    expect(turn(false, [say(SILENT)], true)).toBe(false);
  });

  it('words before a call that only tells of the work, or shows something itself, are still the reply', async () => {
    const call = (name: string): HarnessEvent => ({ t: 'tool', id: 't3', name: `mcp__calvin__${name}`, input: {} });
    for (const name of ['mark_ready', 'add_result', 'propose_done', 'need_you', 'send_file', 'post_card']) {
      expect(turn(false, [TOOL, say('The build broke.'), call(name), HIDDEN, say(SILENT)]), name).toBe(false);
      expect(turn(false, [say('Checking.'), TOOL, call(name), HIDDEN, say(SILENT)]), name).toBe(true);
    }
    const s = new Silence();
    s.sent(false, false);
    s.began();
    for (const e of [say('The build broke.'), call('mark_ready')]) s.event(e);
    await s.asked(Promise.resolve('Keep the summary.'), '');
    s.event(say(SILENT));
    expect(s.ended(false).silent).toBe(false);
  });

  it('SILENT after the summary’s reminder is not the reply: words said before it count', async () => {
    const s = new Silence();
    const run = async (last: string) => {
      s.sent(false, false);
      s.began();
      s.event(say(last));
      expect(await s.asked(Promise.resolve('Keep the summary.'), last)).toBe('Keep the summary.');
      s.event(say(SILENT));
      return s.ended(false).silent;
    };
    expect(await run('The build broke.')).toBe(false);
    expect(await run('')).toBe(true);
  });

  it('a reminder that comes after its turn was stopped says nothing of the next', async () => {
    const s = new Silence();
    s.sent(false, false);
    s.began();
    s.event(say('The build broke.'));
    let remind!: (ask: string) => void;
    const asked = s.asked(new Promise((r) => (remind = r)), 'The build broke.');
    s.ended(true);
    s.sent(false, false);
    s.began();
    remind('Keep the summary.');
    await asked;
    s.event(say(SILENT));
    expect(s.ended(false).silent).toBe(true);
  });

  it('refused for credits is not the agent’s silence, though Slack shows nothing of it', () => {
    const s = new Silence();
    s.sent(true, false);
    s.began();
    s.event({ t: 'limit', kind: 'credits' } as HarnessEvent);
    expect(s.ended(false)).toEqual({ silent: false, hidden: true });
  });

  it('a turn the harness starts itself is a person’s when an unread message was, else as the turn before it', () => {
    const s = new Silence();
    const own = () => (s.began(), s.event(say('Looked.')), s.event(TOOL), s.event(say(SILENT)), s.ended(false).silent);
    s.sent(false, false);
    expect(own()).toBe(true);
    expect(own()).toBe(true); // its background subagent ended
    s.began();
    s.sent(true, true);
    s.ended(false);
    expect(own()).toBe(false); // it answers the person's message
    expect(own()).toBe(false);
    s.began();
    s.sent(true, true);
    s.ended(false);
    s.sent(false, false); // another thread's report, before the turn that reads both
    expect(own()).toBe(false);
  });

  it('who brings a person into a turn: a person, a thread’s own task, and what the platform sends a person’s actor', () => {
    const by = (id: string, via: string) => ({ id, name: id, via: via as never, client: null });
    const thread = by('cs_0000000000000009', 'agent');
    const platform = by('platform', 'system');
    const later = { first: false, actor: false };
    expect(attends(undefined, later)).toBe(true);
    expect(attends(by('user_1', 'web'), later)).toBe(true);
    expect(attends(thread, later)).toBe(false);
    expect(attends(thread, { first: true, actor: false })).toBe(true);
    expect(attends(platform, { first: true, actor: false })).toBe(false); // a schedule's run
    expect(attends(platform, { first: false, actor: true })).toBe(true);
  });

  it('SILENT at either end is never shown, however the text is split as it streams', () => {
    for (const whole of [SILENT, `${SILENT}\nDone.`, `Done.\n\n${SILENT}`, `Done.\n${SILENT}\n`, 'a < b, <b>c</b> <no', `Not ${SILENT} here.`]) {
      for (let size = 1; size <= whole.length; size++) {
        const u = new Unmarking();
        let shown = '';
        for (let i = 0; i < whole.length; i += size) shown += u.push(whole.slice(i, i + size));
        shown += u.push('', true);
        expect(shown.trimEnd(), `${JSON.stringify(whole)} by ${size}`).toBe(unmarked(whole).trimEnd());
      }
    }
  });
});

describe('Session: what Slack is posted of a turn no person is in', () => {
  const CHILD = 'cs_0000000000000009';
  const FROM_CHILD = { actor: { id: CHILD, name: CHILD, via: 'agent' as never, client: null } };

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  });
  afterEach(() => void vi.useRealTimers());

  async function woken(o: { fresh?: boolean } = {}) {
    const T = await import('./api/testing.js');
    const rec: unknown[] = [];
    const t = T.fakeSession(rec, o);
    const send = async (text: string, from?: typeof FROM_CHILD, mentioned = true) => {
      const p = t.sess.send(text, from ? undefined : 'U1', [], from ? undefined : mentioned, from);
      await t.settle();
      await p;
    };
    await send('a report', FROM_CHILD);
    /** What the thread shows, in order: each message's text, a card as its title, a posted message as its text. */
    const posted = () =>
      (rec as { slack?: string; args: any }[]).flatMap((r) => {
        if (!r.slack?.startsWith('chat.') || r.slack === 'chat.delete') return [];
        const chunks = (r.args.chunks ?? []).map((c: any) => c.text ?? c.title).filter(Boolean);
        return chunks.length ? chunks : r.args.text ? [r.args.text] : [];
      });
    return { T, t, send, posted, sess: t.sess };
  }
  const started: TaskRecord = { t: 'task', id: 'a1', state: 'started', title: 'look around' } as TaskRecord;

  it('nothing of a silent one: not its words, its steps, its subagents or its later messages', async () => {
    const { T, t, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'), ...T.tool('t1', 'Bash', { command: 'ls' }), started, T.result('t1', 'ok'));
    await t.feed(T.first(), ...T.text('1', 'Still nothing.'), ...T.tool('t2', 'Bash', { command: 'ls' }), T.result('t2', 'ok'));
    await t.feed(T.first(), ...T.text('2', SILENT), T.done());
    await t.feed({ ...started, state: 'done' } as TaskRecord);
    expect(posted()).toEqual([]);
  });

  it('all of one that spoke, in order, once it ends', async () => {
    const { T, t, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'), started);
    await t.feed(T.first(), ...T.text('1', 'The build broke.'));
    expect(posted()).toEqual([]);
    await t.feed(T.done());
    const all = posted();
    expect(all.indexOf('Let me check.')).toBeGreaterThanOrEqual(0);
    expect(all.indexOf('The build broke.')).toBeGreaterThan(all.indexOf('Let me check.'));
    const panel = all.findIndex((s) => s.startsWith('1 subagent'));
    expect(panel).toBeGreaterThan(all.indexOf('Let me check.'));
    expect(panel).toBeLessThan(all.indexOf('The build broke.'));
  });

  it('that one was stopped, though it ended with SILENT', async () => {
    const { T, t, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'), ...T.tool('t1', 'Bash', { command: 'ls' }), T.result('t1', 'ok'));
    await t.feed(T.first(), ...T.text('1', SILENT), { t: 'turn_ended', reason: 'interrupted' } as HarnessEvent);
    expect(t.rec.some((r) => JSON.stringify(r).includes('⏹ interrupted'))).toBe(true);
    expect(posted()).toContain('Let me check.');
    expect(posted().join()).not.toContain(SILENT);
  });

  it('as it comes from when a person writes into it', async () => {
    const { T, t, send, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'));
    expect(posted()).toEqual([]);
    await send('how is it going?');
    expect(posted()).toContain('Let me check.');
    await t.feed(T.first(), ...T.text('1', 'Nearly there.'));
    expect(posted()).toContain('Nearly there.');
  });

  it('a card it sends goes out at once, and does not wait for the turn that waits for it', async () => {
    const { T, t, sess, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Here it is.'));
    let sent = false;
    const spec = { root: 'c', elements: { c: { type: 'Card', props: { title: 'Numbers' }, children: [] } } };
    void sess.postCard(spec as never).then((r) => (sent = r.ok));
    await t.settle();
    expect(sent).toBe(true);
    expect(JSON.stringify(t.rec)).toContain('Numbers');
    expect(posted()).not.toContain('Here it is.');
    await t.feed(T.done());
    expect(posted()).toContain('Here it is.');
  });

  it('as it comes, of the first turn of a thread another thread started', async () => {
    const { T, t, posted } = await woken({ fresh: true });
    await t.feed(T.first(), ...T.text('0', 'On it.'));
    expect(posted()).toContain('On it.');
  });

  it('as it comes from when a person presses a button in it', async () => {
    const { T, t, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'May I?'));
    t.gate('Bash', { command: 'rm x' }, 'g1', 'command');
    await t.settle();
    await t.press('allow');
    await t.feed(T.first(), ...T.text('1', 'Removed.'));
    expect(posted()).toContain('Removed.');
  });

  it('nothing yet when a person writes to someone else there', async () => {
    const { T, t, send, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'));
    await send('lunch?', undefined, false);
    expect(posted()).not.toContain('Let me check.');
  });

  it('what it said so far when the runner goes before it ends', async () => {
    const { T, t, sess, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'Let me check.'), started);
    await t.feed(T.first(), ...T.text('1', 'The build broke.'));
    let out = false;
    void sess.end().then(() => (out = true));
    await t.settle();
    expect(out).toBe(true);
    expect(posted()).toEqual(expect.arrayContaining(['Let me check.', 'The build broke.']));
  });

  it('all of one that just ended when the runner goes, before it lets it', async () => {
    const { T, t, sess, posted } = await woken();
    await t.feed(T.first(), ...T.text('0', 'The build broke.'));
    let atExit: string[] | undefined;
    // Straight after the event that ends the turn: its posts are on their way, not out.
    const { endTurn } = sess as unknown as { endTurn(): void };
    endTurn.call(sess);
    expect(posted()).toEqual([]);
    void sess.end().then(() => (atExit = posted()));
    await t.settle();
    expect(atExit).toContain('The build broke.');
  });

  it('its age counted from when it was released, so Slack’s lag is not the turn’s length', async () => {
    const { T, t } = await woken();
    const { textQueuedSince } = await import('./surface-meter.js');
    const set = vi.spyOn(textQueuedSince, 'set');
    await t.feed(T.first(), ...T.text('0', 'The build broke.'));
    await t.settle(120_000);
    const released = performance.now();
    await t.feed(T.done());
    expect(set).toHaveBeenCalled();
    for (const [, since] of set.mock.calls) expect(since).toBeGreaterThanOrEqual(released);
  });
});
