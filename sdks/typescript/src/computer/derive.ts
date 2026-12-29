// What is derived from rows and never stored (design 026, section 3.2): which threads are things, what
// needs the person, the state a thread shows, the sections of home, and the order of the list.
//
// One module, pure, importing nothing. Org and the web client both compute from it, so the list, home
// and `list_work` cannot disagree: Org imports this file
// (services/managed-agents/src/actors/org/derive.ts).
//
// The inputs are the feed's rows in camelCase, named structurally so that a feed row is one and Org
// can build one from its records. A time is only ever read as set or null, or compared with another
// of the same field; `position` is a number.

/** A time as rows carry it: an ISO string on a session, epoch milliseconds on a place. */
export type When = string | number;

/** What this module reads of a thread: a `session` feed row is one. */
export interface ThreadIn {
  id: string;
  owner: { id: string };
  status: string;
  asks: readonly { id: string; status: string; kind?: string; turnId?: string; createdAt?: string }[];
  /** Its running subagents: background ones keep it working after its turn ends. */
  subagents?: readonly unknown[];
  lastTurn: { id: string; status: string; endedAt?: string; error?: unknown } | null;
  inbox?: readonly { id: string; kind: string; by?: string; at: string; error: string | null; message?: string | null }[];
  lastAgentSeq?: number;
  parentSession?: string | null;
  position?: number;
  doneAt?: When | null;
  earlierAt?: When | null;
  thingSince?: When | null;
  keep?: boolean;
  bot?: boolean;
  /** The key a conversation is addressed by beneath its bot (design 028); null or absent for any other thread. */
  conversation?: string | null;
  /** The member it is to look after, as the server says; null for nobody's. Absent from an older server. */
  holder?: string | null;
}

export interface NeedIn {
  id: string;
  sessionId: string;
  state: string;
  what: string;
  holds?: string | null;
  /** The one member it asks; null when it is for whoever has the thread. */
  asks?: string | null;
  atSeq: number;
  atCall?: string | null;
  createdAt?: When;
}

export interface NoteIn {
  id: string;
  sessionId: string;
  what: string;
  atSeq: number;
  atCall?: string | null;
  createdAt?: When;
}

/** A schedule of a thread (design 027), as its row has it. */
export interface ScheduleIn {
  id: string;
  sessionId: string;
  status: string;
  statusBy?: { via: string } | null;
  statusReason?: string | null;
  nextAt?: string | null;
  createdAt?: string;
  lastRun?: { status: string; started: { sessionId: string | null } | null } | null;
}

export interface ProposalIn {
  id: string;
  type: string;
  target: string;
  by: string;
  state: string;
  what?: string | null;
  atSeq?: number | null;
  atCall?: string | null;
}

export interface ReadIn {
  member: string;
  sessionId: string;
  readSeq: number;
}

/** What a server that has not moved `place` onto the session still sends beside it. */
export interface PlaceIn {
  parentSession?: string | null;
  position: number;
  doneAt: When | null;
  earlierAt: When | null;
  keep: boolean;
}

export interface RowsIn<T extends ThreadIn = ThreadIn> {
  threads: Iterable<T>;
  needs?: Iterable<NeedIn>;
  notes?: Iterable<NoteIn>;
  schedules?: Iterable<ScheduleIn>;
  proposals?: Iterable<ProposalIn>;
  reads?: Iterable<ReadIn>;
}

/** The rows, indexed once. Every function below reads this and nothing else. */
export interface Index<T extends ThreadIn = ThreadIn> {
  threads: Map<string, T>;
  /** The threads directly under each thread, in list order. */
  children: Map<string, T[]>;
  /** The top-level threads, in list order. */
  top: T[];
  /** Open needs by thread, oldest first. */
  needs: Map<string, NeedIn[]>;
  /** Notes by thread, oldest first. */
  notes: Map<string, NoteIn[]>;
  /** Schedules not ended, by thread, oldest first. */
  schedules: Map<string, ScheduleIn[]>;
  /** Open proposals by target. */
  proposals: Map<string, ProposalIn[]>;
  /** `<member>:<sessionId>` to the sequence number that member has read to. */
  reads: Map<string, number>;
}

const NONE: readonly never[] = [];

/**
 * A thread's placement, wherever the server keeps it: on the session once it has the columns of
 * design 026 6.1, else from the `place` row beside it. A session row with a `position` is migrated.
 */
export function placed<T extends ThreadIn>(thread: T, place?: PlaceIn | null): T {
  if (thread.position !== undefined || !place) return thread;
  return {
    ...thread,
    parentSession: place.parentSession ?? null,
    position: place.position,
    doneAt: place.doneAt,
    earlierAt: place.earlierAt,
    keep: place.keep,
  };
}

/** The order of every list of threads: `position`, newest first. Never activity. Ties fall to the id, so the order is total. */
export function byPosition(a: ThreadIn, b: ThreadIn): number {
  const d = (b.position ?? 0) - (a.position ?? 0);
  return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function push<V>(map: Map<string, V[]>, key: string, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function index<T extends ThreadIn>(rows: RowsIn<T>): Index<T> {
  const threads = new Map<string, T>();
  for (const t of rows.threads) threads.set(t.id, t);
  const children = new Map<string, T[]>();
  const top: T[] = [];
  for (const t of threads.values()) {
    const parent = parentOf(threads, t);
    if (parent === null) top.push(t);
    else push(children, parent, t);
  }
  top.sort(byPosition);
  for (const list of children.values()) list.sort(byPosition);
  const needs = new Map<string, NeedIn[]>();
  for (const n of rows.needs ?? NONE) if (n.state === "open") push(needs, n.sessionId, n);
  for (const list of needs.values()) list.sort((a, b) => a.atSeq - b.atSeq || (a.id < b.id ? -1 : 1));
  const notes = new Map<string, NoteIn[]>();
  for (const n of rows.notes ?? NONE) push(notes, n.sessionId, n);
  for (const list of notes.values()) list.sort((a, b) => a.atSeq - b.atSeq || (a.id < b.id ? -1 : 1));
  const schedules = new Map<string, ScheduleIn[]>();
  for (const s of rows.schedules ?? NONE) if (s.status !== "ended") push(schedules, s.sessionId, s);
  const proposals = new Map<string, ProposalIn[]>();
  for (const p of rows.proposals ?? NONE) if (p.state === "open") push(proposals, p.target, p);
  const reads = new Map<string, number>();
  for (const r of rows.reads ?? NONE) reads.set(`${r.member}:${r.sessionId}`, r.readSeq);
  return { threads, children, top, needs, notes, schedules, proposals, reads };
}

/**
 * The parent a thread is listed under: its `parentSession` when that thread is among the rows. A parent
 * the rows do not hold (deleted, aged out of the feed, not the reader's to see) leaves the thread
 * top-level here, so no thread is ever unreachable from the list.
 */
function parentOf(threads: ReadonlyMap<string, ThreadIn>, t: ThreadIn): string | null {
  const p = t.parentSession ?? null;
  return p !== null && p !== t.id && threads.has(p) ? p : null;
}

/** Top-level: no parent. */
export function isTopLevel(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  return t !== undefined && parentOf(ix.threads, t) === null;
}

/** A bot (design 028): a top-level thread that does not end. The only one of these that somebody says. */
export function isBot(ix: Index, id: string): boolean {
  return ix.threads.get(id)?.bot === true && isTopLevel(ix, id);
}

/**
 * A conversation of a bot (design 028 3.3): it has a key and its parent is a bot. Beneath a thread that is no
 * longer a bot it is an ordinary thread that keeps its key.
 */
export function isConversation(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  return t !== undefined && t.conversation != null && t.parentSession != null && isBot(ix, t.parentSession);
}

/**
 * The conversation a member has with a bot (design 028 3.3, 8.3): the thread beneath it under the key `user:<member>`,
 * which is where that person's words go and what the bot's page shows as its chat. Null when they have none yet.
 */
export function conversationOf<T extends ThreadIn>(ix: Index<T>, bot: string, member: string): T | null {
  if (!isBot(ix, bot)) return null;
  const key = `user:${member}`;
  return childrenOf(ix, bot).find((c) => c.conversation === key) ?? null;
}

/**
 * Whose a thread is on home (design 028 8.1): a conversation under the key `user:<member>` is that member's, though the
 * bot's owner owns it; any other thread is its owner's. A bot whose row is not here is another's, published: only its
 * owner is sent it (design 031 2). The row says whose it is (`holder`): a direct message in Slack is its person's, and
 * a thread in a Slack channel, which several people have, is null and on nobody's home. One without it goes by its key.
 */
export function holderOf(ix: Index, t: ThreadIn): string | null {
  if (t.holder !== undefined) return t.holder;
  if (!isConversation(ix, t.id) && (t.parentSession == null || ix.threads.has(t.parentSession))) return t.owner.id;
  return /^user:([^:]+)/.exec(t.conversation ?? "")?.[1] ?? t.owner.id;
}

/** The bot a thread is or is beneath, else null. Whatever is beneath a bot and is no conversation is its work. */
export function botOf(ix: Index, id: string): string | null {
  const top = topOf(ix, id);
  return isBot(ix, top) ? top : null;
}

/** A thing: top-level, not a bot, and `thingSince` is set. Derived, never created. */
export function isThing(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  return t !== undefined && isTopLevel(ix, id) && !isBot(ix, id) && t.thingSince != null;
}

/** Loose: top-level, and neither a bot nor a thing. */
export function isLoose(ix: Index, id: string): boolean {
  return isTopLevel(ix, id) && !isBot(ix, id) && !isThing(ix, id);
}

/** The threads directly under a thread, in list order. */
export function childrenOf<T extends ThreadIn>(ix: Index<T>, id: string): readonly T[] {
  return ix.children.get(id) ?? NONE;
}

/** Every thread under a thread, at any depth, parents before their children. */
export function descendantsOf<T extends ThreadIn>(ix: Index<T>, id: string): T[] {
  const out: T[] = [];
  const seen = new Set<string>([id]);
  const walk = (at: string) => {
    for (const c of childrenOf(ix, at)) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
      walk(c.id);
    }
  };
  walk(id);
  return out;
}

/** A thread's ancestors, nearest first. Stops at a cycle. */
export function ancestorsOf<T extends ThreadIn>(ix: Index<T>, id: string): T[] {
  const out: T[] = [];
  const seen = new Set<string>([id]);
  let t = ix.threads.get(id);
  while (t) {
    const p = parentOf(ix.threads, t);
    if (p === null || seen.has(p)) break;
    seen.add(p);
    t = ix.threads.get(p);
    if (t) out.push(t);
  }
  return out;
}

/** The top-level thread a thread is under: itself when it is top-level. */
export function topOf(ix: Index, id: string): string {
  const up = ancestorsOf(ix, id);
  return up[up.length - 1]?.id ?? id;
}

/** 1 for a top-level thread, 2 for a thread under it, and so on. */
export function depthOf(ix: Index, id: string): number {
  return ancestorsOf(ix, id).length + 1;
}

/**
 * Why a thread may not be moved under `parent` (null: to top level), or null when it may
 * (design 026 5.5): `cycle` under itself or a thread under it, `too_deep` when the thread or anything
 * under it would sit deeper than `maxDepth` (`THREAD_DEPTH_MAX`), `not_top` for a bot (design 028 7).
 */
export function placeRefusal(ix: Index, id: string, parent: string | null, maxDepth: number): "cycle" | "too_deep" | "not_top" | null {
  if (parent === null) return null;
  if (ix.threads.get(id)?.bot) return "not_top";
  if (parent === id || ancestorsOf(ix, parent).some((a) => a.id === id)) return "cycle";
  let height = 1;
  for (const d of descendantsOf(ix, id)) {
    let h = 2;
    for (let p = d.parentSession; p && p !== id; p = ix.threads.get(p)?.parentSession) h++;
    if (h > height) height = h;
  }
  return depthOf(ix, parent) + height > maxDepth ? "too_deep" : null;
}

// ── What needs the person ────────────────────────────────────────────────────────────────────────

export function openNeeds(ix: Index, id: string): readonly NeedIn[] {
  return ix.needs.get(id) ?? NONE;
}

/** The harness's own open asks (tool approvals, its question tool): read from the summary, never copied into `need`. */
export function openAsks<T extends ThreadIn>(t: T): T["asks"][number][] {
  return t.asks.filter((a) => a.status === "open");
}

export function failed(t: ThreadIn): boolean {
  return t.lastTurn?.status === "failed";
}

/** The refusals of an agent's or the platform's turn that are the person's to fix: credits. */
export const REFUSED_THEIRS = new Set(["insufficient_credits", "http_402"]);

/**
 * Whether a refused inbox entry is the person's to act on (work 207): their own message, or one of an
 * agent or the platform refused for a cause only they can fix. Any other refusal of an agent's or the
 * platform's turn (the computer did not start, no runner came) is the platform's, and the next turn
 * delivered clears it (session-log `delivered`).
 */
export function refusalIsTheirs(e: { by?: string; error: string | null }): boolean {
  return e.error !== null && (e.by === undefined || e.by.startsWith("user:") || REFUSED_THEIRS.has(e.error));
}

/** The thread's newest input that waits or was refused for the person to act on, when it was refused: the entry, else null. */
export function refusedInput<T extends ThreadIn>(t: T): NonNullable<T["inbox"]>[number] | null {
  let newest: NonNullable<T["inbox"]>[number] | null = null;
  for (const e of t.inbox ?? NONE) if (e.kind === "turn" && (e.error === null || refusalIsTheirs(e)) && (newest === null || e.at >= newest.at)) newest = e;
  return newest !== null && newest.error !== null ? newest : null;
}

/**
 * `session.blocked` (design 026 3.2): what Org stores so that SQL can read it. `openNeedCount` is the
 * count of the thread's open needs. Computed from the summary, so no row can be forgotten (guarantee 2).
 */
export function blocked(t: ThreadIn, openNeedCount: number): boolean {
  return openNeedCount > 0 || t.asks.some((a) => a.status === "open") || failed(t) || refusedInput(t) !== null;
}

/** Needs you, for one thread: an open need, an open harness ask, a failed last turn or a refused newest input. */
export function needsYou(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  return t !== undefined && blocked(t, openNeeds(ix, id).length);
}

/** The open `done` proposal a thread raised on itself, if any: it is finished, not confirmed. */
export function finish(ix: Index, id: string): ProposalIn | null {
  return (ix.proposals.get(id) ?? NONE).find((p) => p.type === "done" && p.by === `agent:${id}`) ?? null;
}

export function isFinished(ix: Index, id: string): boolean {
  return finish(ix, id) !== null;
}

export function isWorking(t: ThreadIn): boolean {
  return t.status === "running" || t.status === "starting" || (t.subagents?.length ?? 0) > 0;
}

export function isDone(t: ThreadIn): boolean {
  return t.doneAt != null;
}

/** The thread a proposal was raised in, where its anchor points: its agent's thread, else its target. */
export function raisedIn(p: ProposalIn): string {
  return p.by.startsWith("agent:") ? p.by.slice("agent:".length) : p.target;
}

/** How far a member has read a thread; 0 when they never opened it. */
export function readSeq(ix: Index, member: string, id: string): number {
  return ix.reads.get(`${member}:${id}`) ?? 0;
}

/** A thread's notes its member has not read past (design 026 5.3). There is no second "seen" state. */
export function unseenNotes(ix: Index, member: string, id: string): NoteIn[] {
  const at = readSeq(ix, member, id);
  return (ix.notes.get(id) ?? NONE).filter((n) => n.atSeq > at);
}

/**
 * Whether something on this thread waits on its owner (guarantee 4): an open need, an open proposal
 * when it is top-level, or a note the owner has not seen. Such a thread is never shown as Earlier,
 * and Org refuses an agent that would close or remove it.
 */
export function waitsOnPerson(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  if (!t) return false;
  if (openNeeds(ix, id).length > 0) return true;
  if (isTopLevel(ix, id) && (ix.proposals.get(id)?.length ?? 0) > 0) return true;
  return unseenNotes(ix, t.owner.id, id).length > 0;
}

export type ThreadState = "done" | "needs_you" | "finished" | "working" | "earlier" | "idle";

/** Whether a thread is shown aged: `earlierAt` is set and nothing on it waits on its person. */
export function isEarlier(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  return t !== undefined && !isDone(t) && t.earlierAt != null && !needsYou(ix, id) && !waitsOnPerson(ix, id);
}

/** The state shown for a thread, the first that applies. There is no "stopped": a failure is a reason it needs you. */
export function stateOf(ix: Index, id: string): ThreadState {
  const t = ix.threads.get(id);
  if (!t) return "idle";
  if (isDone(t)) return "done";
  if (needsYou(ix, id)) return "needs_you";
  if (isFinished(ix, id)) return "finished";
  if (isWorking(t)) return "working";
  if (isEarlier(ix, id)) return "earlier";
  return "idle";
}

/** Whether a thread has a schedule still to run, or paused: it is standing, though nothing happens in it. */
export const hasLiveSchedule = (ix: Index, id: string): boolean => (ix.schedules.get(id)?.length ?? 0) > 0;

/**
 * The schedules in a person's open threads, those to look at first (design 027 4.2): one the platform paused or whose
 * last run failed, then one whose last run reported in a thread they have not read, then the next to run.
 */
export function scheduledOf(ix: Index, member: string): ScheduleIn[] {
  const unread = (id: string | null | undefined): boolean => {
    const t = id == null ? undefined : ix.threads.get(id);
    return t !== undefined && !isDone(t) && (t.lastAgentSeq ?? 0) > readSeq(ix, member, t.id);
  };
  const rank = (s: ScheduleIn): number => {
    if (s.status === "paused" ? s.statusReason != null && s.statusReason !== "done" : s.lastRun?.status === "failed") return 0;
    return s.lastRun?.status === "reported" && unread(s.lastRun.started?.sessionId) ? 1 : 2;
  };
  const out: { s: ScheduleIn; rank: number; at: number }[] = [];
  for (const [id, list] of ix.schedules) {
    const t = ix.threads.get(id);
    if (!t || t.owner.id !== member || isDone(t)) continue;
    for (const s of list) out.push({ s, rank: rank(s), at: s.nextAt ? Date.parse(s.nextAt) : Infinity });
  }
  return out.sort((a, b) => a.rank - b.rank || (a.at === b.at ? (a.s.id < b.s.id ? -1 : 1) : a.at - b.at)).map((x) => x.s);
}

/**
 * Whether the shipped ageing rule may age a thread (design 026 5.9), the seven days aside: it is not
 * kept, is not a bot, has no schedule still to run or paused, does not need the person, has no open proposal (its own finish aside when it is a child), is
 * not working, its owner has read its last output, and no open, un-aged thread is under it.
 */
export function mayAge(ix: Index, id: string): boolean {
  const t = ix.threads.get(id);
  if (!t || isDone(t) || t.earlierAt != null || t.keep || t.bot || hasLiveSchedule(ix, id)) return false;
  if (needsYou(ix, id) || waitsOnPerson(ix, id) || isWorking(t)) return false;
  const child = !isTopLevel(ix, id);
  if ((ix.proposals.get(id) ?? NONE).some((p) => !(child && p.type === "done" && p.by === `agent:${id}`))) return false;
  if ((t.lastAgentSeq ?? 0) > readSeq(ix, t.owner.id, id)) return false;
  return !descendantsOf(ix, id).some((d) => !isDone(d) && d.earlierAt == null);
}

// ── The list ─────────────────────────────────────────────────────────────────────────────────────

export interface UnderLine {
  working: number;
  needsYou: number;
  finished: number;
}

/** The line under a thing: counts over its open descendants. No agent writes it. */
export function lineUnder(ix: Index, id: string): UnderLine {
  const line: UnderLine = { working: 0, needsYou: 0, finished: 0 };
  for (const d of descendantsOf(ix, id)) {
    // A conversation is not a thread of the bot's: what waits in one shows on the bot's own row, to whose it is.
    if (isConversation(ix, d.id)) continue;
    const s = stateOf(ix, d.id);
    if (s === "working") line.working++;
    else if (s === "needs_you") line.needsYou++;
    else if (s === "finished") line.finished++;
  }
  return line;
}

/** "2 working · 1 needs you · 3 finished", leaving out what is zero; empty when all are. */
export function lineText(line: UnderLine): string {
  const parts: string[] = [];
  if (line.working) parts.push(`${line.working} working`);
  if (line.needsYou) parts.push(`${line.needsYou} ${line.needsYou === 1 ? "needs" : "need"} you`);
  if (line.finished) parts.push(`${line.finished} finished`);
  return parts.join(" · ");
}

export interface ListView<T extends ThreadIn = ThreadIn> {
  bots: T[];
  things: T[];
  loose: T[];
  earlier: T[];
  done: T[];
}

/**
 * The list (design 026 4.1): the top-level threads in five groups, each in `position` order. A thread
 * is in exactly one. Pass `owner` to list one person's threads.
 */
export function listOf<T extends ThreadIn>(ix: Index<T>, owner?: string): ListView<T> {
  const view: ListView<T> = { bots: [], things: [], loose: [], earlier: [], done: [] };
  for (const t of ix.top) {
    if (owner !== undefined && t.owner.id !== owner) continue;
    if (isDone(t)) view.done.push(t);
    else if (isEarlier(ix, t.id)) view.earlier.push(t);
    else if (t.bot) view.bots.push(t);
    else if (t.thingSince != null) view.things.push(t);
    else view.loose.push(t);
  }
  return view;
}

export interface ThreadsUnder<T extends ThreadIn = ThreadIn> {
  /** Open and not finished, in `position` order. */
  open: T[];
  /** Finished, not confirmed: the list folds these into one "3 finished" row; the parent's page offers Done on each. */
  finished: T[];
  done: T[];
}

/**
 * The threads directly under a thread, as its row in the list and its page's Threads section show them. A bot's
 * conversations are not among them (design 028 8.1): a conversation is the bot's chat, never a row.
 */
export function threadsUnder<T extends ThreadIn>(ix: Index<T>, id: string): ThreadsUnder<T> {
  const under: ThreadsUnder<T> = { open: [], finished: [], done: [] };
  for (const c of childrenOf(ix, id)) {
    if (isConversation(ix, c.id)) continue;
    if (isDone(c)) under.done.push(c);
    else if (stateOf(ix, c.id) === "finished") under.finished.push(c);
    else under.open.push(c);
  }
  return under;
}

/** What Done on a thread also closes (design 026 5.4): every open thread under it. `working` is what the confirmation names. */
export function closedByDone<T extends ThreadIn>(ix: Index<T>, id: string): { threads: T[]; working: number } {
  const threads = descendantsOf(ix, id).filter((d) => !isDone(d));
  return { threads, working: threads.filter(isWorking).length };
}

/** What a person's message to a Done thread reopens: it and its Done ancestors, never its siblings. */
export function reopenedBy<T extends ThreadIn>(ix: Index<T>, id: string): T[] {
  const t = ix.threads.get(id);
  return [...(t ? [t] : []), ...ancestorsOf(ix, id)].filter(isDone);
}

// ── Home ─────────────────────────────────────────────────────────────────────────────────────────

/** One row of Needs you. Opening it lands on `atSeq` (and `atCall`, when set) of `threadId`. */
export interface NeedsYouRow {
  /** A need; a harness ask; a failed last turn; a newest input the host refused. */
  kind: "need" | "ask" | "failure" | "refused";
  /** The need's id, the ask's id, the failed turn's id or the refused entry's id. */
  id: string;
  threadId: string;
  /** Its top-level thread: the thing the faint line names. Equal to `threadId` for a top-level thread. */
  topId: string;
  /** A need's question, or the host's words for a refusal; null where the client reads it from the summary. */
  what: string | null;
  holds: string | null;
  /** A need's anchor. Null otherwise: an ask's id is its call's, a failure's anchor is its `turn.failed` event. */
  atSeq: number | null;
  atCall: string | null;
  turnId: string | null;
  since: When | null;
}

/** One row of Suggested: an open proposal on a top-level thread. */
export interface SuggestedRow {
  proposal: ProposalIn;
  threadId: string;
  /** The thread it was raised in, where its anchor points. */
  raisedIn: string;
}

/** One row of Since you were last here: a top-level thread with unseen notes anywhere under it. */
export interface ToLookAtRow {
  topId: string;
  /** The newest unseen note: its line is shown, and the row opens its thread at it. */
  note: NoteIn;
  count: number;
}

export interface HomeView {
  needsYou: NeedsYouRow[];
  suggested: SuggestedRow[];
  toLookAt: ToLookAtRow[];
}

const needRow = (n: NeedIn, topId: string): NeedsYouRow => ({
  kind: "need",
  id: n.id,
  threadId: n.sessionId,
  topId,
  what: n.what,
  holds: n.holds ?? null,
  atSeq: n.atSeq,
  atCall: n.atCall ?? null,
  turnId: null,
  since: n.createdAt ?? null,
});

/** The rows one thread puts in Needs you, whoever owns it: the same rows its page's Needs you section shows. */
export function needsYouRows(ix: Index, id: string): NeedsYouRow[] {
  const t = ix.threads.get(id);
  if (!t || isDone(t)) return [];
  const topId = topOf(ix, id);
  const base = { threadId: id, topId, holds: null, atSeq: null, atCall: null, turnId: null };
  const rows: NeedsYouRow[] = [];
  for (const n of openNeeds(ix, id)) {
    rows.push(needRow(n, topId));
  }
  for (const a of openAsks(t)) rows.push({ ...base, kind: "ask", id: a.id, what: null, atCall: a.id, turnId: a.turnId ?? null, since: a.createdAt ?? null });
  if (t.lastTurn && failed(t)) rows.push({ ...base, kind: "failure", id: t.lastTurn.id, what: null, turnId: t.lastTurn.id, since: t.lastTurn.endedAt ?? null });
  const refused = refusedInput(t);
  if (refused) rows.push({ ...base, kind: "refused", id: refused.id, what: refused.message ?? refused.error, since: refused.at });
  return rows;
}

/** Whether note `a` is newer than `b`: by sequence number in one thread, by when it was written across threads. */
function newer(a: NoteIn, b: NoteIn): boolean {
  if (a.sessionId === b.sessionId) return a.atSeq > b.atSeq;
  if (a.createdAt !== undefined && b.createdAt !== undefined && a.createdAt !== b.createdAt) return a.createdAt > b.createdAt;
  return a.id > b.id;
}

/**
 * Home for one person (design 026 4.2): three queries over the rows the client already holds.
 *
 * - Needs you: one row for each open need, open harness ask or failure on a thread the person owns,
 *   at any depth. Done threads have none. A bot's conversation counts as its member's (`holderOf`).
 * - Suggested: the open proposals on the person's top-level threads. A child's finish is on its
 *   parent's page (`threadsUnder`) and never here.
 * - To look at: one row per top-level thread with unseen notes anywhere under it.
 *
 * Every section follows the list's order (the top-level thread's `position`), so nothing here moves
 * because an agent acted.
 */
export function homeOf(ix: Index, person: string): HomeView {
  const home: HomeView = { needsYou: [], suggested: [], toLookAt: [] };
  for (const top of ix.top) {
    const under = [top, ...descendantsOf(ix, top.id)].filter((t) => holderOf(ix, t) === person && !isDone(t));
    for (const t of under) home.needsYou.push(...needsYouRows(ix, t.id));
    if (isDone(top)) continue;
    const mine = top.owner.id === person;
    if (mine) for (const p of ix.proposals.get(top.id) ?? NONE) home.suggested.push({ proposal: p, threadId: top.id, raisedIn: raisedIn(p) });
    let newest: NoteIn | null = null;
    let count = 0;
    // Under another's bot, only the person's own conversation with it is theirs to look at.
    for (const t of mine ? under : under.filter((t) => isConversation(ix, t.id))) {
      for (const n of unseenNotes(ix, person, t.id)) {
        count++;
        if (newest === null || newer(n, newest)) newest = n;
      }
    }
    if (newest) home.toLookAt.push({ topId: top.id, note: newest, count });
  }
  // A question of another's published bot in the person's conversation with it: they are sent the need, and not the
  // conversation's row, which is among its owner's (design 031 2). Anyone else's need may be here before its thread is.
  for (const [id, needs] of ix.needs) if (!ix.threads.has(id)) for (const n of needs) if (n.asks === person) home.needsYou.push(needRow(n, id));
  return home;
}
