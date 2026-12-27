// The rule a turn's silence follows (silence.ts, design 028 5.4), and what
// Slack is posted of a turn no person is in: nothing until its end is known,
// then all of it in order, or none.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent, TaskRecord } from './harness/types.js';
import { Silence } from './silence.js';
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
    return s.ended(failed);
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
    expect(turn(false, [say(SILENT)], true)).toBe(false);
  });

  it('SILENT after the summary’s reminder is not the reply: words said before it count', () => {
    const s = new Silence();
    const run = (last: string) => {
      s.sent(false, false);
      s.began();
      s.event(say(last));
      expect(s.asked('Keep the summary.', last)).toBe('Keep the summary.');
      s.event(say(SILENT));
      return s.ended(false);
    };
    expect(run('The build broke.')).toBe(false);
    expect(run('')).toBe(true);
  });

  it('a turn the harness starts itself is a person’s when an unread message was, else as the turn before it', () => {
    const s = new Silence();
    const own = () => (s.began(), s.event(say('Looked.')), s.event(say(SILENT)), s.ended(false));
    s.sent(false, false);
    expect(own()).toBe(true);
    expect(own()).toBe(true); // its background subagent ended
    s.began();
    s.sent(true, true);
    s.ended(false);
    expect(own()).toBe(false); // it answers the person's message
    expect(own()).toBe(false);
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

  async function woken() {
    const T = await import('./api/testing.js');
    const rec: unknown[] = [];
    const t = T.fakeSession(rec);
    const send = async (text: string, from?: typeof FROM_CHILD) => {
      const p = t.sess.send(text, from ? undefined : 'U1', [], from ? undefined : true, from);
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
    expect(all.some((s) => s.startsWith('1 subagent'))).toBe(true);
  });

  it('that one was stopped, though it ended with SILENT', async () => {
    const { T, t } = await woken();
    await t.feed(T.first(), ...T.text('0', SILENT), { t: 'turn_ended', reason: 'interrupted' } as HarnessEvent);
    expect(t.rec.some((r) => JSON.stringify(r).includes('⏹ interrupted'))).toBe(true);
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
    void sess.postCard({ blocks: [{ type: 'markdown', text: 'numbers' }], text: 'numbers' } as never).then(() => (sent = true));
    await t.settle();
    expect(sent).toBe(true);
    expect(posted()).not.toContain('Here it is.');
    await t.feed(T.done());
    expect(posted()).toContain('Here it is.');
  });
});
