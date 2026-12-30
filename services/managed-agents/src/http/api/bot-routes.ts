// The Computer API's bots (design 028 7): what a request says is checked here, Org does it (actors/org/bots.ts), and a
// message goes from here to its conversation's log before it is answered, so a refusal is heard.

import { logOf, type ActorEnv } from "../../actors/addresses.js";
import { areFeedTypes, isClientKey, isMember, MESSAGE_TEXT_MAX, personKey, type BotGrantAsked, type BotWrite, type CreateSession, type GrantWrite, type OrgRpc } from "../../actors/org/contract.js";
import { checkSettings } from "../../api-objects/capabilities.js";
import type { BotAudience, GrantKind } from "../../api-objects/bot.js";
import type { Principal } from "../../auth/principal.js";
import { SECRET_MAX_BYTES, botSecretNameProblem } from "../../actors/computer/contract.js";
import { botGitHubRoute } from "./bot-github-routes.js";
import type { PullEnv } from "./pull-access.js";
import { botSlackRoute } from "./bot-slack-routes.js";
import { hostErrorOf, refusalOf, type Reply } from "./reply.js";
import { fieldsOf, intParam, invalid, oneString, type Invalid } from "./request-body.js";
import { PATH_ID, type Route } from "./route-table.js";
import { ARCHIVED, archivedOf, createInput } from "./session-input.js";
import { validatePatch } from "./session-patch.js";

const DOC_MAX = 200_000;
const NAME = "name must be a string of 1 to 200 characters.";
const SETTINGS = ["name", "model", "effort", "speed", "mode", "metadata"] as const;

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
  const read = await fieldsOf(request, [...SETTINGS, "audience"]);
  if ("error" in read) return read;
  if (badName(read.body)) return invalid("name", NAME);
  const { name, audience, ...rest } = read.body;
  // What it may be is Org's to say (actors/org/bot-grants.ts), which knows the members and the bot.
  const who = audience !== undefined ? { audience: audience as BotAudience } : {};
  if (audience !== undefined && Object.keys(read.body).length === 1) return { op: "update", bot, patch: who };
  const patch = validatePatch({ ...rest, ...(name !== undefined ? { title: name } : {}) });
  if ("error" in patch) return patch;
  const { title, metadata, access: _access, archived: _archived, ...settings } = patch.value;
  const { speed: _speed, ...chosen } = settings;
  const checked = checkSettings(chosen);
  if (!checked.ok) return { error: [400, checked.code, checked.message, { field: checked.field }] };
  return {
    op: "update",
    bot,
    patch: {
      ...(title !== undefined ? { title } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
      ...who,
    },
  };
}

async function answerOf(request: Request, bot: string, need: string): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, ["option", "text"]);
  if ("error" in read) return read;
  const { option, text } = read.body;
  if (option !== undefined && !(Number.isInteger(option) && (option as number) >= 0)) return invalid("option", "option is the place of one of the need's options, from 0.");
  if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > MESSAGE_TEXT_MAX)) return invalid("text", "text is a string of 1 to 100,000 characters.");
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

/** The first is what an entry has when none is said. */
const RIGHTS: Record<GrantKind, readonly unknown[]> = { connection: ["use"], repository: ["read", "write"], secret: ["use"] };
const writes = (rights: unknown) => (rights === "write" ? { rights } as const : {});
const isGrantKind = (kind: string | undefined): kind is GrantKind => kind !== undefined && Object.hasOwn(RIGHTS, kind);
const TOOLS_MAX = 1_000;
const areTools = (v: unknown): v is { name: string; digest: string }[] =>
  Array.isArray(v) && v.length > 0 && v.length <= TOOLS_MAX && v.every((t) => typeof t?.name === "string" && typeof t.digest === "string" && Object.keys(t).length === 2);

/** `PUT` and `DELETE …/grants/{kind}/{id}`. `rev` guards a change to the list its owner read; taking an entry away needs none. */
async function grantOf(request: Request, query: URLSearchParams, entry: Pick<GrantWrite, "bot" | "kind" | "id">): Promise<GrantWrite | Invalid> {
  if (request.method === "DELETE") {
    const none = await fieldsOf(request, []);
    if ("error" in none) return none;
    const rev = query.get("rev");
    if (rev !== null && !PATH_ID.rev!(rev)) return invalid("rev", REV);
    return { ...entry, op: "delete", ...(rev !== null ? { rev: Number(rev) } : {}) };
  }
  if (entry.kind === "secret") return secretOf(request, entry);
  const read = await fieldsOf(request, ["rights", "tools", "rev"]);
  if ("error" in read) return read;
  const { rights, tools, rev } = read.body;
  if (rights !== undefined && !RIGHTS[entry.kind].includes(rights)) return invalid("rights", `rights of a ${entry.kind} is ${RIGHTS[entry.kind].join(" or ")}.`);
  if (tools !== undefined && entry.kind !== "connection") return invalid("tools", "tools is for a connector.");
  if (tools !== undefined && !areTools(tools)) return invalid("tools", `tools is a list of 1 to ${TOOLS_MAX} of a connector's tools, each {name, digest} as the connector lists it.`);
  if (!Number.isInteger(rev) || (rev as number) < 0) return invalid("rev", REV);
  return { ...entry, op: "put", rev: rev as number, ...(tools !== undefined ? { tools } : {}), ...writes(rights) };
}
/** A secret by value, which is the bot's alone: never one of its owner's or the organization's by name. */
async function secretOf(request: Request, entry: Pick<GrantWrite, "bot" | "kind" | "id">): Promise<GrantWrite | Invalid> {
  const read = await fieldsOf(request, ["rights", "value", "file", "rev"]);
  if ("error" in read) return read;
  const { rights, value, file = false, rev } = read.body;
  if (botSecretNameProblem(entry.id)) return invalid("id", SECRET_NAME);
  if (rights !== undefined && rights !== "use") return invalid("rights", "rights of a secret is use.");
  if (typeof value !== "string" || value === "") return invalid("value", "value is the secret, a string.");
  if (new TextEncoder().encode(value).length > SECRET_MAX_BYTES) return { error: [413, "payload_too_large", `A secret is at most ${SECRET_MAX_BYTES} bytes.`, { field: "value" }] };
  if (typeof file !== "boolean") return invalid("file", "file is true for a secret that is handed over as a file.");
  if (!Number.isInteger(rev) || (rev as number) < 0) return invalid("rev", REV);
  return { ...entry, op: "put", rev: rev as number, secret: { value, file } };
}
export const SECRET_NAME = "A secret's name is letters, digits and _, not starting with a digit, at most 64, and not one that changes how the bot itself runs, where its traffic goes, or what the platform sets for it, as GITHUB_TOKEN.";
const REV = "rev is the one of the list the change was made from.";

const GRANTS_MAX = 50;
const GRANT = `grants is a list of at most ${GRANTS_MAX}, each {kind, id, rights}: kind is connection or repository, and rights is use of a connection, read or write of a repository. A connector's takes tools too. A secret is given to the published bot, once there is one.`;

/** An entry of `grants`, as the list of a published bot has it; null when it is none. */
function askedGrant(raw: unknown): BotGrantAsked | null {
  if (!raw || typeof raw !== "object") return null;
  const { kind, id, rights, tools, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof kind !== "string" || !isGrantKind(kind) || kind === "secret" || !RIGHTS[kind].includes(rights)) return null;
  if (typeof id !== "string" || id === "" || id.length > 200 || (tools !== undefined && (kind !== "connection" || !areTools(tools)))) return null;
  return { kind, id, ...(tools !== undefined ? { tools: tools as BotGrantAsked["tools"] } : {}), ...writes(rights) };
}

/** `POST …/publish`: all of what the published bot is to be, as its owner saw it. */
async function publishOf(request: Request, bot: string): Promise<BotWrite | Invalid> {
  const read = await fieldsOf(request, ["doc", "docRev", "audience", "grants", "name"]);
  if ("error" in read) return read;
  const { doc, docRev, audience, grants, name } = read.body;
  if (typeof doc !== "string" || doc.length > DOC_MAX) return invalid("doc", "doc is a string of at most 200,000 characters: the text the published bot starts with.");
  if (!Number.isInteger(docRev) || (docRev as number) < 0) return invalid("docRev", "docRev is the rev of the bot's Doc that doc was made from.");
  if (audience === undefined) return invalid("audience", "audience says who can talk to it: \"org\", or {people} with their member ids.");
  if (badName(read.body)) return invalid("name", NAME);
  const asked = Array.isArray(grants) && grants.length <= GRANTS_MAX ? grants.map(askedGrant) : [null];
  if (asked.includes(null)) return invalid("grants", GRANT);
  return { op: "publish", bot, doc, docRev: docRev as number, audience: audience as BotAudience, grants: asked as BotGrantAsked[], ...(name !== undefined ? { name: (name as string).trim() } : {}) };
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
      const text = await oneString(request, "text", MESSAGE_TEXT_MAX);
      return "error" in text ? text : { op: "tell", bot, text: text.value };
    }
    case "bots.messages.send": {
      const key = keyOf(p, args.key!, false);
      if ("error" in key) return key;
      const text = await oneString(request, "text", MESSAGE_TEXT_MAX);
      return "error" in text ? text : { op: "message", bot, ...key, text: text.value };
    }
    case "bots.conversations.put": {
      const key = keyOf(p, args.key!, false);
      if ("error" in key) return key;
      const none = await fieldsOf(request, []);
      return "error" in none ? none : { op: "conversation", bot, ...key };
    }
    case "bots.publish":
      return publishOf(request, bot);
    case "bots.delete": {
      const none = await fieldsOf(request, []);
      return "error" in none ? none : { op: "delete", bot };
    }
    default:
      throw new Error(`${op} is no write to a bot`);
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
  if (args.kind !== undefined) {
    if (!isGrantKind(args.kind)) return out.error(404, "not_found", "What a bot can use is a connection, a repository or a secret.");
    const w = await grantOf(request, query, { bot, kind: args.kind, id: args.id! });
    if ("error" in w) return out.error(...w.error);
    const r = await org().writeGrant(p, w, idem ? { idem } : {});
    if (!r.ok) return refusalOf(out, r);
    if (r.replayed) out.facts.replayed = true;
    return out.send(200, { grants: r.grants, rev: r.rev, ...(r.notice ? { notice: r.notice } : {}) });
  }
  if (route.op.startsWith("bots.github.")) return botGitHubRoute(request, env as PullEnv, p, route.op, bot, org, out);
  if (route.op.startsWith("bots.slack.")) return botSlackRoute(request, env, p, route.op, bot, idem, org, out);
  if (request.method === "GET") return read(p, route.op, bot, args, query, org, out);

  const asked = await writeOf(request, p, route.op, bot, args);
  if ("error" in asked) return out.error(...asked.error);
  const r = await org().writeBot(p, asked, { ...(idem ? { idem } : {}), ...(trace ? { trace } : {}), ...(person ? { person } : {}), ...(analyticsUserId ? { analyticsUserId } : {}) });
  if (!r.ok) return refusalOf(out, r.code === "session_not_found" ? { ...r, code: "not_found", message: "No such bot." } : r.field === "title" ? { ...r, field: "name" } : r);
  if (r.replayed) out.facts.replayed = true;
  switch (r.op) {
    case "bot": {
      out.facts.sessionId = r.bot.id;
      const made = out.send(r.made ? 201 : 200, r.bot);
      // From `…/bots/{bot}/publish`: right under whichever address the caller has this API at.
      if (asked.op === "publish") made.headers.set("location", `../${r.bot.id}`);
      return made;
    }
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
  if (op === "bots.grants.list") {
    const r = await org().botGrants(p, bot);
    return r.ok ? out.send(200, { grants: r.grants, rev: r.rev }) : refusalOf(out, r);
  }
  if (op === "bots.card") {
    const r = await org().botCard(p, bot);
    return r.ok ? out.send(200, r.card) : refusalOf(out, r);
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
  if (op === "bots.cards.list") {
    const r = await org().listBotCards(p, page);
    return r.ok ? out.send(200, { cards: r.cards, nextCursor: r.nextCursor }) : refusalOf(out, r);
  }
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
