// What a person says in Slack, through the API as the gateway sends it, to a real Session over a scripted harness and
// a Slack client that logs every call: the typed form, beside the one Slack's own message is until host protocol 10.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Sender9, TypedInput9 } from '../../contracts/host/input.js';
import { openLog, tempSession } from '../api/testing.js';
import type { JournalEvent } from '../protocol.js';

vi.mock('./harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('./harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const ANN: Sender9 = { id: 'U1', name: 'Ann' };
const BOB: Sender9 = { id: 'U2', name: 'Bob' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

type Rec = { slack?: string; args?: Record<string, unknown>; harness?: string; v?: { text: string; how: string } };

async function world(o: { refusal?: string; fresh?: boolean; scopes?: string[] } = {}) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-12-28T00:00:00Z') });
  const T = await import('./api/testing.js');
  const { SessionApi } = await import('./api/api.js');
  const { PersonInput } = await import('./person-input.js');
  const { Ordered } = await import('./ordered.js');
  const all: Rec[] = [];
  const t = T.fakeSession(all as unknown[], o);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const fetched: unknown[] = [];
  const people = new PersonInput({ take: () => t.sess, refusal: () => o.refusal, fetch: async (files) => (fetched.push(files), []) });
  const ordered = new Ordered(20_000);
  const api = new SessionApi(log, t.sess, { owner: OWNER, ownerSlackId: 'U1', suspend: () => {}, said: (text, input, from) => ordered.run(() => people.handle(text, input, from)) });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  let n = 0;
  const actor = (id: string) => ({ actor: { id: id === 'U1' ? 'usr_ann' : `slack:T1:${id}`, name: id, via: 'slack' as const, client: null }, member: null });
  const call = async (method: string, params: object, sender: string, input: object) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, { ...actor(sender), input: { authority: sender === 'U1' ? 'owner' : 'driver', ...input } } as never);
    await t.settle();
    return p;
  };
  return {
    T, t, people, fetched, api,
    sessionId: tmp.sessionId,
    typed: (input: Exclude<TypedInput9, { kind: 'answer' }>) => call('turns.send', { input: input.original, turnId: `tn_00000000000${++n}` }, input.sender.id, { as: 'typed', input }),
    message: (original: string, over: Partial<Extract<TypedInput9, { kind: 'message' }>> = {}) => {
      const sender = { ...ANN, addressed: true, ...over.sender };
      return call('turns.send', { input: original, turnId: `tn_00000000000${++n}` }, sender.id, { as: 'typed', input: { kind: 'message', original, text: `[header]\n${original}`, ...over, sender } });
    },
    old: (text: string, turn: object = {}) => call('turns.send', { input: text, turnId: `tn_00000000000${++n}` }, 'U1', { as: 'slack-turn', turn: { userId: 'U1', ts: '9.9', mentioned: true, ...turn } }),
    answer: (askId: string, value: string, sender: Sender9) => call('asks.answer', { askId }, sender.id, { as: 'typed', input: { kind: 'answer', askId, value, sender } }),
    slack: () => all.filter((r) => r.slack),
    methods: () => all.flatMap((r) => (r.slack ? [r.slack] : [])),
    said: () => all.filter((r) => r.slack === 'chat.postMessage').map((r) => String(r.args!.text)),
    model: () => all.filter((r) => r.harness === 'send').map((r) => r.v!),
    did: () => all.flatMap((r) => (r.harness ? [r.harness] : r.slack ? [r.slack] : [])),
    received: () => (log.journal.read(0, 10_000) as JournalEvent[]).filter((e) => e.type === 'message.received').map((e) => (e.data as { input: string }).input),
  };
}

describe('a typed message', () => {
  it('reaches the model and the log as it was written, and asks Slack for nothing', async () => {
    const w = await world();
    const r = await w.message('look at @U7ABCDE', { text: '[header]\nlook at @Cat (<@U7ABCDE>)' });
    expect(r).toMatchObject({ result: { delivery: 'started', turn: { id: 'tn_000000000001' } } });
    expect(w.model()).toEqual([{ text: '[header]\nlook at @Cat (<@U7ABCDE>)', how: 'queue' }]);
    expect(w.received()).toEqual(['[header]\nlook at @Cat (<@U7ABCDE>)']);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'done'), w.T.done());
    w.people.output();
    expect(w.methods().filter((m) => /info|reactions/.test(m))).toEqual([]);
  });

  it('is a steer while a turn runs, with no reaction; `!!` stops the turn first', async () => {
    const w = await world();
    await w.message('build');
    await w.t.feed(w.T.first(), ...w.T.text('0', 'on it'));
    expect(await w.message('and lint')).toMatchObject({ result: { delivery: 'steered' } });
    w.t.h.onInterrupt = () => w.t.h.push({ t: 'turn_ended', reason: 'interrupted' });
    await w.message('!! stop, do this', { text: '[header]\nstop, do this' });
    expect(w.model()).toEqual([
      { text: '[header]\nbuild', how: 'queue' },
      { text: '[header]\nand lint', how: 'steer' },
      { text: '[header]\nstop, do this', how: 'queue' },
    ]);
    expect(w.did()).toContain('interrupt');
    expect(w.methods().filter((m) => m.startsWith('reactions'))).toEqual([]);
  });

  it('orders are read from what the person wrote, never from the words quoted with it', async () => {
    const w = await world();
    await w.message('see this', { text: '[header]\n!! +smart !stop' });
    expect(w.did().filter((d) => d === 'setModel' || d === 'interrupt')).toEqual([]);
    expect(w.model().map((m) => m.text)).toEqual(['[header]\n!! +smart !stop']);
  });

  it('a model tier switches; alone it is no turn, and with words they follow', async () => {
    const w = await world();
    await w.t.sess.ensureHarness();
    await w.message('+smart', { text: '' });
    expect(w.did()).toContain('setModel');
    expect(w.model()).toEqual([]);
    expect(w.received()).toEqual([]);
    await w.message('+fast go on', { text: '[header]\ngo on' });
    expect(w.model().map((m) => m.text)).toEqual(['[header]\ngo on']);
  });

  it('one not to the agent, or naming it mid-message, opens no reply before there is one', async () => {
    const opened = async (sender: { addressed: boolean; mentionedInline?: boolean }) => {
      const w = await world();
      await w.message('hm', { sender: { ...BOB, ...sender } });
      return (w.t.sess as unknown as { addressed: boolean }).addressed;
    };
    expect(await opened({ addressed: true })).toBe(true);
    expect(await opened({ addressed: true, mentionedInline: true })).toBe(false);
    expect(await opened({ addressed: false })).toBe(false);
  });

  it('is refused in the thread when no model can run', async () => {
    const w = await world({ refusal: 'no model' });
    await w.message('go');
    expect(w.said()).toEqual(['no model']);
    expect(w.model()).toEqual([]);
  });

  it('a file it names is told to the model as not read, also with no words', async () => {
    const w = await world();
    const send = vi.spyOn(w.t.sess, 'send');
    await w.message('', { text: '[header]\n', files: [{ ref: 'f1', name: 'a.png', mimetype: 'image/png', bytes: 3 }] });
    expect(send.mock.calls[0]![2]).toEqual([{ name: 'a.png', path: '', mimetype: 'image/png', error: expect.any(String) }]);
    expect(w.fetched).toEqual([]);
    expect(w.model()).toHaveLength(1);
  });
});

describe('a typed command and a typed answer', () => {
  it("runs; a setting is only the owner's, and the refusal names who asked", async () => {
    const w = await world();
    const command = vi.spyOn(w.t.sess, 'command').mockResolvedValue(undefined as never);
    await w.typed({ kind: 'command', original: '!mode  plan', name: 'mode', args: 'plan', sender: ANN });
    await w.typed({ kind: 'command', original: '!status', name: 'status', args: '', sender: BOB });
    expect(command.mock.calls).toEqual([['!mode plan', 'U1'], ['!status', 'U2']]);
    await w.typed({ kind: 'command', original: '!mode plan', name: 'mode', args: 'plan', sender: BOB });
    expect(command).toHaveBeenCalledTimes(2);
    expect(w.said()).toEqual(["<@U2> only the session's owner can use `!mode`."]);
    expect(w.model()).toEqual([]);
  });

  it('an answer is a press, by whom the prompt waits on', async () => {
    const w = await world();
    const clicks: unknown[] = [];
    const askId = 'ak_0000000000aa';
    w.t.prompts.set(askId, { session: w.t.sess as never, asked: 'U2', onAction: async (v, u) => void clicks.push([v, u, await w.t.sess.thread.userName(u)]), onText: async () => {}, cancel: async () => {} });
    expect(await w.answer(askId, 'allow', { id: 'U3' })).toMatchObject({ error: { code: 'not-asked' } });
    await w.answer(askId, 'allow', BOB);
    expect(clicks).toEqual([['allow', 'U2', 'Bob']]);
    expect(w.methods()).not.toContain('users.info');
    w.t.prompts.delete(askId);
  });
});

describe('the message as Slack has it, until host protocol 10', () => {
  it('keeps its reactions: off at the first output, on for a steer, off after a command', async () => {
    const w = await world();
    const eyes = () => w.slack().filter((r) => r.slack!.startsWith('reactions')).map((r) => [r.slack, r.args!.timestamp]);
    await w.old('go');
    expect(eyes()).toEqual([]);
    w.people.output();
    w.people.output();
    expect(eyes()).toEqual([['reactions.remove', '9.9']]);
    await w.old('and this', { ts: '9.10' });
    vi.spyOn(w.t.sess, 'command').mockResolvedValue(undefined as never);
    await w.old('!status', { ts: '9.11' });
    expect(eyes().slice(1)).toEqual([['reactions.add', '9.10'], ['reactions.remove', '9.11']]);
  });

  it('asks Slack for the names, and downloads its files and those of the threads it links', async () => {
    const w = await world();
    const file = (id: string) => ({ id, name: `${id}.png`, mimetype: 'image/png' });
    await w.old('go', { files: [file('F1')] });
    expect(w.fetched).toEqual([[file('F1')]]);
    expect(w.model().map((m) => m.text)).toEqual(['[Slack: from name-U1 (<@U1>) in #eng, mentions you]\ngo']);
  });
});

describe('a message from the app into the thread', () => {
  it('goes to the model without waiting for its echo; what the session posts comes below it', async () => {
    const w = await world({ fresh: true, scopes: ['chat:write'] });
    let echoed!: () => void;
    const say = w.t.sess.thread.say.bind(w.t.sess.thread);
    vi.spyOn(w.t.sess.thread, 'say').mockImplementation(async (text) => (await new Promise<void>((r) => (echoed = r)), say(text)));
    const app = (input: string) => w.api.call('turns.send', { sessionId: w.sessionId, input }, { actor: { id: 'usr_ann', name: 'Ann', via: 'app', client: null }, member: 'usr_ann' } as never);
    const r = app('from the app');
    await w.t.settle();
    expect(await r).toMatchObject({ result: { delivery: 'started' } });
    expect(w.model()).toHaveLength(1);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'hello'));
    const posts = () => w.slack().filter((s) => /postMessage|startStream/.test(s.slack!));
    expect(posts()).toEqual([]);
    echoed();
    await w.t.settle();
    expect(String(posts()[0]!.args!.text)).toContain('from the app');
    expect(posts().length).toBeGreaterThan(1);
  });
});
