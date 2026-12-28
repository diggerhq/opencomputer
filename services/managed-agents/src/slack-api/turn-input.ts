// A turn the Slack actor accepted, and the two forms a runner takes it in (design 029, S5): typed, which has all of it
// and nothing left to ask Slack; and the message as Slack has it, for a runner that does not take the other. Both are
// made here from the one value kept in the session's log. The second goes with host protocol 10.

import type { ApiInput9, TypedInput9 } from "../../../../computer/contracts/host/input.js";
import type { CalvinSlackFile } from "../host-protocol/slack-file.js";
import { modelText } from "./model-text.js";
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

/** Of an entry's body. Only the Slack actor writes one, so only its entries are read as one (`via: "slack"`). */
export function slackTurnOf(body: unknown): SlackTurnInput | undefined {
  const slack = (body as { slack?: Partial<SlackTurnInput> } | null | undefined)?.slack;
  return slack && typeof slack === "object" && typeof slack.userId === "string" && slack.userId && typeof slack.ts === "string" ? (slack as SlackTurnInput) : undefined;
}

/** What makes two deliveries of one turn the same: the names are not of it, as Slack may answer the second try and not the first. */
export function withoutNames(body: unknown): unknown {
  const turn = slackTurnOf(body);
  return turn?.named ? { ...(body as object), slack: slackForm(turn) } : body;
}

/** The message as Slack has it, and no field more: a runner refuses one it does not know. */
export function slackForm({ named: _, ...turn }: SlackTurnInput): SlackForm {
  return turn as unknown as SlackForm;
}

/**
 * The turn typed; undefined when that would say less than the message does, and it goes as Slack has it:
 * - with files of its own or of a held message: they have no reference here that lasts yet;
 * - mentioned mid-message: `sender` cannot say so yet;
 * - a command from someone other than the owner, whom its refusal would name: a typed command does not say who sent it;
 * - accepted before names were kept.
 */
export function typedForm(original: string, turn: SlackTurnInput, authority: ApiInput9["authority"]): TypedInput9 | undefined {
  const { userId: id, named, mentioned } = turn;
  if (!named) return undefined;
  if (original.startsWith("!") && !original.startsWith("!!")) {
    if (authority !== "owner") return undefined;
    const [name = "", ...args] = original.slice(1).trim().split(/\s+/);
    return { kind: "command", original, name, args: args.join(" ") };
  }
  const held = turn.context ?? [];
  const linked = [...held, ...(turn.linked ?? [])];
  if (turn.files?.length || turn.mentionedInline || held.some((l) => l.ok && l.messages.some((m) => m.slackFiles?.length))) return undefined;
  const name = nameIn(named.people, id);
  const context = linked.flatMap((l) => (l.ok ? wordsOf(l, named.people) : []));
  return {
    kind: "message",
    original,
    text: modelText({ text: original, from: id, linked, mentioned, names: named.people, where: named.where }),
    // Slack's id of them, as the model writes to notify them; who they are on the platform is the frame's `actor`.
    sender: { id, ...(name ? { name } : {}), addressed: mentioned },
    ...(context.length ? { context } : {}),
  };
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
