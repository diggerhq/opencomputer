// The mutation table (spec 37.3, 39): every mutation's name, its route and its arguments, once.
// Org's `MUTATIONS` (run.ts) is keyed by it and the API's routes (http/api/dispatch.ts) match it;
// the TypeScript SDK sends by it. The SDK ships on its own, so it holds a copy of this file
// (sdks/typescript/src/computer/mutation-table.ts, written by `npm run mutations` there, and held
// to this one by a test there). So this file imports nothing.
//
// A route's `{name}` segments are arguments taken from the path; the rest of the arguments are the
// body. `args` reach a mutation unchecked: these types are what a client sends, not a guarantee.

/** The arguments of each mutation, path ids included. */
export interface MutationArgs {
  "thread.rename": { sid: string; title: string };
  "thread.place": { sid: string; trackId: string | null };
  "thread.done": { sid: string; outcome?: string };
  "thread.reopen": { sid: string };
  "thread.keep": { sid: string; keep: boolean };
  "thread.ready": { sid: string; what: string; resultId?: string };
  "thread.attention": { sid: string; what: string | null };
  /** `By` values: `user:usr_…`, `agent:cs_…`. */
  "thread.writers": { sid: string; writers: "members" | string[] };
  "thread.delete": { sid: string };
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
  "doc.save": { tid: string; baseRev: number; text: string; spans: { from: number; to: number; by: string }[] };
  "result.add": { resultId: string; sid: string; kind: "pr" | "changes" | "preview" | "file" | "document" | "device" | "page" | "table"; ref: string; title: string; meta?: Record<string, unknown> };
  /** `parts` as review.v1.json has them. */
  "review.save": { resultId: string; head: string; parts: unknown[] };
  /** Merge the result's pull request on GitHub. `head`: the commit the caller saw; another head is `refused` `changed`. */
  "result.merge": { resultId: string; head?: string; at?: number };
  /** Undo a merge: open the pull request's revert on GitHub and merge it. */
  "result.revert": { resultId: string };
  "proposal.create": { proposalId: string; kind: "done" | "wrap" | "move" | "edit"; target: string; what: string; args?: Record<string, unknown> };
  "proposal.accept": { proposalId: string };
  "proposal.dismiss": { proposalId: string };
  undo: { opId: string; resolution?: "force" };

  // Areas, work and asks (design 025, section 8.4). Times are ISO 8601 strings.
  "area.create": { areaId?: string; name: string; heldTo?: string; instructions?: string; work?: string[] };
  "area.rename": { areaId: string; name: string };
  "area.hold": { areaId: string; heldTo: string };
  /** Makes the area's session when it has none (`sid`: the id the caller made for it); answers its id either way. */
  "area.open": { areaId: string; sid?: string };
  "area.instruct": { areaId: string; instructions: string };
  "area.archive": { areaId: string };
  "area.restore": { areaId: string };
  "work.start": { areaId: string; workId?: string; title?: string; brief: string; said?: Said; why?: string; model?: string; mode?: string; turnId?: string; attachments?: unknown[] };
  "work.report": { workId: string; stands: string; next: string; hearNextAt: string | null; wait: Wait | null; aim?: string };
  "work.finish": { workId: string; line: string; result?: string };
  "work.end": { workId: string; as: "done" | "dropped"; line?: string };
  /** `undo`: take back an end only, so finished work is finished again. */
  "work.reopen": { workId: string; undo?: boolean };
  "work.move": { workId: string; areaId: string; why?: string };
  "work.rename": { workId: string; title: string };
  "work.keep": { workId: string; keep: boolean };
  "work.decided": { workId: string; line: string; why: string };
  "work.reorder": { workId: string; before: string | null };
  "ask.open": { askId: string; kind: "choose" | "provide"; line: string; why: string; options?: AskOption[]; accepts?: "text" | "file"; recommend?: string; workId?: string; areaId?: string };
  "ask.answer": { askId: string; answer: { choice?: string; text?: string; attachment?: string } };
  "ask.withdraw": { askId: string; why?: string };
  "session.start": { sid?: string; parent: string; task: string; briefPath?: string; title?: string; model?: string };
  "session.stop": { sid: string; why?: string };
  "session.rename": { sid: string; title: string };
  "session.writers": { sid: string; writers: "members" | string[] };
  /** Who reads and writes it: its owner alone, or every member. */
  "session.access": { sid: string; mode: "owner" | "org" };
  "session.delete": { sid: string };
  "notes.save": { areaId: string; baseRev: number; text: string; spans?: { from: number; to: number; by: string }[] };
  /** `subject`: an area's or a work's id. `all`: nothing of it is new any more. */
  "seen.set": { subject: string; all?: boolean };
}

/** The turn a person said something in: what an agent hands on (025, section 8.8). */
export interface Said {
  session: string;
  turn: string;
}

/** What work waits for: a time, a result's state, other work ending, or an ask closing. */
export interface Wait {
  line: string;
  at?: string;
  on?: { result: string; state?: string } | { work: string } | { ask: string };
}

/** The mutations an ask's option may carry; the answer runs it as the answerer. */
export type ApplyName = "work.end" | "work.move" | "area.create" | "notes.save" | "work.start";
export const APPLY_NAMES: readonly ApplyName[] = ["work.end", "work.move", "area.create", "notes.save", "work.start"];

export interface AskOption {
  id: string;
  label: string;
  apply?: { name: ApplyName; args: Record<string, unknown> };
}

export type MutationName = keyof MutationArgs;

/** Each mutation's method and path, under the Computer API's root. */
export const MUTATION_ROUTES: Record<MutationName, readonly [method: string, path: string]> = {
  "thread.rename": ["PUT", "/work/threads/{sid}/title"],
  "thread.place": ["PUT", "/work/threads/{sid}/track"],
  "thread.done": ["PUT", "/work/threads/{sid}/done"],
  "thread.reopen": ["DELETE", "/work/threads/{sid}/done"],
  "thread.keep": ["PUT", "/work/threads/{sid}/keep"],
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
  "area.create": ["POST", "/work/areas"],
  "area.rename": ["PUT", "/work/areas/{areaId}/name"],
  "area.hold": ["PUT", "/work/areas/{areaId}/held-to"],
  "area.open": ["PUT", "/work/areas/{areaId}/session"],
  "area.instruct": ["PUT", "/work/areas/{areaId}/instructions"],
  "area.archive": ["PUT", "/work/areas/{areaId}/archive"],
  "area.restore": ["DELETE", "/work/areas/{areaId}/archive"],
  "work.start": ["POST", "/work/items"],
  "work.report": ["PUT", "/work/items/{workId}/standing"],
  "work.finish": ["POST", "/work/items/{workId}/finish"],
  "work.end": ["POST", "/work/items/{workId}/end"],
  "work.reopen": ["POST", "/work/items/{workId}/reopen"],
  "work.move": ["PUT", "/work/items/{workId}/area"],
  "work.rename": ["PUT", "/work/items/{workId}/title"],
  "work.keep": ["PUT", "/work/items/{workId}/keep"],
  "work.decided": ["POST", "/work/items/{workId}/decisions"],
  "work.reorder": ["PUT", "/work/items/{workId}/position"],
  "ask.open": ["PUT", "/work/asks/{askId}"],
  "ask.answer": ["POST", "/work/asks/{askId}/answer"],
  "ask.withdraw": ["POST", "/work/asks/{askId}/withdraw"],
  "session.start": ["POST", "/work/sessions"],
  "session.stop": ["POST", "/work/sessions/{sid}/stop"],
  "session.rename": ["PUT", "/work/sessions/{sid}/title"],
  "session.writers": ["PUT", "/work/sessions/{sid}/writers"],
  "session.access": ["PUT", "/work/sessions/{sid}/access"],
  "session.delete": ["DELETE", "/work/sessions/{sid}"],
  "notes.save": ["PUT", "/work/areas/{areaId}/notes"],
  "seen.set": ["PUT", "/work/seen/{subject}"],
};

/**
 * Other names a caller may give an argument: the web's store says `work`, `ask`, `op`, `session`
 * and `area`, and names a new area's id `id`. The name on the right is the one the table has.
 */
const ARG_ALIASES: Readonly<Record<string, string>> = { work: "workId", ask: "askId", op: "opId", session: "sid", area: "areaId" };

/** `args` under the table's names (`ARG_ALIASES`). An argument already given under its own name wins. */
export function canonicalArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const template = (MUTATION_ROUTES as Record<string, readonly [string, string] | undefined>)[name]?.[1] ?? "";
  const out = { ...args };
  for (const [alias, key] of Object.entries(ARG_ALIASES)) {
    // Only where the mutation has the argument in its path.
    if (!(alias in out) || key in out || typeof out[alias] !== "string") continue;
    if (!template.includes(`{${key}}`)) continue;
    out[key] = out[alias];
    delete out[alias];
  }
  if (name === "area.create" && typeof out.id === "string" && !("areaId" in out)) {
    out.areaId = out.id;
    delete out.id;
  }
  return out;
}

/**
 * Mutations whose first part is GitHub's, done by the API before Org records it (`result.merge`,
 * `result.revert`): the reply can take seconds, and `refused` carries GitHub's reason.
 */
export const EDGE_MUTATIONS: ReadonlySet<MutationName> = new Set<MutationName>(["result.merge", "result.revert"]);

/** A mutation as a request: its method, its path with the path's arguments, and the rest as the body. */
export function mutationRequest(name: MutationName, args: Record<string, unknown>): { method: string; path: string; body: Record<string, unknown> } {
  const [method, template] = MUTATION_ROUTES[name];
  const body = canonicalArgs(name, args);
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
  for (const [name, [m, template]] of Object.entries(MUTATION_ROUTES) as [MutationName, readonly [string, string]][]) {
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
