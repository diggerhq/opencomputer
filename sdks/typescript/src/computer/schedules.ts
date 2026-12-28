// `client.schedules` (design 027 8.2): the Computer API's schedules, each call answered by the server. The surface
// changes them through `mutate` instead (`schedule.set`, …), whose change shows before it is answered.

import { callsOf } from "./calls.js";
import type { SchedulesClient } from "./client-interface.js";
import type { Ctx } from "./ctx.js";
import type { ScheduleChange } from "./http-bodies.js";
import type { ScheduleRun } from "./session-objects.js";

export function createSchedules(ctx: Ctx): SchedulesClient {
  const { read, write } = callsOf(ctx);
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
