// The track mutations, for clients from before threads had parents (design 026 7.2, work 174 5.1 and
// section 4). A track is the thread it became (`session.was_track`): `track.rename`, `done`,
// `reopen`, `keep` and `delete` act on that thread. `track.create` makes a top-level thread and
// answers as a track; `track.dissolve` puts the threads under it at the top level; `track.set_stand`
// writes the thread's `stand`, which only such a client reads. They go with legacy-projection.ts, on the date it names.

import type { Origin } from "../../../api-objects/objects.js";
import { appSurfaceNow } from "../../../ids/surface-ids.js";
import { isPerson } from "../audience.js";
import { parse } from "../parse-json.js";
import { childrenOf, readSession, threadOfTrack, type SessionRec } from "../records.js";
import { emptySummary, summaryOf, working } from "../summary.js";
import { connectNew } from "../surfaces.js";
import { isOwnSession, ownsSession, seesSession } from "../who-may.js";
import { byFor, isSid, isStr, isTid, optStr } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { runMutation } from "./run.js";
import type { MutationName } from "./table.js";

/** `name` on the thread the track `tid` became, with `more` for its arguments. */
const onThread =
  (name: MutationName, more: (args: Record<string, unknown>) => Record<string, unknown>): MutationFn =>
  (tx, p, args, edge) => {
    if (!isTid(args.tid)) return refuse("invalid_request", "tid");
    const s = threadOfTrack(tx.sql, args.tid);
    if (!s) return refuse("not_found");
    return runMutation(tx, p, name, { ...(typeof args.by === "string" ? { by: args.by } : {}), sid: s.id, ...more(args) }, edge);
  };

/**
 * `track.create { tid, agentSessionId, sid?, name?, firstInput? }`: a top-level thread, with the track's
 * id in `was_track` so an older client reads it as a track; the thread `sid` goes under it. As it was:
 * written only by its owner, named with a label its agent may replace, started with the same words.
 */
const trackCreate: MutationFn = (tx, p, args, { person }) => {
  const { tid, agentSessionId, sid, name, firstInput } = args;
  if (!isTid(tid)) return refuse("invalid_request", "tid");
  if (!isSid(agentSessionId)) return refuse("invalid_request", "agentSessionId");
  if (!optStr(name, 200)) return refuse("invalid_request", "name");
  if (!optStr(firstInput, 20_000)) return refuse("invalid_request", "firstInput");
  if (sid !== undefined && sid !== null && !isSid(sid)) return refuse("invalid_request", "sid");

  let w: SessionRec | null = null;
  if (typeof sid === "string") {
    w = readSession(tx.sql, sid);
    if (!w || !seesSession(tx.sql, p, w)) return refuse("not_found");
  }
  let owner: string;
  if (p.kind === "agent") {
    // An agent wraps its own thread. (Making one from the start box went with the start box's own agent.)
    if (!w || !isOwnSession(p, w.id)) return refuse("not_found");
    if (tx.sql.exec<{ undone_by: string }>("SELECT undone_by FROM op WHERE name = 'track.create' AND json_extract(args, '$.sid') = ? AND undone_by IS NOT NULL", w.id).some((r) => isPerson(r.undone_by)))
      return refuse("refused", "user_set");
    owner = w.owner;
  } else if (p.kind === "platform") {
    if (w) owner = w.owner;
    else if (isStr(args.owner, 100)) owner = args.owner;
    else return refuse("invalid_request", "owner");
  } else {
    if (w && !ownsSession(p, w)) return refuse("not_found");
    owner = p.subject;
  }
  if (w && w.parent_session !== null) return refuse("refused", "in_track");
  if (threadOfTrack(tx.sql, tid) || readSession(tx.sql, agentSessionId)) return refuse("taken");

  const by = byFor(p, args);
  const title = typeof name === "string" && name.trim() !== "" ? name.trim() : null;
  const lines = [
    p.kind === "agent" ? `This thread was made by the agent of thread ${p.session} (${by}), for ${owner}, to hold other threads.` : `This thread was made by ${by}, to hold other threads.`,
    w ? `The thread ${w.id} ("${w.title ?? summaryOf(w).agentTitle ?? "untitled"}") is under it. Read it before you act.` : "It has no thread under it yet.",
    ...(typeof firstInput === "string" && firstInput !== "" ? ["The person's words:", firstInput] : []),
    p.kind === "agent" ? "You may start threads for the work it asks for." : "Do not start threads until the person asks you to.",
  ];
  const made = tx.addSession({
    id: agentSessionId,
    owner,
    ownerName: w?.owner_name ?? (p.kind !== "agent" ? (person?.name ?? null) : null),
    ownerEmail: w?.owner_email ?? (p.kind !== "agent" ? (person?.email ?? null) : null),
    origin: w ? parse<Origin>(w.origin, { type: "api", client: null, slack: null }) : { type: "api", client: null, slack: null },
    machine: w?.machine ?? tx.sql.exec<{ org: string | null }>("SELECT org FROM meta WHERE k = 1")[0]?.org ?? "",
    createdBy: by,
    // A starting label, not a choice: `titleBy` stays null so the thread's agent may replace it.
    title,
    titleBy: null,
    writers: [`user:${owner}`],
    summary: emptySummary({}, null),
    ...(w ? { audience: w.audience } : {}),
  });
  // Its surfaces are `app` alone, as an agent's thread's are (surfaces.ts `newSurfaces`): its id is given here, so its row too.
  connectNew(tx, made.id, [appSurfaceNow(made.id)]);
  tx.start(made.id, { firstInput: lines.join("\n\n") });
  tx.sendAccess(made.id);
  tx.owe({ group: `usage:${made.id}`, call: "usage.created", body: { sessionId: made.id, createdAt: tx.now } });

  // Through `Changes`, so Undo makes it a plain thread again with nothing under it.
  const ch = new Changes(tx, by);
  ch.set("session", made.id, { was_track: tid });
  if (w) ch.set("session", w.id, { parent_session: made.id, placed_by: by, position: tx.now });
  const op = ch.op({ name: "track.create", args: { tid, agentSessionId, name: title, sid: w?.id ?? null }, sessionId: made.id, audience: made.audience });
  return applied({ op, trackId: tid });
};

/** The thread the track `tid` became, if `p` may see it. */
function trackThread(tx: Parameters<MutationFn>[0], p: Parameters<MutationFn>[1], tid: unknown): SessionRec | ReturnType<typeof refuse> {
  if (!isTid(tid)) return refuse("invalid_request", "tid");
  const s = threadOfTrack(tx.sql, tid);
  if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  return s;
}

/**
 * `track.set_stand { tid, stand }`: the stand of the thread the track became, as it was the track's. Only a
 * client from before threads had parents reads it (its `track` row, legacy-projection.ts): design 026 retires
 * the stand, so no row of the new shape carries it.
 */
const trackSetStand: MutationFn = (tx, p, args) => {
  if (args.stand !== null && !isStr(args.stand, 2000)) return refuse("invalid_request", "stand");
  const s = trackThread(tx, p, args.tid);
  if ("ok" in s) return s;
  if (!(p.kind === "platform" || ownsSession(p, s) || isOwnSession(p, s.id))) return refuse("not_found");
  tx.sql.exec("UPDATE session SET stand = ?, stand_at = ? WHERE id = ?", args.stand, tx.now, s.id);
  tx.stamp("session", s.id);
  return applied();
};

/**
 * `track.dissolve { tid, threads: keep | stop }`: the threads under it go to the top level (`stop`
 * interrupts those working), and the thread is a track no more. It stays, as a thread: it has a
 * transcript of its own now. Undo puts them back.
 */
const trackDissolve: MutationFn = (tx, p, args) => {
  const threads = args.threads ?? "keep";
  if (threads !== "keep" && threads !== "stop") return refuse("invalid_request", "threads");
  const s = trackThread(tx, p, args.tid);
  if ("ok" in s) return s;
  if (!(p.kind === "platform" || ownsSession(p, s))) return refuse("not_found");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  for (const child of childrenOf(tx.sql, s.id)) {
    ch.set("session", child.id, { parent_session: null, placed_by: child.placed_by, position: child.position });
    if (threads === "stop" && working(summaryOf(child))) tx.interrupt(child.id);
  }
  ch.set("session", s.id, { was_track: null });
  const op = ch.op({ name: "track.dissolve", args: { tid: args.tid, threads }, sessionId: s.id, audience: s.audience });
  return applied({ op });
};

export const TRACK_MUTATIONS = {
  "track.create": trackCreate,
  "track.set_stand": trackSetStand,
  "track.dissolve": trackDissolve,
  "track.rename": onThread("thread.rename", (a) => ({ title: a.name })),
  "track.done": onThread("thread.done", (a) => ({ outcome: a.outcome })),
  "track.reopen": onThread("thread.reopen", () => ({})),
  "track.keep": onThread("thread.keep", (a) => ({ keep: a.keep })),
  // What deleting a track did: its threads went with it.
  "track.delete": onThread("thread.delete", () => ({ threads: "delete" })),
} satisfies Partial<Record<MutationName, MutationFn>>;
