// Publishing a private bot (design 031 4): a second bot, itself, with the text its owner gave it and what they let it use.
//
// Invariants:
// - what it asks for is checked whole before anything is made: a wrong entry or person leaves no bot;
// - it is made closed, its entries are written in their stores, and only then is it opened: until then it takes no
//   message, and nothing is said of it on the feed of the bot it is of;
// - every step can be made again. A bot that was left closed is finished by the next publish of the same, whatever its
//   `Idempotency-Key`, and becomes what that one asks for: what is left of an earlier try is taken away first. Nothing
//   sweeps one that nobody finishes; its owner can delete it. When the bot it is of is gone, nobody can finish it, and
//   it goes too;
// - which bot a publish is of is said by the bot it is of and the name asked for (`published_with`) or the one it has now,
//   among those not ended. A second is made only for a name that none of them has;
// - only the owner publishes, or their key. An agent does not: it would choose what others are told and what they reach;
// - nothing crosses but what the request carries: no Doc history, no conversation, no setting, no file.

import type { Bot, BotAudience } from "../../api-objects/bot.js";
import { apiVia, byOf, isNobody, type Principal } from "../../auth/principal.js";
import { idem } from "../../durable/idempotency.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import type { BotGrant, EntryRefused } from "../computer/contract.js";
import { botPublished } from "./bot-feed.js";
import { audienceIn, BAD_AUDIENCE, ownerCannotGive, REFUSED } from "./bot-grants.js";
import { admissionChanged, isPublished, needsAdmin } from "./bot-state.js";
import { botFor, botView, isRefusal, nameOf, noBot, NOBODYS_KEY, ownerOnly, saveDoc, unlessEnded } from "./bots.js";
import { startCheckIns } from "./check-in.js";
import type { BotGrantAsked, BotWrite, BotWritten, CreateSession } from "./contract.js";
import { becomeBot } from "./conversations.js";
import { idemKey } from "./feed.js";
import { IDEM_TTL_MS } from "./limits.js";
import { docOf } from "./mutations/doc.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import { refusal } from "./sessions.js";
import { startThread } from "./start-thread.js";
import { emptySummary } from "./summary.js";
import type { Tx } from "./tx.js";
import { isMember, ownsSession } from "./who-may.js";

export type Publish = Extract<BotWrite, { op: "publish" }>;
type Written = Reply<BotWritten & { replayed: boolean }>;

/** What a bot was published as (`session.published_with`). `named`: its name was asked for. `content`: of what it was given. */
interface PublishedWith {
  name: string | null;
  named: boolean;
  content: string;
}

/** What two publishes have in common that are the same one: not the revision the text was read at, nor the name. */
export const contentOf = (w: Publish): object => ({
  doc: w.doc,
  audience: audienceIn(w.audience),
  grants: [...w.grants].map(({ kind, id, tools, rights }) => ({ kind, id, ...(rights ? { rights } : {}), tools: tools ? [...tools].sort((a, b) => (a.name < b.name ? -1 : 1)) : null })).sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)),
});

const keyOf = (g: Pick<BotGrant, "kind" | "id">): string => `${g.kind}:${g.id}`;
const entryOf = ({ kind, id }: Pick<BotGrant, "kind" | "id">) => ({ grant: { kind, id } });
const storedAs = (p: Principal, key: string | undefined): string | null => (key === undefined ? null : idemKey(p, `bots:${key}`));

/** A publish that may go on. `closed`: the bot an earlier try of it left. */
export interface Going {
  source: SessionRec;
  closed: SessionRec | null;
  audience: BotAudience;
  as: PublishedWith;
}

/** Before anything is made: the answer it had, the bot it made, or why it may not be; else what to go on with. */
export function beforePublish(sql: Sql, p: Principal, w: Publish, key: string | undefined, hash: string, content: string): Going | Written {
  const stored = storedAs(p, key);
  const first = stored === null ? null : idem.get(sql, stored, hash);
  if (first && "conflict" in first) return refusal("idempotency_conflict", 409, "This Idempotency-Key was used for another request.");
  if (first) return { ...(first.result as { ok: true } & BotWritten), replayed: true };

  const found = botFor(sql, p, w.bot);
  if (isRefusal(found)) return found;
  if (isNobody(p)) return ownerOnly(NOBODYS_KEY);
  if (!isMember(p) || !ownsSession(p, found)) return ownerOnly("Only the bot's owner publishes it, with their own key or signed in.");
  if (isPublished(found)) return refusal("refused", 409, "This bot is a published one. Publish the private one it is of.", { reason: "published" });
  const source = unlessEnded(found);
  if (isRefusal(source)) return source;

  const audience = audienceIn(w.audience);
  if (!audience) return BAD_AUDIENCE();
  if (new Set(w.grants.map(keyOf)).size < w.grants.length) return refusal("invalid_request", 400, "grants names an entry twice.", { field: "grants" });

  const live = sql.exec<SessionRec>("SELECT * FROM session WHERE published_from = ? AND done_at IS NULL ORDER BY created_at DESC, id DESC", source.id).map((s) => ({ s, as: parse<PublishedWith | null>(s.published_with, null) }));
  // Without a name it is the one published without, or the one that has the name this one would get: no two have the same.
  const name = w.name ?? nameOf(source);
  // Its owner may have given it another since: it is found by both.
  const same = live.filter(({ s, as }) => as !== null && (as.name === name || nameOf(s) === name || (w.name === undefined && !as.named)));
  // An answer that was lost: the bot is there, and is given back however the private one's Doc, or its owner's role, has changed since.
  const lost = same.find(({ s, as }) => s.opened_at !== null && as!.content === content);
  if (lost) return { ok: true, op: "bot", bot: botView(sql, p, lost.s), made: false, replayed: true };
  const connection = w.grants.find((g) => g.kind === "connection");
  if (connection && needsAdmin(sql, { ...source, bot_audience: JSON.stringify(audience) })) return { ...ownerCannotGive(), ...entryOf(connection) };
  const open = (same.length === 0 && w.name === undefined ? live : same).find(({ s }) => s.opened_at !== null && (w.name === undefined || nameOf(s) === name));
  if (open) {
    const words = w.name === undefined ? "This bot is published already. Change the published one, or send a name to publish a second." : "A bot of this name was published from this one, with other content. Change it, or send another name.";
    return refusal("refused", 409, words, { reason: "already_published", bot: open.s.id });
  }
  const left = same.filter(({ s }) => s.opened_at === null);
  const closed = left.find(({ as }) => as!.name === name) ?? left[0];
  const { rev } = docOf(sql, source);
  if (w.docRev !== rev && closed?.as!.content !== content) return refusal("conflict", 409, "The bot's Doc has changed since docRev.", { reason: "rev_moved", rev });
  return { source, closed: closed?.s ?? null, audience, as: { name, named: w.name !== undefined, content } };
}

export interface MakeEdge {
  id: string;
  machine: string;
  surfaces: SurfaceSpec[];
  person?: CreateSession["person"];
}

/** The published bot, closed: made, or one an earlier try left, as this one asks for it. */
export function makeClosed(tx: Tx, p: Principal, w: Publish, { source, closed, audience, as }: Going, edge: MakeEdge): Refusal | null {
  const { sql } = tx;
  if (!closed) {
    const owner = source.owner;
    const made = startThread(
      tx,
      {
        id: edge.id,
        owner,
        ownerName: source.owner_name ?? edge.person?.name ?? null,
        ownerEmail: source.owner_email ?? edge.person?.email ?? null,
        origin: { type: apiVia(p.via), client: null, slack: null },
        machine: edge.machine,
        createdBy: byOf(p),
        title: as.name,
        titleBy: as.name === null ? null : byOf(p),
        summary: emptySummary({}, null),
        audience: `member:${owner}`,
        writers: [`user:${owner}`],
        bot: true,
        published: { audience, from: source.id },
      },
      {},
      edge.surfaces,
    );
    becomeBot(tx, made);
  }
  const bot = readSession(sql, edge.id)!;
  sql.exec("UPDATE session SET bot_audience = ?, published_with = ?, title = ?, title_by = ? WHERE id = ?", JSON.stringify(audience), JSON.stringify(as), as.name, as.name === null ? null : byOf(p), bot.id);
  tx.stamp("session", bot.id);
  const doc = docOf(sql, bot);
  if (doc.text === w.doc) return null;
  // Of what an earlier try wrote nothing is kept: the bot starts at the first revision. The row stays, for its owner's clients have it.
  sql.exec("DELETE FROM doc_rev WHERE track_id = ?", doc.key);
  sql.exec("UPDATE doc SET rev = 0, text = '', spans = '[]' WHERE session_id = ?", bot.id);
  tx.stamp("doc", bot.id);
  return w.doc === "" ? null : saveDoc(tx, p, bot, 0, w.doc);
}

/** An entry its store would not give. */
export const notGiven = (g: EntryRefused): Refusal => ({ ...REFUSED[g.refused](), ...entryOf(g) });

/** Why no bot opens that is of this one, which was deleted or ended while it was made; null when it is there. */
export function sourceGone(sql: Sql, w: Publish): Refusal | null {
  const source = readSession(sql, w.bot);
  const there = source ? unlessEnded(source) : noBot();
  return isRefusal(there) ? there : null;
}

/** The entries of `list` that are not asked for: what an earlier try left. */
export const leftOver = (list: BotGrant[], asked: BotGrantAsked[]): BotGrant[] => list.filter((g) => !asked.some((a) => keyOf(a) === keyOf(g)));

/** Whether every entry asked for is there. A second connection to the same account of a service takes the first one's place. */
export function notAll(list: BotGrant[], asked: BotGrantAsked[]): Refusal | null {
  const gone = asked.find((a) => !list.some((g) => keyOf(g) === keyOf(a)));
  return gone ? notGiven({ ...gone, refused: "same_account" }) : null;
}

/** All of it is there: the bot takes messages from here on, and the one it is of is told. */
export function openPublished(tx: Tx, p: Principal, w: Publish, id: string, key: string | undefined, hash: string): Written {
  const { sql } = tx;
  // What may have changed while its entries were written.
  const gone = sourceGone(sql, w);
  if (gone) return gone;
  const bot = unlessEnded(readSession(sql, id)!);
  if (isRefusal(bot)) return bot;
  const connection = w.grants.find((g) => g.kind === "connection");
  if (connection && needsAdmin(sql, bot)) return { ...ownerCannotGive(), ...entryOf(connection) };
  sql.exec("UPDATE session SET opened_at = ? WHERE id = ?", tx.now, id);
  startCheckIns(tx, id);
  const open = readSession(sql, id)!;
  admissionChanged(tx, open);
  botPublished(tx, open, nameOf(open));
  const answer: { ok: true; op: "bot"; bot: Bot; made: true } = { ok: true, op: "bot", bot: botView(sql, p, readSession(sql, id)!), made: true };
  const stored = storedAs(p, key);
  if (stored !== null) idem.put(sql, stored, hash, answer, IDEM_TTL_MS);
  return { ...answer, replayed: false };
}
