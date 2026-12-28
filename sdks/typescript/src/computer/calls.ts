// Calls the server answers at once, never queued: a read and a write of the HTTP API, for the parts of the client that
// are plain resources (`client.schedules`, `client.bots`). Each throws `Refused` on an error reply.

import type { WriteOptions } from "./client-interface.js";
import { refusal, type Ctx } from "./ctx.js";

export type Query = Record<string, string | number | readonly string[] | undefined>;

export interface Calls {
  read<T>(path: string, query?: Query): Promise<T>;
  write<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: object, o?: WriteOptions): Promise<T>;
}

export function callsOf(ctx: Ctx): Calls {
  return {
    async read<T>(path: string, query: Query = {}): Promise<T> {
      const given = Object.entries(query).filter(([, v]) => v !== undefined);
      const search = new URLSearchParams(given.map(([k, v]) => [k, String(v)])).toString();
      const reply = await ctx.request(search ? `${path}?${search}` : path);
      if (reply.status >= 300) throw refusal(reply);
      return reply.body as T;
    },
    async write<T>(method: string, path: string, body?: object, o: WriteOptions = {}): Promise<T> {
      const reply = await ctx.request(path, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(o.idempotencyKey ? { "Idempotency-Key": o.idempotencyKey } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (reply.status >= 300) throw refusal(reply);
      return reply.body as T;
    },
  };
}
