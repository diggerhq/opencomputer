// The session's settings as its log tells them: one `session.updated` for what
// changed since the log last said, with who changed it. Session.persist calls
// it on every save, so a setting cannot change and stay out of the log.

import type { Actor } from '../../api/schema-objects.js';

export type Settings = { model: string | null; effort: string | null; mode: string; speed: string | null };
type Changes = Record<string, { from: string | null; to: string | null }>;

export class SettingsLog {
  /** What the session came to its log with, until logged: where the log says otherwise, no person changed it. */
  private cameWith?: Settings;

  constructor(
    private logged: Partial<Settings>,
    private current: () => Settings,
    private write: (changes: Changes, actor: Actor | null) => void,
  ) {
    this.cameWith = current();
  }

  sync(actor: Actor | null) {
    const came = this.cameWith;
    this.cameWith = undefined;
    if (came) this.log(came, null);
    this.log(this.current(), actor);
  }

  private log(now: Settings, actor: Actor | null) {
    const changes: Changes = {};
    for (const k of ['model', 'effort', 'mode', 'speed'] as const) if (now[k] !== this.logged[k]) changes[k] = { from: this.logged[k] ?? null, to: now[k] };
    this.logged = now;
    if (Object.keys(changes).length) this.write(changes, actor);
  }
}
