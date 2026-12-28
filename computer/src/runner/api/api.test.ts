import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
// SessionApi (work 084) over a real Session and a scripted harness: sends and
// their busy policies, idempotency, interrupt with its forced cancel, asks
// answered over the API (the Slack prompt goes), subagents stopped and the
// turn Claude Code starts when a background one ends.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANN, ANN_CTX, assertEvent, openLog, tempSession } from '../../api/testing.js';
import type { JournalEvent } from '../../protocol.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const BOB = { actor: { id: 'usr_bob', name: 'Bob', via: 'api' as const, client: 'test/1' }, member: 'usr_bob' };
const OWNER = { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

/** `before`: what the journal holds when the runner attaches (it then resumes, as attachApi does). */
async function world(before?: (log: Awaited<ReturnType<typeof openLog>>) => void, o: { scopes?: string[]; connected?: boolean } = {}) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec, o);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  before?.(log);
  const suspended = { n: 0, idempotent: [] as boolean[] };
  const api = new SessionApi(log, t.sess, {
    owner: OWNER,
    ownerSlackId: 'U1',
    suspend: () => {
      suspended.n++;
      suspended.idempotent.push(log.journal.idemGet(createHash('sha256').update('usr_ann|sessions.suspend|k-suspend').digest('hex')) !== undefined);
    },
  });
  if (o.connected) api.connected();
  if (before) api.resume();
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const sessionId = tmp.sessionId;
  const call = async (method: string, params: Record<string, unknown> = {}, ctx: Parameters<typeof api.call>[2] = ANN_CTX) => {
    const p = api.call(method, { sessionId, ...params }, ctx);
    await t.settle();
    return p;
  };
  const events = (): JournalEvent[] => log.journal.read(0, 10_000);
  const of = (type: string) => events().filter((e) => e.type === type);
  const sends = () => rec.filter((r) => (r as { harness?: string }).harness === 'send');
  return { T, t, rec, api, log, call, events, of, sends, suspended };
}

const result = (o: { result?: unknown; error?: unknown }) => {
  expect(o.error).toBeUndefined();
  // biome-ignore lint/suspicious/noExplicitAny: results are read loosely in tests
  return o.result as Record<string, any>;
};

describe('SessionApi', () => {
  it('a block reusing an earlier message\'s index (Claude restarts them per message) gets a fresh blockId, so its deltas still stream', async () => {
    const w = await world();
    const got: { type: string; data: unknown }[] = [];
    const sub = w.log.subscribe({ deltas: true, onEvent: () => {}, onDelta: (d) => void got.push(d), onDetached: () => {} });
    if ('error' in sub) throw new Error(sub.error.message);
    await w.call('turns.send', { input: 'first' });
    await w.t.feed(w.T.first(), ...w.T.thinking('0', 'hmm'), ...w.T.text('1', 'one'), w.T.done());
    await w.call('turns.send', { input: 'second' });
    await w.t.feed(w.T.first(), ...w.T.text('0', 'two'), ...w.T.text('0', 'again'));
    await w.t.feed(w.T.first(), ...w.T.thinking('0', 'more'), ...w.T.text('1', 'three'), w.T.done());
    const completed = w.of('message.completed').map((e) => e.data as { blockId: string; text: string });
    expect(completed.map((c) => c.text)).toEqual(['one', 'two', 'again', 'three']);
    // Every text block of the session has its own id, and its delta carries it.
    expect(new Set(completed.map((c) => c.blockId)).size).toBe(4);
    const texts = got.filter((d) => d.type === 'message.delta').map((d) => d.data as { blockId: string; text: string });
    expect(texts.map((d) => [d.blockId, d.text])).toEqual(completed.map((c) => [c.blockId, c.text]));
    const reasoning = w.of('reasoning.completed').map((e) => (e.data as { blockId: string }).blockId);
    expect(new Set([...reasoning, ...completed.map((c) => c.blockId)]).size).toBe(6);
    expect(got.filter((d) => d.type === 'reasoning.delta').map((d) => (d.data as { blockId: string }).blockId)).toEqual(reasoning);
    sub.close();
  });

  it('a reply streams without the marker of a silent turn, held back per block, and is complete in the log', async () => {
    const w = await world();
    const { SILENT } = await import('../system-prompt.js');
    const got: { type: string; data: unknown }[] = [];
    const sub = w.log.subscribe({ deltas: true, onEvent: () => {}, onDelta: (d) => void got.push(d), onDetached: () => {} });
    if ('error' in sub) throw new Error(sub.error.message);
    const block = (id: string, ...parts: string[]) => [
      { t: 'block' as const, phase: 'start' as const, id, kind: 'text' as const },
      ...parts.map((delta) => ({ t: 'live' as const, kind: 'text' as const, id, delta })),
      { t: 'block' as const, phase: 'end' as const, id, kind: 'text' as const },
      { t: 'text' as const, delta: parts.join('') },
    ];
    await w.call('turns.send', { input: 'go' });
    // The first ends in what could begin the marker; the next, of the same index, must not begin with what was held.
    await w.t.feed(w.T.first(), ...block('0', 'a ', SILENT.slice(0, 3)), ...block('0', 'b\n', SILENT.slice(0, 4), SILENT.slice(4)), ...block('0', SILENT), w.T.done());
    const completed = w.of('message.completed').map((e) => e.data as { blockId: string; text: string });
    expect(completed.map((c) => c.text)).toEqual([`a ${SILENT.slice(0, 3)}`, 'b']);
    // Nothing empty is streamed, and what was held back at a block's end and was no marker is its last delta.
    expect(got.filter((d) => d.type === 'message.delta').map((d) => d.data)).toMatchObject([{ blockId: completed[0]!.blockId, text: 'a' }, { blockId: completed[0]!.blockId, text: ` ${SILENT.slice(0, 3)}` }, { blockId: completed[1]!.blockId, text: 'b' }]);
    sub.close();
  });

  it("the owner's message from the web posts under their own Slack name and photo when the app may; without the scope, quoted", async () => {
    const posted = async (scopes: string[], who: typeof ANN_CTX) => {
      const w = await world(undefined, { scopes });
      result(await w.call('turns.send', { input: 'ship <it>' }, { ...who, actor: { ...who.actor, via: 'dashboard' as const } }));
      return w.rec.filter((r) => (r as { slack?: string }).slack === 'chat.postMessage').map((r) => (r as { args: object }).args);
    };
    expect(await posted(['chat:write', 'chat:write.customize'], ANN_CTX)).toEqual([
      expect.objectContaining({ text: 'ship &lt;it&gt;', username: 'name-U1', icon_url: 'https://img/U1' }),
    ]);
    expect(await posted(['chat:write', 'chat:write.customize'], BOB)).toEqual([expect.objectContaining({ text: '*Bob* from the web:\n> ship &lt;it&gt;' })]);
    const [plain] = await posted(['chat:write'], ANN_CTX);
    expect(plain).not.toHaveProperty('username');
    expect(plain).toMatchObject({ text: expect.stringContaining('from the web:\n> ship &lt;it&gt;') });
  });

  it('a turn from the web does not wait for its message to show in Slack; what the turn posts goes below it, two messages in order', async () => {
    const w = await world();
    const slackCall = w.t.sess.thread.client;
    const calls: string[] = [];
    const held: (() => void)[] = [];
    const node = (names: string[]): unknown =>
      new Proxy(() => {}, {
        get: (_, k) => (k === 'then' ? undefined : node([...names, String(k)])),
        apply: async (_, __, [args]) => {
          const method = names.join('.');
          if (/^chat\.(postMessage|startStream)$/.test(method)) calls.push(`${method} ${args.text ?? ''}`.trim());
          if (method === 'agents.sessions.setStatus') calls.push(`status ${args.status}`);
          if (method === 'chat.postMessage' && /from the API/.test(args.text)) await new Promise<void>((r) => held.push(r));
          return names.reduce<any>((o, k) => o[k], slackCall)(args); // biome-ignore lint/suspicious/noExplicitAny: a method by its path
        },
      });
    w.t.sess.thread.client = node([]) as typeof slackCall;
    result(await w.call('turns.send', { input: 'one' }, BOB));
    result(await w.call('turns.send', { input: 'two', ifBusy: 'steer' }, BOB));
    await w.t.feed(w.T.first(), ...w.T.text('0', 'an answer'));
    void w.t.sess.say('a note');
    await w.t.settle();
    // Both reached the agent with Slack still holding the first echo, and nothing else was posted.
    expect(w.sends()).toHaveLength(2);
    expect(calls.filter((c) => !c.startsWith('status'))).toEqual(['chat.postMessage *Bob* from the API:\n> one']);
    held.shift()!();
    await w.t.settle();
    // The second only after the first; the turn's own message was free to open once its echo was in.
    expect(calls.filter((c) => !c.startsWith('status'))[1]).toBe('chat.postMessage *Bob* from the API:\n> two');
    expect(calls).not.toContain('chat.postMessage a note');
    held.shift()!();
    await w.t.settle();
    const posts = calls.filter((c) => !c.startsWith('status'));
    expect(posts.slice(2)).toEqual(expect.arrayContaining(['chat.postMessage a note', 'chat.startStream']));
    // Posting may clear the thread's status: the running turn's is set again after each.
    expect(calls.slice(calls.indexOf(posts[1]!) + 1)).toContain('status processing');
  });

  it('an echo Slack never answers holds what the session posts for five seconds, no longer', async () => {
    const w = await world();
    const slackCall = w.t.sess.thread.client;
    const posts: string[] = [];
    const node = (names: string[]): unknown =>
      new Proxy(() => {}, {
        get: (_, k) => (k === 'then' ? undefined : node([...names, String(k)])),
        apply: (_, __, [args]) => {
          if (names.join('.') !== 'chat.postMessage') return names.reduce<any>((o, k) => o[k], slackCall)(args); // biome-ignore lint/suspicious/noExplicitAny: a method by its path
          posts.push(args.text);
          return /from the API/.test(args.text) ? new Promise(() => {}) : slackCall.chat.postMessage(args);
        },
      });
    w.t.sess.thread.client = node([]) as typeof slackCall;
    result(await w.call('turns.send', { input: 'one' }, BOB));
    void w.t.sess.say('a note');
    await w.t.settle(3000);
    expect(posts).toEqual(['*Bob* from the API:\n> one']);
    await w.t.settle(2000);
    expect(posts).toEqual(['*Bob* from the API:\n> one', 'a note']);
    // And nothing waits from there on, the echo still out.
    void w.t.sess.say('another');
    await w.t.settle(100);
    expect(posts.at(-1)).toBe('another');
  });

  it('an inbox entry the journal already holds (the host recorded it, its idempotency record is gone) is answered, not run twice', async () => {
    const turnId = 'tn_0000000000r1';
    const w = await world((log) => {
      log.append('message.received', { input: 'deploy it', ifBusy: 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId, actor: ANN });
      log.append('turn.queued', { position: 1 }, { turnId, actor: ANN });
    });
    await w.t.settle();
    expect(w.sends()).toHaveLength(1); // resume started it
    const r = result(await w.call('turns.send', { input: 'deploy it', turnId }, { ...ANN_CTX, idempotencyKey: turnId }));
    expect(r).toMatchObject({ duplicate: true, delivery: 'started', turn: { id: turnId } });
    expect(w.sends()).toHaveLength(1);
    expect(w.of('message.received')).toHaveLength(1);
  });

  // What the platform says could not be shown (029 S3): `host.record` with the lost call's key.
  const PLATFORM = { actor: { id: 'platform', name: 'OpenComputer', via: 'api' as const, client: null }, member: 'platform' };
  const failure = (kind: string, id: string | null, code: string | null) => ({ type: 'delivery.failed', data: { surfaceId: 'sf_0000000000000001', item: { kind, id }, code } });
  const shared = (id: string) => ({ subagentId: null, attachment: { id, name: 'report.pdf', mimetype: 'application/pdf', bytes: 3, external: null }, caption: null, title: null, alt: null, callId: 'c1' });
  const texts = (w: Awaited<ReturnType<typeof world>>) => w.sends().map((s) => (s as { v: { text: string; how: string } }).v);

  it('a file that was not shown is told in the running turn, once; a lost reply waits for the next message; neither starts a turn', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'go' });
    w.log.append('attachment.shared', shared('att_1'), { turnId: w.of('turn.started')[0]!.turnId });
    const lost = () => w.call('host.record', failure('file', 'att_1', 'file_too_large'), { ...PLATFORM, idempotencyKey: 'file.1' });
    const seq = result(await lost()).seq;
    expect(result(await lost()).seq).toBe(seq); // a repeat after a lost answer
    result(await w.call('host.record', failure('message', w.of('turn.started')[0]!.turnId!, 'msg_too_long'), PLATFORM));
    result(await w.call('host.record', failure('notice', null, 'is_archived'), PLATFORM));
    expect(w.of('delivery.failed')).toHaveLength(3);
    for (const e of w.of('delivery.failed')) assertEvent(e);
    expect(texts(w).slice(1)).toEqual([{ text: 'Your file report.pdf did not reach the thread (file_too_large).', how: 'steer' }]);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'ok'), w.T.done());
    result(await w.call('host.record', failure('card', 'cd_gone', null), PLATFORM));
    expect(w.sends()).toHaveLength(2);
    await w.call('turns.send', { input: 'next' });
    expect(texts(w)[2]!.text).toBe('next\nPart of your reply did not reach the thread (msg_too_long); the person may not have seen it.\nA card of yours did not reach the thread.');
  });

  it('a runner that starts tells what no turn was told of, and nothing twice', async () => {
    const w = await world((log) => {
      const run = (id: string, during: () => void) => {
        log.append('message.received', { input: 'x', ifBusy: 'queue', delivery: 'started', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId: id, actor: ANN });
        log.append('turn.started', { model: null, effort: null, mode: null, trigger: 'message', subagentId: null }, { turnId: id, actor: ANN });
        during();
        log.append('turn.completed', { text: 'ok', durationMs: 1, silent: false }, { turnId: id, actor: ANN });
      };
      const fail = (kind: string, id: string, code: string) => log.append('delivery.failed', failure(kind, id, code).data, { actor: PLATFORM.actor });
      run('tn_0000000000a1', () => fail('message', 'tn_0000000000a1', 'told_with_a2'));
      run('tn_0000000000a2', () => {
        log.append('attachment.shared', shared('att_2'), {});
        fail('file', 'att_2', 'told_as_a_steer');
        fail('message', 'tn_0000000000a2', 'told_with_steer');
        log.append('message.received', { input: 'more', ifBusy: 'steer', delivery: 'steered', declinedAskIds: [], interruptedTurnIds: [], attachments: [], surfaceId: null }, { turnId: 'tn_0000000000a2', actor: ANN });
        fail('message', 'tn_0000000000a2', 'untold_reply');
      });
      fail('file', 'att_2', 'untold_file');
    });
    await w.t.settle();
    expect(w.sends()).toHaveLength(0);
    await w.call('turns.send', { input: 'hello' });
    expect(texts(w)[0]!.text).toBe('hello\nPart of your reply did not reach the thread (untold_reply); the person may not have seen it.\nYour file report.pdf did not reach the thread (untold_file).');
  });

  it('two surfaces may both lose card.1, but the same surface cannot reuse the key for another card', async () => {
    const w = await world();
    const ctx = { ...PLATFORM, idempotencyKey: 'card.1' };
    const f = failure('card', 'cd_a', null);
    result(await w.call('host.record', f, ctx));
    result(await w.call('host.record', { ...f, data: { ...f.data, surfaceId: 'sf_0000000000000002' } }, ctx));
    expect((await w.call('host.record', failure('card', 'cd_b', null), ctx)).error?.code).toBe('idempotency_conflict');
    expect(w.of('delivery.failed')).toHaveLength(2);
    expect(w.sends()).toHaveLength(0);
  });

  it('one failed surface leaves the ask open for an app answer and tells the agent once', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'go' });
    w.t.gate('Bash', { command: 'ls' }, 'c1', 'tool');
    await w.t.settle();
    const askId = (w.of('ask.opened')[0]!.data as { ask: { id: string } }).ask.id;
    const ctx = { ...PLATFORM, idempotencyKey: 'ask.' + askId };
    const lost = () => w.call('host.record', failure('ask', askId, 'invalid_blocks'), ctx);
    const [a, b] = await Promise.all([lost(), lost()]);
    expect(result(a).seq).toBe(result(b).seq);
    expect(w.of('delivery.failed')).toHaveLength(1);
    expect(w.of('ask.closed')).toHaveLength(0);
    expect(texts(w).slice(1)).toEqual([{ text: 'Your request did not reach the thread (invalid_blocks). It may still be answered elsewhere.', how: 'steer' }]);
    const app = { ...ANN_CTX, actor: { ...ANN_CTX.actor, via: 'app' } };
    expect(result(await w.call('asks.answer', { askId, answer: { decision: 'allow' } }, app)).ask.status).toBe('answered');
    expect(w.of('ask.closed')).toHaveLength(1);
  });

  it('an ask nobody saw closes, and the call that waits on it is told so; one already answered stays so', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'go' });
    w.t.gate('Bash', { command: 'ls' }, 'c1', 'tool');
    await w.t.settle();
    const askId = (w.of('ask.opened')[0]!.data as { ask: { id: string } }).ask.id;
    const lost = failure('ask', askId, 'invalid_blocks');
    result(await w.call('host.record', { ...lost, data: { ...lost.data, noSurface: true } }, PLATFORM));
    expect(w.of('ask.closed').map((e) => (e.data as { ask: object }).ask)).toEqual([expect.objectContaining({ id: askId, status: 'dismissed', closedBy: expect.objectContaining({ id: 'platform' }) })]);
    expect(w.rec).toContainEqual({ decision: 'c1', d: { behavior: 'deny', message: 'This could not be shown to the person (invalid_blocks), so nobody answered it.' } });
    result(await w.call('host.record', failure('ask', askId, 'late'), PLATFORM));
    expect(w.of('ask.closed')).toHaveLength(1);
    expect(w.sends()).toHaveLength(1);
  });

  it('turns.send starts the turn the caller names; a Slack message goes to the runner\'s Slack handling, a Slack button to its prompt', async () => {
    const w = await world();
    const turnId = 'tn_0000000000zz';
    const a = result(await w.call('turns.send', { input: 'hello', turnId }));
    expect(a.turn.id).toBe(turnId);
    expect(w.of('turn.started').at(-1)?.turnId).toBe(turnId);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'hi'), w.T.done());

    // A Slack message: only from the Slack actor, through `said` with the turn it names.
    const heard: unknown[] = [];
    (w.api as unknown as { o: { said: unknown } }).o.said = async (text: string, said: { turn: { userId: string } }, from: { actor: { id: string }; turnId: string }) => {
      heard.push([text, said.turn.userId, from.actor.id, from.turnId]);
      await w.t.sess.send(text, said.turn.userId, [], undefined, from as never);
    };
    const SLACK = { actor: { id: 'usr_ann', name: 'Ann', via: 'slack', client: null }, member: 'usr_ann' };
    const slack = { input: { authority: 'owner', as: 'slack-turn', turn: { userId: 'U_ANN', ts: '1.2' } } };
    const press = (userId: string) => ({ ...SLACK, input: { authority: 'driver', as: 'slack-press', press: { userId, value: 'allow' } } });
    const t2 = 'tn_0000000000zy';
    const b = result(await w.call('turns.send', { input: 'from slack', turnId: t2 }, { ...SLACK, ...slack }));
    expect(heard).toEqual([['from slack', 'U_ANN', 'usr_ann', t2]]);
    expect(b.delivery).toBe('started');
    expect(b.turn.id).toBe(t2);
    // Only the gateway says so, beside the params: a caller's own `slack` in them is refused.
    expect((await w.call('turns.send', { input: 'not slack', slack: slack.input.turn }, BOB)).error).toMatchObject({ code: 'invalid_request' });
    expect(heard).toHaveLength(1);

    // A Slack button: the prompt its ask id names gets the click, for the person who pressed it.
    const { prompts } = await import('../prompts.js');
    const clicks: unknown[] = [];
    const askId = 'ak_0000000000aa';
    prompts.set(askId, { session: w.t.sess as never, asked: 'U_BOB', onAction: async (v, u) => void clicks.push([v, u]), onText: async () => {}, cancel: async () => {} });
    const no = await w.call('asks.answer', { askId }, press('U_CAT'));
    expect((no.error as { code: string }).code).toBe('not-asked');
    result(await w.call('asks.answer', { askId }, press('U_BOB')));
    expect(clicks).toEqual([['allow', 'U_BOB']]);
    prompts.delete(askId);
  });

  it('an interrupt the harness honours is cancelled unforced; queued turns are cancelled with their input', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'job' });
    await w.t.feed(w.T.first(), ...w.T.text('0', 'on it'));
    const q = result(await w.call('turns.send', { input: 'later' }));
    w.t.h.onInterrupt = () => w.t.h.push({ t: 'turn_ended', reason: 'error', detail: 'error_during_execution', usage: { input: 1 } });
    await w.call('sessions.interrupt');
    const c = w.of('turn.cancelled').map((e) => [e.turnId, e.data]);
    expect(c).toContainEqual([q.turn.id, { reason: 'interrupted', forced: false, input: 'later', text: null }]);
    expect(c.find(([id]) => id !== q.turn.id)?.[1]).toMatchObject({ reason: 'interrupted', forced: false, text: 'on it' }); // what people saw stays on record
    await w.t.settle(10_000);
    expect(w.of('turn.cancelled')).toHaveLength(2);
  });

  it.each(['!stop', '!esc', 'retire'])('distinguishes %s from a harness failure during retirement', async (action) => {
    const w = await world();
    await w.call('turns.send', { input: 'job' });
    await w.t.feed(w.T.first());
    w.t.h.onInterrupt = () => w.t.h.push({ t: 'error', kind: 'network', message: 'connection lost' }, { t: 'turn_ended', reason: 'error', detail: 'error_during_execution' });
    const stop = action === 'retire' ? w.t.sess.interrupt() : w.t.sess.command(action, 'U1');
    await w.t.settle();
    await stop;
    if (action === 'retire') {
      expect(w.of('turn.status_changed')).toHaveLength(0);
      expect(w.of('turn.failed')[0]?.data).toMatchObject({ error: { code: 'model_stream_failed' } });
      expect(w.of('turn.cancelled')).toHaveLength(0);
    } else {
      expect(w.of('turn.status_changed')).toMatchObject([{ actor: { id: 'usr_ann' }, data: { to: 'cancelling' } }]);
      expect(w.of('turn.cancelled')).toHaveLength(1);
      expect(w.of('turn.failed')).toHaveLength(0);
    }
  });

  it.each(['answer', 'cancel'])('a partial answer has its own actor, separate from the later %s', async (end) => {
    const w = await world();
    await w.call('turns.send', { input: 'go' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_q', 'AskUserQuestion', {}));
    w.t.gate('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }, { question: 'Where?', options: [{ label: 'Paris' }] }] }, 'tu_q', 'question');
    await w.t.settle();
    await w.t.press('0.0', 'U2');
    const id = (w.of('ask.opened')[0].data as { ask: { id: string } }).ask.id;
    expect(w.of('ask.updated')).toMatchObject([{ actor: { id: 'U2' }, data: { ask: { given: { answers: [{ questionId: 'q0', choices: ['A'] }] } } } }]);
    if (end === 'cancel') {
      w.t.h.onInterrupt = () => w.t.h.push({ t: 'turn_ended', reason: 'interrupted' });
      const stop = w.t.sess.command('!stop', 'U1');
      await w.t.settle();
      await stop;
      expect(w.of('ask.closed')).toMatchObject([{ data: { ask: { status: 'interrupted', closedBy: null } } }]);
      return;
    }
    const from = { actor: { id: 'usr_bob', name: 'Bob', via: 'slack', client: null }, turnId: 'tn_0000000000zy' };
    const reply = w.t.sess.send('Lisbon', 'U2', [], true, from);
    await w.t.settle();
    await reply;
    expect(w.of('message.received').at(-1)?.data).toMatchObject({ answeredAskId: id, declinedAskIds: [], messageId: from.turnId });
    expect(w.of('ask.closed')).toMatchObject([{ data: { ask: { status: 'answered', closedBy: { id: 'usr_bob' } } } }]);
  });

  it.each(['', 'A'])('records only the typed words %j even when empty or matching an option', async (words) => {
    const w = await world();
    await w.call('turns.send', { input: 'go' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_file', 'AskUserQuestion', {}));
    w.t.gate('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }, 'tu_file', 'question');
    await w.t.settle();
    const from = { actor: { id: 'usr_ann', name: 'Ann', via: 'slack', client: null }, turnId: 'tn_0000000000zy' };
    const reply = w.t.sess.send(words, 'U1', words ? [] : [{ name: 'a.txt', path: '/tmp/a.txt', mimetype: 'text/plain' }], true, from);
    await w.t.settle();
    await reply;
    expect(w.of('message.received').at(-1)?.data).toMatchObject({ input: expect.stringMatching(/^\[Slack: from /), answeredAskId: expect.any(String) });
    expect(w.of('ask.closed')).toMatchObject([{ data: { ask: { status: 'answered', answer: { answers: [{ text: words, choices: [] }] } } } }]);
  });

  it('an API answer resolves the Slack prompt: the gate gets the decision and the prompt message goes', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'clean up' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Bash', { command: 'rm -rf build' }));
    const decided: unknown[] = [];
    void w.t.sess.gate('Bash', { command: 'rm -rf build' }, { id: 'tu_1', kind: 'command', signal: new AbortController().signal, canRemember: true }).then((d) => decided.push(d));
    await w.t.settle();
    expect(w.t.prompts.size).toBe(1);
    expect(w.log.fold.status).toBe('waiting');
    const askId = (w.of('ask.opened')[0].data as { ask: { id: string } }).ask.id;
    const before = w.rec.length;
    const r = result(await w.call('asks.answer', { askId, answer: { decision: 'allow' } }));
    expect(r.ask.status).toBe('answered');
    expect(r.ask.closedBy).toMatchObject({ id: 'usr_ann' });
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({ behavior: 'allow' });
    expect(w.t.prompts.size).toBe(0);
    const slack = w.rec.slice(before).map((x) => (x as { slack?: string }).slack).filter(Boolean);
    expect(slack.some((m) => m === 'chat.delete' || m === 'chat.update')).toBe(true);
    expect(w.log.fold.status).toBe('running');
    // First answer wins: the same answer again is 200, anyone else's is 409.
    expect(result(await w.call('asks.answer', { askId, answer: { decision: 'allow' } })).ask.id).toBe(askId);
    const late = await w.call('asks.answer', { askId, answer: { decision: 'deny' } }, BOB);
    expect((late.error as { code: string }).code).toBe('ask_closed');
    // A Slack press after it is a no-op.
    expect(w.of('ask.closed')).toHaveLength(1);
  });

  it('a steer declines every open ask and reaches the agent through the first; a queued message leaves them open', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'go' }));
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Bash', { command: 'make' }), ...w.T.tool('tu_2', 'Bash', { command: 'lint' }));
    w.t.gate('Bash', { command: 'make' }, 'tu_1', 'command');
    w.t.gate('Bash', { command: 'lint' }, 'tu_2', 'command');
    await w.t.settle();
    const askIds = w.of('ask.opened').map((e) => (e.data as { ask: { id: string } }).ask.id);
    expect(askIds).toHaveLength(2);
    expect(result(await w.call('turns.send', { input: 'later', ifBusy: 'queue' })).delivery).toBe('queued');
    expect(w.of('ask.closed')).toHaveLength(0);
    const s = result(await w.call('turns.send', { input: 'use pnpm', ifBusy: 'steer' }, { ...BOB, surfaceId: 'sf_bbbbbbbbbbbbbbbb' }));
    expect(s.delivery).toBe('steered');
    expect(s.turn.id).toBe(a.turn.id);
    const got = w.of('message.received').at(-1)!;
    // The answer to the asks is recorded from the surface it was typed on (design 022 3.1).
    expect(got.data).toMatchObject({ delivery: 'steered', declinedAskIds: askIds, surfaceId: 'sf_bbbbbbbbbbbbbbbb' });
    const closed = w.of('ask.closed').map((e) => (e.data as { ask: Record<string, unknown> }).ask);
    expect(closed.map((k) => k.status)).toEqual(['declined', 'declined']);
    for (const k of closed) expect(k).toMatchObject({ answer: { message: 'use pnpm', messageSeq: got.seq }, closedBy: { id: 'usr_bob' } });
    const decisions = w.rec.filter((r) => (r as { decision?: string }).decision).map((r) => (r as { d: { behavior: string; message: string } }).d);
    expect(decisions.map((d) => d.behavior)).toEqual(['deny', 'deny']);
    expect(decisions.filter((d) => d.message.includes('use pnpm'))).toHaveLength(1);
    expect(w.sends()).toHaveLength(1); // the text went through the denials, not as another message
    expect(w.log.fold.status).toBe('running');
    // The harness takes it with its next request.
    expect(w.of('turn.steered')).toHaveLength(0);
    await w.t.feed({ t: 'request', phase: 'start' });
    expect(w.of('turn.steered').map((e) => (e.actor as { id: string } | null)?.id)).toEqual(['usr_bob']);
    expect(w.of('turn.steered')[0].data).toEqual({ messageSeq: got.seq });
    for (const e of w.events()) assertEvent(e);
  });

  it('a steer the cloud redelivers (its idempotency record gone) is answered from the log, not steered twice', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'go' }));
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Bash', { command: 'sleep 20' }));
    const messageId = 'tn_0000000000s1';
    const s = result(await w.call('turns.send', { input: 'use pnpm', ifBusy: 'steer', turnId: messageId }, { ...BOB, idempotencyKey: messageId }));
    expect(s).toMatchObject({ delivery: 'steered', duplicate: false, turn: { id: a.turn.id } });
    expect(w.of('message.received').at(-1)!.data).toMatchObject({ delivery: 'steered', messageId });
    // A redelivery whose idempotency line was lost: another key, the same message id.
    const again = result(await w.call('turns.send', { input: 'use pnpm', ifBusy: 'steer', turnId: messageId }, { ...BOB, idempotencyKey: 'k-lost' }));
    expect(again).toMatchObject({ delivery: 'steered', duplicate: true, turn: { id: a.turn.id } });
    expect(w.sends()).toHaveLength(2);
    expect(w.of('message.received').filter((e) => (e.data as { delivery: string }).delivery === 'steered')).toHaveLength(1);
    for (const e of w.events()) assertEvent(e);
  });

  it('a plan approval may name the mode the session continues in', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'plan it' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Bash', { command: 'make' }));
    w.t.gate('Bash', { command: 'make' }, 'tu_1', 'command');
    await w.t.settle();
    const bash = (w.of('ask.opened')[0].data as { ask: { id: string } }).ask.id;
    const notPlan = await w.call('asks.answer', { askId: bash, answer: { decision: 'allow', mode: 'auto' } });
    expect(notPlan.error).toMatchObject({ code: 'invalid_answer' });
    await w.call('asks.answer', { askId: bash, answer: { decision: 'allow' } });
    await w.t.feed(w.T.result('tu_1', 'ok'), w.T.first(), ...w.T.tool('tu_2', 'ExitPlanMode', { plan: '1. ship' }));
    w.t.gate('ExitPlanMode', { plan: '1. ship' }, 'tu_2', 'plan');
    await w.t.settle();
    const plan = (w.of('ask.opened')[1].data as { ask: { id: string } }).ask.id;
    for (const answer of [{ decision: 'deny', mode: 'auto' }, { decision: 'allow', mode: 'plan' }]) {
      const bad = await w.call('asks.answer', { askId: plan, answer });
      expect((bad.error as { code: string }).code).toBe('invalid_answer');
    }
    const r = result(await w.call('asks.answer', { askId: plan, answer: { decision: 'allow', mode: 'auto' } }));
    expect(r.ask).toMatchObject({ status: 'answered', answer: { decision: 'allow', mode: 'auto' } });
    expect(w.t.sess.info.mode).toBe('auto');
    const d = w.rec.filter((x) => (x as { decision?: string }).decision === 'tu_2').map((x) => (x as { d: unknown }).d);
    expect(d).toEqual([expect.objectContaining({ behavior: 'allow', mode: 'auto' })]);
  });

  it('a turn the harness starts after a background subagent ends is that subagent’s, with no input', async () => {
    const w = await world();
    await w.call('turns.send', { input: 'kick off' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Task', { description: 'bg', prompt: 'bg', subagent_type: 'general', run_in_background: true }));
    await w.t.feed({ t: 'task', id: 'tk_1', state: 'started', title: 'bg', background: true });
    await w.t.feed(w.T.result('tu_1', 'launched'), ...w.T.text('0', 'started it'), w.T.done());
    expect(w.log.fold.status).toBe('idle');
    // Suspend with ifIdle waits for the subagent.
    await w.call('sessions.suspend', { ifIdle: true });
    expect(w.suspended.n).toBe(0);
    await w.t.feed({ t: 'task', id: 'tk_1', state: 'done', result: 'found it' });
    await w.t.feed(w.T.first(), ...w.T.text('1', 'The subagent found it.'), w.T.done());
    const sa = (w.of('subagent.ended')[0].data as { subagent: { id: string } }).subagent;
    const turnId = w.of('turn.started').at(-1)!.turnId!;
    expect(w.log.fold.turn(turnId)).toMatchObject({ trigger: 'subagent', subagentId: sa.id, input: null, status: 'completed' });
    expect(result(await w.call('subagents.get', { subagentId: sa.id })).subagent.result).toBe('found it');
    expect(w.of('turn.started').at(-1)!.data).toMatchObject({ subagentId: sa.id });
    // A result past the 8 KiB the event carries is on disk, not in the runner (084 perf fix 7).
    await w.t.feed({ t: 'task', id: 'tk_2', state: 'started', title: 'long' });
    await w.t.feed({ t: 'task', id: 'tk_2', state: 'done', result: 'r'.repeat(20_000) });
    const long = (w.of('subagent.ended')[1].data as { subagent: { id: string; result: string; resultTruncated: boolean } }).subagent;
    expect([long.result.length, long.resultTruncated]).toEqual([8192, true]);
    expect(readFileSync(`${w.log.journal.file}.results/${long.id}`, 'utf8')).toHaveLength(20_000);
    expect(result(await w.call('subagents.get', { subagentId: long.id })).subagent).toMatchObject({ resultTruncated: false, result: 'r'.repeat(20_000) });
    for (const e of w.events()) assertEvent(e);
  });

  it('a runner that attaches runs the turns the journal holds queued, in order, once each', async () => {
    const [run, b, c] = ['tn_0000000000a1', 'tn_0000000000b2', 'tn_0000000000c3'];
    const received = (input: string) => ({ input, ifBusy: 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null });
    const w = await world((log) => {
      // The runner that died: one turn running (the host's recovery failed it), two queued behind it.
      log.append('message.received', { ...received('first'), delivery: 'started' }, { turnId: run, actor: ANN });
      log.append('turn.started', { model: null, effort: null, mode: 'default' }, { turnId: run });
      log.append('message.received', received('second'), { turnId: b, actor: ANN });
      log.append('turn.queued', { position: 1 }, { turnId: b, actor: ANN });
      log.append('message.received', received('third'), { turnId: c, actor: BOB.actor });
      log.append('turn.queued', { position: 2 }, { turnId: c, actor: BOB.actor });
      log.append('turn.failed', { error: { code: 'runtime_lost', message: 'the runner ended' } }, { turnId: run });
    });
    await w.t.settle();
    expect(w.sends().map((r) => (r as { v: { text: string } }).v.text)).toEqual(['second']);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'two'), w.T.done());
    await w.t.feed(w.T.first(), ...w.T.text('1', 'three'), w.T.done());
    expect(w.sends().map((r) => (r as { v: { text: string } }).v.text)).toEqual(['second', 'third']);
    expect(w.of('turn.started').map((e) => e.turnId)).toEqual([run, b, c]);
    expect(w.of('message.received')).toHaveLength(3);
    expect(w.log.fold.turn(c)).toMatchObject({ status: 'completed', author: { id: 'usr_bob' } });
    expect(w.log.fold.session().queued).toEqual([]);
  });

  it('turns.send ifBusy interrupt is recorded and answered before the harness stops; the send follows in order', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'job' }));
    await w.t.feed(w.T.first(), ...w.T.text('0', 'on it'));
    let stopped!: () => void;
    w.t.h.stall = new Promise<void>((r) => (stopped = r));
    // The harness ends the turn while its interrupt has not returned.
    w.t.h.onInterrupt = () => w.t.h.push({ t: 'turn_ended', reason: 'error', detail: 'error_during_execution', usage: { input: 1 } });
    const r = result(await w.call('turns.send', { input: 'redo', ifBusy: 'interrupt' }, BOB));
    expect(r.delivery).toBe('started');
    expect(w.rec).toContainEqual({ harness: 'interrupt' });
    const got = w.of('message.received').at(-1)!;
    expect(got.turnId).toBe(r.turn.id);
    expect(got.data).toMatchObject({ ifBusy: 'interrupt', delivery: 'started', interruptedTurnIds: [a.turn.id] });
    expect(w.sends()).toHaveLength(1);
    // Another send meanwhile waits its turn.
    const q = result(await w.call('turns.send', { input: 'after' }));
    expect(q.delivery).toBe('queued');
    stopped();
    await w.t.settle();
    expect(w.sends().map((x) => (x as { v: unknown }).v)).toEqual([
      { text: 'job', how: 'queue' },
      { text: 'redo', how: 'queue' },
    ]);
    expect(w.of('turn.cancelled').map((e) => [e.turnId, (e.data as { forced: boolean }).forced])).toEqual([[a.turn.id, false]]);
    expect(w.of('turn.started').at(-1)?.turnId).toBe(r.turn.id);
    await w.t.feed(w.T.first(), ...w.T.text('1', 'redone'), w.T.done());
    expect(w.of('turn.started').map((e) => e.turnId)).toEqual([a.turn.id, r.turn.id, q.turn.id]);
    for (const e of w.events()) assertEvent(e);
  });

  it('an API interrupt after a Slack `!!` still goes cancelling, once, and is forced after 10 s', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'long job' }));
    await w.t.feed(w.T.first(), ...w.T.text('0', 'on it'));
    await w.t.send('!! stop that'); // the harness does not stop
    expect(w.log.fold.turn(a.turn.id)?.status).toBe('running');
    await w.call('sessions.interrupt');
    await w.call('sessions.interrupt');
    const changed = w.of('turn.status_changed').filter((e) => e.turnId === a.turn.id);
    expect(changed.map((e) => e.data)).toEqual([{ from: 'running', to: 'cancelling' }]);
    await w.t.settle(10_000);
    const c = w.of('turn.cancelled').filter((e) => e.turnId === a.turn.id);
    expect(c.map((e) => e.data)).toEqual([expect.objectContaining({ reason: 'interrupted', forced: true })]);
  });
});
