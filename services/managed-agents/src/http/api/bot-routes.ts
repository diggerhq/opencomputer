// The Computer API's bots (design 028 7): what a request says is checked here, Org does it (actors/org/bots.ts), and a
// message goes from here to its conversation's log before it is answered, so a refusal is heard.

import { logOf, type ActorEnv } from "../../actors/addresses.js";
import { areFeedTypes, isClientKey, isMember, personKey, type BotWrite, type CreateSession, type OrgRpc } from "../../actors/org/contract.js";
import { checkSettings } from "../../api-objects/capabilities.js";
import type { Principal } from "../../auth/principal.js";
import { hostErrorOf, refusalOf, type Reply } from "./reply.js";
import { asObject, bodyOf, intParam, oneString } from "./request-body.js";
import { PATH_ID, type Route } from "./route-table.js";
import { ARCHIVED, archivedOf, createInput } from "./session-input.js";
import { validatePatch } from "./session-patch.js";

type Invalid = { error: [status: number, code: string, message: string, extra: Record<string, unknown>] };
const invalid = (field: string, message: string): Invalid => ({ error: [400, "invalid_request", message, { field }] });

const TEXT_MAX = 100_000;
const DOC_MAX = 200_000;
const NAME = "name must be a string of 1 to 200 characters.";
const SETTINGS = ["name", "model", "effort", "speed", "mode", "access", "metadata"] as const;

/** A request's body, an object of these fields only; `{}` when there is none. */
async function fieldsOf(request: Request, fields: readonly string[]): Promise<{ body: Record<string, unknown> } | Invalid> {
  const parsed = await bodyOf(request);
  if ("error" in parsed) return parsed;
  const body = asObject(parsed.value);
  if (!body) return invalid("", "The body must be a JSON object.");
  const other = Object.keys(body).find((k) => !fields.includes(k));
  return other === undefined ? { body } : invalid(other, `${other} is not a field of this request.`);
}

const badName = (body: Record<string, unknown>): boolean => body.name !== undefined && !(typeof body.name === "string" && body.name.trim() !== "" && body.name.length <= 200);

/** `POST /bots`: a new bot, or `{from}` alone, a session that becomes one. */
async function createOf(request: Request): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, [...SETTINGS, "doc", "from"]);
  if ("error" in read) return read;
  const { name, doc, from, ...settings } = read.body;
  if (from !== undefined) {
    if (Object.keys(read.body).length > 1) return invalid("from", "from is sent alone.");
    return PATH_ID.sid!(from as string) ? { op: "from", from: from as string } : invalid("from", "from is a session id.");
  }
  if (badName(read.body)) return invalid("name", NAME);
  if (doc !== undefined && (typeof doc !== "string" || doc.length > DOC_MAX)) return invalid("doc", "doc is a string of at most 200,000 characters.");
  const input = createInput({ ...settings, ...(name !== undefined ? { title: name } : {}) });
  return "error" in input ? input : { op: "create", body: input.value, ...(doc ? { doc: doc as string } : {}) };
}

async function updateOf(request: Request, bot: string): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, SETTINGS);
  if ("error" in read) return read;
  if (badName(read.body)) return invalid("name", NAME);
  const { name, ...rest } = read.body;
  const patch = validatePatch({ ...rest, ...(name !== undefined ? { title: name } : {}) });
  if ("error" in patch) return patch;
  const { title, metadata, access, archived: _archived, ...settings } = patch.value;
  const { speed: _speed, ...chosen } = settings;
  const checked = checkSettings(chosen);
  if (!checked.ok) return { error: [400, checked.code, checked.message, { field: checked.field }] };
  return {
    op: "update",
    bot,
    patch: {
      ...(title !== undefined ? { title } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(access !== undefined ? { access: access as CreateSession["access"] } : {}),
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
    },
  };
}

async function answerOf(request: Request, bot: string, need: string): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, ["option", "text"]);
  if ("error" in read) return read;
  const { option, text } = read.body;
  if (option !== undefined && !(Number.isInteger(option) && (option as number) >= 0)) return invalid("option", "option is the place of one of the need's options, from 0.");
  if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > TEXT_MAX)) return invalid("text", "text is a string of 1 to 100,000 characters.");
  if (option === undefined && text === undefined) return invalid("", "Send option, text or both.");
  return { op: "answer", bot, need, ...(option !== undefined ? { option: option as number } : {}), ...(text !== undefined ? { text } : {}) };
}

async function docOf(request: Request, bot: string): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, ["text", "baseRev"]);
  if ("error" in read) return read;
  const { text, baseRev } = read.body;
  if (typeof text !== "string" || text.length > DOC_MAX) return invalid("text", "text is a string of at most 200,000 characters.");
  if (!Number.isInteger(baseRev) || (baseRev as number) < 0) return invalid("baseRev", "baseRev is the rev the text was changed from.");
  return { op: "doc", bot, text, baseRev: baseRev as number };
}

/** A key a client wrote: `me` is whoever calls. `made`: the platform's own keys, which a client reads and does not make. */
function keyOf(p: Principal, key: string, read: boolean): { key: string } | Invalid {
  if (key === "me") return isMember(p) ? { key: personKey(p.subject) } : invalid("key", "me is a person: name the conversation by its key.");
  if (isClientKey(key) && key !== "." && key !== "..") return { key };
  if (read && /^(user|slack):[\x21-\x7e]{1,300}$/.test(key)) return { key };
  return invalid("key", key.includes(":") ? "A key with a colon is the platform's own. Yours are 1 to 128 of A-Z a-z 0-9 . _ -" : "key is me, or 1 to 128 of A-Z a-z 0-9 . _ - and not . or ..");
}

/** The write a request asks for, or what is wrong with it. */
async function writeOf(request: Request, p: Principal, op: string, bot: string, args: Record<string, string>): Promise<BotWrite | Invalid> {
  switch (op) {
    case "bots.create":
      return createOf(request);
    case "bots.update":
      return updateOf(request, bot);
    case "bots.needs.answer":
      return answerOf(request, bot, args.need!);
    case "bots.doc.put":
      return docOf(request, bot);
    case "bots.tell": {
      const text = await oneString(request, "text", TEXT_MAX);
      return "error" in text ? text : { op: "tell", bot, text: text.value };
    }
    case "bots.messages.send": {
      const key = keyOf(p, args.key!, false);
      if ("error" in key) return key;
      const text = await oneString(request, "text", TEXT_MAX);
      return "error" in text ? text : { op: "message", bot, ...key, text: text.value };
    }
    case "bots.conversations.put": {
      const key = keyOf(p, args.key!, false);
      if ("error" in key) return key;
      const none = await fieldsOf(request, []);
      return "error" in none ? none : { op: "conversation", bot, ...key };
    }
    default: {
      const none = await fieldsOf(request, []);
      return "error" in none ? none : { op: "delete", bot };
    }
  }
}

export async function botRoute(
  request: Request,
  env: ActorEnv,
  p: Principal,
  person: CreateSession["person"],
  route: Route,
  query: URLSearchParams,
  idem: string | undefined,
  trace: string | undefined,
  analyticsUserId: string | undefined,
  org: () => OrgRpc,
  out: Reply,
): Promise<Response> {
  const args = route.args ?? {};
  const bot = args.bot ?? "";
  // An id of the wrong shape names nothing.
  if (args.bot !== undefined && !PATH_ID.sid!(bot)) return out.error(404, "not_found", "No such bot.");
  if (args.need !== undefined && !PATH_ID.needId!(args.need)) return out.error(404, "not_found", "No such need.");
  if (request.method === "GET") return read(p, route.op, bot, args, query, org, out);

  const asked = await writeOf(request, p, route.op, bot, args);
  if ("error" in asked) return out.error(...asked.error);
  const r = await org().writeBot(p, asked, { ...(idem ? { idem } : {}), ...(trace ? { trace } : {}), ...(person ? { person } : {}), ...(analyticsUserId ? { analyticsUserId } : {}) });
  if (!r.ok) return refusalOf(out, r.code === "session_not_found" ? { ...r, code: "not_found", message: "No such bot." } : r.field === "title" ? { ...r, field: "name" } : r);
  if (r.replayed) out.facts.replayed = true;
  switch (r.op) {
    case "bot":
      out.facts.sessionId = r.bot.id;
      return out.send(r.made ? 201 : 200, r.bot);
    case "deleted":
      return out.send(204, null);
    case "conversation":
      out.facts.sessionId = r.conversation.sessionId;
      return out.send(r.made ? 201 : 200, r.conversation);
    case "message": {
      out.facts.sessionId = r.sessionId;
      // The log has it before this answers, and again on a replay: it takes an id once, and says what became of it. An
      // owed one is the same entry Org sends (`conversationOf`), so whichever comes first is it.
      const text = (asked as Extract<BotWrite, { op: "message" }>).text;
      const accepted = await logOf(env, r.sessionId).accept(p, { id: r.messageId, kind: "turn", body: { input: text, ifBusy: r.owed ? "queue" : "steer" }, ...(trace ? { trace } : {}) });
      if (!accepted.ok) {
        // Org took it, so the conversation is there and may be written to: its log has not heard so yet.
        if (accepted.code === "not_found" || accepted.code === "forbidden") return out.error(503, "unavailable", "The conversation is not ready yet. Try again.", { retryAfterMs: 1_000 });
        return refusalOf(out, { ...accepted, message: accepted.code === "inbox_full" ? "The conversation has 20 messages waiting. Try again when the bot has read some." : `Refused: ${accepted.code}.` });
      }
      if (accepted.outcome.state === "refused") return hostErrorOf(out, accepted.outcome.error);
      return out.send(202, { conversation: r.conversation, sessionId: r.sessionId, messageId: r.messageId, cursor: r.cursor });
    }
    case "answer":
      return out.send(200, { state: r.state, ...(r.turnId ? { turnId: r.turnId } : {}) });
    case "doc":
      return out.send(200, { rev: r.rev });
    case "told":
      return out.send(202, { turnId: r.turnId });
  }
}

async function read(p: Principal, op: string, bot: string, args: Record<string, string>, query: URLSearchParams, org: () => OrgRpc, out: Reply): Promise<Response> {
  if (op === "bots.get") {
    const r = await org().getBot(p, bot);
    return r.ok ? out.send(200, r.bot) : refusalOf(out, r);
  }
  if (op === "bots.doc.get") {
    const r = await org().botDoc(p, bot);
    return r.ok ? out.send(200, r.doc) : refusalOf(out, r);
  }
  const named = args.key ?? (op === "bots.events" || op === "bots.needs.list" ? query.get("conversation") : null);
  const key = named === null ? null : keyOf(p, named, true);
  if (key && "error" in key) return out.error(400, "invalid_request", key.error[2], { field: args.key === undefined ? "conversation" : "key" });
  if (op === "bots.conversations.get") {
    const r = await org().getConversation(p, bot, key!.key);
    return r.ok ? out.send(200, r.conversation) : refusalOf(out, r);
  }
  if (op === "bots.needs.list") {
    const r = await org().botNeeds(p, bot, key?.key);
    return r.ok ? out.send(200, { needs: r.needs }) : refusalOf(out, r);
  }

  const events = op === "bots.events";
  const max = events ? 500 : 100;
  const limit = intParam(query, "limit", 1, max);
  if (limit === null) return out.error(400, "invalid_request", `limit is 1 to ${max}.`, { field: "limit" });
  const size = limit === undefined ? {} : { limit };
  if (events) {
    const after = query.get("after");
    const before = query.get("before");
    if (after !== null && before !== null) return out.error(400, "invalid_request", "Send after or before, not both.", { field: "before" });
    const types = query.get("types")?.split(",").filter(Boolean);
    if (types && !areFeedTypes(types)) return out.error(400, "invalid_request", "types is at most 20 event types with commas between them, each whole, or its beginning up to a dot and *, as message.*.", { field: "types" });
    const r = await org().botEvents(p, bot, { ...size, ...(after !== null ? { after } : {}), ...(before !== null ? { before } : {}), ...(types?.length ? { types } : {}), ...(key ? { conversation: key.key } : {}) });
    return r.ok ? out.send(200, { events: r.events, cursor: r.cursor, hasMore: r.hasMore }) : refusalOf(out, r);
  }
  const cursor = query.get("cursor");
  const page = { ...size, ...(cursor !== null ? { cursor } : {}) };
  if (op === "bots.conversations.list") {
    const r = await org().listConversations(p, bot, page);
    return r.ok ? out.send(200, { conversations: r.conversations, nextCursor: r.nextCursor }) : refusalOf(out, r);
  }
  if (op === "bots.uses.list") {
    const r = await org().botUses(p, bot, page);
    return r.ok ? out.send(200, { uses: r.uses, nextCursor: r.nextCursor, observedSince: r.observedSince }) : refusalOf(out, r);
  }
  const archived = archivedOf(query);
  if (archived === null) return out.error(400, "invalid_request", ARCHIVED, { field: "archived" });
  const r = await org().listBots(p, { ...page, ...(archived !== undefined ? { archived } : {}) });
  return r.ok ? out.send(200, { bots: r.bots, nextCursor: r.nextCursor }) : refusalOf(out, r);
}
