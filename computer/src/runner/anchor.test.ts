import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openLog, tempSession } from '../api/testing.js';
import { ANCHOR_WAIT_MS, anchoredApi, Anchors, inCall } from './anchor.js';
import { Tap } from './api/tap.js';
import type { CloudApi, CloudCall } from './cloud.js';
import { calvinServer } from './harness/claude/mcp.js';
import { Served } from './harness/codex/serve.js';
import type { Work } from './work.js';

const SID = 'cs_0000000000000001';

/** A cloud that records each call's headers, and the Work over it with `anchors`. */
function rig(anchors: () => Anchors | undefined) {
  const calls: Array<{ method: string; path: string; headers?: Record<string, string> }> = [];
  const raw: CloudApi = { call: async (method, path, o?: CloudCall) => (calls.push({ method, path, headers: o?.headers }), {}) };
  const work: Work = { api: anchoredApi(raw, anchors), session: () => ({ id: SID }) };
  return { calls, work };
}

/** A Tap over a real journal, as the runner's API writer holds it. */
async function tapped() {
  const t = tempSession();
  const log = await openLog(t.file, t.sessionId);
  const tap = new Tap(log, {
    cwd: () => '/w',
    settings: () => ({ model: 'm', effort: null, mode: 'bypassPermissions', speed: null }),
    actorOf: () => ({ id: 'usr_ann', name: 'Ann', via: 'api', client: null }) as never,
    idle: () => {},
  });
  return { tap, log, cleanup: t.cleanup };
}

const startedSeq = (log: Awaited<ReturnType<typeof openLog>>, callId: string) => {
  const e = log.journal.read(0).find((x) => x.type === 'tool.started' && (x.data as { callId?: string }).callId === callId);
  return e?.seq;
};

afterEach(() => vi.useRealTimers());

describe('Anchors', () => {
  it('answers a call the tap has seen at once, with its turn and seq', async () => {
    const a = new Anchors(() => ({ turn: 'tn_now', seq: 99 }));
    a.started('toolu_1', 'tn_1', 7);
    expect(await a.of('toolu_1')).toEqual({ call: 'toolu_1', turn: 'tn_1', seq: 7 });
  });

  it('waits for a lagging tap: the start recorded while the handler waits is the anchor', async () => {
    const a = new Anchors(() => ({ turn: 'tn_now', seq: 99 }));
    const asked = a.of('toolu_2');
    setTimeout(() => a.started('toolu_2', 'tn_1', 12), 5);
    expect(await asked).toEqual({ call: 'toolu_2', turn: 'tn_1', seq: 12 });
  });

  it('past the bound, names the call with the last known turn and seq', async () => {
    vi.useFakeTimers();
    const a = new Anchors(() => ({ turn: 'tn_now', seq: 41 }));
    const asked = a.of('toolu_3');
    await vi.advanceTimersByTimeAsync(ANCHOR_WAIT_MS);
    expect(await asked).toEqual({ call: 'toolu_3', turn: 'tn_now', seq: 41 });
  });

  it('forgets a call once it settles; an empty journal gives no seq', async () => {
    const a = new Anchors(() => ({ seq: 0 }));
    a.started('toolu_4', 'tn_1', 3);
    a.settled('toolu_4');
    expect(await a.of('toolu_4', 0)).toEqual({ call: 'toolu_4' });
  });
});

describe('anchoredApi', () => {
  it('anchors every request made inside a tool call, and none outside one', async () => {
    const a = new Anchors(() => ({ seq: 1 }));
    a.started('toolu_1', 'tn_1', 5);
    const { calls, work } = rig(() => a);
    await work.api.call('GET', '/outside');
    await inCall({ id: 'toolu_1' }, async () => {
      await work.api.call('GET', '/sessions/x');
      await work.api.call('PUT', '/work/threads/x/ready', { body: {} });
    });
    const anchor = { 'x-oc-call': 'toolu_1', 'x-oc-turn': 'tn_1', 'x-oc-seq': '5' };
    expect(calls).toEqual([
      { method: 'GET', path: '/outside', headers: undefined },
      { method: 'GET', path: '/sessions/x', headers: anchor },
      { method: 'PUT', path: '/work/threads/x/ready', headers: anchor },
    ]);
  });

  it('with no tap yet (a spare, or no API writer), names the call alone', async () => {
    const { calls, work } = rig(() => undefined);
    await inCall({ id: 'call_9' }, () => work.api.call('GET', '/x'));
    expect(calls[0]!.headers).toEqual({ 'x-oc-call': 'call_9' });
  });
});

describe('the anchor through each harness', () => {
  it('Claude Code: the tool-use id in `_meta` is the call, and the tap gives its tool.started seq', async () => {
    const { tap, log, cleanup } = await tapped();
    try {
      const { calls, work } = rig(() => tap.anchors);
      tap.event({ t: 'message' });
      tap.event({ t: 'tool', id: 'toolu_c1', name: 'mcp__calvin__mark_ready', input: { what: 'x' } });
      const server = calvinServer({ cwd: () => '/w', hooks: { work }, sendFile: (async () => ({})) as never, postCard: (async () => ({})) as never });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(a);
      const client = new Client({ name: 't', version: '1' });
      await client.connect(b);
      const r = await client.callTool({ name: 'mark_ready', arguments: { what: 'Ready to look at' }, _meta: { 'claudecode/toolUseId': 'toolu_c1' } });
      expect(r.isError).toBeFalsy();
      expect(calls.at(-1)).toMatchObject({ method: 'PUT', headers: { 'x-oc-call': 'toolu_c1', 'x-oc-turn': tap.cur!.id, 'x-oc-seq': String(startedSeq(log, 'toolu_c1')) } });
      await client.close();
    } finally {
      cleanup();
    }
  });

  it('Codex: `callId` is the call, and a tap that sees the item after the request still anchors it exactly', async () => {
    const { tap, log, cleanup } = await tapped();
    try {
      const { calls, work } = rig(() => tap.anchors);
      tap.event({ t: 'message' });
      const host = { mode: 'bypassPermissions' as const, setMode() {}, item: () => undefined, gate: async () => ({ behavior: 'allow' as const, updatedInput: {} }) };
      const s = new Served({ cwd: () => '/w', hooks: { work }, sendFile: (async () => ({})) as never, postCard: (async () => ({})) as never }, host);
      // The request is served before the mailbox drains `item/started` into the tap.
      const done = s.request('item/tool/call', { callId: 'call_x1', tool: 'mark_ready', arguments: { what: 'Ready' } }, 1);
      await new Promise((r) => setTimeout(r, 10));
      tap.event({ t: 'tool', id: 'call_x1', name: 'mcp__calvin__mark_ready', input: { what: 'Ready' } });
      expect(await done).toMatchObject({ success: true });
      expect(calls.at(-1)).toMatchObject({ headers: { 'x-oc-call': 'call_x1', 'x-oc-turn': tap.cur!.id, 'x-oc-seq': String(startedSeq(log, 'call_x1')) } });
    } finally {
      cleanup();
    }
  });
});
