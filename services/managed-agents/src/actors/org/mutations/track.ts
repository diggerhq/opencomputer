// The track mutations, for clients from before threads had parents (design 026 7.2, work 174 5.1).
// A track is the thread it became (`session.was_track`): `track.rename`, `done`, `reopen`, `keep`
// and `delete` act on that thread. Making, describing and dissolving a track are refused, with
// what to do instead.

import { threadOfTrack } from "../records.js";
import { isTid } from "./args.js";
import { refuse, type MutationFn } from "./outcome.js";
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

const gone =
  (reason: string): MutationFn =>
  () =>
    refuse("refused", reason);

export const TRACK_MUTATIONS = {
  "track.create": gone("Tracks are gone. Start a thread, and start or move other threads under it: start a session with `parent`, or `thread.place { sid, parent }`."),
  "track.set_stand": gone("Tracks are gone, and so is a track's stand. Write where the work stands in the Doc of the top-level thread (`doc.save { sid }`)."),
  "track.dissolve": gone("Tracks are gone. To take threads out from under a thread, move each to the top level with `thread.place { sid, parent: null }`."),
  "track.rename": onThread("thread.rename", (a) => ({ title: a.name })),
  "track.done": onThread("thread.done", (a) => ({ outcome: a.outcome })),
  "track.reopen": onThread("thread.reopen", () => ({})),
  "track.keep": onThread("thread.keep", (a) => ({ keep: a.keep })),
  // What deleting a track did: its threads went with it.
  "track.delete": onThread("thread.delete", () => ({ threads: "delete" })),
} satisfies Partial<Record<MutationName, MutationFn>>;
