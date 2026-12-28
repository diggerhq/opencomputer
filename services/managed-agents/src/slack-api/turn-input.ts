// A turn the Slack actor accepted, and the two forms a runner takes it in (design 029, S5): typed, which has all of it
// and nothing left to ask Slack; and the message as Slack has it, for a runner that does not take the other. Both are
// made here from the one value kept in the session's log. The second goes with host protocol 10.

import type { ApiInput9, Sender9, TypedInput9 } from "../../../../computer/contracts/host/input.js";
import type { CalvinSlackFile } from "../host-protocol/slack-file.js";
import { onlyOrders, saidIn } from "./model-text.js";
import type { Linked } from "./threads.js";

type SlackForm = Extract<ApiInput9, { as: "slack-turn" }>["turn"];

/** `body.slack` of a turn in the log. */
export interface SlackTurnInput {
  userId: string;
  ts: string;
  files: CalvinSlackFile[];
  mentioned: boolean;
  /** Mentioned only mid-message. */
  mentionedInline?: boolean;
  /** The messages held since the last turn. */
  context: Linked[];
  linked: Linked[];
  /** What Slack calls the people in it and its conversation, asked as it was accepted. Absent on a turn accepted before they were kept. */
  named?: { people: Record<string, string>; where: string };
}

/** `body.slack` of an answer in the log: who pressed the button, by the name kept of them, if one is. */
export interface SlackPressInput {
  userId: string;
  value: string;
  name?: string;
}

/** Of an entry's body. Only the Slack actor writes one, so only its entries are read as one (`via: "slack"`). */
export function slackTurnOf(body: unknown): SlackTurnInput | undefined {
  const slack = (body as { slack?: Partial<SlackTurnInput> } | null | undefined)?.slack;
  return slack && typeof slack === "object" && typeof slack.userId === "string" && slack.userId && typeof slack.ts === "string" ? (slack as SlackTurnInput) : undefined;
}

/** What makes two deliveries of one turn the same: the names are not of it, as Slack may answer the second try and not the first. */
export function withoutNames(body: unknown): unknown {
  const turn = slackTurnOf(body);
  if (turn?.named) return { ...(body as object), slack: slackForm(turn) };
  const press = (body as { slack?: Partial<SlackPressInput> } | null | undefined)?.slack;
  if (turn || !press?.name) return body;
  const { name: _, ...unnamed } = press;
  return { ...(body as object), slack: unnamed };
}

/** The message as Slack has it, and no field more: a runner refuses one it does not know. */
export function slackForm({ named: _, ...turn }: SlackTurnInput): SlackForm {
  return turn as unknown as SlackForm;
}

/** The turn typed; undefined when that would say less than the message does, and it goes as Slack has it: with files of its own or of a held message, which have no reference here that lasts yet, or accepted before names were kept. */
export function typedForm(original: string, turn: SlackTurnInput): TypedInput9 | undefined {
  const { userId, named, mentioned } = turn;
  if (original.startsWith("!") && !original.startsWith("!!")) {
    const [name = "", ...args] = original.slice(1).trim().split(/\s+/);
    return { kind: "command", original, name, args: args.join(" "), sender: senderOf(userId, named?.people) };
  }
  const held = turn.context ?? [];
  const linked = [...held, ...(turn.linked ?? [])];
  if (!named || turn.files?.length || held.some((l) => l.ok && l.messages.some((m) => m.slackFiles?.length))) return undefined;
  const inline = mentioned && turn.mentionedInline === true;
  const context = linked.flatMap((l) => (l.ok ? wordsOf(l, named.people) : []));
  const { words, text } = saidIn({ text: original, from: userId, linked, mentioned: inline ? "inline" : mentioned, names: named.people, where: named.where });
  return {
    kind: "message",
    original,
    words,
    text: !linked.length && onlyOrders(original) ? "" : text,
    sender: { ...senderOf(userId, named.people), addressed: mentioned, ...(inline ? { mentionedInline: true } : {}) },
    ...(context.length ? { context } : {}),
  };
}

/** Slack's id of them, as the model writes to notify them; who they are on the platform is the frame's `actor`. */
function senderOf(id: string, people: Record<string, string> = {}): Sender9 {
  const name = nameIn(people, id);
  return { id, ...(name ? { name } : {}) };
}

const nameIn = (people: Record<string, string>, id: string) => (Object.hasOwn(people, id) ? people[id] : undefined);

function wordsOf(l: Extract<Linked, { ok: true }>, people: Record<string, string>): NonNullable<Extract<TypedInput9, { kind: "message" }>["context"]> {
  return l.messages
    .filter((m) => m.ts || m.text)
    .map(({ name, text, ts }) => {
      // A held message's author is kept as the mention that names them.
      const id = /^<@([UW][A-Z0-9]+)>$/.exec(name)?.[1];
      return { kind: l.context ? "held" : "linked", author: (id && nameIn(people, id)) || name || null, text, ...(ts ? { at: new Date(Number(ts) * 1000).toISOString() } : {}) };
    });
}
