// The replay of design 029's S2: every fixture's Slack calls, produced again
// from what the machine reported of the turn (its journal events and live
// deltas) and the recorded outcomes of the calls, in the fixture's time. The
// renderer is the runner's own; only its input differs: journal instead of
// harness. Equal calls at equal times mean the journal is enough to write
// Slack from; what is not equal is a fact the journal lacks, taken from the
// fixture's `source` entries under a name in FACTS. That list is what the
// journal has to gain before a platform writer can replace the runner's (S3).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalDelta, JournalEvent } from '../../protocol.js';
import type { HarnessEvent } from '../harness/types.js';
import type { Act, Answer, Entry, Fixture } from './record.js';
import { world } from './world.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const DIR = path.join(import.meta.dirname, 'fixtures');
/** What Slack is asked, not told: the edge's reads when a message comes in, answered at once here and not compared. */
const READS = new Set(['conversations.info', 'users.info', 'auth.test']);

type Source = HarnessEvent | Act;
/**
 * The facts the journal lacks, each as the source records that carry it. With
 * FACTS='' the replay reads the journal alone; with one left out, the fixture
 * that needs it fails. Measured on these fixtures; a fact is here because a
 * fixture is not equal without it.
 * Not in the list because the journal has them, though only inside the text
 * written for the model: who sent a message (their Slack id) and whether it
 * addressed the agent, read here from the `[Slack: from …]` line of `input`.
 */
const FACTS: Record<string, (s: Source) => boolean> = {
  /** Reasoning began: its card shows before the first word of it. The journal's first sign is the first `reasoning.delta`. */
  'reasoning.began': (s) => 't' in s && s.t === 'block' && s.phase === 'start' && s.kind === 'thinking',
  /** The harness's word for why a turn failed ("credits"): the footer shows it; `turn.failed` carries a sentence made from it. */
  'turn.detail': (s) => 't' in s && s.t === 'turn_ended',
  /** The harness's id of a subagent, which the Stop and result buttons carry; the journal has its own id for it. */
  'task.id': (s) => 't' in s && s.t === 'task',
  /** A card the agent posted: no journal event at all. */
  'card.posted': (s) => 'act' in s && s.act === 'card',
  /** The agent asked to send a file: `attachment.shared` is written once the file is read, later by the read. */
  'file.asked': (s) => 'act' in s && s.act === 'file',
  /** Who pressed a button, as Slack knows them: `ask.closed` names the product's user, the card says the Slack name. */
  'press.user': (s) => 'act' in s && s.act === 'press',
  /** A `!command` and its answer in the thread: no journal event at all. */
  'command.given': (s) => 'act' in s && s.act === 'command',
  /** The harness process ended, and its last word: the thread is told before `turn.failed` is written, which says only that it ended. */
  'harness.died': (s) => 'act' in s && s.act === 'crash',
  /**
   * A model call began to answer, and the context it carried. A step still running then never ran (its call broke off and
   * was retried) and leaves its card; a compaction's card closes with the context after it (`session.compacted` has `afterTokens` null).
   */
  'request.first_token': (s) => 't' in s && s.t === 'request' && s.phase === 'first_token',
};
const admitted = new Set(process.env.FACTS === undefined ? Object.keys(FACTS) : process.env.FACTS.split(',').filter(Boolean));
const has = (fact: string, s: Source) => admitted.has(fact) && FACTS[fact](s);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Call = { at: number; method: string; args: unknown };
/** The calls that write, with ids numbered in the order they first appear among them. */
function writes(entries: Entry[]): Call[] {
  const seen = new Map<string, string>();
  const count = new Map<string, number>();
  const calls = entries.flatMap((e) => ('out' in e && e.out === 'call' && !READS.has(e.method) ? [{ at: e.at, method: e.method, args: e.args }] : []));
  return JSON.parse(
    JSON.stringify(calls).replace(/\b([a-z]+)#\d+\b/g, (id, kind: string) => {
      if (!seen.has(id)) seen.set(id, `${kind}#${count.set(kind, (count.get(kind) ?? 0) + 1).get(kind)}`);
      return seen.get(id)!;
    }),
  );
}

async function replay(fx: Fixture): Promise<Call[]> {
  const answers = new Map<string, Answer[]>();
  for (const e of fx.entries) {
    if (!('out' in e) || e.out !== 'call') continue;
    const r = fx.entries.find((x) => 'out' in x && x.out === 'result' && x.n === e.n) as Extract<Entry, { out: 'result' }> | undefined;
    const list = answers.get(e.method) ?? [];
    answers.set(e.method, list);
    list.push({ ms: (r?.at ?? e.at) - e.at, error: r && !r.ok ? r.error : undefined });
  }
  const w = await world({ kind: fx.kind, script: (m, _a, nth) => (READS.has(m) ? { ms: 0 } : answers.get(m)?.[nth - 1]) });
  cleanups.push(w.close);
  const { SILENT } = await import('../system-prompt.js');
  const src = fx.entries.flatMap((e) => ('in' in e && e.in === 'source' ? [e] : []));
  /** The source record that carries a fact, nearest in time to `at`. */
  const fact = <T extends Source>(name: string, at: number, pick: (s: Source) => s is T): T | undefined =>
    src.filter((e) => has(name, e.what) && pick(e.what)).sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0]?.what as T | undefined;
  const push = (...es: HarnessEvent[]) => w.t.h.push(...es);
  const open: { text?: string; thinking?: string } = {};
  /**
   * The open text block's deltas so far. What its whole text has beyond them was held back to the block's end (the space
   * that ends it could have led to a SILENT); Slack is given it then, the journal has it only in `message.completed`.
   */
  let said = '';
  const tail = (whole: string) => {
    if (open.text && whole.startsWith(said) && whole.length > said.length) push({ t: 'live', kind: 'text', id: open.text, delta: whole.slice(said.length) });
    if (open.text) push({ t: 'block', phase: 'end', id: open.text, kind: 'text' });
    open.text = undefined;
    said = '';
  };
  const prepared = new Set<string>();
  const tasks = new Map<string, string>();
  let cost: number | undefined;
  let lastCall = '';

  const fromSource = (s: Source) => {
    if ('act' in s) {
      if (has('card.posted', s) && s.act === 'card') w.card(s.spec);
      if (has('file.asked', s) && s.act === 'file') w.file(s.args, s.callId);
      if (has('command.given', s) && s.act === 'command') w.command(s.raw, s.user);
      if (has('harness.died', s) && s.act === 'crash') w.crash(s.message);
      return;
    }
    if (has('request.first_token', s)) push(s);
    if (has('reasoning.began', s) && s.t === 'block') (open.thinking = s.id), push(s);
  };

  // biome-ignore lint/suspicious/noExplicitAny: journal data is read by its event type here, as a client of the wire would
  const fromJournal = (type: string, d: any, at: number, actor?: { via?: string }) => {
    const live = (kind: 'text' | 'thinking') => {
      if (!open[kind]) push({ t: 'block', phase: 'start', id: (open[kind] = d.blockId as string), kind });
      push({ t: 'live', kind, id: open[kind]!, delta: d.text });
      if (kind === 'text') said += d.text;
    };
    const end = (kind: 'text' | 'thinking') => {
      if (open[kind]) push({ t: 'block', phase: 'end', id: open[kind]!, kind });
      open[kind] = undefined;
    };
    switch (type) {
      case 'message.received': {
        const m = /^\[Slack: from [^\n]*?\(<@(\w+)>\)[^\n]*?, (mentions you|does not mention you)[^\n]*\]\n([\s\S]*)$/.exec(d.input);
        if (!m && actor?.via === 'api') return w.web(d.input, d.ifBusy);
        if (!m) throw new Error(`no sender in ${d.input}`);
        return w.send(m[3], m[1], m[2] === 'mentions you');
      }
      case 'reasoning.delta':
        return live('thinking');
      case 'reasoning.completed':
        return end('thinking'), push({ t: 'thinking', delta: d.text });
      case 'message.delta':
        return live('text');
      case 'message.completed':
        return tail(d.text), push({ t: 'text', delta: d.text }, { t: 'message' });
      case 'tool.preparing':
        return prepared.add(d.callId), push({ t: 'block', phase: 'start', id: d.callId, kind: 'tool', name: d.toolName });
      case 'tool.started':
        lastCall = d.callId;
        if (prepared.delete(d.callId)) push({ t: 'block', phase: 'end', id: d.callId, kind: 'tool' }, { t: 'message' });
        return push({ t: 'tool', id: d.callId, name: d.toolName, input: d.input, ...(d.parentCallId ? { parent: d.parentCallId } : {}) });
      case 'tool.completed':
        return push({ t: 'tool_result', id: d.callId, ok: true, output: d.output });
      case 'tool.failed':
        return d.settledBy ? undefined : push({ t: 'tool_result', id: d.callId, ok: false, output: d.message });
      case 'subagent.started': {
        const s = d.subagent;
        const id = fact('task.id', at, (x): x is Extract<HarnessEvent, { t: 'task' }> => 't' in x && x.t === 'task' && x.state === 'started')?.id ?? s.id;
        tasks.set(s.id, id);
        return push({ t: 'task', id, state: 'started', title: s.name, agentType: s.agentType, background: s.background });
      }
      case 'subagent.progress':
        return push({ t: 'task', id: tasks.get(d.subagentId)!, state: 'progress', doing: d.activity, tools: d.toolCalls, tokens: d.tokens });
      case 'subagent.ended': {
        const s = d.subagent;
        const state = s.status === 'completed' ? 'done' : s.status === 'failed' ? 'failed' : 'stopped';
        return push({ t: 'task', id: tasks.get(s.id)!, state, result: s.result ?? undefined, error: s.error ?? undefined, durationMs: s.durationMs ?? undefined });
      }
      case 'usage.recorded':
        cost = d.costUsd === null ? undefined : Number(d.costUsd);
        return d.usedTokens === null ? undefined : push({ t: 'request', phase: 'end', usage: { input: d.usedTokens } });
      case 'turn.completed':
        if (d.silent) push({ t: 'block', phase: 'start', id: 'silent', kind: 'text' }, { t: 'live', kind: 'text', id: 'silent', delta: SILENT }, { t: 'block', phase: 'end', id: 'silent', kind: 'text' }, { t: 'text', delta: SILENT });
        return push({ t: 'turn_ended', reason: 'done', costTotalUsd: cost });
      case 'turn.cancelled':
        return push({ t: 'turn_ended', reason: 'interrupted' });
      case 'session.compaction_started':
        return push({ t: 'compaction', phase: 'start' });
      case 'session.compacted':
        return push({ t: 'compaction', phase: 'end', trigger: d.auto ? 'auto' : 'manual', before: d.beforeTokens ?? undefined });
      case 'turn.failed': {
        if (d.error.code === 'runtime_failed') return admitted.has('harness.died') ? undefined : w.crash(d.error.message);
        const told = fact('turn.detail', at, (x): x is Extract<HarnessEvent, { t: 'turn_ended' }> => 't' in x && x.t === 'turn_ended');
        return push({ t: 'turn_ended', reason: 'error', detail: told ? told.detail : d.error.message });
      }
      case 'ask.opened': {
        const a = d.ask;
        if (a.approval) return w.gate(a.approval.toolName, a.approval.input, a.approval.callId, a.approval.toolName === 'Bash' ? 'command' : 'tool');
        // biome-ignore lint/suspicious/noExplicitAny: as above
        const questions = a.question.questions.map((q: any) => ({ question: q.text, header: q.header, multiSelect: q.multiSelect, options: q.options.map((o: any) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) }));
        return w.gate('AskUserQuestion', { questions }, lastCall, 'question');
      }
      case 'ask.closed': {
        const a = d.ask;
        const told = fact('press.user', at, (x): x is Extract<Act, { act: 'press' }> => 'act' in x && x.act === 'press');
        const user = told?.user ?? a.closedBy.id;
        if (a.approval) return w.press(a.answer.decision, user);
        const q = a.question.questions[0];
        // biome-ignore lint/suspicious/noExplicitAny: as above
        return w.press(`0.${q.options.findIndex((o: any) => o.label === a.answer.answers[0].choices[0])}`, user);
      }
      case 'attachment.shared':
        return admitted.has('file.asked') ? undefined : w.file({ path: d.attachment.name, comment: d.caption ?? undefined, title: d.title ?? undefined }, d.callId);
    }
  };

  let end = 0;
  for (const e of fx.entries) {
    end = Math.max(end, e.at);
    if (!('in' in e)) continue;
    await w.pass(e.at - w.tl.at());
    if (e.in === 'source') fromSource(e.what);
    else {
      const x: JournalEvent | JournalDelta = e.in === 'event' ? e.event : e.delta;
      fromJournal(x.type, x.data, e.at, 'actor' in x ? (x.actor ?? undefined) : undefined);
    }
  }
  await w.pass(end + 1000 - w.tl.at());
  await w.done();
  return writes(w.R.stable(fx.name, w.tl.entries).entries);
}

const line = (c?: Call) => (c ? `${c.at} ${c.method} ${JSON.stringify(c.args)}` : '(none)');
/** Two lines from where they part. */
function parted(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 60);
  return `  want ${a.slice(0, 30)} … ${a.slice(from, i + 200)}\n  got  ${b.slice(0, 30)} … ${b.slice(from, i + 200)}`;
}

describe('Slack, written again from what the machine reported', () => {
  for (const f of readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()) {
    it(f.replace('.json', ''), async () => {
      const fx: Fixture = JSON.parse(readFileSync(path.join(DIR, f), 'utf8'));
      const want = writes(fx.entries);
      const got = await replay(fx);
      if (process.env.REPORT) {
        const i = want.findIndex((c, k) => JSON.stringify(c) !== JSON.stringify(got[k]));
        const at = i < 0 && got.length > want.length ? want.length : i;
        const body = at < 0 ? 'equal' : `differs at call ${at + 1} of ${want.length} (got ${got.length})\n${parted(line(want[at]), line(got[at]))}`;
        writeFileSync(process.env.REPORT, `${fx.name}: ${body}\n`, { flag: 'a' });
        return;
      }
      expect(got).toEqual(want);
    });
  }
});
