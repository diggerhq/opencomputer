// `result.add` and `review.save` (spec 39): an agent's own session only (19.2).
// `result.merge` and `result.revert` (work 118): a person who may write to the result's thread. The
// edge does GitHub's part first (http/api/result-merge.ts) and these record what it did (../pulls.ts).

import { readWork, workOfSession } from "../area-records.js";
import { Changes } from "./changes.js";
import { Validator, type Schema } from "@cfworker/json-schema";
// The review summary's schema: defined in the SDK (sdks/typescript/src/computer/review.ts), copied here by its `npm run schema`.
import reviewSchema from "../review.v1.json" with { type: "json" };
import { readPlace, readSession } from "../records.js";
import { summaryOf } from "../summary.js";
import type { Tx } from "../tx.js";
import { isRid, pullFor, pullOf, recordMerge, recordRevert, settleReverts } from "../pulls.js";
import { isOwnSession } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { byFor, isSid, isStr, optStr } from "./args.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

// `page` and `table`: what an agent makes besides files (work 171, section 6.2).
const KINDS = new Set(["pr", "changes", "preview", "file", "document", "device", "page", "table"]);
const ownAgent = (p: Principal, sid: string): boolean => p.kind === "platform" || isOwnSession(p, sid);

const resultAdd: MutationFn = (tx, p, args) => {
  const { resultId, sid, kind, ref, title, meta } = args;
  if (!isRid(resultId)) return refuse("invalid_request", "resultId");
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  if (typeof kind !== "string" || !KINDS.has(kind)) return refuse("invalid_request", "kind");
  if (!isStr(ref, 2000)) return refuse("invalid_request", "ref");
  if (!optStr(title, 300)) return refuse("invalid_request", "title");
  if (meta !== undefined && meta !== null && (typeof meta !== "object" || JSON.stringify(meta).length > 20_000)) return refuse("invalid_request", "meta");
  const s = readSession(tx.sql, sid);
  if (!s || !ownAgent(p, sid)) return refuse("not_found");
  const metaText = meta === undefined || meta === null ? null : JSON.stringify(meta);
  const found = tx.sql.exec<{ id: string }>("SELECT id FROM result WHERE session_id = ? AND kind = ? AND ref = ?", sid, kind, ref)[0];
  let id = resultId;
  if (found) {
    id = found.id;
    tx.sql.exec("UPDATE result SET title = ?, meta = COALESCE(?, meta) WHERE id = ?", title ?? null, metaText, id);
    tx.stamp("result", id);
  } else {
    if (tx.sql.exec("SELECT 1 FROM result WHERE id = ?", resultId).length > 0) return refuse("taken");
    tx.sql.exec(
      "INSERT INTO result (id, session_id, kind, ref, title, meta, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      resultId,
      sid,
      kind,
      ref,
      title ?? null,
      metaText,
      tx.now,
      tx.version(),
      s.audience,
    );
    // R20: a pull request waiting on the person is what makes its thread Ready, whether or not the agent says so.
    const place = kind === "pr" ? readPlace(tx.sql, sid) : null;
    if (place && place.done_at === null) {
      tx.sql.exec("UPDATE place SET ready_seq = ?, ready_what = ?, ready_result = ? WHERE session_id = ?", summaryOf(s).lastSeq, `Pull request: ${title ?? ref}`.slice(0, 500), resultId, sid);
      tx.stamp("place", sid);
      tx.occurFor("thread.ready", s, byFor(p, args), place.track_id);
    }
  }
  tx.occurFor("result.changed", s, byFor(p, args));
  // A result of work is a line of that work (025, section 8.4): an op with no inverse, once per result.
  const w = found ? null : (workOfSession(tx.sql, sid) ?? (s.work_id ? readWork(tx.sql, s.work_id) : null));
  if (w) {
    const op = new Changes(tx, byFor(p, args)).areaOp({ name: "result.add", args: { resultId: id, kind, ref, title: title ?? null }, sessionId: sid, workId: w.id, areaId: w.area_id, audience: w.audience, inverse: null, person: false });
    return applied({ resultId: id, op });
  }
  return applied({ resultId: id });
};

const review = new Validator(reviewSchema as Schema, "2020-12", false);

const reviewSave: MutationFn = (tx: Tx, p, args) => {
  const { resultId, head, parts } = args;
  if (!isRid(resultId)) return refuse("invalid_request", "resultId");
  const checked = review.validate({ head, parts });
  if (!checked.valid) {
    // The deepest errors say what is wrong; the rest only say that a parent is.
    const why = checked.errors.filter((e) => !checked.errors.some((o) => o !== e && o.instanceLocation.startsWith(`${e.instanceLocation}/`)));
    const at = why[0]?.instanceLocation.split("/")[1] === "head" ? "head" : "parts";
    return refuse("invalid_request", at, { message: `The review summary does not fit its schema: ${why.slice(0, 5).map((e) => `${e.instanceLocation.slice(1) || "body"}: ${e.error}`).join("; ")}` });
  }
  if (JSON.stringify(parts).length > 500_000) return refuse("invalid_request", "parts");
  const r = tx.sql.exec<{ session_id: string }>("SELECT session_id FROM result WHERE id = ?", resultId)[0];
  if (!r || !ownAgent(p, r.session_id)) return refuse("not_found");
  tx.sql.exec("INSERT OR REPLACE INTO review (result_id, head, parts) VALUES (?, ?, ?)", resultId, head, JSON.stringify(parts));
  return applied();
};

const resultMerge: MutationFn = (tx, p, args, edge) => {
  const found = pullFor(tx.sql, p, args.resultId);
  if ("ok" in found) return found;
  const { r } = found;
  const g = edge.merge;
  // Only the edge says GitHub merged it.
  if (!g) return refuse("refused", "unmerged");
  const by = byFor(p, args);
  const pull = pullOf(r);
  // Theirs: GitHub merged it for this request, or was found to have merged what they began (the webhook, or their first try, said so first).
  const mine = pull.merge ? pull.merge.by === by : g.method !== null || pull.merging?.by === by && pull.merging.head === g.head;
  if (mine) {
    const { op, method, base, branchDeleted } = recordMerge(tx, r, by, g);
    return applied({ op, number: g.number, base, method, branchDeleted });
  }
  // Someone else's merge, here or on GitHub: the state, and no line.
  if (r.state !== "merged") {
    tx.sql.exec("UPDATE result SET state = 'merged', state_at = ? WHERE id = ?", tx.now, r.id);
    tx.stamp("result", r.id);
    tx.occur({ key: `${r.id}:merged`, kind: "result.changed", sessionId: r.session_id, trackId: readPlace(tx.sql, r.session_id)?.track_id ?? null, by: "platform", audience: r.audience });
    settleReverts(tx, r.ref, by);
  }
  return applied({ number: g.number, base: g.base, method: null });
};

const resultRevert: MutationFn = (tx, p, args, edge) => {
  const found = pullFor(tx.sql, p, args.resultId);
  if ("ok" in found) return found;
  const { r } = found;
  if (r.state !== "merged") return refuse("refused", "not_merged");
  const g = edge.revert;
  if (!g) return refuse("refused", "unreverted");
  // Left open (it conflicts, or a rule holds it): the result says so, and the merge's line stands.
  const { op } = recordRevert(tx, r, byFor(p, args), g);
  return applied({ ...(op ? { op } : {}), number: g.number, url: g.url, merged: g.merged, ...(g.merged ? {} : { why: g.why }) });
};

export const RESULT_MUTATIONS = {
  "result.add": resultAdd,
  "review.save": reviewSave,
  "result.merge": resultMerge,
  "result.revert": resultRevert,
} satisfies Partial<Record<MutationName, MutationFn>>;
