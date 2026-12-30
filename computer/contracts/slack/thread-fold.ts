// What a Slack thread should show of a session, as a function: the calls to
// make next, decided from what the session reported (its journal events and
// live deltas), the clock, and how the calls already made ended. It makes no
// call, reads no clock and keeps no timer; its state is plain data (it
// survives JSON.stringify), so whoever holds the thread can stop anywhere and
// go on from the state (design 029, S4: renderer B).
//
//   step(fold, input) → { calls, wake? }
//
// It is the runner's renderer taken apart from the runner: session.ts (what a
// record means for the thread), timeline.ts (steps and their runs),
// thinking.ts and turn-close.ts, over the same message writer
// (message-writer.ts) and the same card texts (step-cards.ts, tool-titles.ts).
// Each part is proven against the recorded fixtures before the next is added
// (src/runner/replay/fold.test.ts says which are equal today).
//
// Folded so far: reply text, step cards, thinking cards, a long turn's
// history, the close and its footer, a message that rotates, the session's
// status, asks, the agents panel, files, cards, a compaction's card, a code channel's
// context bar, a turn no person is in (withheld until one is, or it ends
// having said something), the note for a message held behind a running step,
// the notice of a harness that died under a turn. Not yet: the agents panel
// and what is shown below in a withheld turn, a command's answer (not the machine's, design 029).
//
// Invariants:
// - every id it mints is numbered in the order of its inputs, and a message is
//   named by its turn and its place in it (`messageName`), so two folds of one
//   log name the same things the same;
// - time is an input: `at` on every input, in ms on one steady scale;
// - one call per message is out at a time (the writer's rule), and a turn's
//   close waits for the close before it, so the thread reads in turn order;
// - a call's outcome is an input like any other: nothing here waits.

import { type Agent, type AgentRecord, headline, heardOf, panelBlocks, started } from './agents-panel.js';
import { type ContextBarItem, contextBar } from './context-bar.js';
import { approvalPrompt, decidedPlan, MODE_LABEL, PLAN_TITLE, previewFor, type Question, questionBlocks, questionPrompt } from './ask-prompts.js';
import type { SlackFile } from './file-calls.js';
import { historyBlocks, summarize } from './history.js';
import { taskKey } from './message-render.js';
import { type Block, cards, endsWithText, type Input as WriterInput, type Intent, isEmpty, isFull, openTasks, step as write, type Task, type Writer, writer } from './message-writer.js';
import { type Held, held, show, SILENT, unmarked } from './silent.js';
import { fmtDuration, HELD_STEER_MS, isThinking, OPENING, rollup, stillIn, tail } from './step-cards.js';
import { bashDetails, COMPACTING, compactedTitle, editStats, fmtStatus, HIDDEN_TOOLS, NOT_WORK, POST_CARD_TOOL, SEND_FILE_TOOL, summarizeOutput, todoDetails, toolTitle } from './tool-titles.js';

/** A thinking block shows its card after this long. */
export const THINKING_CARD_MS = 1500;
/** …or this soon, when it would be the first thing a turn addressed to the agent shows. */
export const FIRST_THINKING_CARD_MS = 300;
/** A running step's timer is brought up this often. */
const TICK_MS = 3000;
/** The agents panel is written this long after progress, and this often while an agent runs. */
const PANEL_MS = 2500;
const PANEL_TICK_MS = 5000;
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash']);
/** Calls the words before are still the reply after. */
const NO_STEP = new Set<string>([...NOT_WORK, SEND_FILE_TOOL, POST_CARD_TOOL]);

/** A message's name: its turn and its place among the turn's messages, both read from the log. */
export const messageName = (turn: string, nth: number) => `${turn}.${nth}`;

/**
 * What the harness said, as the runner's session reads it (a subset of
 * src/runner/harness/types.ts HarnessEvent, in its shape, so a runner can pass
 * its records as they are). The journal's events are read into these
 * (journal-records.ts).
 */
export type Heard =
  | { t: 'request'; phase: 'start' | 'first_token' | 'end'; usage?: { input: number; cacheRead?: number; cacheWrite?: number } }
  | { t: 'block'; phase: 'start' | 'end'; id: string; kind: 'text' | 'thinking' | 'tool'; name?: string }
  | { t: 'live'; kind: 'text' | 'thinking'; id: string; delta: string }
  | { t: 'message' }
  | { t: 'text'; delta: string }
  | { t: 'thinking'; delta: string }
  | { t: 'tool'; id: string; name: string; input: unknown; parent?: string }
  | { t: 'tool_result'; id: string; ok: boolean; output: string }
  | { t: 'turn_ended'; reason: 'done' | 'interrupted' | 'error'; detail?: string; costTotalUsd?: number; /** The harness died: its last word. */ last?: string; /** The model provider refused it for credits before it said or did anything (the journal's `turn.completed.refused`). */ refused?: 'credits' }
  /** The model took the messages sent into its turn. */
  | { t: 'steered' }
  /** A subagent started, moved on or ended. They outlive the turn that started them. */
  | ({ t: 'task' } & AgentRecord)
  /** The agent shared a file (the journal's `attachment.shared`, in its shape). */
  | { t: 'file'; shared: Shared }
  /** The agent posted a card, as Slack shows it. */
  | { t: 'card'; id: string; text: string; blocks: Block[] }
  /** The harness began compacting the conversation; `end`: it reached the boundary, with the context it compacted. */
  | { t: 'compaction'; phase: 'start' | 'end'; before?: number }
  /** An ask was opened (the journal's `ask.opened`; the runner makes it itself): an approval of call `call`, or questions. `remembers`: what `Allow for this session` would allow. */
  | { t: 'ask'; id: string; approval?: { tool: string; call: string; input: unknown; title: string; note?: string; remembers?: string | null }; call?: string; questions?: Question[] }
  | { t: 'ask_given'; id: string; answers: (string | undefined)[] }
  /** It was closed. `by`: who answered, as the thread names them; `typed`: by a message sent to the thread, which now sits below. */
  | { t: 'ask_closed'; id: string; status: 'answered' | 'dismissed' | 'declined' | 'interrupted'; decision?: 'allow' | 'always' | 'deny'; mode?: string; answers?: string[]; by?: string; typed?: boolean };

/** A shared file: what Slack's calls carry of it, and the id its bytes are stored under. */
export type Shared = SlackFile & { attachment: { id: string } };

/** What the session is, where a card or the footer says it. */
export interface SessionFacts {
  /** The working directory: paths in a card are shown from it. Unset until a turn says it (`where`): paths are then shown whole, and the footer names no folder. */
  cwd?: string;
  /** What a button's id names the session by (the runner's `buttonAddress`). */
  key?: string;
  model?: string;
  effort?: string;
  speed?: string;
  mode: string;
  /** A code channel, whose context bar shows the session; `branch`: its folder's git branch. */
  channel?: boolean;
  branch?: string;
}

export type Status = 'processing' | 'active';
/**
 * A call to make. `n` comes back with its outcome. `to: 'message'`: one of a
 * message's calls, as the writer decided it, with the session's status a stop
 * carries; `to: 'session'`: the session's status alone. `person`: whose
 * message the session is answering (a message's is who it was opened for).
 * `key`, on a call that makes a message: the message's name, and past the
 * first its count (Slack ends a long stream, and the rest goes in another).
 * `to: 'file'`: `upload` asks Slack for an upload URL and puts the file's
 * bytes there, and its outcome carries Slack's id of the file; `share` shows
 * that file (`slack`) in the thread (file-calls.ts has both). `to: 'channel'`:
 * a code channel's context bar (context-bar.ts). `to: 'thread'`: a note, as
 * plain text in the thread; it has a `key` too. `to: 'log'`: not Slack: a
 * call failed for good and what it carried is not shown; the session's log
 * is told, under the lost call's key, so the agent hears of it.
 */
export interface Lost {
  what: 'reply' | 'file' | 'card' | 'ask' | 'note';
  /** Slack's error, or the exception's words when Slack gave none. */
  code?: string;
  /** Which one, by the log's own id: a file's attachment, an ask, a card, a reply's turn. A note has none. */
  ref?: string;
}
export type Call = { n: number; person?: string } & Body;
type Body =
  | { to: 'message'; message: string; key?: string; intent: Intent; status?: Status }
  | { to: 'session'; status: Status }
  | { to: 'thread'; key: string; text: string }
  | { to: 'channel'; bar: ContextBarItem[] }
  | { to: 'file'; op: 'upload'; file: Shared }
  | { to: 'file'; op: 'share'; file: Shared; slack: string }
  | { to: 'log'; key: string; lost: Lost };

export type FoldInput = { at: number } & (
  /**
   * A message went to the model. `person`: who sent it, as Slack knows them; `addressed`: to the agent, not one it
   * may stay silent on; `attended`: a person sent it (default), not a thread or the platform; `aside`: said to
   * someone else in the thread; `answers`: it answers this ask and does not join the turn.
   */
  | { type: 'message'; turn: string; person?: string; addressed: boolean; attended?: boolean; aside?: boolean; answers?: string }
  /**
   * `old`: read back from the log by a state that woke (`woken` with `hold`), so it was heard before whoever drove
   * the state was gone, and text of a block after it may be in Slack. It does not end the hold.
   */
  | { type: 'record'; turn?: string; record: Heard; old?: true }
  /** Where the session works, as its turn said (`turn.started.cwd`): paths are shown from it from here on. */
  | { type: 'where'; cwd: string }
  /** The time `wake` named has come. */
  | { type: 'wake' }
  /** Call `call` succeeded; `ts`: the message it made; `file`: Slack's id of the file it uploaded. `earlier`: made by an earlier try, so it may hold something else. */
  | { type: 'done'; call: number; ts?: string; file?: string; earlier?: true }
  | { type: 'failed'; call: number; code?: string; message?: string }
  /** No answer says whether call `call`, an append or a stop, took. */
  | { type: 'unknown'; call: number }
  /**
   * This state was kept, and whoever drove it is gone: appends and stops may have gone out that it does not know of.
   * The driver sends the other calls that were out again (`again`); their outcomes come as they would have.
   * `hold`: the state was kept before text that may have gone out since (a block was open), and that text is still
   * to come: an open message is left as it is, so that it never gets shorter, until a block has ended or a tool
   * begun that was not heard before (a record not `old`), or the message closes; then it is written whole. Without
   * it, it is written whole now.
   */
  | { type: 'woken'; hold?: true }
  /**
   * The log this state was folded from no longer holds it (another writer replaced events it took), and another fold
   * begins in its place. Every message this one has open is closed with the text the log still holds: `text` says
   * how many characters of each message that is (see `words`; a message not named, none; not said at all, all the
   * fold has). What was not sent beyond it is dropped and what was sent stays, so no message gets shorter and none
   * is left streaming. After this the fold asks for nothing but those closes, and hears only the outcomes of its
   * messages' calls; one the driver never sent is answered `failed` with `NOT_SENT`. Begun again from kept state
   * (`woken`), it takes an append or a stop that was out as not known to have landed, and closes the message whole.
   */
  | { type: 'left'; text?: Record<string, number> }
);

export interface FoldOut {
  calls: Call[];
  /** Give a `wake` at this time (the clock of `at`), unless an input comes first; each step says it anew. */
  wake?: number;
}

interface Msg {
  name: string;
  person?: string;
  w: Writer;
  /** Slack messages made for it so far. */
  made?: number;
  /** The close it is posted after (a job of `closer`). */
  after?: number;
  /** Last card or file before this message. */
  below?: number;
  /** Of a turn no person is in: not shown before one is, or the turn ends having said something. `behind`: nor before that message's close. */
  held?: true;
  behind?: string;
  /** What its stop says of the session: as it is when the stop is made (`turn`), or this. */
  status?: Status | 'turn';
  decided?: { status?: Status };
}

interface Run {
  id: string;
  steps: string[];
  closed: boolean;
  /** Opened with a `Started` card: waiting for its first step, not left empty. */
  opening?: boolean;
  /** Closed while a step still ran, in this message: its card is written once more, when the turn ends. */
  seg?: string;
}

interface Thinking {
  started: number;
  id: string;
  notes: string;
  /** Its card is not shown yet. */
  waiting: boolean;
}

/** The close of a turn's message: `finish` with the footer, `discard` for a turn that stayed silent. */
interface Job {
  id: number;
  /** `say`: a note below the turn's footer. */
  kind: 'finish' | 'discard' | 'say';
  msg?: string;
  footer?: string;
  text?: string;
  phase: 'queued' | 'closing' | 'deleting' | 'active' | 'processing';
}

/**
 * Earlier messages of a long turn, folded into one grey block (the runner's
 * History). The first folded message is edited into the history; later ones
 * are deleted and their lines added. One message at a time: its close, then
 * its delete, then the history's update.
 */
interface Past {
  ts?: string;
  lines: string[];
  queue: { msg: string; ts?: string; phase: 'closing' | 'closed' | 'deleting' | 'updating' }[];
}

/** An open prompt: its message, and the step card that says how it was answered. */
interface Asked {
  msg: string;
  task?: string;
  /** A plan: it stays, decided, with this head. */
  head?: Block[];
  ts?: string;
  posted: boolean;
  /** A question's parts, and the answers given so far when they wait for its message to be posted. */
  questions?: Question[];
  given?: (string | undefined)[];
  /** Closed before its message was posted: what to do once it is. */
  end?: Extract<Heard, { t: 'ask_closed' }>;
}

/**
 * Subagents, in one message below what the turn had shown when the first of
 * them started (the runner's AgentsPanel). One call at a time; it leaves the
 * state when no agent runs and its last call is through.
 */
interface Panel {
  id: string;
  agents: Agent[];
  ts?: string;
  /** A call is out; `again`: and what it shows has changed since. */
  out: boolean;
  again: boolean;
}

/**
 * A file or a card, shown below what the turn had shown (the runner's
 * `below`): it waits for that message's close (`after`), a file also for its
 * bytes to be with Slack (`slack`), which go up meanwhile.
 */
interface Below {
  posting?: true;
  failed?: true;
  id: number;
  after?: string;
  card?: { id: string; text: string; blocks: Block[] };
  file?: Shared;
  slack?: string;
}

interface Timer {
  due: number;
  kind: 'write' | 'think' | 'tick' | 'panel' | 'panel-tick' | 'held';
  ref: string;
}

const NEW_TURN = { passed: false, said: false, since: false, worked: false, ended: false };

export interface Fold {
  session: SessionFacts;
  /** Streaming is refused for this workspace and token: messages open in edit mode. */
  streaming: boolean;
  flushMs: number;
  /**
   * Begun from state kept before text that may have gone out since (`woken` with `hold`), and no block has ended
   * and no tool begun since: a message this state does not know it made may be in Slack, showing more than this has.
   */
  held?: true;
  /** Given up (`left`): it only ends the streams it has open. */
  left?: true;
  /** It began where another fold of this session was given up: the keys of what it makes end with this. */
  from?: string;
  /** Calls and ids minted so far. */
  n: number;
  minted: number;
  /** A live message that does not end with text and holds this many step cards is folded before more text is written. */
  foldAt: number;
  /** Who hears of a call's outcome. */
  out: Record<string, { message?: string; job?: number; past?: number; ask?: string; panel?: string; below?: number; posted?: number; rotate?: true; lost?: { key: string; what: Lost['what']; ref?: string } }>;
  timers: Timer[];
  msgs: Record<string, Msg>;
  /** The live message. */
  seg?: string;
  /** Who sent the last message. */
  person?: string;
  busy: boolean;
  /** A person is in the running turn, or was in the last (the runner's silence.ts); `unread`: who sent what the turn has not read; `withheld`: the running turn has no person in it and shows nothing yet. */
  attended: boolean;
  unread?: boolean;
  withheld: boolean;
  /** The last message opened while withheld. */
  behind?: string;
  /** The note that a message waits behind a running step was posted for this wait. */
  steerNoted?: true;
  turn: { id: string; msgs: number; start: number; addressed: boolean; spoke: boolean; touched: boolean; pending: boolean; streamed: boolean } & typeof NEW_TURN;
  ctxTokens: number;
  costUsd: number;
  /** The open text block, less a SILENT at either end. */
  block?: Held;
  tools: Record<string, { name: string; input: unknown }>;
  tasks: Record<string, Task>;
  hidden: Record<string, true>;
  started: [string, number][];
  runs: Record<string, Run>;
  run?: string;
  settled: Record<string, true>;
  overtaken: string[];
  abandoned: Record<string, true>;
  thinking: Record<string, Thinking>;
  closer: Job[];
  jobs: number;
  /** Histories with calls still to make, and the turn's current one. */
  pasts: Record<string, Past>;
  past?: number;
  asks: Record<string, Asked>;
  /** The last takes new agents while any of its agents run. */
  panels: Panel[];
  below: Below[];
  /** A compaction that is running: `paused`: it began in a turn, which shows its card; `before`: it reached the boundary. */
  compacting?: { id: string; started: number; paused: boolean; before?: number };
}

export function fold(o: { session: SessionFacts; streaming?: boolean; flushMs?: number; foldAt?: number; from?: { epoch: number; seq: number } }): Fold {
  return {
    // Both: a log can be taken twice from one seq, each time in a later epoch.
    ...(o.from === undefined ? {} : { from: `${o.from.epoch}.${o.from.seq}` }),
    session: o.session,
    streaming: o.streaming ?? true,
    flushMs: o.flushMs ?? 600,
    foldAt: o.foldAt ?? 4,
    n: 0,
    minted: 0,
    out: {},
    timers: [],
    msgs: {},
    busy: false,
    attended: true,
    withheld: false,
    turn: { id: '', msgs: 0, start: 0, addressed: true, spoke: false, touched: false, pending: false, streamed: false, ...NEW_TURN },
    ctxTokens: 0,
    costUsd: 0,
    tools: {},
    tasks: {},
    hidden: {},
    started: [],
    runs: {},
    settled: {},
    overtaken: [],
    abandoned: {},
    thinking: {},
    closer: [],
    jobs: 0,
    pasts: {},
    asks: {},
    panels: [],
    below: [],
  };
}

interface Ctx {
  f: Fold;
  at: number;
  turn?: string;
  /** The record was heard before the state woke: see `record`'s `old`. */
  old?: true;
  calls: Call[];
}

export function step(f: Fold, i: FoldInput): FoldOut {
  const c: Ctx = { f, at: i.at, calls: [] };
  if (i.type === 'left' || f.left) {
    left(c, i);
    return { calls: c.calls };
  }
  switch (i.type) {
    case 'message':
      c.turn = i.turn;
      f.person = i.person ?? f.person;
      received(c, i);
      break;
    case 'record':
      c.turn = i.turn;
      if (i.old) c.old = true;
      heard(c, i.record);
      break;
    case 'where':
      f.session = { ...f.session, cwd: i.cwd };
      break;
    case 'wake':
      wake(c);
      break;
    case 'done':
    case 'failed':
    case 'unknown':
      landed(c, i);
      break;
    case 'woken':
      woken(c, i.hold === true);
      break;
  }
  sweep(f);
  const due = f.timers.reduce<number | undefined>((m, t) => (m === undefined || t.due < m ? t.due : m), undefined);
  return { calls: c.calls, ...(due === undefined ? {} : { wake: due }) };
}

// ---- calls, timers, messages ----

function call(c: Ctx, body: Body, heardBy?: Fold['out'][string]) {
  const f = c.f;
  const n = ++f.n;
  const person = body.to === 'message' ? f.msgs[body.message]?.person : f.person;
  // What this fold makes is its own: under another fold's key it would be that fold's message, and write it over.
  if (f.from !== undefined) {
    if (body.to === 'message' && (body.intent.op === 'start' || body.intent.op === 'post')) body = { ...body, key: `${body.key ?? body.message}@${f.from}` };
    else if (body.to === 'thread' || body.to === 'log') body = { ...body, key: `${body.key}@${f.from}` };
  }
  c.calls.push({ n, ...(person ? { person } : {}), ...body });
  if (heardBy) c.f.out[`c${n}`] = heardBy;
}

function arm(f: Fold, due: number, kind: Timer['kind'], ref: string) {
  f.timers.push({ due, kind, ref });
}

function disarm(f: Fold, kind: Timer['kind'], ref?: string) {
  f.timers = f.timers.filter((t) => t.kind !== kind || (ref !== undefined && t.ref !== ref));
}

/** Every timer that is due, in the order they were due; one armed meanwhile waits for the next wake. */
function wake(c: Ctx) {
  const f = c.f;
  const due = f.timers.filter((t) => t.due <= c.at).sort((a, b) => a.due - b.due);
  for (const t of due) {
    const k = f.timers.indexOf(t);
    if (k < 0) continue; // disarmed by one before it
    f.timers.splice(k, 1);
    if (t.kind === 'write') {
      const m = f.msgs[t.ref];
      if (m) feed(c, m, { type: 'wake' });
    } else if (t.kind === 'think') showThinking(c, t.ref);
    else if (t.kind === 'held') heldSteer(c, t.ref);
    else if (t.kind === 'panel') panelSend(c, t.ref);
    else if (t.kind === 'panel-tick') panelTick(c, t.ref, t.due);
    else {
      arm(f, t.due + TICK_MS, 'tick', '');
      tick(c);
    }
  }
}

type In = WriterInput extends infer I ? (I extends { at: number } ? Omit<I, 'at'> : never) : never;

/** One step of a message's writer, and what it asks for: the timer, the next call, what follows its close. */
function feed(c: Ctx, m: Msg, input: In) {
  const f = c.f;
  const o = write(m.w, { ...input, at: c.at } as WriterInput);
  if (o.streaming === false) f.streaming = false;
  if (m.w.due === undefined) disarm(f, 'write', m.name);
  if (o.wake !== undefined) {
    disarm(f, 'write', m.name);
    arm(f, c.at + o.wake, 'write', m.name);
  }
  if (o.intent) {
    let status: Status | undefined;
    if (o.intent.op === 'stop') {
      // Decided when the stop is first made: a turn that began meanwhile keeps its working status.
      m.decided ??= { status: m.status === 'turn' ? (f.busy ? undefined : 'active') : m.status };
      status = m.decided.status;
    }
    const key = o.intent.op === 'start' || o.intent.op === 'post' ? { key: m.made ? `${m.name}/${m.made + 1}` : m.name } : {};
    call(c, { to: 'message', message: m.name, ...key, intent: o.intent, ...(status ? { status } : {}) }, { message: m.name });
  }
  if (o.settled !== undefined) closed(c, m, o.settled);
}

const live = (f: Fold): Msg | undefined => (f.seg === undefined ? undefined : f.msgs[f.seg]);

/** A new live message; it is posted only after the last turn's close, so the thread reads in order. */
function open(c: Ctx): Msg {
  const f = c.f;
  const after = f.closer.at(-1)?.id;
  const name = messageName(f.turn.id, ++f.turn.msgs);
  const below = f.below.findLast(blocksReply)?.id;
  const held = f.withheld ? { held: true as const, ...(f.behind ? { behind: f.behind } : {}) } : {};
  const m: Msg = { name, ...(f.person ? { person: f.person } : {}), w: writer({ streaming: f.streaming, flushMs: f.flushMs, gated: after !== undefined || below !== undefined || f.withheld }), ...(below === undefined ? {} : { below }), ...(after === undefined ? {} : { after }), ...held };
  if (f.withheld) f.behind = name;
  f.msgs[name] = m;
  f.seg = name;
  return m;
}

/** A message that waits for nothing more is posted. */
function free(c: Ctx, m: Msg) {
  const before = m.behind === undefined ? undefined : c.f.msgs[m.behind];
  if (m.below !== undefined || m.after !== undefined || m.held || (before && before.w.settled === undefined)) return;
  delete m.behind;
  feed(c, m, { type: 'release', show: true });
}

/** What a turn no person was in withheld is shown, in order, or never. */
function reveal(c: Ctx, show: boolean) {
  const f = c.f;
  if (!f.withheld) return;
  f.withheld = false;
  f.behind = undefined;
  for (const m of Object.values(f.msgs)) {
    if (!m.held) continue;
    delete m.held;
    if (show) free(c, m);
    else feed(c, m, { type: 'release', show: false });
  }
}

/** A person is in the running turn from here. */
function join(c: Ctx) {
  if (!c.f.busy) return;
  c.f.attended = true;
  reveal(c, true);
}

/** A message still waits behind a running step: the thread says what it waits on (the runner's held-steer.ts). */
function heldSteer(c: Ctx, key: string) {
  const f = c.f;
  for (const [id, t0] of f.started) {
    const t = f.tasks[taskKey(id)];
    if (t?.status !== 'in_progress' || t.waiting || isThinking(t)) continue;
    f.steerNoted = true;
    return call(c, { to: 'thread', key, text: stillIn(t.title, c.at - t0) });
  }
}

function steerRead(f: Fold) {
  disarm(f, 'held');
  delete f.steerNoted;
}

/** The live message to write into, a fresh one when it is full or there is none. */
function into(c: Ctx): Msg {
  const m = live(c.f);
  if (m && isFull(m.w)) rotate(c);
  return live(c.f) ?? open(c);
}

function drop(f: Fold, name: string) {
  delete f.msgs[name];
  disarm(f, 'write', name);
}

/** Messages that are through leave the state. */
function sweep(f: Fold) {
  for (const m of Object.values(f.msgs)) {
    if (m.w.settled === undefined || m.w.call || m.name === f.seg) continue;
    if (f.closer.some((j) => j.msg === m.name)) continue;
    if (Object.values(f.pasts).some((p) => p.queue.some((q) => q.msg === m.name && q.phase === 'closing'))) continue;
    drop(f, m.name);
  }
  f.panels = f.panels.filter((p) => p.out || p.again || running(p) || f.timers.some((t) => t.kind === 'panel' && t.ref === p.id));
}

/** Finalize the live message; the next output starts a new one below. */
function rotate(c: Ctx) {
  const f = c.f;
  if (opening(f)) closeRun(c); // an unclaimed `Started` card is done, not "continues below"
  const m = live(f);
  f.seg = undefined;
  leavePast(f); // what follows sits below a user message or prompt
  if (!m) return;
  if (isEmpty(m.w)) return drop(f, m.name);
  // Running steps continue in the next message; don't leave spinners behind.
  for (const t of openTasks(m.w)) feed(c, m, { type: 'task', task: { ...t, status: 'pending', details: 'continues below ↓', elapsed: undefined } });
  f.run = undefined; // the run's card belongs to the old message
  m.status = 'processing';
  feed(c, m, { type: 'close' });
}

// ---- the session: what a message and a record mean for the thread ----

function received(c: Ctx, i: Extract<FoldInput, { type: 'message' }>) {
  const f = c.f;
  const { addressed } = i;
  const person = i.attended ?? true;
  if (f.busy) {
    // An answer to an ask goes to the ask: the turn goes on where it was.
    if (i.answers !== undefined) return void (person && join(c));
    // A message mid-turn joins the running turn; its output goes on in a fresh message below it.
    rotate(c);
    f.turn.pending = true;
    f.unread = person || f.unread || false;
    if (person && !i.aside) join(c);
    // Counted whether or not one is due: what is named after it has the same name when the log is read again.
    const note = `note.${++f.jobs}`;
    if (person && !f.steerNoted && !f.timers.some((t) => t.kind === 'held')) arm(f, c.at + HELD_STEER_MS, 'held', note);
    return;
  }
  beginTurn(c, person);
  f.turn.addressed = addressed;
  // An addressed turn's message opens now, before the model answers.
  if (addressed) openRun(c);
}

/** `next`: whether the message that starts it brings a person into it; a turn the harness starts by itself takes after what it starts from. */
function beginTurn(c: Ctx, next?: boolean) {
  const f = c.f;
  if (f.busy) return;
  f.busy = true;
  f.attended = next || f.unread || (next ?? f.unread ?? f.attended);
  f.unread = f.behind = undefined;
  f.withheld = !f.attended;
  f.turn = { id: c.turn ?? f.turn.id, msgs: 0, start: c.at, addressed: f.turn.addressed, spoke: false, touched: false, pending: false, streamed: f.turn.streamed, ...NEW_TURN };
  call(c, { to: 'session', status: 'processing' });
  arm(f, c.at + TICK_MS, 'tick', '');
}

function heard(c: Ctx, e: Heard) {
  const f = c.f;
  const t = f.turn;
  judge(f, e);
  // As the runner's Compaction, which sees each record before the session does.
  if (e.t === 'request' && e.phase === 'first_token') compacted(c, (e.usage?.input ?? 0) + (e.usage?.cacheRead ?? 0) + (e.usage?.cacheWrite ?? 0));
  if (e.t === 'turn_ended') compacted(c);
  switch (e.t) {
    case 'request':
      if (e.phase === 'start') {
        // A message the harness held over starts a turn, unseen until its first token.
        if (!f.busy && t.pending) beginTurn(c);
        return;
      }
      beginTurn(c);
      if (e.phase === 'first_token') {
        abandonRunning(c);
        f.turn.streamed = false;
      }
      if (e.phase === 'first_token' || e.usage) {
        const u = e.usage ?? { input: 0 };
        f.ctxTokens = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      }
      return;
    case 'block':
      beginTurn(c);
      if (e.phase === 'end') {
        emit(c, '', true);
        f.block = undefined;
        if (e.kind === 'text') sure(c);
        return stopThinking(c, e.id);
      }
      if (e.kind === 'thinking') startThinking(c, e.id, opening(f) ? 0 : f.turn.addressed && !live(f) && !f.turn.spoke ? FIRST_THINKING_CARD_MS : THINKING_CARD_MS);
      else if (e.kind === 'tool' && e.name) {
        if (HIDDEN_TOOLS.has(e.name)) f.hidden[taskKey(e.id)] = true;
        else {
          f.turn.spoke = true;
          sure(c);
          setTask(c, { id: e.id, name: e.name, title: `${e.name}…`, status: 'in_progress' });
        }
      } else if (e.kind === 'text') f.block = held();
      return;
    case 'live':
      beginTurn(c);
      if (e.kind === 'thinking') return thinkingDelta(c, e.id, e.delta);
      if (e.delta) f.turn.streamed = true;
      return emit(c, e.delta);
    case 'message':
      return beginTurn(c);
    // A message that never streamed arrives only whole.
    case 'text':
      if (!f.turn.streamed && e.delta) emit(c, e.delta, true);
      return;
    case 'thinking':
      return;
    case 'tool':
      return onTool(c, e);
    case 'tool_result':
      steerRead(f);
      return onToolResult(c, e);
    case 'steered':
      return void (f.unread = undefined);
    case 'task':
      return onAgent(c, e);
    case 'compaction':
      return compaction(c, e);
    case 'file':
      return onFile(c, e.shared);
    case 'card':
      return onCard(c, e);
    case 'ask':
      return ask(c, e);
    case 'ask_given':
      return askGiven(c, e);
    case 'ask_closed':
      return askClosed(c, e);
    case 'turn_ended':
      f.costUsd = e.costTotalUsd ?? f.costUsd;
      endTurn(c, e.reason === 'interrupted' ? 'interrupted' : e.detail, e.refused === 'credits');
      if (e.last !== undefined) queue(c, { kind: 'say', text: `:warning: agent process ended: ${e.last}` });
      return;
  }
}

/** Whether the turn will have been silent: what it said and did, as silence.ts counts it for a turn a person is in. */
function judge(f: Fold, e: Heard) {
  const t = f.turn;
  if (e.t === 'tool' && !e.parent) {
    if (!HIDDEN_TOOLS.has(e.name)) t.worked = true;
    if (!NO_STEP.has(e.name)) t.since = false;
  } else if (e.t === 'text' && e.delta.trim()) {
    const words = unmarked(e.delta);
    if (words !== e.delta) t.passed = true;
    if (words) t.said = t.since = true;
    t.ended = e.delta.trim() === SILENT;
  }
}

/** Model text → the live message, without a SILENT that begins or ends its block. */
function emit(c: Ctx, text: string, end = false) {
  const f = c.f;
  const first = f.block && !f.block.shown;
  const t = f.block ? show(f.block, text, end) : unmarked(text);
  const m = live(f);
  if (t && first && m && endsWithText(m.w)) feed(c, into(c), { type: 'text', delta: '\n\n' });
  if (!t) return;
  if (t.trim()) f.turn.spoke = true;
  closeRun(c);
  maybeFold(c);
  feed(c, into(c), { type: 'text', delta: t });
}

function onTool(c: Ctx, e: Extract<Heard, { t: 'tool' }>) {
  if (HIDDEN_TOOLS.has(e.name)) return;
  const { cwd } = c.f.session;
  const title = toolTitle(e.name, e.input, cwd);
  if (e.parent) return patchTask(c, e.parent, { details: `↳ ${title}` });
  c.f.tools[taskKey(e.id)] = { name: e.name, input: e.input };
  const details = e.name === 'TodoWrite' ? todoDetails(e.input) : e.name === 'Bash' ? bashDetails(e.input, cwd) : editStats(e.name, e.input);
  patchTask(c, e.id, { name: e.name, title, details, status: 'in_progress' });
}

function onToolResult(c: Ctx, e: Extract<Heard, { t: 'tool_result' }>) {
  const f = c.f;
  const tool = f.tools[taskKey(e.id)];
  if (!tool) return;
  if (FILE_TOOLS.has(tool.name) && e.ok) f.turn.touched = true;
  const prev = f.tasks[taskKey(e.id)]?.details;
  const details = prev?.startsWith('running') ? undefined : prev;
  patchTask(c, e.id, { status: e.ok ? 'complete' : 'error', details, output: e.ok ? summarizeOutput(tool.name, e.output) : tail(e.output, 240) });
}

function endTurn(c: Ctx, failure?: string, refused = false) {
  const f = c.f;
  if (!f.busy) return;
  emit(c, '', true); // a stopped turn never sees its text block end: what it holds back is shown
  const t = f.turn;
  // As silence.ts: a turn no person is in is silent when its last text is SILENT and it said nothing since its last step.
  const silent = !failure && ((!t.said && !t.worked && t.passed) || (!f.attended && t.ended && !t.since));
  // A turn refused for credits before it did anything is shown as a silent one is: an opening card may be up, and the gateway posts the paywall in its place.
  const hidden = silent || refused;
  reveal(c, !hidden);
  steerRead(f);
  const reason = failure && (failure === 'error_during_execution' ? 'interrupted' : failure);
  disarm(f, 'tick');
  disarm(f, 'think');
  f.thinking = {};
  endSteps(c, reason);
  f.block = undefined;
  f.tools = {};
  const m = live(f);
  f.seg = undefined;
  leavePast(f);
  f.busy = false;
  if (hidden) return queue(c, { kind: 'discard', ...(m ? { msg: m.name } : {}) });
  const footer = (reason ? `⏹ ${reason} · ` : '') + fmtStatus({ ...f.session, durMs: c.at - t.start, ctxTokens: f.ctxTokens });
  const last = m ?? open(c);
  f.seg = undefined;
  queue(c, { kind: 'finish', msg: last.name, footer });
}

// ---- the close of a turn's message, one after another ----

function queue(c: Ctx, job: Pick<Job, 'kind' | 'msg' | 'footer' | 'text'>) {
  const f = c.f;
  const j: Job = { id: ++f.jobs, phase: 'queued', ...job };
  f.closer.push(j);
  if (f.closer.length === 1) begin(c, j);
}

function begin(c: Ctx, j: Job) {
  const f = c.f;
  const m = j.msg === undefined ? undefined : f.msgs[j.msg];
  j.phase = 'closing';
  if (j.kind === 'say') return call(c, { to: 'thread', key: `note.${j.id}`, text: j.text ?? '' }, { job: j.id });
  if (j.kind === 'discard') {
    // A silent turn: what made it out (a card) goes away; no footer.
    if (!m || isEmpty(m.w)) return m && drop(f, m.name), status(c, j, false);
    return feed(c, m, { type: 'close' });
  }
  if (!m) return status(c, j, false);
  m.status = 'turn';
  const blocks: Block[] = [{ type: 'context', elements: [{ type: 'mrkdwn', text: j.footer ?? '' }] } as Block];
  feed(c, m, { type: 'close', blocks });
}

/** A message's close is through. `stopped`: a stream was stopped, and carried the session's status. */
function closed(c: Ctx, m: Msg, stopped: boolean) {
  released(c, m.name);
  for (const x of Object.values(c.f.msgs)) if (x.behind === m.name) free(c, x);
  if (folded(c, m)) return;
  const j = c.f.closer[0];
  if (!j || j.msg !== m.name || j.phase !== 'closing') return; // a rotated message: nothing follows
  if (j.kind === 'finish') return status(c, j, stopped);
  feed(c, m, { type: 'discard' });
  if (m.w.call) j.phase = 'deleting';
  else status(c, j, false);
}

/** `set`: the stop carried a status. Otherwise (no stream, edit mode, a failure, silent) it is set here. */
function status(c: Ctx, j: Job, set: boolean) {
  if (set || c.f.busy) return working(c, j);
  j.phase = 'active';
  call(c, { to: 'session', status: 'active' }, { job: j.id });
}

/** A turn that began while this closed keeps its working status, whatever landed last. */
function working(c: Ctx, j: Job) {
  if (!c.f.busy) return finished(c, j);
  j.phase = 'processing';
  call(c, { to: 'session', status: 'processing' }, { job: j.id });
}

function finished(c: Ctx, j: Job) {
  const f = c.f;
  f.closer = f.closer.filter((x) => x.id !== j.id);
  for (const m of Object.values(f.msgs)) {
    if (m.after !== j.id) continue;
    delete m.after;
    free(c, m);
  }
  if (j.kind === 'finish' && f.session.channel) call(c, { to: 'channel', bar: contextBar({ ...f.session, costUsd: f.costUsd, ctxTokens: f.ctxTokens }) });
  const next = f.closer[0];
  if (next) begin(c, next);
}

/** The outcome of a call. */
function landed(c: Ctx, i: Extract<FoldInput, { type: 'done' | 'failed' | 'unknown' }>) {
  const f = c.f;
  const who = f.out[`c${i.call}`];
  if (!who) return;
  delete f.out[`c${i.call}`];
  const head = f.closer[0];
  // A call that carried something to show, and failed for good: said to the log before it is forgotten.
  const lost = (key: string, what: Lost['what'], ref?: string) => {
    if (i.type !== 'failed') return;
    const code = i.code ?? i.message;
    call(c, { to: 'log', key, lost: { what, ...(code === undefined ? {} : { code }), ...(ref === undefined ? {} : { ref }) } });
  };
  if (who.lost) {
    lost(who.lost.key, who.lost.what, who.lost.ref);
    if (who.posted !== undefined) landedBelow(c, who.posted);
    return;
  }
  if (who.rotate) return rotate(c);
  if (who.past !== undefined) return pastLanded(c, who.past, i.type === 'done');
  if (who.below !== undefined) {
    lost(`file.${who.below}`, 'file', f.below.find((x) => x.id === who.below)?.file?.attachment.id);
    return uploaded(c, who.below, i.type === 'done' ? i.file : undefined);
  }
  if (who.panel !== undefined) return panelLanded(c, who.panel, i.type === 'done' ? i.ts : undefined);
  if (who.ask !== undefined) {
    lost(`ask.${who.ask}`, 'ask', who.ask);
    return askLanded(c, who.ask, i.type === 'done' ? i.ts : undefined);
  }
  if (who.job !== undefined) {
    if (head?.id === who.job && head.kind === 'say') lost(`note.${head.id}`, 'note');
    if (!head || head.id !== who.job) return;
    return head.phase === 'active' ? working(c, head) : finished(c, head);
  }
  const m = who.message === undefined ? undefined : f.msgs[who.message];
  if (!m) return;
  const op = m.w.call?.op;
  const open = m.w.settled === undefined;
  if (i.type === 'done' && (op === 'start' || op === 'post')) m.made = (m.made ?? 0) + 1;
  // Made after the state was kept, by the object before this one: it may show text this fold has not been given yet.
  if (f.held && i.type === 'done' && i.earlier && (op === 'start' || op === 'post') && !m.w.closed) feed(c, m, { type: 'doubt' });
  if (i.type === 'unknown') feed(c, m, { type: 'unknown' });
  else feed(c, m, i.type === 'done' ? { type: 'done', ...(i.ts === undefined ? {} : { ts: i.ts }), ...(i.earlier ? { earlier: true } : {}) } : { type: 'failed', ...(i.code === undefined ? {} : { code: i.code }), ...(i.message === undefined ? {} : { message: i.message }) });
  // The message ended on a write that failed (a stop or a delete carries nothing): its text is not shown.
  if (open && m.w.settled === false && op !== 'stop' && op !== 'delete') lost(m.name, 'reply', m.name.slice(0, m.name.lastIndexOf('.')));
  if (head && head.msg === m.name && head.phase === 'deleting' && !m.w.call) status(c, head, false);
}

/**
 * Whether a driver that begins from kept state sends this call, which was out when it was kept, again. Not an append
 * or a stop, which cannot be sent twice; nor, on `hold`, an update of an open reply: it would put back text older
 * than what the message shows.
 */
export function again(f: Fold, call: Call, hold: boolean): boolean {
  if (call.to !== 'message') return true;
  const op = call.intent.op;
  if (op === 'append' || op === 'stop') return false;
  return !(op === 'update' && hold && f.msgs[call.message]?.w.closed === false);
}

/**
 * What an open message shows is in doubt: its stream is ended and it is written whole; on `hold`, only when the fold
 * has what it shows (`sure`). A message that had closed got nothing after the state was kept, so it is not held.
 */
function woken(c: Ctx, hold: boolean) {
  const f = c.f;
  if (hold) f.held = true;
  for (const m of Object.values(f.msgs)) {
    const op = m.w.call?.op;
    const held = hold && !m.w.closed;
    const resent = op !== undefined && op !== 'append' && op !== 'stop' && !(held && op === 'update');
    // Sent again by the driver, and its answer is as it would have been. A held message is told all the same: a start
    // or a post that had made it before must not write it over (`done.earlier`).
    if (resent && (!held || op === 'delete')) continue;
    if (!resent) for (const [n, who] of Object.entries(f.out)) if (who.message === m.name) delete f.out[n];
    feed(c, m, { type: held ? 'doubt' : 'unknown' });
  }
}

/** The fold is given up (`left`): each message is closed with the text the log holds, by its writer alone. */
function left(c: Ctx, i: FoldInput) {
  const f = c.f;
  const leave = (m: Msg, input: In) => {
    const o = write(m.w, { ...input, at: c.at } as WriterInput);
    if (o.intent) call(c, { to: 'message', message: m.name, intent: o.intent }, { message: m.name });
  };
  if (!f.left) {
    f.left = true;
    f.timers = [];
    const text = i.type === 'left' ? i.text : undefined;
    for (const m of Object.values(f.msgs)) leave(m, { type: 'leave', ...(text ? { text: text[m.name] ?? 0 } : {}) });
    return;
  }
  if (i.type === 'woken') {
    // Begun again from kept state while it closed: an append or a stop that was out is not sent again (`again`), so
    // whether it took is not known, and the message is closed as after any write whose answer was lost.
    for (const m of Object.values(f.msgs)) {
      const op = m.w.call?.op;
      if (op !== 'append' && op !== 'stop') continue;
      for (const [n, who] of Object.entries(f.out)) if (who.message === m.name) delete f.out[n];
      leave(m, { type: 'unknown' });
    }
    return;
  }
  if (i.type !== 'done' && i.type !== 'failed' && i.type !== 'unknown') return;
  const who = f.out[`c${i.call}`];
  delete f.out[`c${i.call}`];
  const m = who?.message === undefined ? undefined : f.msgs[who.message];
  if (!m) return;
  if (i.type === 'done') leave(m, { type: 'done', ...(i.ts === undefined ? {} : { ts: i.ts }) });
  else leave(m, i.type === 'failed' ? { type: 'failed', ...(i.code === undefined ? {} : { code: i.code }) } : { type: 'unknown' });
}

/** The characters of text the fold has for each message: what a fold of the log up to here would show. */
export function words(f: Fold): Record<string, number> {
  return Object.fromEntries(Object.values(f.msgs).map((m) => [m.name, m.w.items.reduce((n, i) => n + (i.kind === 'text' ? i.text.length : 0), 0)]));
}

/**
 * Each message Slack has: `text`, the characters of text the fold has for it (sent, or sent at the next write),
 * `stream`, a native stream that may still run, and `open`, still taking text (a closed one whose last write is out is not). For a driver that gives a fold up or begins again below it.
 */
export function seen(f: Fold): { message: string; ts: string; stream: boolean; open: boolean; text: number }[] {
  const all: { message: string; ts: string; stream: boolean; open: boolean; text: number }[] = [];
  for (const { name, w } of Object.values(f.msgs)) {
    if (w.ts) all.push({ message: name, ts: w.ts, stream: w.mode === 'native' && !w.settled, open: !w.closed, text: w.items.reduce((n, x) => n + (x.kind === 'text' ? x.text.length : 0), 0) });
  }
  return all;
}

/** What the fold has of each held message is now what the log has: see `woken`. */
function sure(c: Ctx) {
  if (c.old) return; // a block after this one may be in Slack: the state was kept more than one block ago
  delete c.f.held;
  for (const m of Object.values(c.f.msgs)) if (m.w.doubt) feed(c, m, { type: 'sure' });
}

// ---- a compaction's card (the runner's compaction.ts) ----

function compaction(c: Ctx, e: Extract<Heard, { t: 'compaction' }>) {
  const f = c.f;
  if (!f.compacting) {
    // The start repeats while it runs; an end with no start began now, as far as is known.
    const a = { id: `compact-${++f.jobs}`, started: c.at, paused: f.busy };
    f.compacting = a;
    if (a.paused) {
      closeRun(c); // its own card, not a step of the tool calls before it
      setTask(c, { id: a.id, title: COMPACTING, status: 'in_progress' });
    }
  }
  if (e.phase === 'end') f.compacting.before = e.before ?? 0;
}

/** The next request started (`after`: its context), or the turn ended without one. */
function compacted(c: Ctx, after?: number) {
  const f = c.f;
  const a = f.compacting;
  if (!a) return;
  delete f.compacting;
  // One that never reached the boundary failed or was interrupted: the turn's end marks its card.
  if (a.before === undefined || !a.paused) return;
  setTask(c, { id: a.id, title: compactedTitle(a.before, after, c.at - a.started), status: 'complete' });
  closeRun(c);
}

// ---- files and cards (the runner's Session.below) ----

/** The live message closes and output goes on under what is posted next; the message that post waits for. */
function under(c: Ctx): string | undefined {
  const m = live(c.f);
  rotate(c);
  return m && c.f.msgs[m.name] && m.w.settled === undefined ? m.name : undefined;
}

/** The bytes go up while the message before closes; the file is shared only after it, so it lands below. */
function onFile(c: Ctx, file: Shared) {
  const f = c.f;
  const b: Below = { id: ++f.jobs, file };
  f.below.push(b);
  call(c, { to: 'file', op: 'upload', file }, { below: b.id });
  const after = under(c);
  if (after !== undefined) b.after = after;
}

function onCard(c: Ctx, e: { id: string; text: string; blocks: Block[] }) {
  const f = c.f;
  const b: Below = { id: ++f.jobs, card: { id: e.id, text: e.text, blocks: e.blocks } };
  const after = under(c);
  if (after !== undefined) b.after = after;
  f.below.push(b);
  shown(c);
}

/** `slack`: Slack's id of the file; none: the upload failed, and the file is not shown. */
function uploaded(c: Ctx, id: number, slack?: string) {
  const f = c.f;
  const b = f.below.find((x) => x.id === id);
  if (!b) return;
  if (!slack) b.failed = true;
  else b.slack = slack;
  shown(c);
}

function released(c: Ctx, msg: string) {
  let any = false;
  for (const b of c.f.below) if (b.after === msg) (b.after = undefined), (any = true);
  if (any) {
    freeBelow(c);
    shown(c);
  }
}

/** A failed upload may finish out of order. A reply still waits for every earlier post. */
function landedBelow(c: Ctx, id: number): void {
  const f = c.f;
  f.below = f.below.filter((b) => b.id !== id);
  freeBelow(c);
  shown(c);
}

/** A file still waiting for its bytes can be overtaken once the preceding stream closes. */
function blocksReply(b: Below) {
  return b.after !== undefined || !!b.card || !!b.slack;
}

function freeBelow(c: Ctx) {
  const f = c.f;
  for (const m of Object.values(f.msgs)) {
    const through = m.below;
    if (through === undefined || f.below.some((b) => b.id <= through && blocksReply(b))) continue;
    delete m.below;
    free(c, m);
  }
}

/** Keep the post in order until Slack answers, even when a whole turn arrives at once. */
function shown(c: Ctx): void {
  const b = c.f.below.find((x) => x.failed || blocksReply(x));
  if (!b || b.posting || b.after !== undefined) return;
  // An upload may fail before the preceding stream has finished closing.
  if (b.failed) return landedBelow(c, b.id);
  b.posting = true;
  if (b.card) call(c, { to: 'message', message: `card.${b.id}`, intent: { op: 'post', text: b.card.text, blocks: b.card.blocks, placeholder: false } }, { posted: b.id, lost: { key: `card.${b.id}`, what: 'card', ref: b.card.id } });
  else if (b.file) call(c, { to: 'file', op: 'share', file: b.file, slack: b.slack! }, { posted: b.id, lost: { key: `file.${b.id}`, what: 'file', ref: b.file.attachment.id } });
}

// ---- the agents panel (the runner's agents.ts and Session.onTask) ----

const running = (p: Panel) => p.agents.some((a) => a.status === 'running');

function onAgent(c: Ctx, e: AgentRecord) {
  const f = c.f;
  const owner = f.panels.find((p) => p.agents.some((a) => a.id === e.id));
  if (owner) return panelWrite(c, owner, heardOf(owner.agents.find((a) => a.id === e.id)!, e, c.at).now);
  if (e.state !== 'started') return;
  let p = f.panels.at(-1);
  if (!p || !running(p)) {
    if (f.busy) rotate(c); // the panel is posted below what streamed so far; narration continues under it
    p = { id: `p${++f.jobs}`, agents: [], out: false, again: false };
    f.panels.push(p);
    arm(f, c.at + PANEL_TICK_MS, 'panel-tick', p.id);
  }
  p.agents.push(started(e, c.at));
  panelWrite(c, p, true);
}

/** `now`: a start or an end is shown at once; progress waits, so a busy agent costs one call in a while. */
function panelWrite(c: Ctx, p: Panel, now: boolean) {
  const f = c.f;
  if (now) {
    disarm(f, 'panel', p.id);
    return panelSend(c, p.id);
  }
  if (!f.timers.some((t) => t.kind === 'panel' && t.ref === p.id)) arm(f, c.at + PANEL_MS, 'panel', p.id);
}

function panelSend(c: Ctx, id: string) {
  const p = c.f.panels.find((x) => x.id === id);
  if (!p) return;
  if (p.out) return void (p.again = true);
  p.out = true;
  const text = headline(p.agents);
  const blocks = panelBlocks(p.id, p.agents, c.at);
  call(c, { to: 'message', message: `agents.${p.id}`, intent: p.ts ? { op: 'update', ts: p.ts, text, blocks } : { op: 'post', text, blocks, placeholder: false } }, { panel: p.id });
}

/** Elapsed times move while an agent runs. */
function panelTick(c: Ctx, id: string, due: number) {
  const p = c.f.panels.find((x) => x.id === id);
  if (!p || !running(p)) return;
  arm(c.f, due + PANEL_TICK_MS, 'panel-tick', id);
  panelWrite(c, p, false);
}

function panelLanded(c: Ctx, id: string, ts?: string) {
  const p = c.f.panels.find((x) => x.id === id);
  if (!p) return;
  p.out = false;
  if (ts) p.ts ??= ts;
  if (!p.again) return;
  p.again = false;
  panelSend(c, id);
}

// ---- asks (the runner's prompts.ts) ----

/** An ask's prompt is posted at once, below the live message, and its step card says it waits. */
function ask(c: Ctx, e: Extract<Heard, { t: 'ask' }>) {
  const f = c.f;
  const key = f.session.key ?? '';
  const msg = `ask.${e.id}`;
  if (e.approval) {
    const a = e.approval;
    const plan = a.title === PLAN_TITLE;
    if (!plan) patchTask(c, a.call, { details: 'waiting for approval ↓', waiting: true });
    const p = approvalPrompt({ key, id: e.id, tool: a.tool, title: a.title, ...(a.note ? { note: a.note } : {}), preview: previewFor(a.tool, a.input, f.session.cwd), plan, bypass: plan && !a.remembers, remember: !plan && !!a.remembers });
    f.asks[e.id] = { msg, task: a.call, posted: false, ...(plan ? { head: p.head } : {}) };
    return call(c, { to: 'message', message: msg, intent: { op: 'post', text: a.title, blocks: p.blocks, placeholder: false } }, { ask: e.id });
  }
  const qs = e.questions ?? [];
  const id = e.call;
  if (id !== undefined) patchTask(c, id, { details: 'waiting for your answer ↓', waiting: true });
  f.asks[e.id] = { msg, ...(id === undefined ? {} : { task: id }), posted: false, questions: qs };
  call(c, { to: 'message', message: msg, intent: { op: 'post', text: qs[0]?.text ?? 'Question', blocks: questionPrompt({ key, id: e.id, questions: qs }), placeholder: false } }, { ask: e.id });
}

function askLanded(c: Ctx, id: string, ts?: string) {
  const a = c.f.asks[id];
  if (!a || a.posted) return;
  a.posted = true;
  if (ts) a.ts = ts;
  if (a.end) askClosed(c, a.end);
  else if (a.given) askGiven(c, { t: 'ask_given', id, answers: a.given });
}

/** A question answered in part: each answer shows beside its question, and the others keep their buttons. */
function askGiven(c: Ctx, e: Extract<Heard, { t: 'ask_given' }>) {
  const a = c.f.asks[e.id];
  if (!a?.questions) return;
  if (!a.posted || !a.ts) return void (a.given = e.answers);
  delete a.given;
  call(c, { to: 'message', message: a.msg, intent: { op: 'update', ts: a.ts, text: 'Question', blocks: questionBlocks({ key: c.f.session.key ?? '', id: e.id, questions: a.questions, answers: e.answers }) } });
}

/** The decision goes on the step card and the prompt goes away; a plan stays, decided, and work continues below it. */
function askClosed(c: Ctx, e: Extract<Heard, { t: 'ask_closed' }>) {
  const f = c.f;
  const a = f.asks[e.id];
  if (!a) return;
  if (!a.posted) return void (a.end = e);
  delete f.asks[e.id];
  const who = e.status === 'interrupted' ? undefined : e.by;
  if (who) join(c); // one who answers in a turn is in it
  if (a.head) {
    const label = e.status === 'answered' && e.decision !== 'deny' ? `✅ plan approved · ${MODE_LABEL[e.mode ?? ''] ?? e.mode}` : e.status === 'answered' ? '↩︎ keep planning' : e.status;
    const md = `${label}${who ? ` · ${who}` : ''}`;
    rotate(c);
    if (a.ts) call(c, { to: 'message', message: a.msg, intent: { op: 'update', ts: a.ts, text: md, blocks: decidedPlan(a.head, md) } });
    return;
  }
  // A typed reply is now below: once the prompt is gone, the turn continues under it.
  if (a.ts) call(c, { to: 'message', message: a.msg, intent: { op: 'delete', ts: a.ts } }, e.typed ? { rotate: true } : undefined);
  let details: string;
  if (e.answers) {
    // A question: what was chosen, and why it ended if it was not answered.
    const summary = e.answers.join(' · ');
    const note = e.status === 'declined' ? 'replied in text' : e.status === 'dismissed' ? `dismissed by ${e.by ?? ''}` : 'cancelled';
    details = e.status === 'answered' ? `→ ${summary}` : [summary && `→ ${summary}`, note].filter(Boolean).join(' · ');
  } else {
    const label = e.status === 'answered' ? (e.decision === 'always' ? 'allowed for session' : e.decision === 'deny' ? 'denied' : 'allowed') : e.status;
    details = `${label}${who ? ` by ${who}` : ''}`;
  }
  if (a.task !== undefined) patchTask(c, a.task, { details, waiting: false });
  if (e.typed && !a.ts) rotate(c);
}

// ---- the turn's history (the runner's History and maybeFold) ----

/**
 * New narration is starting after the live message already holds `foldAt`
 * cards: fold that message into the turn's compact history and continue in a
 * fresh one, so a long turn never shows more than a few steps at once.
 */
function maybeFold(c: Ctx) {
  const f = c.f;
  const m = live(f);
  if (!m || endsWithText(m.w) || openTasks(m.w).length || cards(m.w) < f.foldAt) return;
  f.seg = undefined;
  f.run = undefined; // the run's card belongs to a message that is going away
  if (f.past === undefined) f.past = ++f.jobs;
  const p = (f.pasts[f.past] ??= { lines: [], queue: [] });
  p.lines.push(...summarize(m.w.items));
  p.queue.push({ msg: m.name, phase: 'closing' });
  feed(c, m, { type: 'close' });
}

/** The turn's history takes no more messages; it stays until its calls are through. */
function leavePast(f: Fold) {
  const id = f.past;
  f.past = undefined;
  if (id !== undefined && !f.pasts[id]?.queue.length) delete f.pasts[id];
}

/** A folded message's close is through. */
function folded(c: Ctx, m: Msg) {
  for (const [id, p] of Object.entries(c.f.pasts)) {
    const q = p.queue.find((x) => x.msg === m.name && x.phase === 'closing');
    if (!q) continue;
    q.phase = 'closed';
    if (m.w.ts) q.ts = m.w.ts;
    pastNext(c, Number(id));
    return true;
  }
  return false;
}

/** The history's next call: the delete of a later message, then the update with the lines as they are now. */
function pastNext(c: Ctx, id: number) {
  const f = c.f;
  const p = f.pasts[id];
  for (let q = p?.queue[0]; p && q; q = p.queue[0]) {
    if (q.phase !== 'closed') return; // its close, or a call of its own, is out
    if (!q.ts) {
      p.queue.shift(); // never posted: nothing to fold into
      continue;
    }
    if (!p.ts) {
      p.ts = q.ts;
      q.phase = 'updating';
      return call(c, { to: 'message', message: q.msg, intent: { op: 'update', ts: p.ts, blocks: historyBlocks(p.lines) } }, { past: id });
    }
    q.phase = 'deleting';
    return call(c, { to: 'message', message: q.msg, intent: { op: 'delete', ts: q.ts } }, { past: id });
  }
  if (p && f.past !== id) delete f.pasts[id];
}

function pastLanded(c: Ctx, id: number, ok: boolean) {
  const p = c.f.pasts[id];
  const q = p?.queue[0];
  if (!p || !q) return;
  if (q.phase === 'deleting' && ok) {
    q.phase = 'updating';
    return call(c, { to: 'message', message: q.msg, intent: { op: 'update', ts: p.ts!, blocks: historyBlocks(p.lines) } }, { past: id });
  }
  p.queue.shift(); // through, or failed: the next message's fold goes on
  pastNext(c, id);
}

// ---- steps and their runs (the runner's timeline.ts) ----

const mint = (f: Fold, kind: 'run' | 'think') => `${kind}-${++f.minted}`;
const runOf = (f: Fold): Run | undefined => (f.run === undefined ? undefined : f.runs[f.run]);
const stepsOf = (f: Fold, run: Run) => run.steps.flatMap((id) => f.tasks[taskKey(id)] ?? []);

/** The opening card is still waiting for its first step. */
function opening(f: Fold) {
  const run = runOf(f);
  return !!run?.opening && !run.closed && !run.steps.length;
}

function newRun(f: Fold, o: Partial<Run> = {}): Run {
  const run: Run = { id: mint(f, 'run'), steps: [], closed: false, ...o };
  f.runs[run.id] = run;
  f.run = run.id;
  return run;
}

/** The turn's first card, before the model shows anything: `Started`, which the first step replaces. */
function openRun(c: Ctx) {
  const m = into(c);
  const run = newRun(c.f, { opening: true });
  feed(c, m, { type: 'task', task: { id: run.id, title: OPENING, status: 'in_progress', opening: true } });
}

/** Settle an unclaimed opening card: done (text came first) or failed with `reason`. */
function settleOpening(c: Ctx, reason?: string) {
  const run = runOf(c.f)!;
  run.closed = true;
  const done: Task = { id: run.id, title: OPENING, status: 'complete', final: true, opening: true };
  const m = live(c.f);
  if (m) feed(c, m, { type: 'task', task: reason ? { ...done, status: 'error', details: reason } : done });
}

function setTask(c: Ctx, t: Task, tick = false) {
  const f = c.f;
  const k = taskKey(t.id);
  // An update to a settled step would land mid-text or open a stray card, so it is only remembered.
  if (f.settled[k]) return void (f.tasks[k] = t);
  if (t.status === 'in_progress' && !f.started.some(([id]) => id === t.id)) f.started.push([t.id, c.at]);
  f.tasks[k] = t;
  const m = into(c); // may rotate first, which drops the current run
  let run = runOf(f);
  if (!run?.steps.includes(t.id)) {
    if (!run || run.closed) run = newRun(f);
    run.steps.push(t.id);
  }
  feed(c, m, { type: 'task', task: rollup(run.id, stepsOf(f, run), run.closed), tick });
}

function patchTask(c: Ctx, id: string, patch: Partial<Task>, tick = false) {
  const f = c.f;
  const k = taskKey(id);
  if (f.hidden[k] || f.abandoned[k]) return;
  const next: Task = { ...(f.tasks[k] ?? { id, title: '…', status: 'in_progress' }) };
  for (const [key, v] of Object.entries(patch)) if (v !== undefined || key === 'details') (next as unknown as Record<string, unknown>)[key] = v;
  if (patch.waiting) next.elapsed = undefined;
  setTask(c, next, tick);
}

/**
 * Text is about to follow: the run is closed and takes no more updates, which
 * would land mid-text. If nothing in it runs it folds into its summary now;
 * otherwise its card stays as it is until the end of the turn.
 */
function closeRun(c: Ctx) {
  const f = c.f;
  const run = runOf(f);
  const m = live(f);
  if (!run || run.closed || !m) return;
  if (opening(f)) return settleOpening(c);
  run.closed = true;
  for (const id of run.steps) f.settled[taskKey(id)] = true;
  const steps = stepsOf(f, run);
  if (steps.some((s) => s.status === 'in_progress')) {
    run.seg = m.name;
    f.overtaken.push(run.id);
  } else feed(c, m, { type: 'task', task: rollup(run.id, steps, true) });
}

/**
 * A model call starts: every tool result of the previous one has arrived, so
 * a step still running never ran (a call that broke off and was retried). It
 * leaves its run; a card left with no steps says so.
 */
function abandonRunning(c: Ctx) {
  const f = c.f;
  for (const id of new Set([...(f.run === undefined ? [] : [f.run]), ...f.overtaken])) {
    const run = f.runs[id];
    if (!run) continue;
    const orphans = run.steps.filter((s) => {
      const t = f.tasks[taskKey(s)];
      return t?.status === 'in_progress' && !isThinking(t);
    });
    if (!orphans.length) continue;
    const first = f.tasks[taskKey(orphans[0]!)]!;
    run.steps = run.steps.filter((s) => !orphans.includes(s));
    for (const s of orphans) {
      delete f.tasks[taskKey(s)];
      f.started = f.started.filter(([x]) => x !== s);
      f.abandoned[taskKey(s)] = true;
    }
    const m = run.seg === undefined ? live(f) : f.msgs[run.seg];
    const steps = stepsOf(f, run);
    // A spinner with nothing behind it must go; a closed run's card otherwise waits for the end of the turn.
    if (!steps.length) m && feed(c, m, { type: 'task', task: { id: run.id, title: first.title, status: 'pending', details: 'not run', final: true } });
    else if (!run.closed) m && feed(c, m, { type: 'task', task: rollup(run.id, steps, false) });
  }
  // A run emptied by its orphans is over; the opening card's run is still waiting for its first step.
  const run = runOf(f);
  if (run && !run.steps.length && !opening(f)) f.run = undefined;
  f.overtaken = f.overtaken.filter((id) => f.runs[id]?.steps.length);
}

/** Live elapsed time on slow steps. */
function tick(c: Ctx) {
  const f = c.f;
  for (const [id, t0] of [...f.started]) {
    const t = f.tasks[taskKey(id)];
    if (t?.status !== 'in_progress' || t.waiting || isThinking(t)) continue;
    const ms = c.at - t0;
    if (ms >= 4000) patchTask(c, id, { elapsed: fmtDuration(ms) }, true);
  }
}

/** The turn is over: running steps show as interrupted, the run closes, the state clears. `failure`: why, for an unclaimed opening card. */
function endSteps(c: Ctx, failure?: string) {
  const f = c.f;
  if (opening(f)) settleOpening(c, failure);
  const interrupt = (id: string) => {
    const t = f.tasks[taskKey(id)];
    if (t?.status === 'in_progress') f.tasks[taskKey(id)] = { ...t, status: 'error', details: 'interrupted', interrupted: true };
  };
  for (const id of f.overtaken) {
    const run = f.runs[id];
    if (!run) continue;
    run.steps.forEach(interrupt);
    const m = run.seg === undefined ? undefined : f.msgs[run.seg];
    if (m) feed(c, m, { type: 'task', task: rollup(run.id, stepsOf(f, run), true) });
  }
  const run = runOf(f);
  if (run && !run.closed) {
    run.steps.forEach(interrupt);
    closeRun(c);
  }
  f.run = undefined;
  f.runs = {};
  f.overtaken = [];
  f.tasks = {};
  f.hidden = {};
  f.started = [];
  f.settled = {};
  f.abandoned = {};
}

// ---- thinking cards (the runner's thinking.ts) ----

/** Thinking block `key` started; its card shows after `delay` ms if it is still going (0: now). */
function startThinking(c: Ctx, key: string, delay: number) {
  const f = c.f;
  disarm(f, 'think', key);
  f.thinking[taskKey(key)] = { started: c.at, id: mint(f, 'think'), notes: '', waiting: true };
  if (delay <= 0) showThinking(c, key);
  else arm(f, c.at + delay, 'think', key);
}

function showThinking(c: Ctx, key: string) {
  const b = c.f.thinking[taskKey(key)];
  if (!b?.waiting) return;
  b.waiting = false;
  setTask(c, { id: b.id, title: 'Thinking…', status: 'in_progress', details: tail(b.notes) });
}

function thinkingDelta(c: Ctx, key: string, text: string) {
  const b = c.f.thinking[taskKey(key)];
  if (!b || !text) return;
  b.notes += text;
  if (!b.waiting) patchTask(c, b.id, { details: tail(b.notes) });
}

function stopThinking(c: Ctx, key: string) {
  const f = c.f;
  const b = f.thinking[taskKey(key)];
  if (!b) return;
  delete f.thinking[taskKey(key)];
  if (b.waiting) return disarm(f, 'think', key);
  const secs = Math.max(1, Math.round((c.at - b.started) / 1000));
  patchTask(c, b.id, { title: `Thought for ${secs}s`, status: 'complete', details: tail(b.notes) });
}

export { SILENT };
