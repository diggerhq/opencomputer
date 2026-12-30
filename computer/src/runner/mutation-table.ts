// The mutation table (spec 37.3, 39; design 026 section 7): every mutation's name, its route and its
// arguments, once. Org's `MUTATIONS` (run.ts) is keyed by it and the API's routes
// (http/api/dispatch.ts) match it; the TypeScript SDK and the runner send by it. The source is
// sdks/typescript/src/computer/mutation-table.ts, which managed agents imports. The runner's release
// holds computer/ only, so computer/src/runner/mutation-table.ts is a copy, written by `npm run
// mutations` there and held to the source by a test. So this file imports nothing.
//
// A route's `{name}` segments are arguments taken from the path; the rest of the arguments are the
// body. `args` reach a mutation unchecked: these types are what a client sends, not a guarantee.
//
// Names are kept across the change from tracks to parents (026 7.1), so a client released before it
// keeps working: a changed mutation takes the old argument shape beside the new one until removal
// (work 174, stage 5). The `track.*` mutations and `wrap` go at removal.

/** A choice on a need (026 5.2): its label, and optionally what choosing it leads to. */
export interface NeedOption {
  label: string;
  then?: string;
}

/** A need has at most this many options (026 5.2); none means a free reply is wanted. */
export const NEED_OPTIONS_MAX = 4;
/** A thread has at most this many open needs (`refused` `too_many_needs`, 026 5.2). */
export const NEEDS_OPEN_MAX = 5;
/** The most a thread's summary holds (`page.set`): characters as read, so a link counts as its words. */
export const SUMMARY_MAX = { characters: 600, first: 200, bullets: 8, labels: 3 } as const;
/** A thread's suggested replies: how many, and how long each may be. */
export const REPLIES_MAX = { count: 3, characters: 40 } as const;
/** A highlight (work 194): how long its passage's key may be, and how many a thread holds (`refused` `too_many_highlights`). */
export const HIGHLIGHT_MAX = { passage: 400, count: 500 } as const;
/** The depth of a thread under a top-level one, which is depth 1 (`refused` `too_deep`, 026 5.5). */
export const THREAD_DEPTH_MAX = 3;

/**
 * The reasons of `refused` that the parent rules add (026 5.2, 5.4, 5.5), and those of a bot (028 7): `not_top`, a
 * bot is a top-level thread; `is_bot`, it neither says it is finished nor goes to Earlier; `doc_read_only`, its Doc is
 * written by it and its person; `scheduled`, what a bot would end has a schedule, which would end with it.
 */
export type ThingRefusal = "cycle" | "too_deep" | "too_many_needs" | "choose_threads" | "not_top" | "is_bot" | "doc_read_only" | "scheduled";

/** A page takes at most this many changes in one `page.set`. */
export const PAGE_ITEMS_MAX = 200;

/** How one thing sits on a page (026 4.3); what is left out stays as it is. */
export interface PageItem {
  /** The thing's id: a result's (`res_…`). */
  id: string;
  visible?: boolean;
}

/** The arguments of each mutation, path ids included. */
export interface MutationArgs {
  "thread.rename": { sid: string; title: string };
  /**
   * `parent`: the thread it goes under, or null for top level (`refused` `cycle`, `too_deep`, `not_top`). One of the two is sent.
   * @deprecated `trackId`: the shape before parents; resolved through `was_track` until removal.
   */
  "thread.place": { sid: string; parent?: string | null; trackId?: string | null };
  /**
   * Also marks Done every open thread under it and voids what they had open (026 5.4). An agent may end a thread under its
   * own, at any depth, with an `outcome`; a bot's conversation may not. `refused` to it, for the thread or any open
   * one under it: `user_set` when a person started, placed or reopened it, `scheduled` when it has a schedule that is
   * not ended, `waits_on_them` and `working`.
   */
  "thread.done": { sid: string; outcome?: string };
  /** Opens the Done threads above it too. To an agent `refused` `user_set`, unless it ended each of them itself. */
  "thread.reopen": { sid: string };
  /**
   * An agent marks several threads under its own Done, as one op with one Undo: each as `thread.done` would, and answered on its
   * own (`WorkDoneResult`), so one refused does not hold up the others. 1 to `WORK_DONE_MAX`.
   */
  "work.done": { items: { sid: string; outcome: string }[] };
  "thread.keep": { sid: string; keep: boolean };
  /** Makes a top-level thread a bot, or an ordinary thread again (028 7). `refused`: `not_top`, and to an agent `user_set`, where a person last set it. */
  "thread.bot": { sid: string; bot: boolean };
  /** Writes a note; the reply's value has its `noteId` (`MutationValues`). */
  "thread.ready": { sid: string; what: string; resultId?: string };
  /**
   * Opens a need; the reply's value has its `needId`. `recommend` is an index into `options`; `holds` is what does not
   * proceed until it is answered. `what: null` withdraws every open need on the thread.
   */
  "thread.attention": { sid: string; what: string | null; options?: NeedOption[]; recommend?: number; holds?: string };
  /** `By` values: `user:usr_…`, `agent:cs_…`. */
  "thread.writers": { sid: string; writers: "members" | string[] };
  /** `threads`: what becomes of the threads under it, owed when it has any (`refused` `choose_threads`); kept ones become top-level. */
  "thread.delete": { sid: string; threads?: "keep" | "delete" };
  "track.create": { tid: string; agentSessionId: string; name?: string; sid?: string; firstInput?: string };
  "track.rename": { tid: string; name: string };
  "track.set_stand": { tid: string; stand: string };
  "track.done": { tid: string; outcome?: string };
  "track.reopen": { tid: string };
  "track.keep": { tid: string; keep: boolean };
  "track.dissolve": { tid: string; threads: "keep" | "stop" };
  "track.delete": { tid: string };
  "read.set": { sid: string; seq: number };
  "pref.set": { key: string; value: unknown };
  /**
   * `sid`: the thread whose Doc it is, the top-level thread's (`PUT /work/threads/{sid}/doc`). One of `sid` and `tid` is sent.
   * `spans` omitted: the caller wrote no lines of its own (an agent's save).
   * @deprecated `tid`: the shape before parents; resolved through `was_track` until removal.
   */
  "doc.save": { sid?: string; tid?: string; baseRev: number; text: string; spans?: { from: number; to: number; by: string }[] };
  "result.add": { resultId: string; sid: string; kind: "pr" | "changes" | "preview" | "file" | "document" | "device"; ref: string; title: string; meta?: Record<string, unknown> };
  /** `parts` as review.v1.json has them. */
  "review.save": { resultId: string; head: string; parts: unknown[] };
  /** Merge the result's pull request on GitHub. `head`: the commit the caller saw; another head is `refused` `changed`. */
  "result.merge": { resultId: string; head?: string; at?: number };
  /** Undo a merge: open the pull request's revert on GitHub and merge it. */
  "result.revert": { resultId: string };
  "proposal.create": { proposalId: string; kind: "done" | "wrap" | "move" | "edit"; target: string; what: string; args?: Record<string, unknown> };
  "proposal.accept": { proposalId: string };
  "proposal.dismiss": { proposalId: string };
  undo: { opId: string; resolution?: "force" | "rest" };
  /** Answer a need with one of its options (its index), with words, or both; the thread's other needs stay open. By anyone who may write to the thread. */
  "need.answer": { needId: string; option?: number; text?: string };
  /**
   * Marks a passage of a thread, or with `on: false` unmarks it. `seq` is the event it is in, `passage` its words (or their
   * start and end, as a link names them). The same passage is one highlight: marking it again changes nothing.
   */
  "highlight.set": { highlightId: string; sid: string; seq: number; passage: string; on: boolean };
  /**
   * What stands above the thread's text box: `summary`, where the thread stands, in a small subset of markdown, and
   * `replies`, up to three a person can press to send. Each replaces what was there; one left out stays, and neither
   * says the summary still holds. `refused` says what is over the limits. By the thread's own agent.
   *
   * `items` arranges the lists beside the conversation: the things on them are not changed, nor is any other page. By
   * the thread's own agent, or a person who may write to it. `refused`: `always_visible` (a need, a thread),
   * `user_set` (an agent, where a person set it); both with the `items` it was refused for. All of a call or none.
   */
  "page.set": { sid: string; summary?: string; replies?: string[]; items?: PageItem[] };
  /**
   * Put away what stands above the thread's text box, saying nothing to the agent now. `needId`, `proposalId`: the
   * question or the proposal shown there, closed with it. While others are open the rest stays. By the thread's owner.
   */
  "page.dismiss": { sid: string; needId?: string; proposalId?: string };
  /** Withdraw a need that no longer matters. By the thread's own agent. */
  "need.withdraw": { needId: string; why?: string };
  /**
   * Ask a published bot's owner to let the bot use something, for a session beneath it, by that session's own agent.
   * `id`: a connection's service (`linear`), a repository's `owner/name`, or a secret's name. Refused `not_published` for every other thread, which
   * asks its person instead.
   */
  "grant.ask": { sid: string; kind: "connection" | "repository" | "secret"; id: string; reason: string; /** Of a repository; absent: `read`. */ rights?: "read" | "write"; /** Of a secret: it is needed as a file. */ file?: boolean };
  /**
   * What a person said and sent elsewhere (026 5.8, work 182): their actor picks the thread, or a new one. `from`: the
   * thread they were in, and the last event they had read there. Answered at once; the `route` op (the reply's `opId`)
   * then says where it went.
   */
  say: { text: string; from?: { sid: string; seq?: number } };
  /** The actor's answer: `to` a thread, or a new one `under` one, or neither for a new top-level one. `refused` `too_late` past the deadline. */
  "route.answer": { opId: string; to?: string; under?: string; why?: string };
  /** The person's go for a message to a thread more people read (the op's `state` is `confirm`). */
  "route.confirm": { opId: string };
  /** The person's "not that": as `route.answer` says where, over what was chosen. */
  "route.correct": { opId: string; to?: string; under?: string };
  /**
   * Arrange a person's threads, all of `items` as one op with one Undo. By their actor alone. `opId`: the `route` op
   * whose message asked for it; without it nobody asked, and only a thread that just began outside the app, and nobody has placed, is put under another.
   * Each change is answered on its own (`WorkEditResult`). `refused` `too_late` past the route's deadline.
   */
  "work.edit": { items: WorkEditItem[]; why: string; opId?: string };
  /**
   * Sets a schedule on a thread (design 027). By anyone who may write to it, and its own agent unless the thread is a run (`refused` `in_run`).
   * `refused`: `too_frequent`, `schedule_limit`, `too_deep`, `done`. `endsAt`: null for none. Its Undo ends it.
   */
  "schedule.set": { sid: string; when: WhenInput; input: string; action: ActionInput; overlap?: "skip" | "allow"; endsAt?: string | null };
  /** Changes what is given; `status` pauses or resumes. `refused`: `ended`, and to an agent `user_set`, where a person set or paused it. */
  "schedule.change": { sid: string; scheduleId: string; when?: WhenInput; input?: string; action?: ActionInput; overlap?: "skip" | "allow"; endsAt?: string | null; status?: "active" | "paused" };
  "schedule.end": { sid: string; scheduleId: string };
  /** Runs it now, beside its slots. `refused`: `ended`, `too_many_runs`, and to an agent `user_set`, where a person paused it. No Undo. */
  "schedule.fire": { sid: string; scheduleId: string };
}

/** When a schedule runs: once at an instant, at each time a five-field expression names, or once when a pull request of the thread is merged or closed. */
export type WhenInput = { type: "at"; at: string } | { type: "cron"; cron: string; timezone: string } | { type: "event"; event: "pull_request.merged" | "pull_request.closed"; resultId: string };
/** A new thread under the schedule's for each run, or a turn in it. */
export type ActionInput = { type: "session" | "turn" };

/** One thread in a `work.edit`, and what is to be true of it: under which thread (null: the top level), its name, in Earlier or not, done or not. */
export interface WorkEditItem {
  thread: string;
  under?: string | null;
  title?: string;
  earlier?: boolean;
  done?: boolean;
}
export const WORK_EDIT_MAX = 50;

/** What came of one change: `offered` waits for the person's word as a proposal; `refused` says why in `reason`. */
export interface WorkEditResult {
  thread: string;
  change: "under" | "title" | "earlier" | "done";
  result: "applied" | "offered" | "refused";
  reason?: string;
}

export const WORK_DONE_MAX = 50;

/** What came of one thread of a `work.done`, in the order asked: `already` was Done before; `refused` says why in `reason`, as `thread.done` does, or `not_found`. */
export interface WorkDoneResult {
  sid: string;
  result: "done" | "already" | "refused";
  reason?: string;
}

/** The `value` of an applied mutation's reply, for those that answer with one a caller reads. */
export interface MutationValues {
  "thread.attention": { needId: string };
  "thread.ready": { noteId: string };
  /** `owner`: the name of the person who was asked. */
  "grant.ask": { label: string; owner: string | null };
  /** The `route` op, whose `args` say where it went and why, once that is known. */
  say: { opId: string };
  "work.done": { op: string | null; items: WorkDoneResult[] };
  "work.edit": { op: string | null; /** Whether the message it was for is answered by it. */ answered: boolean; items: WorkEditResult[] };
  /** The schedule (the feed's `schedule` row says the rest). */
  "schedule.set": ScheduleValue;
  "schedule.change": ScheduleValue;
  "schedule.end": ScheduleValue;
  /** The run it started; `failed` when it could not. */
  "schedule.fire": { id: string; scheduleId: string; status: string; error: { code: string; message: string } | null; started: { sessionId: string | null; turnId: string } | null };
}

export interface ScheduleValue {
  id: string;
  when: WhenInput;
  action: ActionInput;
  input: string;
  status: "active" | "paused" | "ended";
  nextAt: string | null;
}

export type MutationName = keyof MutationArgs;

/** Each mutation's method and path, under the Computer API's root. */
export const MUTATION_ROUTES: Record<MutationName, readonly [method: string, path: string]> = {
  "thread.rename": ["PUT", "/work/threads/{sid}/title"],
  "thread.place": ["PUT", "/work/threads/{sid}/track"],
  "thread.done": ["PUT", "/work/threads/{sid}/done"],
  "thread.reopen": ["DELETE", "/work/threads/{sid}/done"],
  "work.done": ["POST", "/work/done"],
  "thread.keep": ["PUT", "/work/threads/{sid}/keep"],
  "thread.bot": ["PUT", "/work/threads/{sid}/bot"],
  "thread.ready": ["PUT", "/work/threads/{sid}/ready"],
  "thread.attention": ["PUT", "/work/threads/{sid}/attention"],
  "thread.writers": ["PUT", "/work/threads/{sid}/writers"],
  "thread.delete": ["DELETE", "/work/threads/{sid}"],
  "track.create": ["POST", "/work/tracks"],
  "track.rename": ["PUT", "/work/tracks/{tid}/name"],
  "track.set_stand": ["PUT", "/work/tracks/{tid}/stand"],
  "track.done": ["PUT", "/work/tracks/{tid}/done"],
  "track.reopen": ["DELETE", "/work/tracks/{tid}/done"],
  "track.keep": ["PUT", "/work/tracks/{tid}/keep"],
  "track.dissolve": ["POST", "/work/tracks/{tid}/dissolve"],
  "track.delete": ["DELETE", "/work/tracks/{tid}"],
  "read.set": ["PUT", "/work/reads/{sid}"],
  "pref.set": ["PUT", "/work/prefs/{key}"],
  "doc.save": ["PUT", "/work/tracks/{tid}/doc"],
  "result.add": ["PUT", "/work/results/{resultId}"],
  "review.save": ["PUT", "/work/results/{resultId}/review"],
  "result.merge": ["POST", "/work/results/{resultId}/merge"],
  "result.revert": ["POST", "/work/results/{resultId}/revert"],
  "proposal.create": ["POST", "/work/proposals"],
  "proposal.accept": ["POST", "/work/proposals/{proposalId}/accept"],
  "proposal.dismiss": ["POST", "/work/proposals/{proposalId}/dismiss"],
  undo: ["POST", "/work/ops/{opId}/undo"],
  "need.answer": ["POST", "/work/needs/{needId}/answer"],
  "need.withdraw": ["POST", "/work/needs/{needId}/withdraw"],
  "grant.ask": ["POST", "/work/threads/{sid}/asks"],
  "highlight.set": ["PUT", "/work/highlights/{highlightId}"],
  "page.set": ["PUT", "/work/threads/{sid}/page"],
  "page.dismiss": ["POST", "/work/threads/{sid}/page/dismiss"],
  say: ["POST", "/work/say"],
  "route.answer": ["POST", "/work/routes/{opId}/answer"],
  "route.confirm": ["POST", "/work/routes/{opId}/confirm"],
  "route.correct": ["POST", "/work/routes/{opId}/correct"],
  "work.edit": ["POST", "/work/edits"],
  "schedule.set": ["POST", "/work/threads/{sid}/schedules"],
  "schedule.change": ["POST", "/work/threads/{sid}/schedules/{scheduleId}"],
  "schedule.end": ["POST", "/work/threads/{sid}/schedules/{scheduleId}/end"],
  "schedule.fire": ["POST", "/work/threads/{sid}/schedules/{scheduleId}/runs"],
};

/**
 * A second route of a mutation whose path changes with its key: the one sent by when the arguments name its path's
 * arguments and not the first route's. At removal it becomes the mutation's only route.
 */
export const MUTATION_ROUTES_ALSO: Partial<Record<MutationName, readonly [method: string, path: string]>> = {
  "doc.save": ["PUT", "/work/threads/{sid}/doc"],
};

/** Every mutation as one row: its name, its method and its path (and its second route, when it has one). `MutationArgs[name]` types its arguments. */
export const MUTATION_TABLE: readonly { name: MutationName; method: string; path: string }[] = [
  ...(Object.entries(MUTATION_ROUTES) as [MutationName, readonly [string, string]][]),
  ...(Object.entries(MUTATION_ROUTES_ALSO) as [MutationName, readonly [string, string]][]),
].map(([name, [method, path]]) => ({ name, method, path }));

/**
 * Mutations the API does a first part of before Org records them: GitHub's for `result.merge` and `result.revert`, whose
 * reply can take seconds and whose `refused` carries GitHub's reason; and for `grant.ask`, finding what is asked for.
 */
export const EDGE_MUTATIONS: ReadonlySet<MutationName> = new Set<MutationName>(["result.merge", "result.revert", "grant.ask"]);

/** A mutation as a request: its method, its path with the path's arguments, and the rest as the body. */
export function mutationRequest(name: MutationName, args: Record<string, unknown>): { method: string; path: string; body: Record<string, unknown> } {
  const named = (template: string) => [...template.matchAll(/\{(\w+)\}/g)].every((m) => args[m[1]!] !== undefined);
  const also = MUTATION_ROUTES_ALSO[name];
  const [method, template] = also && !named(MUTATION_ROUTES[name][1]) && named(also[1]) ? also : MUTATION_ROUTES[name];
  const body = { ...args };
  const path = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = body[key];
    delete body[key];
    return encodeURIComponent(String(v));
  });
  return { method, path, body };
}

/** The mutation a request names, and the arguments in its path; null when it names none. */
export function matchMutation(method: string, path: string): { name: MutationName; args: Record<string, string> } | null {
  const segments = path.split("/").filter(Boolean);
  for (const { name, method: m, path: template } of MUTATION_TABLE) {
    const parts = template.split("/").filter(Boolean);
    if (m !== method || parts.length !== segments.length) continue;
    const args: Record<string, string> = {};
    let same = true;
    parts.forEach((part, i) => {
      if (part.startsWith("{")) args[part.slice(1, -1)] = segments[i]!;
      else if (part !== segments[i]) same = false;
    });
    if (same) return { name, args };
  }
  return null;
}
