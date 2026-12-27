// Why a turn ran (design 026 5.7), and the one cause the public API shows: a schedule's run (design 027 8.3).

import type { ApiEvent, Turn } from "../../api-objects/objects.js";
import { byOfActor, type Principal } from "../../auth/principal.js";
import { answersOne } from "../org/contract.js";
import type { FoldState } from "./fold-state.js";

/** What a person's actor is woken with (org/actor.ts). */
export const ACTOR_CAUSES: ReadonlySet<string> = new Set(["platform:asked", "platform:began"]);

/** Whether an actor is a person. */
export const wrote = (actor: Turn["author"]): boolean => byOfActor(actor)?.startsWith("user:") ?? false;

/** Whether a person is in a turn (design 028 5.4): they asked for it, or wrote or answered in it while it ran. */
export function personIn(state: Pick<FoldState, "answeredTurn">, turn: Pick<Turn, "id" | "author" | "cause" | "steering">): boolean {
  return state.answeredTurn === turn.id || wrote(turn.author) || turn.steering.some((s) => wrote(s.author)) || ACTOR_CAUSES.has(turn.cause ?? "");
}

/** Why a bot's own thread runs a hand-up (design 028 4.2). Only the platform can say it (`causeOf`). */
export const HANDUP_CAUSE = "platform:handup";

/** Why turn `id` ran: the cause its inbox entry was accepted with; null when no entry asked for it. */
export function causeOfTurn(sql: SqlStorage, id: string): string | null {
  return sql.exec<{ cause: string | null }>("SELECT cause FROM inbox WHERE id = ?", id).toArray()[0]?.cause ?? null;
}

/**
 * The cause an entry is stored with (design 026 5.7): the platform says its own; anyone else's is who they are. A
 * person's is `person`, or `answer:<need>` when Org sends their answer to one need (org/mutations/need.ts); the API's
 * routes pass no cause.
 */
export function causeOf(p: Principal, said: string | undefined): string {
  if (p.kind === "platform") return said ?? "platform:system";
  if (p.kind === "agent") return `agent:${p.session ?? p.subject}`;
  return answersOne(said) ? said! : "person";
}

/** The run a cause names, or null. */
const runOfCause = (cause: string | null | undefined): string | null => (cause?.startsWith("run:") ? cause.slice(4) : null);

/** A run's input as its readers see it: the instruction, without what the platform adds after it for the agent (org/schedules.ts). */
function instruction<T>(input: T): T | string {
  const at = typeof input === "string" ? input.lastIndexOf("\n\n<platform-notice>\n") : -1;
  return at < 0 ? input : (input as string).slice(0, at);
}

/** A schedule's turn says it is one: nobody sent it. */
export function sayRun(turn: Turn): Turn {
  const runId = runOfCause(turn.cause);
  return runId === null ? turn : { ...turn, input: instruction(turn.input), trigger: "schedule", runId, author: null };
}

/** The same on the events that begin a turn, and on its message, which then names its run. What the host journalled is stored as it came; this is for readers. */
export function sayRuns(events: ApiEvent[], cause: (turnId: string) => string | null | undefined): ApiEvent[] {
  return events.map((e) => {
    if (e.type === "message.received") {
      const id = (e.data as { messageId?: unknown } | undefined)?.messageId;
      const sent = typeof id === "string" ? id : e.turnId;
      const runId = sent ? runOfCause(cause(sent)) : null;
      return runId === null ? e : { ...e, data: { ...(e.data as object), input: instruction((e.data as { input?: unknown }).input), runId } };
    }
    if ((e.type !== "turn.queued" && e.type !== "turn.started") || !e.turnId) return e;
    const runId = runOfCause(cause(e.turnId));
    return runId === null ? e : { ...e, data: { ...(e.data as object), trigger: "schedule", runId } };
  });
}
