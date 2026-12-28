// The frames of the socket (spec section 38); no runtime code here.

import type { FeedFrame } from "./http-bodies.js";
import type { ApiEvent } from "./session-objects.js";

/** `feed`, `events:<session id>` or `deltas:<session id>`. */
export type StreamName = string;

export type ClientFrame =
  /** `things`: this client reads threads with parents (`ClientOptions.things`); a server that knows of them sends one that does not say so tracks and places. */
  | { t: "hello"; protocol: 1; things?: true }
  | { t: "sub"; stream: StreamName; after?: string; kinds?: string[] }
  | { t: "unsub"; stream: StreamName }
  | { t: "block"; session: string; blockId: string }
  | { t: "auth"; token: string }
  /** `clock`: an id, answered by Live with its time and the id; a bare ping is answered at the edge without either. */
  | { t: "ping"; clock?: number };

/** `computer/src/protocol-api.ts`'s `JournalDelta` plus `offset` (section 38.4). */
export interface Delta {
  session: string;
  /** `message.delta` | `reasoning.delta`; open. */
  type: string;
  turnId: string;
  /** `{ blockId, text }` for the text deltas. */
  data: { blockId?: string; text?: string; [field: string]: unknown };
  /** The length of the block's text before this delta. */
  offset: number;
  /** This delta holds the block so far; replace the copy held. */
  whole?: boolean;
  /** When the runner made the oldest text in it (epoch ms, the runner's clock; design 022, 8.2). Absent on a block so far. */
  at?: number;
  /** When each hop passed it on (epoch ms, each its own clock): the host sent it, the Computer received it, Live sent it. */
  hops?: { h?: number; c?: number; l?: number };
}

export type ServerFrame =
  | { t: "ready"; connectionId: string; protocol: 1; org: string; subject: string; expiresAt: string; limits: Record<string, number> }
  | { t: "subd"; stream: StreamName; head: string | null }
  | ({ t: "feed" } & Pick<FeedFrame, "from" | "to" | "rows" | "gone" | "version">)
  | { t: "events"; session: string; from: string; to: string; events: ApiEvent[] }
  | ({ t: "delta" } & Delta)
  | { t: "behind"; stream: StreamName; head: string }
  | { t: "reset"; stream: StreamName; cursor: string | null; seq?: number }
  | { t: "detached"; stream: StreamName; reason: "forbidden" | "gone" | (string & {}) }
  | { t: "error"; code: string; message: string }
  /** `now`: Live's clock, epoch ms; `clock`: the id of the ping it answers (clock.ts). */
  | { t: "pong"; now?: number; clock?: number };
