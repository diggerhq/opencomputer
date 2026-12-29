// `POST /work/threads/{sid}/asks` (design 031 5): what a session beneath a published bot lacks, asked of the bot's owner.
// A mutation by name and reply (`grant.ask`); the entry it asks for is looked up here first, among the owner's own, so
// an agent names only a service and never an account. Org judges the session before the lookup and again when it records
// the need (actors/org/asks.ts). Whoever talks to the bot can have its session ask, so the answer is the same whether or
// not the owner has such a connection, and never says which.

import { computerOf, type ActorEnv } from "../../actors/addresses.js";
import type { MutateRequest, OrgRpc } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { serviceName } from "../../connections/service-name.js";
import { refusalOf, type Reply } from "./reply.js";
import { asObject, bodyOf } from "./request-body.js";
import { PATH_ID } from "./route-table.js";
import { mutateReplyOf } from "./work-routes.js";

export async function botAsk(c: { request: Request; env: ActorEnv; p: Principal; sid: string; from: Pick<MutateRequest, "idem" | "trace" | "anchor">; org: () => OrgRpc; out: Reply }): Promise<Response> {
  const { out, p, sid } = c;
  if (!PATH_ID.sid!(sid)) return out.error(404, "not_found", "No such thread.");
  const parsed = await bodyOf(c.request);
  if ("error" in parsed) return out.error(...parsed.error);
  const { kind, id, reason } = asObject(parsed.value) ?? {};
  if (kind !== "connection" && kind !== "secret") return out.error(400, "invalid_request", "kind is connection or secret.", { field: "kind" });
  if (typeof id !== "string" || !id) return out.error(400, "invalid_request", "id is a service, or a secret's name.", { field: "id" });

  const start = await c.org().askStart(p, sid, kind);
  if (!start.ok) return refusalOf(out, start);
  const found = await computerOf(c.env, start.machine).connectionToAsk({ member: start.owner, service: id, bot: start.bot, used: start.used });
  if (found === "no_service") return out.error(400, "invalid_request", "A bot's owner can be asked for a built-in service only.", { field: "id", reason: "not_a_service" });
  const name = serviceName(id);
  // Its own list says as much (`GET /connections`).
  if (found === "given") return out.error(409, "refused", `The bot can already use ${name}.`, { reason: "already_given" });
  const entry = found === "none" ? null : ({ kind: "connection", id: found.id, label: `${name} as ${found.displayName ?? found.label}`, rights: "use", ownerUserId: found.ownerUserId } as const);
  const ask = { name, entry };
  return mutateReplyOf(out, await c.org().mutate(p, { name: "grant.ask", args: { sid, kind, id, reason }, ask, ...c.from }));
}
