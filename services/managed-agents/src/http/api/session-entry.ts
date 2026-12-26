// One inbox entry sent as spec 40.2 (`SessionLog.accept` with `wait`), and the ids entries are given.

import { logOf, type ActorEnv } from "../../actors/addresses.js";
import type { InboxKind } from "../../actors/session-log/contract.js";
import type { Principal } from "../../auth/principal.js";
import { base64url } from "../../encoding/base64url.js";
import { hashOf } from "../../encoding/canonical-json.js";
import { crockfordId } from "../../ids/crockford.js";
import { hostErrorOf, refusalOf, type Reply } from "./reply.js";

/** `<prefix>_` and `length` Crockford characters: of the hash of `seed` when given (a retry lands on the same id), else random. */
export async function entryId(prefix: string, length: number, seed?: unknown): Promise<string> {
  return crockfordId(prefix, length, seed === undefined ? undefined : base64url.decode(await hashOf(seed))!);
}

type Sent = { delivered: unknown } | { waking: true; revision: number } | { response: Response };

/**
 * A turn whose sender asked `Prefer: respond-async` (RFC 7240) is answered once stored, without waiting
 * for the machine (spec 40.2): the app's write queue asks, as it learns the rest from the session's row
 * and events; a caller that reads the turn from the reply (opc) does not.
 */
export function storedIsEnough(request: Request, kind: InboxKind): boolean {
  return kind === "turn" && /(^|[\s,;])respond-async($|[\s,;=])/i.test(request.headers.get("prefer") ?? "");
}

/**
 * One inbox entry, as spec 40.2: `SessionLog.accept`, the one path to the machine (the log's own drain
 * delivers it). With `wait` (all but `storedIsEnough`): delivered, the host's result (or its refusal);
 * still waiting, or not waited for: waking.
 */
export async function sendEntry(env: ActorEnv, p: Principal, sessionId: string, entry: { id: string; kind: InboxKind; body: unknown }, trace: string | undefined, out: Reply, wait = true): Promise<Sent> {
  const accepted = await logOf(env, sessionId).accept(p, { ...entry, ...(trace ? { trace } : {}) }, { wait });
  if (!accepted.ok) {
    const code = accepted.code === "forbidden" || accepted.code === "not_found" ? "session_not_found" : accepted.code;
    return { response: refusalOf(out, { ok: false, code, message: code === "session_not_found" ? "No such session." : `Refused: ${code}.` }) };
  }
  if (accepted.duplicate) out.facts.replayed = true;
  const { outcome } = accepted;
  if (outcome.state === "delivered") return { delivered: outcome.result ?? null };
  if (outcome.state === "refused") return { response: hostErrorOf(out, outcome.error) };
  return { waking: true, revision: accepted.revision };
}
