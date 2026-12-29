// What an event says became of a message (contract.ts `MessageProgress`).

import type { ApiEvent } from "../../api-objects/objects.js";
import type { MessageProgress } from "./contract.js";
import { obj, str } from "./event-data.js";

export function progressOf(event: ApiEvent): MessageProgress | null {
  if (event.type === "turn.started") return event.turnId ? { is: "began", turnId: event.turnId, seq: event.seq } : null;
  if (event.type === "turn.completed" && event.turnId && obj(event.data).refused === "credits") return { is: "ended", turnId: event.turnId, refused: "insufficient_credits" };
  if (event.type === "turn.completed") return event.turnId ? { is: "ended", turnId: event.turnId } : null;
  if (event.type === "turn.cancelled" || event.type === "turn.failed") return event.turnId ? { is: "ended", turnId: event.turnId, cut: true } : null;
  if (event.type !== "turn.steered" && event.type !== "message.withdrawn" && event.type !== "message.received") return null;
  const data = obj(event.data);
  if (event.type === "turn.steered") return typeof data.messageSeq === "number" ? { is: "read", messageSeq: data.messageSeq } : null;
  const messageId = str(data.messageId);
  if (event.type === "message.withdrawn") return messageId ? { is: "over", id: messageId } : null;
  const delivery = str(data.delivery);
  if (delivery === "steered" && messageId && event.turnId) return { is: "steered", id: messageId, messageSeq: event.seq, turnId: event.turnId };
  return delivery === "queued" && event.turnId ? { is: "queued", id: event.turnId } : null;
}
