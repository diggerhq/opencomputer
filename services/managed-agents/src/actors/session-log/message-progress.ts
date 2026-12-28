// What an event says became of a message (contract.ts `MessageProgress`).

import type { ApiEvent } from "../../api-objects/objects.js";
import type { MessageProgress } from "./contract.js";
import { obj, str } from "./event-data.js";

export function progressOf(event: ApiEvent): MessageProgress | null {
  if (event.type === "turn.started") return event.turnId ? { is: "began", turnId: event.turnId } : null;
  if (event.type === "turn.steered") return { is: "read" };
  const data = obj(event.data);
  const messageId = str(data.messageId);
  if (event.type === "message.withdrawn") return messageId ? { is: "over", id: messageId } : null;
  if (event.type !== "message.received") return null;
  const delivery = str(data.delivery);
  const id = delivery === "steered" ? messageId : event.turnId;
  return id && (delivery === "steered" || delivery === "queued") ? { is: delivery, id } : null;
}
