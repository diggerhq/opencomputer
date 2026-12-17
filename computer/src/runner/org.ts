// Org as the tools of areas and work call it (design 025 section 8.4): one
// method per route a tool uses, so a tool is written and tested against this
// interface and only `orgClient` knows paths and bodies. The rows are the
// SDK's (sdks/typescript/src/computer/feed-rows.ts), restated here with the
// fields a tool reads, because this package does not import the SDK.
//
// Invariants: a write carries the tool call's id as its Idempotency-Key, and
// every call the turn it is made in (`x-oc-turn`, 8.8), which Org records as
// the cause of any op; a
// reply's fields are all optional to a tool, which says what it sent when Org
// says less; a refusal is a `CloudError`, thrown as cloud.ts throws it.

import type { CloudApi } from './cloud.js';

/** ISO 8601 with offset: every time on the wire. */
export type Instant = string;
export type WorkState = 'ended' | 'finished' | 'yours' | 'working' | 'asleep' | 'quiet' | 'resting';
export const WORK_STATES = ['ended', 'finished', 'yours', 'working', 'asleep', 'quiet', 'resting'] as const;

export type WaitOn = { result: string; state?: string } | { work: string } | { ask: string };
export interface Wait {
  line: string;
  at?: Instant;
  on?: WaitOn;
}
export type Apply = { name: 'work.end' | 'work.move' | 'area.create' | 'notes.save' | 'work.start'; args: Record<string, unknown> };
export interface AskOption {
  id: string;
  label: string;
  detail?: string;
  apply?: Apply;
}
export type Span = { from: number; to: number; by: string };

/** The turn a call is made in and the session making it: what a hand-on and `work.start` carry as `said` (8.8). */
export interface Said {
  session: string;
  turn: string;
}

// ---- the overview read: what list_work returns and the note is built from (8.9, 8.10)

export interface OverviewAsk {
  id: string;
  line: string;
}
export interface OverviewHelper {
  id: string;
  title?: string | null;
  /** The session's status as its row says it (`working`, `idle`, …). */
  status?: string | null;
  lastWords?: string | null;
}
export interface OverviewWork {
  id: string;
  title?: string | null;
  /** The work's own session. */
  sessionId?: string | null;
  state?: WorkState;
  aim?: string | null;
  stands?: string | null;
  next?: string | null;
  hearNextAt?: Instant | null;
  wait?: Wait | null;
  finishedAt?: Instant | null;
  finishLine?: string | null;
  asks?: OverviewAsk[];
  /** How many helpers it has open; `helpers` lists them for the work's own session. */
  helperCount?: number;
  helpers?: OverviewHelper[];
}
export interface OverviewArea {
  id: string;
  name?: string | null;
  heldTo?: string | null;
}
export interface Overview {
  /** Org's clock and the person's time zone (IANA): the note states them and every echoed time is in them. */
  now?: Instant;
  zone?: string;
  /** The person's name, as a `said_` block names them. */
  person?: string;
  /** Asks open for the person across their work. */
  asksOpen?: number;
  /** The caller's area, or the one `area` named. */
  area?: OverviewArea;
  /** An area's session: its work, in the order the screen shows it. A work's session and its helpers: that work. */
  work?: OverviewWork[];
  /** The work the area has open, when `work` is a page of it. */
  openWork?: number;
  /** The sessions the caller started. */
  helpers?: OverviewHelper[];
  /** An area's session: the owner's other areas. */
  areas?: OverviewArea[];
  /** A helper: the session that started it, and itself. */
  parent?: OverviewHelper;
  self?: OverviewHelper;
}

// ---- bodies, as 8.4 names the mutations' args

export interface ReportBody {
  stands: string;
  next: string | null;
  hearNextAt: Instant | null;
  wait: Wait | null;
  aim?: string;
}
export interface AskBody {
  /** `choose`: 2 to 4 options and a recommendation. `provide`: the agent needs something from the person. */
  kind: 'choose' | 'provide';
  line: string;
  why: string;
  options?: AskOption[];
  accepts?: 'text' | 'file';
  recommend?: string;
}
export interface Notes {
  rev: number;
  text: string;
  spans: Span[];
}
export interface TellBody {
  /** The message's id: a retry with it delivers once. */
  id: string;
  to: string;
  text: string;
  handOn?: boolean;
  blocking?: boolean;
  said?: Said;
}
export type ResultKind = 'pr' | 'changes' | 'preview' | 'page' | 'file' | 'document' | 'table';

export interface Org {
  /** `GET /work/overview`. */
  overview(q?: { area?: string; state?: WorkState; limit?: number }): Promise<Overview>;
  /** `work.report`. Answers the standing as it now is, when Org returns it. */
  report(workId: string, body: ReportBody, key: string): Promise<{ work?: OverviewWork; cleared?: string[] }>;
  /** `work.finish`. */
  finish(workId: string, body: { line: string; result?: string }, key: string): Promise<void>;
  /** `work.decided`. */
  decided(workId: string, body: { line: string; why: string }, key: string): Promise<void>;
  /** `work.move`. */
  move(workId: string, body: { areaId: string; why?: string }, key: string): Promise<void>;
  /** `work.rename`, `session.rename`, `area.rename`, by the id's prefix. */
  rename(target: string, name: string, key: string): Promise<void>;
  /** `area.hold`. */
  holdTo(areaId: string, body: { heldTo: string }, key: string): Promise<void>;
  /** `ask.open`. Answers how many asks are open for the person, and their name. */
  ask(askId: string, body: AskBody, key: string): Promise<{ open?: number; person?: string }>;
  /** `ask.withdraw`. */
  withdraw(askId: string, body: { why: string }, key: string): Promise<void>;
  /** `work.start`. */
  startWork(body: { areaId: string; workId: string; brief: string; title?: string; why?: string; said?: Said }, key: string): Promise<{ workId?: string; sessionId?: string; title?: string }>;
  /** `session.start`. */
  startSession(body: { sid: string; parent: string; task: string; briefPath?: string }, key: string): Promise<{ sid?: string }>;
  /** `session.stop`. `target` is a session, or a piece of work for its session. Answers the stopped session's name. */
  stop(target: string, body: { why?: string }, key: string): Promise<{ name?: string }>;
  /** `POST /work/tell`. Answers who it resolved to and how it went, when Org says. */
  tell(body: TellBody, key: string): Promise<{ to?: { kind?: string; name?: string; id?: string }; delivery?: 'delivered' | 'queued' | 'digest' }>;
  /** `GET /work/areas/{areaId}/notes`. */
  notes(areaId: string): Promise<Notes>;
  /** `notes.save`. No `spans`: which lines a person wrote is Org's to say, never an agent's. */
  saveNotes(areaId: string, body: { baseRev: number; text: string }, key: string): Promise<{ rev?: number }>;
  /** `result.add`. */
  addResult(id: string, body: { sid: string; kind: ResultKind; ref: string; title: string }, key: string): Promise<{ resultId?: string }>;
}

const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Org over the public API. A mutation's reply is `{ protocol, version, value? }`; `value` is what a method answers. */
export function orgClient(api: CloudApi, turn: () => string | undefined = () => undefined): Org {
  const write = async (method: 'POST' | 'PUT', path: string, body: object, key: string) => (await api.call(method, path, { body: clean(body), key, turn: turn() }))?.value ?? {};
  return {
    overview: async (q = {}) => (await api.call('GET', '/work/overview', { query: { area: q.area, state: q.state, limit: q.limit }, turn: turn() })) ?? {},
    report: (workId, body, key) => write('PUT', `/work/items/${workId}/standing`, body, key),
    finish: async (workId, body, key) => void (await write('POST', `/work/items/${workId}/finish`, body, key)),
    decided: async (workId, body, key) => void (await write('POST', `/work/items/${workId}/decisions`, body, key)),
    move: async (workId, body, key) => void (await write('PUT', `/work/items/${workId}/area`, body, key)),
    rename: async (target, name, key) => {
      if (target.startsWith('ar_')) await write('PUT', `/work/areas/${target}/name`, { name }, key);
      else if (target.startsWith('wk_')) await write('PUT', `/work/items/${target}/title`, { title: name }, key);
      else await write('PUT', `/work/sessions/${target}/title`, { title: name }, key);
    },
    holdTo: async (areaId, body, key) => void (await write('PUT', `/work/areas/${areaId}/held-to`, body, key)),
    ask: (askId, body, key) => write('PUT', `/work/asks/${askId}`, body, key),
    withdraw: async (askId, body, key) => void (await write('POST', `/work/asks/${askId}/withdraw`, body, key)),
    startWork: (body, key) => write('POST', '/work/items', body, key),
    startSession: (body, key) => write('POST', '/work/sessions', body, key),
    stop: (target, body, key) => write('POST', `/work/sessions/${target}/stop`, body, key),
    // Not a mutation (8.8): the reply is `{ accepted, id }`, with `to` and `delivery` beside them when Org says how it went.
    tell: async (body, key) => (await api.call('POST', '/work/tell', { body: clean(body), key, turn: turn() })) ?? {},
    notes: async (areaId) => {
      const r = await api.call('GET', `/work/areas/${areaId}/notes`, { turn: turn() });
      const row = r?.notes ?? r;
      return { rev: Number(row?.rev ?? 0), text: String(row?.text ?? ''), spans: Array.isArray(row?.spans) ? row.spans : [] };
    },
    saveNotes: (areaId, body, key) => write('PUT', `/work/areas/${areaId}/notes`, body, key),
    addResult: (id, body, key) => write('PUT', `/work/results/${id}`, body, key),
  };
}
