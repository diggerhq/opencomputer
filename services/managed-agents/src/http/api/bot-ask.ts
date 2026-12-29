// `POST /work/threads/{sid}/asks` (design 031 5): what a session beneath a published bot lacks, asked of the bot's owner.
// A mutation by name and reply (`grant.ask`); the entry it asks for is looked up here first, among the owner's own, so
// an agent names only a service, never an account, or a repository by its name, which is looked up at GitHub. Org judges the session before the lookup and again when it records
// the need (actors/org/asks.ts).

import { computerOf, type ActorEnv } from "../../actors/addresses.js";
import type { AskFacts, MutateRequest, OrgRpc } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { serviceName } from "../../connections/service-name.js";
import { refusalOf, type Reply } from "./reply.js";
import { asObject, bodyOf } from "./request-body.js";
import { PATH_ID } from "./route-table.js";
import { mutateReplyOf } from "./work-routes.js";

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export async function botAsk(c: { request: Request; env: ActorEnv; p: Principal; sid: string; from: Pick<MutateRequest, "idem" | "trace" | "anchor">; org: () => OrgRpc; out: Reply }): Promise<Response> {
  const { out, p, sid } = c;
  if (!PATH_ID.sid!(sid)) return out.error(404, "not_found", "No such thread.");
  const parsed = await bodyOf(c.request);
  if ("error" in parsed) return out.error(...parsed.error);
  const { kind, id, reason } = asObject(parsed.value) ?? {};
  if (kind !== "connection" && kind !== "repository" && kind !== "secret") return out.error(400, "invalid_request", "kind is connection, repository or secret.", { field: "kind" });
  if (typeof id !== "string" || !id) return out.error(400, "invalid_request", "id is a service, a repository's owner/name, or a secret's name.", { field: "id" });
  if (kind === "repository" && !REPOSITORY.test(id)) return out.error(400, "invalid_request", "A repository's id is its owner/name.", { field: "id" });

  const start = await c.org().askStart(p, sid, kind);
  if (!start.ok) return refusalOf(out, start);
  const refused = (reason: string, message: string) => out.error(409, "refused", message, { reason, owner: start.ownerName });
  const raise = async (ask: AskFacts) => mutateReplyOf(out, await c.org().mutate(p, { name: "grant.ask", args: { sid, kind, id, reason }, ask, ...c.from }));
  const computer = computerOf(c.env, start.machine);
  if (kind === "repository") {
    const found = await computer.repositoryToAsk(start.bot, id);
    if (found === "given") return refused("already_given", `The bot can already read ${id}.`);
    if (found === "none") return refused("not_reached", `The organization's GitHub App does not reach ${id}.`);
    return raise({ kind, ...found, rights: "read" });
  }
  const found = await computer.connectionToAsk({ member: start.owner, service: id, bot: start.bot, used: start.used });
  if (found === "no_service") return out.error(400, "invalid_request", "No such service.", { field: "id" });
  if (found === "given") return refused("already_given", `The bot can already use ${serviceName(id)}.`);
  if (found === "none") return refused("owner_has_none", `The bot's owner has no ${serviceName(id)} connection to give it.`);
  return raise({ kind: "connection", id: found.id, label: `${serviceName(id)} as ${found.displayName ?? found.label}`, rights: "use" });
}
