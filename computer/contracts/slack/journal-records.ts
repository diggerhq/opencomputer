// The journal, read as the thread fold hears a session (thread-fold.ts): each
// event and live delta becomes the records a harness would have given the
// runner for it. Plain state, no clock, no call.
//
// Where a model call began to answer and where reasoning began are live
// records only (`model.responding`, `reasoning.started`): a reader that lost
// them opens the reasoning at its first delta.
//
// Read so far: a person's message, text, reasoning, tool calls, asks,
// subagents, files, cards, compaction, usage, where the session works, a
// turn's end. Not yet: a
// harness that died.

import { SILENT } from './silent.js';
import type { Block } from './message-writer.js';
import type { FoldInput, Heard } from './thread-fold.js';

/** A journal event or a live delta, as far as it is read here. */
export interface Reported {
  type: string;
  turnId?: string | null;
  actor?: { id: string; via?: string } | null;
  data: unknown;
}

/** Whether an actor is a person: not a thread, an agent's key or the platform (the runner's `senderOf`). */
const isPerson = (a: Reported['actor']) => !a || !(/^cs_/.test(a.id) || a.id === 'system' || a.id === 'platform' || a.via === 'system' || a.via === 'agent');

export interface Reader {
  /** The open text and reasoning blocks. */
  text?: string;
  thinking?: string;
  /** The ask a typed message answered. */
  answered?: string;
  /** The open text block's deltas so far. */
  said: string;
  /** This model call's text came in deltas (the fold's `streamed`): a block none of whose deltas came is read whole at its end. */
  streams?: true;
  /** Tool calls announced before their input was whole. */
  prepared: Record<string, true>;
  costUsd?: number;
}

export const reader = (): Reader => ({ said: '', prepared: {} });

type In = FoldInput extends infer I ? (I extends { at: number } ? Omit<I, 'at'> : never) : never;

/**
 * The fold's inputs for one event or delta, in order; the caller adds the
 * time. `card`: a card's spec as Slack shows it (the runner's `toSlack`,
 * which needs json-render); a missing renderer throws so the feed can count a refused card.
 */
export function read(r: Reader, x: Reported, o: { card?: (spec: unknown) => { text: string; blocks: Block[] } } = {}): In[] {
  // biome-ignore lint/suspicious/noExplicitAny: journal data is read by its event type, as a client of the wire would
  const d = x.data as any;
  const turn = x.turnId ?? undefined;
  const records = (...rs: Heard[]): In[] => rs.map((record) => ({ type: 'record', ...(turn ? { turn } : {}), record }));
  const live = (kind: 'text' | 'thinking'): Heard[] => {
    const out: Heard[] = [];
    if (!r[kind]) out.push({ t: 'block', phase: 'start', id: (r[kind] = d.blockId as string), kind });
    out.push({ t: 'live', kind, id: r[kind]!, delta: d.text });
    if (kind === 'text') {
      r.said += d.text;
      if (d.text) r.streams = true;
    }
    return out;
  };
  const end = (kind: 'text' | 'thinking'): Heard[] => {
    const id = r[kind];
    r[kind] = undefined;
    return id ? [{ t: 'block', phase: 'end', id, kind }] : [];
  };
  // A turn's end leaves no block open.
  if (x.type === 'turn.completed' || x.type === 'turn.cancelled' || x.type === 'turn.failed') {
    r.text = r.thinking = undefined;
    r.said = '';
  }
  switch (x.type) {
    case 'message.received': {
      // Who it is from, as Slack knows them, is in the journal only inside the text written for the model.
      const m = /^\[Slack: from [^\n]*?\(<@(\w+)>\)[^\n]*?, (mentions you|does not mention you)[^\n]*\]\n/.exec(d.input);
      const addressed = d.addressed ?? (!m || m[2] === 'mentions you');
      if (d.answeredAskId) r.answered = d.answeredAskId;
      return [{ type: 'message', turn: turn ?? '', ...(m ? { person: m[1] } : {}), addressed, attended: isPerson(x.actor), ...(!addressed && !d.inlineMention ? { aside: true } : {}), ...(d.answeredAskId ? { answers: d.answeredAskId } : {}) }];
    }
    case 'turn.started':
      // Where the session works rides on its turn (design 029, S3): there before the turn's first path.
      return typeof d?.cwd === 'string' && d.cwd.startsWith('/') ? [{ type: 'where', cwd: d.cwd }] : [];
    case 'model.responding':
      // A model call began to answer, with what it was given to read.
      r.streams = undefined;
      return records({ t: 'request', phase: 'first_token', ...(typeof d.contextTokens === 'number' ? { usage: { input: d.contextTokens } } : {}) });
    case 'reasoning.started':
      return records({ t: 'block', phase: 'start', id: (r.thinking = d.blockId as string), kind: 'thinking' });
    case 'reasoning.delta':
      return records(...live('thinking'));
    case 'reasoning.completed':
      return records(...end('thinking'), { t: 'thinking', delta: d.text });
    case 'message.delta':
      return records(...live('text'));
    case 'message.completed': {
      // What the whole text has beyond its deltas was held back to the block's end; the journal has it only here.
      const whole = d.text as string;
      // A reader that lost every delta of a block (it began inside it) says the block whole, as the fold takes streamed text only live.
      const lost: Heard[] = !r.text && r.streams && whole && d.blockId ? [{ t: 'block', phase: 'start', id: (r.text = d.blockId as string), kind: 'text' }] : [];
      const rest: Heard[] = r.text && whole.startsWith(r.said) && whole.length > r.said.length ? [...lost, { t: 'live', kind: 'text', id: r.text, delta: whole.slice(r.said.length) }] : [];
      const ended = end('text');
      r.said = '';
      return records(...rest, ...ended, { t: 'text', delta: whole }, { t: 'message' });
    }
    case 'tool.preparing':
      r.prepared[d.callId] = true;
      return records({ t: 'block', phase: 'start', id: d.callId, kind: 'tool', name: d.toolName });
    case 'tool.started': {
      const was = r.prepared[d.callId];
      delete r.prepared[d.callId];
      return records(...(was ? ([{ t: 'block', phase: 'end', id: d.callId, kind: 'tool' }, { t: 'message' }] as Heard[]) : []), { t: 'tool', id: d.callId, name: d.toolName, input: d.input, ...(d.parentCallId ? { parent: d.parentCallId } : {}) });
    }
    case 'tool.completed':
      return records({ t: 'tool_result', id: d.callId, ok: true, output: d.output });
    case 'tool.failed':
      return d.settledBy ? [] : records({ t: 'tool_result', id: d.callId, ok: false, output: d.message });
    case 'ask.opened': {
      const a = d.ask;
      if (a.approval) return records({ t: 'ask', id: a.id, approval: { tool: a.approval.toolName, call: a.approval.callId, input: a.approval.input, title: a.approval.title, remembers: a.approval.alwaysAllows, ...(a.approval.description ? { note: a.approval.description } : {}) } });
      // biome-ignore lint/suspicious/noExplicitAny: as above
      return a.question ? records({ t: 'ask', id: a.id, ...(a.question.callId ? { call: a.question.callId } : {}), questions: a.question.questions.map((q: any) => ({ header: q.header, text: q.text, options: q.options })) }) : [];
    }
    case 'ask.updated': {
      // Answers so far, by question: the prompt shows each beside its question.
      const a = d.ask;
      if (!a.question) return [];
      // biome-ignore lint/suspicious/noExplicitAny: as above
      const given = new Map<string, string>(((a.given?.answers ?? []) as any[]).map((x) => [x.questionId, x.choices?.length ? x.choices.join(', ') : (x.text ?? '')]));
      // biome-ignore lint/suspicious/noExplicitAny: as above
      return records({ t: 'ask_given', id: a.id, answers: a.question.questions.map((q: any) => given.get(q.id) || undefined) });
    }
    case 'ask.closed': {
      const a = d.ask;
      if (!a.approval && !a.question) return [];
      const by = a.closedBy?.name || a.closedBy?.id;
      const w = a.answer ?? {};
      // biome-ignore lint/suspicious/noExplicitAny: as above
      const answers = a.question ? { answers: ((w.answers ?? []) as any[]).flatMap((x) => (x.choices?.length ? x.choices : x.text ? [x.text] : [])) } : {};
      // A message typed in the thread declined it: it has a place in the journal (`messageSeq`); an API's refusal with words has none.
      return records({ t: 'ask_closed', id: a.id, status: a.status, ...(w.decision ? { decision: w.decision } : {}), ...(w.mode ? { mode: w.mode } : {}), ...answers, ...(by ? { by } : {}), ...((a.status === 'declined' && w.messageSeq) || r.answered === a.id ? { typed: true } : {}) });
    }
    case 'subagent.started': {
      const a = d.subagent;
      return records({ t: 'task', id: a.id, state: 'started', title: a.name, ...(a.agentType ? { agentType: a.agentType } : {}), background: a.background });
    }
    case 'subagent.progress':
      return records({ t: 'task', id: d.subagentId, state: 'progress', ...(d.activity ? { doing: d.activity } : {}), tools: d.toolCalls, tokens: d.tokens });
    case 'subagent.ended': {
      const a = d.subagent;
      const state = a.status === 'completed' ? 'done' : a.status === 'stopped' ? 'stopped' : 'failed';
      return records({ t: 'task', id: a.id, state, background: a.background, ...(a.result ? { result: a.result } : {}), ...(a.error ? { error: a.error.message } : {}), ...(a.durationMs === null ? {} : { durationMs: a.durationMs, tools: a.toolCalls, tokens: a.tokens }) });
    }
    case 'session.compaction_started':
      return records({ t: 'compaction', phase: 'start' });
    case 'session.compacted':
      return records({ t: 'compaction', phase: 'end', ...(d.beforeTokens === null ? {} : { before: d.beforeTokens }) });
    case 'attachment.shared': {
      // A person's file has a place it came from; the agent's own is shown.
      const a = d.attachment;
      return a.external ? [] : records({ t: 'file', shared: { attachment: { id: a.id, name: a.name, bytes: a.bytes ?? 0 }, caption: d.caption, title: d.title, alt: d.alt } });
    }
    case 'card.posted':
      if (!o.card) throw new Error('card.posted requires a Slack card renderer');
      return records({ t: 'card', id: d.card.id, ...o.card(d.card.spec) });
    case 'usage.recorded':
      r.costUsd = d.costUsd === null ? undefined : Number(d.costUsd);
      return d.usedTokens === null ? [] : records({ t: 'request', phase: 'end', usage: { input: d.usedTokens } });
    case 'turn.completed':
      return records(
        ...(d.silent ? ([{ t: 'block', phase: 'start', id: 'silent', kind: 'text' }, { t: 'live', kind: 'text', id: 'silent', delta: SILENT }, { t: 'block', phase: 'end', id: 'silent', kind: 'text' }, { t: 'text', delta: SILENT }] as Heard[]) : []),
        { t: 'turn_ended', reason: 'done', ...(d.refused === 'credits' ? { refused: 'credits' as const } : {}), ...(r.costUsd === undefined ? {} : { costTotalUsd: r.costUsd }) },
      );
    case 'turn.cancelled':
      return records({ t: 'turn_ended', reason: 'interrupted' });
    case 'turn.steered':
      return records({ t: 'steered' });
    case 'turn.failed':
      // The harness died under the turn: its card says so, and its last word follows below.
      if (d.error.code === 'runtime_failed') return records({ t: 'turn_ended', reason: 'error', detail: 'crashed', ...(typeof d.error.detail === 'string' ? { last: d.error.detail } : {}) });
      return records({ t: 'turn_ended', reason: 'error', detail: d.error.detail ?? d.error.message });
  }
  return [];
}
