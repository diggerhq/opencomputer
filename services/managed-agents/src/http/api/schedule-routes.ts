// The Computer API's schedules (design 027 8.2): a thread's schedules and their runs. Writes are Org's mutations,
// the ones the work routes name too, answered here in this API's shapes and codes; reads are Org's.

import type { CreateSession, MutateReply, MutateRequest, OrgRpc } from "../../actors/org/contract.js";
import type { RunStatus, ScheduleStatus } from "../../api-objects/schedule.js";
import type { Principal } from "../../auth/principal.js";
import { anchorOf } from "./anchor.js";
import { refusalOf, statusOf, strip, type Reply } from "./reply.js";
import { asObject, bodyOf, intParam } from "./request-body.js";
import { PATH_ID, type Route } from "./route-table.js";

interface Write {
  mutation: MutateRequest["name"];
  /** What the reply calls the row it made or changed. */
  row: "schedule" | "run";
  status: 200 | 201;
  /** The fields of its body; none: it takes no body. */
  fields: readonly string[];
}

const DEFINITION = ["when", "action", "input", "overlap", "endsAt"] as const;
const WRITES: Record<string, Write> = {
  "schedules.create": { mutation: "schedule.set", row: "schedule", status: 201, fields: DEFINITION },
  "schedules.update": { mutation: "schedule.change", row: "schedule", status: 200, fields: [...DEFINITION, "status"] },
  "schedules.end": { mutation: "schedule.end", row: "schedule", status: 200, fields: [] },
  "schedules.runs.create": { mutation: "schedule.fire", row: "run", status: 201, fields: [] },
};

/** `event` is set by an agent and by the app, through the work route: its `resultId` is a row this API does not read. */
const WHEN_FIELDS: Record<string, readonly string[]> = { at: ["type", "at"], cron: ["type", "cron", "timezone"] };

/** The first field of a body this API does not take, nested ones by their path; null when there is none. */
function unknownField(body: Record<string, unknown>, fields: readonly string[]): string | null {
  const other = Object.keys(body).find((k) => !fields.includes(k));
  if (other !== undefined) return other;
  if (body.when !== undefined) {
    const when = asObject(body.when);
    const known = when && typeof when.type === "string" && Object.hasOwn(WHEN_FIELDS, when.type) ? WHEN_FIELDS[when.type]! : null;
    if (!when || !known) return "when.type";
    const nested = Object.keys(when).find((k) => !known.includes(k));
    if (nested !== undefined) return `when.${nested}`;
  }
  const action = body.action === undefined ? null : asObject(body.action);
  const nested = action && Object.keys(action).find((k) => k !== "type");
  return nested ? `action.${nested}` : null;
}

/** The work routes' reasons, as this API's codes (8.2). */
const CODE_OF: Record<string, string> = { done: "session_done", ended: "schedule_ended" };
const MESSAGES: Record<string, string> = {
  too_frequent: "Its times are less than 15 minutes apart.",
  schedule_limit: "There are too many schedules that have not ended.",
  too_deep: "A thread this deep starts no threads of its own.",
  session_done: "The session is done.",
  schedule_ended: "The schedule has ended.",
  user_set: "A person set this; its agent does not change it.",
  in_run: "A run does not set schedules.",
  too_many_runs: "Too many of its runs are under way.",
};

function refused(out: Reply, error: Extract<MutateReply, { error: unknown }>["error"]): Response {
  const { code, message, reason, ...extra } = error;
  if (code === "not_found") {
    const noun = reason === "schedule" ? "schedule" : "session";
    return out.error(404, `${noun}_not_found`, `No such ${noun}.`);
  }
  if (code === "refused" && reason) {
    const named = CODE_OF[reason] ?? reason;
    return out.error(statusOf(named), named, message ?? MESSAGES[named] ?? `Refused: ${named}.`, extra);
  }
  if (code === "invalid_request") return reason === "nothing_to_change" ? out.error(400, code, "Name something to change.", { field: "" }) : out.error(400, code, message ?? `${reason} is not valid.`, { field: reason ?? "", ...extra });
  return out.error(statusOf(code), code, message ?? `Refused: ${code}.`, { ...(reason ? { reason } : {}), ...extra });
}

export async function scheduleRoute(
  request: Request,
  p: Principal,
  person: CreateSession["person"],
  route: Route,
  query: URLSearchParams,
  idem: string | undefined,
  trace: string | undefined,
  org: () => OrgRpc,
  out: Reply,
): Promise<Response> {
  const sid = route.sessionId;
  const { scheduleId, runId } = route.args ?? {};
  // An id of the wrong shape names nothing.
  if (sid !== undefined && !PATH_ID.sid!(sid)) return out.error(404, "session_not_found", "No such session.");
  if (scheduleId !== undefined && !PATH_ID.scheduleId!(scheduleId)) return out.error(404, "schedule_not_found", "No such schedule.");
  if (runId !== undefined && !PATH_ID.runId!(runId)) return out.error(404, "run_not_found", "No such run.");

  const write = WRITES[route.op];
  if (write) {
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    const body = parsed.value === undefined && write.fields.length === 0 ? {} : asObject(parsed.value);
    if (!body) return out.error(400, "invalid_request", "The body must be a JSON object.", { field: "" });
    const other = unknownField(body, write.fields);
    if (other !== null) return out.error(400, "invalid_request", other === "when.type" ? "when.type is at or cron." : `${other} is not a field of this request.`, { field: other });
    const r = await org().mutate(p, {
      name: write.mutation,
      args: { ...body, sid, ...(scheduleId !== undefined ? { scheduleId } : {}) },
      ...(idem ? { idem } : {}),
      ...(trace ? { trace } : {}),
      ...(person ? { person } : {}),
      ...(anchorOf(request) ?? {}),
    });
    if ("error" in r) return refused(out, r.error);
    if (r.replayed) out.facts.replayed = true;
    return out.send(write.status, { [write.row]: r.value, opId: r.opId ?? null, version: r.version, duplicate: r.replayed === true });
  }

  if (route.op === "schedules.get") {
    const r = await org().getSchedule(p, sid!, scheduleId!);
    return r.ok ? out.send(200, strip(r)) : refusalOf(out, r);
  }
  if (route.op === "schedules.runs.get") {
    const r = await org().getRun(p, sid!, scheduleId!, runId!);
    return r.ok ? out.send(200, strip(r)) : refusalOf(out, r);
  }

  const limit = intParam(query, "limit", 1, 100);
  if (limit === null) return out.error(400, "invalid_request", "limit is 1 to 100.", { field: "limit" });
  const status = query.get("status")?.split(",").filter(Boolean);
  const cursor = query.get("cursor");
  const page = { ...(limit !== undefined ? { limit } : {}), ...(cursor !== null ? { cursor } : {}) };
  if (route.op === "schedules.runs.list") {
    const r = await org().listRuns(p, sid!, scheduleId!, { ...page, ...(status?.length ? { status: status as RunStatus[] } : {}) });
    return r.ok ? out.send(200, strip(r)) : refusalOf(out, r);
  }
  const owner = query.get("owner");
  const r = await org().listSchedules(p, {
    ...page,
    ...(status?.length ? { status: status as ScheduleStatus[] } : {}),
    ...(sid !== undefined ? { session: sid } : owner !== null ? { owner } : {}),
  });
  return r.ok ? out.send(200, strip(r)) : refusalOf(out, r);
}
