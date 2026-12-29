/**
 * The dashboard's view of what the organization's computer may use
 * (work 080): `/v1/computer/service-connections`.
 *
 * - GET lists an admin every grant, including thread and personal ones made in
 *   Slack, so the dashboard is one place to audit what the computer can reach;
 *   anyone else the grants for everyone and their own: of their connection,
 *   made by them, or for them.
 * - POST grants a connection to everyone on the computer: only an organization
 *   admin, and only with a connection of their own. The dashboard has no thread
 *   or Slack user to bind a narrower grant to; those come from Slack.
 * - DELETE revokes one grant of a connection, named by its scope and subject
 *   (none for `everyone`): its owner or an admin. Never all of a connection's
 *   grants at once, so revoking a thread's grant leaves the others in place.
 *   A thread's grant goes under either name it is stored by, its runner key or
 *   its `cs_` id (design 029 4.2): the page may have listed it before it moved.
 *
 * The computer itself never reaches these: it uses grants, a person makes them.
 */

import type { ComputerGrantScope, ComputerServiceAttachment, Connection } from "../protocol.js";
import { isPerson } from "../auth/principal.js";
import type { RequestIdentity } from "./auth.js";
import type { AccountDurableObject } from "./account-do.js";
import { type ActorEnv, computerOf } from "../actors/addresses.js";

export const COMPUTER_SERVICE_CONNECTIONS = "/v1/computer/service-connections";

const SCOPES: readonly ComputerGrantScope[] = ["session", "user", "everyone"];

interface Env {
  ACCOUNTS: DurableObjectNamespace<AccountDurableObject>;
  COMPUTERS?: unknown;
}

/** A thread's names, as its Computer has them. It cannot say: the one given, so that a revoke never waits on a computer. */
export async function threadNames(env: Env, accountId: string, subject: string): Promise<string[]> {
  if (!env.COMPUTERS) return [subject];
  try {
    return await computerOf(env as unknown as ActorEnv, accountId).grantSubjects(subject);
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "computer.grant_subjects_failed", accountId, message: error instanceof Error ? error.message : String(error) }));
    return [subject];
  }
}

/** A person's names in a built-in service's grants. It fails with its Computer: under the wrong name a grant would be a second one. */
export async function grantorNames(env: Env, accountId: string, userId: string): Promise<string[]> {
  return env.COMPUTERS ? await computerOf(env as unknown as ActorEnv, accountId).grantorNames(accountId, userId) : [userId];
}

/** The grants a person who is no admin may see. A Computer that cannot say their Slack name leaves out what only that name makes theirs. */
async function seenBy(env: Env, { accountId, userId }: RequestIdentity, attachments: ComputerServiceAttachment[]): Promise<ComputerServiceAttachment[]> {
  const names = await grantorNames(env, accountId, userId).catch((error) => {
    console.warn(JSON.stringify({ level: "warn", event: "computer.grantor_names_failed", accountId, message: error instanceof Error ? error.message : String(error) }));
    return [userId];
  });
  return attachments.filter((a) =>
    a.scope === "everyone" || a.connection.ownerUserId === userId || names.includes(a.grantedBy) || (a.scope === "user" && names.includes(a.subject)));
}

type PublicConnection = Omit<Connection, "ownerUserId" | "externalAccountId" | "agentId" | "alias" | "kind">;

export function computerServiceAttachmentResponse(
  attachment: ComputerServiceAttachment,
): Omit<ComputerServiceAttachment, "connection"> & { connection: PublicConnection } {
  const c = attachment.connection;
  return {
    service: attachment.service,
    provider: attachment.provider,
    label: attachment.label,
    connectionId: attachment.connectionId,
    connection: {
      id: c.id,
      provider: c.provider,
      label: c.label,
      displayName: c.displayName,
      scopes: c.scopes,
      status: c.status,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    },
    scope: attachment.scope,
    subject: attachment.subject,
    grantedBy: attachment.grantedBy,
    createdAt: attachment.createdAt,
    updatedAt: attachment.updatedAt,
  };
}

function problem(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

/** The route's response, or null when the request is for another route. */
export async function routeComputerServiceConnections(
  request: Request,
  env: Env,
  identity: RequestIdentity,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== COMPUTER_SERVICE_CONNECTIONS) return null;
  // Requests through the computer API carry who asks only as `ocPrincipal` (no `principal`, no
  // `role`), so the computer's own key is refused, and admin is read, from it too.
  const person = !identity.ocPrincipal || isPerson(identity.ocPrincipal);
  if (identity.principal || !person || identity.kind !== "user" || identity.projectId) {
    return problem(403, "forbidden", "The computer's connections are managed by people, from the dashboard or Slack");
  }
  const account = env.ACCOUNTS.getByName(identity.accountId);
  const admin = identity.role === "admin" || identity.ocPrincipal?.admin === true;

  if (request.method === "GET") {
    const service = url.searchParams.get("service") ?? undefined;
    const attachments = await account.listComputerServiceAttachments(service);
    const seen = admin ? attachments : await seenBy(env, identity, attachments);
    return Response.json({ attachments: seen.map(computerServiceAttachmentResponse) });
  }
  if (request.method !== "POST" && request.method !== "DELETE") {
    return problem(405, "method_not_allowed", "Use GET, POST or DELETE");
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const connectionId = typeof body?.connectionId === "string" ? body.connectionId : "";
  if (!connectionId) return problem(400, "connection_id_required", "A connection ID is required");

  if (request.method === "POST") {
    if (!admin) return problem(403, "forbidden", "Only an organization admin can grant a connection to everyone on the computer");
    // Only the owner attaches their connection, as for projects.
    if (!(await account.getConnectionForUser(connectionId, identity.userId))) {
      return problem(404, "connection_not_found", "Connection not found");
    }
    try {
      const attachment = await account.grantComputerServiceConnection({
        connectionId,
        scope: "everyone",
        subject: "",
        grantedBy: identity.userId,
      });
      return Response.json(computerServiceAttachmentResponse(attachment), { status: 201 });
    } catch (error) {
      return problem(
        409,
        "connection_not_attachable",
        error instanceof Error ? error.message : "Connection cannot be granted to the computer",
      );
    }
  }

  const scope = body?.scope;
  if (!SCOPES.includes(scope as ComputerGrantScope)) {
    return problem(400, "invalid_scope", "scope must be session, user or everyone: the grant to revoke");
  }
  const subject = scope === "everyone" ? "" : body?.subject;
  if (typeof subject !== "string" || (scope !== "everyone" && !subject)) {
    return problem(400, "invalid_subject", `A ${String(scope)} grant is named by its subject: the session key or Slack user ID`);
  }
  const connection = await account.getConnection(connectionId);
  if (!connection || (!admin && connection.ownerUserId !== identity.userId)) {
    return problem(404, "connection_not_found", "Connection not found");
  }
  let revoked = 0;
  for (const name of scope === "session" ? await threadNames(env, identity.accountId, subject) : [subject]) {
    revoked += await account.revokeComputerServiceConnection({ connectionId, scope: scope as ComputerGrantScope, subject: name });
  }
  return revoked > 0
    ? new Response(null, { status: 204 })
    : problem(404, "attachment_not_found", "The computer has no such grant");
}
