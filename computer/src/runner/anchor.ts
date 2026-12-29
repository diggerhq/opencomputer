// The anchor (design 026 5.1, 6.4): what ties a need, a note, a result or a
// proposal to the tool call that raised it. The tap (api/tap.ts) records each
// call's `tool.started` here with its seq; a tool handler's calls to the
// cloud carry `x-oc-turn`, `x-oc-call` and `x-oc-seq` for the call they run
// in, so Org stores `at_call` and `at_seq` and the model never supplies them.
//
// The tap and the handler hear of a call on two paths: the harness's event
// stream (Claude Code's assistant message, Codex's `item/started`) and its
// tool request (an SDK MCP `tools/call`, Codex's `item/tool/call`). Both
// harnesses write the start first, but the stream is drained a few ticks
// later than a request is served, so a handler may ask before the tap has the
// entry. It then waits for it, at most ANCHOR_WAIT_MS, and past that sends the
// call's id and the running turn without a seq (work 174 6, risk 2): Org then
// takes the thread's last known seq, and `at_call` still finds the call.
//
// Invariants: an entry lives from the call's start until it settles; asking
// never throws and never waits longer than the bound; a handler's calls are
// known by the ToolCall they run under (`inCall`), whichever harness serves
// them, so no tool passes the anchor along by hand.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { CloudApi } from './cloud.js';
import type { ToolCall } from './tool.js';

/** What a tool call's requests name: its turn, its harness id, and the seq of its `tool.started`. */
export interface Anchor {
  turn?: string;
  call: string;
  seq?: number;
}

/** How long a handler waits for the tap to record its call's start. */
export const ANCHOR_WAIT_MS = 1_000;

export const ANCHOR_HEADERS = { turn: 'x-oc-turn', call: 'x-oc-call', seq: 'x-oc-seq' } as const;

/** The calls in flight, by the harness's id, with the turn and seq of their `tool.started`. */
export class Anchors {
  private calls = new Map<string, { turn: string; seq: number }>();
  private waiting = new Map<string, Set<() => void>>();

  /** `turn`: the turn running now, for a call the tap has not seen. */
  constructor(private turn: () => string | undefined) {}

  started(call: string, turn: string, seq: number) {
    if (seq > 0) this.calls.set(call, { turn, seq });
    for (const wake of this.waiting.get(call) ?? []) wake();
    this.waiting.delete(call);
  }

  settled(call: string) {
    this.calls.delete(call);
  }

  /** The anchor of `call`, as soon as the tap has its start, or after `waitMs` with the running turn and no seq. */
  async of(call: string, waitMs = ANCHOR_WAIT_MS): Promise<Anchor> {
    const seen = this.calls.get(call) ?? (waitMs > 0 ? await this.wait(call, waitMs) : undefined);
    if (seen) return { call, ...seen };
    const turn = this.turn();
    return { call, ...(turn ? { turn } : {}) };
  }

  private wait(call: string, ms: number) {
    return new Promise<{ turn: string; seq: number } | undefined>((resolve) => {
      const set = this.waiting.get(call) ?? new Set();
      this.waiting.set(call, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size && this.waiting.get(call) === set) this.waiting.delete(call);
        resolve(this.calls.get(call));
      };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }
}

/** An anchor as request headers. */
export function anchorHeaders(a: Anchor): Record<string, string> {
  return {
    [ANCHOR_HEADERS.call]: a.call,
    ...(a.turn ? { [ANCHOR_HEADERS.turn]: a.turn } : {}),
    ...(a.seq !== undefined ? { [ANCHOR_HEADERS.seq]: String(a.seq) } : {}),
  };
}

interface Scope {
  call: string;
  anchor?: Promise<Anchor>;
}
const scope = new AsyncLocalStorage<Scope>();

/** Runs a tool's handler as the call `call`: every cloud request it makes is anchored to it. */
export function inCall<T>(call: ToolCall | undefined, run: () => Promise<T>): Promise<T> {
  return call?.id ? scope.run({ call: call.id }, run) : run();
}

/**
 * `api` whose requests made inside a tool call (`inCall`) carry its anchor. `anchors` is read per request: a spare's
 * tools exist before the session's tap; without one a request names the call alone, and Org takes the thread's last seq.
 */
export function anchoredApi(api: CloudApi, anchors: () => Anchors | undefined): CloudApi {
  return {
    origin: api.origin && (() => api.origin!()),
    ready: api.ready && (() => api.ready!()),
    stream: api.stream && ((path, body, signal) => api.stream!(path, body, signal)),
    async call(method, path, o = {}) {
      const s = scope.getStore();
      if (!s) return api.call(method, path, o);
      const a = anchors();
      s.anchor ??= a ? a.of(s.call) : Promise.resolve({ call: s.call });
      return api.call(method, path, { ...o, headers: { ...o.headers, ...anchorHeaders(await s.anchor) } });
    },
  };
}
