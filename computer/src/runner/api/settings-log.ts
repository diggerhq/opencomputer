// The session's settings as its log tells them: one `session.updated` for what
// changed since the log last said, with who changed it. Session.persist calls
// it on every save, and again when a turn starts.

import type { Actor } from '../../api/schema-objects.js';

export type Settings = { model: string | null; effort: string | null; mode: string; speed: string | null };
type Changes = Record<string, { from: string | null; to: string | null }>;

export class SettingsLog {
  /** What the session came to its log with, until logged: where the log says otherwise, no person changed it. */
  private cameWith?: Settings;
  /** Retry refused writes on the next sync, in order and still attributed to their author. */
  private pending: { changes: Changes; actor: Actor | null }[] = [];

  constructor(
    private seen: Partial<Settings>,
    private current: () => Settings,
    private write: (changes: Changes, actor: Actor | null) => number,
  ) {
    this.cameWith = current();
  }

  sync(actor: Actor | null) {
    const came = this.cameWith;
    this.cameWith = undefined;
    if (came) this.log(came, null);
    this.log(this.current(), actor);
    while (this.pending.length) {
      const first = this.pending[0];
      if (!this.write(first.changes, first.actor)) return;
      this.pending.shift();
    }
  }

  private log(now: Settings, actor: Actor | null) {
    const changes: Changes = {};
    for (const k of ['model', 'effort', 'mode', 'speed'] as const) if (now[k] !== this.seen[k]) changes[k] = { from: this.seen[k] ?? null, to: now[k] };
    this.seen = now;
    if (!Object.keys(changes).length) return;
    this.pending.push({ changes, actor });
    // During a prolonged outage retain only the last change to each field,
    // measured from its last durable value. Never let failed writes grow without bound.
    if (this.pending.length > 4) {
      const latest = new Map<string, Changes[string]>();
      for (const { changes } of this.pending) {
        for (const [key, change] of Object.entries(changes)) {
          const prior = latest.get(key);
          if (prior) change.from = prior.from;
          latest.set(key, change);
        }
      }
      this.pending = this.pending.filter(({ changes }) => {
        for (const [key, change] of Object.entries(changes)) if (latest.get(key) !== change || change.from === change.to) delete changes[key];
        return Object.keys(changes).length > 0;
      });
    }
  }
}
