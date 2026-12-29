// The Slack bot token as this object has it: in memory, from the Slack actor, for the passes to the files a delivery
// carries (slack-api/file-pass.ts). Never in storage. The first delivery with a file that finds none here asks; from
// then on it is here, until the Slack actor says its link changed (an install, a reinstall, an unlink) or this object
// is evicted. Any other read of the Slack actor's answer goes through `read` too, and leaves it here on its way.

import type { SlackRpc } from "../slack/contract.js";

type ForHost = Awaited<ReturnType<SlackRpc["forHost"]>>;

export class SlackToken {
  /** The latest asked, not the latest answered: one asked before a change must not come back over the one asked after. */
  private held?: Promise<string | undefined>;

  constructor(private readonly ask: () => Promise<ForHost>) {}

  /** Asks the Slack actor now, and keeps the token of its answer. After a change this is what replaces the old one. */
  read(): Promise<ForHost> {
    const answer = this.ask();
    const held = answer.then((got) => got.slack?.botToken);
    this.held = held;
    // A failed read is not an answer: the next one asks again.
    held.catch(() => {
      if (this.held === held) this.held = undefined;
    });
    return answer;
  }

  /** The token; undefined when Slack is not linked. */
  async get(): Promise<string | undefined> {
    if (!this.held) await this.read();
    return this.held;
  }
}
