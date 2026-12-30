// `client.bots` (design 028 7): bots and the conversations people have with them, each call answered by the server.

import type { BotsClient } from "./bot-objects.js";
import { callsOf } from "./calls.js";
import type { Ctx } from "./ctx.js";

export function createBots(ctx: Ctx): BotsClient {
  const { read, write } = callsOf(ctx);
  const one = (bot: string) => `/bots/${encodeURIComponent(bot)}`;
  const talk = (bot: string, key: string) => `${one(bot)}/conversations/${encodeURIComponent(key)}`;

  return {
    create: (body = {}, o) => write("POST", "/bots", body, o),
    list: (q) => read("/bots", { ...q }),
    get: (bot) => read(one(bot)),
    update: (bot, body, o) => write("PATCH", one(bot), body, o),
    delete: async (bot, o) => void (await write("DELETE", one(bot), undefined, o)),
    publish: (bot, body, o) => write("POST", `${one(bot)}/publish`, body, o),
    tell: (bot, text, o) => write("POST", `${one(bot)}/tell`, { text }, o),
    events: (bot, q) => read(`${one(bot)}/events`, { ...q }),
    conversations: {
      list: (bot, q) => read(`${one(bot)}/conversations`, { ...q }),
      get: (bot, key) => read(talk(bot, key)),
      open: (bot, key, o) => write("PUT", talk(bot, key), undefined, o),
      send: (bot, key, text, o) => write("POST", `${talk(bot, key)}/messages`, { text }, o),
    },
    needs: {
      list: (bot, q) => read(`${one(bot)}/needs`, { ...q }),
      answer: (bot, need, answer, o) => write("POST", `${one(bot)}/needs/${encodeURIComponent(need)}/answer`, answer, o),
    },
    grants: {
      list: (bot) => read(`${one(bot)}/grants`),
      put: (bot, { kind, id }, body, o) => write("PUT", `${one(bot)}/grants/${kind}/${encodeURIComponent(id)}`, body, o),
      remove: (bot, { kind, id }, q = {}, o) => write("DELETE", `${one(bot)}/grants/${kind}/${encodeURIComponent(id)}${q.rev === undefined ? "" : `?rev=${q.rev}`}`, undefined, o),
    },
    slack: {
      get: (bot) => read(`${one(bot)}/slack`),
      add: (bot, body, o) => write("POST", `${one(bot)}/slack`, body, o),
      remove: (bot, o) => write("DELETE", `${one(bot)}/slack`, undefined, o),
    },
    github: {
      get: (bot) => read(`${one(bot)}/github`),
      add: (bot, body = {}, o) => write("POST", `${one(bot)}/github`, body, o),
      remove: (bot, o) => write("DELETE", `${one(bot)}/github`, undefined, o),
    },
    card: (bot) => read(`${one(bot)}/card`),
    cards: (q) => read("/bots/cards", { ...q }),
    uses: (bot, q) => read(`${one(bot)}/uses`, { ...q }),
    doc: {
      get: (bot) => read(`${one(bot)}/doc`),
      put: (bot, body, o) => write("PUT", `${one(bot)}/doc`, body, o),
    },
  };
}
