// What Slack calls the people and conversations a message names, kept once found: only the first message to name one has
// it asked, and waits for it at most `WAIT_MS`. A kept one is used as it is, and asked again behind the message when old.

import { describeChannel } from "../../slack-api/model-text.js";
import type { SlackTurnInput } from "../../slack-api/turn-input.js";
import type { Sql } from "../../durable/sql.js";

/** From when it is asked, which is beside other work. In production 7 of 951 messages' lookups took over 150 ms, 6 over 200. */
const WAIT_MS = 200;
const FRESH_MS = 60 * 60_000;

/** What Slack calls this person or conversation; undefined when it does not say. */
type Ask = (id: string) => Promise<string | undefined>;

export class Names {
  constructor(
    private readonly sql: Sql,
    private readonly askSlack: Ask,
    private readonly behind: (work: Promise<unknown>) => void,
  ) {}

  /** Asks for the ones not known, and old ones again. Settles when each unknown one is answered, or the wait is over; never rejects. */
  ask(ids: string[]): Promise<void> {
    const unknown: Promise<void>[] = [];
    for (const id of new Set(ids)) {
      const kept = this.kept(id);
      if (kept && Date.now() - kept.at < FRESH_MS) continue;
      const asked = this.askSlack(id).then(
        (name) => void (name && this.sql.exec("INSERT INTO called (id, name, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, at = excluded.at", id, name, Date.now())),
        () => {},
      );
      // An answer that comes late is there for the next message.
      this.behind(asked);
      if (!kept) unknown.push(asked);
    }
    if (!unknown.length) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, WAIT_MS)));
    return Promise.race([Promise.all(unknown).then(() => {}), late]).finally(() => clearTimeout(timer));
  }

  /** As known now: a person who is not is left out, and a conversation goes by its id. */
  of(people: string[], channelId: string, dm: boolean): NonNullable<SlackTurnInput["named"]> {
    const named = people.flatMap((id) => {
      const kept = this.kept(id);
      return kept ? [[id, kept.name]] : [];
    });
    return { people: Object.fromEntries(named), where: dm ? "a DM" : (this.kept(channelId)?.name ?? describeChannel(channelId)) };
  }

  forget(id: string): void {
    this.sql.exec("DELETE FROM called WHERE id = ?", id);
  }

  private kept(id: string): { name: string; at: number } | undefined {
    return this.sql.exec<{ name: string; at: number }>("SELECT name, at FROM called WHERE id = ?", id)[0];
  }
}
