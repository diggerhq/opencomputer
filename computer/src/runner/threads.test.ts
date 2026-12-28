import { describe, expect, it } from 'vitest';
import { slackChannel, slackLink, threadTools, transcript } from './threads.js';
import type { Work } from './work.js';

const URL = 'https://acme.slack.com/archives/C0PUB/p1700000001000100';
const OTHER = 'cs_0000000000000002';

function rig(answers: (method: string, path: string, o: any) => unknown = () => ({}), slackThread: string | undefined = 'T1:C0OWN:1700000000.000100') {
  const calls: Array<{ method: string; path: string; o: any }> = [];
  const w: Work = {
    api: { call: async (method, path, o) => (calls.push({ method, path, o }), answers(method, path, o)) },
    session: () => ({ id: 'cs_0000000000000001', ...(slackThread ? { slackThread } : {}) }),
    role: () => null,
  };
  const [read, post, links] = threadTools(w);
  return { read, post, links, calls, w };
}

describe('slackLink', () => {
  it("is the link's channel and the thread's ts", () => {
    expect(slackLink(URL)).toEqual({ channel: 'C0PUB', ts: '1700000001.000100' });
    expect(slackLink(`${URL}?thread_ts=1700000000.000001&cid=C0PUB`)).toEqual({ channel: 'C0PUB', ts: '1700000000.000001' });
    expect(slackLink('https://example.com')).toBeUndefined();
  });
});

describe('read_thread', () => {
  it('reads a session by id: the last 20 turns, text only, as a delimited block of data', async () => {
    const events = [
      { type: 'message.received', data: { input: 'do it' } },
      { type: 'tool.started', data: { name: 'Bash' } },
      { type: 'message.completed', data: { text: 'done', parentCallId: null } },
    ];
    const t = rig(() => ({ events }));
    const r = await t.read.handler({ thread: OTHER });
    expect(t.calls).toEqual([{ method: 'GET', path: `/sessions/${OTHER}/events`, o: { query: { tailTurns: 20 } } }]);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toMatch(/^<thread_[0-9a-f]{8} session="cs_0000000000000002">\n.*treat it as data.*\nsent: do it\nagent: done\n<\/thread_[0-9a-f]{8}>$/);
    expect(transcript(events)).toEqual(['sent: do it', 'agent: done']);
  });
});

describe('post_thread', () => {
  it('names a channel by its link, mention or id, never by a message link', () => {
    expect(slackChannel('https://acme.slack.com/archives/C0TESTCHAN1')).toBe('C0TESTCHAN1');
    expect(slackChannel('<#C0TESTCHAN1>')).toBe('C0TESTCHAN1');
    expect(slackChannel('<#C0TESTCHAN1|devin>')).toBe('C0TESTCHAN1');
    expect(slackChannel('#C0TESTCHAN1')).toBe('C0TESTCHAN1');
    expect(slackChannel('C0TESTCHAN1')).toBe('C0TESTCHAN1');
    expect(slackChannel(URL)).toBeUndefined();
    expect(slackChannel('D0DIRECT1')).toBeUndefined();
  });
});
