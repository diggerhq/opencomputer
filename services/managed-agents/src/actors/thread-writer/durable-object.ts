// ThreadWriterDurableObject (design 029 3.5, S4): one per Slack thread. See contract.ts.
// For now it keeps which session a thread shows; the feed, the fold and the dispatch come onto this class.

import { DurableObject } from "cloudflare:workers";

import { migrate } from "../../durable/migrations.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import type { ActorEnv } from "../addresses.js";
import type { ThreadOpen, ThreadState, ThreadWriterRpc } from "./contract.js";
import { STEPS, bind, read } from "./store.js";

export class ThreadWriterDurableObject extends DurableObject<ActorEnv> implements ThreadWriterRpc {
  private readonly sql: Sql;

  constructor(ctx: DurableObjectState, env: ActorEnv) {
    super(ctx, env);
    this.sql = sqlOf(ctx.storage);
    migrate(this.sql, STEPS);
  }

  async open(input: ThreadOpen): Promise<void> {
    // One commit. The reserved row for a turn's first create joins it here (S6's executor), so a message that
    // text opens pays no commit at first text.
    this.sql.transaction(() => bind(this.sql, input));
  }

  async state(): Promise<ThreadState | null> {
    return read(this.sql);
  }
}
