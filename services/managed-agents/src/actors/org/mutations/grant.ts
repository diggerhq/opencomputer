// `grant.ask` (design 031 5): what a session beneath a published bot lacks, asked of the bot's owner (../asks.ts).

import { plainLine } from "../../../text/plain-line.js";
import { ask } from "../asks.js";
import { isStr } from "./args.js";
import { refuse, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

const grantAsk: MutationFn = (tx, p, args, edge) => {
  if (args.kind !== "connection" && args.kind !== "repository" && args.kind !== "secret") return refuse("invalid_request", "kind");
  if (!isStr(args.reason, 200)) return refuse("invalid_request", "reason");
  const reason = plainLine(args.reason);
  if (!reason) return refuse("invalid_request", "reason");
  return ask(tx, p, { sid: args.sid, kind: args.kind, reason }, edge.ask);
};

export const GRANT_MUTATIONS = { "grant.ask": grantAsk } satisfies Partial<Record<MutationName, MutationFn>>;
