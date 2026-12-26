// `client.schedules` (design 027 8.2): the Computer API's schedules, each call answered by the server. The surface
// changes them through `mutate` instead (`schedule.set`, …), whose change shows before it is answered.

import { refusal, type Ctx } from "./ctx.js";
import type { SchedulesClient, WriteOptions } from "./client-interface.js";
import type { ScheduleChange } from "./http-bodies.js";
import type { ScheduleRun } from "./session-objects.js";

type Query = Record<string, string | number | readonly string[] | undefined>;

export function createSchedules(ctx: Ctx): SchedulesClient {
  async function read<T>(path: string, query: Query = {}): Promise<T> {
    const given = Object.entries(query).filter(([, v]) => v !== undefined);
    const search = new URLSearchParams(given.map(([k, v]) => [k, String(v)])).toString();
    const reply = await ctx.request(search ? `${path}?${search}` : path);
    if (reply.status >= 300) throw refusal(reply);
    return reply.body as T;
  }
  async function write<T>(method: "POST" | "PATCH", path: string, body: object | undefined, o: WriteOptions = {}): Promise<T> {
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
  }
  const of = (sessionId: string) => `/sessions/${encodeURIComponent(sessionId)}/schedules`;
  const one = (sessionId: string, id: string) => `${of(sessionId)}/${encodeURIComponent(id)}`;

  return {
    create: (sessionId, body, o) => write<ScheduleChange>("POST", of(sessionId), body, o),
    list: (sessionId, q) => read(of(sessionId), { ...q }),
    listAll: (q) => read("/schedules", { ...q }),
    get: async (sessionId, id) => (await read<{ schedule: ScheduleChange["schedule"] }>(one(sessionId, id))).schedule,
    update: (sessionId, id, body, o) => write<ScheduleChange>("PATCH", one(sessionId, id), body, o),
    end: (sessionId, id, o) => write<ScheduleChange>("POST", `${one(sessionId, id)}/end`, undefined, o),
    runs: {
      create: (sessionId, id, o) => write("POST", `${one(sessionId, id)}/runs`, undefined, o),
      list: (sessionId, id, q) => read(`${one(sessionId, id)}/runs`, { ...q }),
      get: async (sessionId, id, runId) => (await read<{ run: ScheduleRun }>(`${one(sessionId, id)}/runs/${encodeURIComponent(runId)}`)).run,
    },
  };
}
