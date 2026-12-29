// `POST /work/threads/{sid}/asks` (design 031 5): what a session beneath a published bot lacks, asked of the bot's owner.
// A mutation by name and reply (`grant.ask`); the entry it asks for is looked up here first, among the owner's own, so
// an agent names only a service or a connector, never an account, a repository by its owner/name, or a secret by a name.
// The bot's sessions have its secrets, so that it has one of a name is no news to them. Org judges the session before the
// lookup and again when it records the need (actors/org/asks.ts). Whoever talks to the bot can have its session ask, so
// the answer is the same whether or not there is such an entry to give, and never says which.

import { computerOf, type ActorEnv } from "../../actors/addresses.js";
import type { AskFacts, MutateRequest, OrgRpc } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { secretNameProblem } from "../../actors/computer/held-for-org/secrets/secrets.js";
import { SECRET_NAME } from "./bot-routes.js";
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
  const { kind, id, reason, file, rights = kind === "repository" ? "read" : undefined } = asObject(parsed.value) ?? {};
  if (kind !== "connection" && kind !== "repository" && kind !== "secret") return out.error(400, "invalid_request", "kind is connection, repository or secret.", { field: "kind" });
  if (typeof id !== "string" || !id) return out.error(400, "invalid_request", "id is a service, a connector's name or id, a repository's owner/name, or a secret's name.", { field: "id" });
  if (kind === "repository" && !REPOSITORY.test(id)) return out.error(400, "invalid_request", "A repository's id is its owner/name.", { field: "id" });

  if (rights !== undefined && !(kind === "repository" && (rights === "read" || rights === "write"))) return out.error(400, "invalid_request", "rights is read or write, of a repository.", { field: "rights" });
  if (kind === "secret" && secretNameProblem(id)) return out.error(400, "invalid_request", SECRET_NAME, { field: "id" });
  if (file !== undefined && !(kind === "secret" && typeof file === "boolean")) return out.error(400, "invalid_request", "file is true or false, of a secret.", { field: "file" });

  const start = await c.org().askStart(p, sid, kind);
  if (!start.ok) return refusalOf(out, start);
  // Its own list says as much (`GET /connections`; its workspace).
  const given = (does: string) => out.error(409, "refused", `The bot can already ${does}.`, { reason: "already_given" });
  const raise = async (ask: AskFacts) => mutateReplyOf(out, await c.org().mutate(p, { name: "grant.ask", args: { sid, kind, id, reason, ...(rights === "write" ? { rights } : {}), ...(file ? { file } : {}) }, ask, ...c.from }));
  const computer = computerOf(c.env, start.machine);
  if (kind === "repository") {
    const found = await computer.repositoryToAsk(start.bot, id, rights === "write" ? rights : "read");
    if (found === "given") return given(`${rights === "write" ? "write to" : "read"} ${id}`);
    return raise({ kind, name: id, entry: found === "none" ? null : { ...found, rights: rights as string } });
  }
  if (kind === "secret") {
    if ((await computer.botGrants(start.bot)).some((g) => g.kind === kind && g.id === id)) return given(`use ${id}`);
    return raise({ kind, name: id, entry: { id, label: id, rights: "use", ...(file ? { file: true } : {}) } });
  }
  const asked = await computer.connectionToAsk({ member: start.owner, service: id, bot: start.bot, used: start.used });
  if (asked === "no_service") return out.error(400, "invalid_request", "No built-in service or connector is called that.", { field: "id", reason: "not_a_service" });
  const { name, connector, found } = asked;
  if (found === "given") return given(`use ${name}`);
  const entry = found === "none" ? null : { id: found.id, label: `${name} as ${found.displayName ?? found.label}`, rights: "use", ...(found.tools ? { tools: found.tools } : {}) };
  return raise({ kind: "connection", name, connector, entry });
}
