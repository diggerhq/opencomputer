// What the gateway tells a host about its organization, and what a change
// means for the runners already there (work 045, 052): the credentials from
// `welcome` and `credentials`, and the people from `welcome` and `people`.
// host/main.ts keeps the rest of `welcome` (definition, telemetry, previews).
//
// Invariants:
// - Credentials live in memory only and reach runners over their sockets,
//   shaped per session by `forRunner` (model-access.ts: Slack's, plus the
//   session's model, never a model credential); a spare's as session ''.
// - A welcome or a refresh with no Slack credentials (the gateway could not
//   read them) goes to live runners like any other, for their model; they
//   keep the token they have (runner/main.ts `applyCredentials`).
// - A `people` update reaches a running session's commits (its owner's name
//   and email) and warms new members' workspaces before their first mention.
//   It says whose directory is whose and how their commits are signed, never
//   who owns a session: a person is matched by directory, and the owner keeps
//   the ids and rights its spec gave it.

import type net from 'node:net';
import type { HostCredentials, HostToRunner, Owner, Person } from '../protocol.js';
import type { GatewayToHost } from '../gateway-protocol.js';
import { send } from '../ipc.js';
import { log } from '../log.js';
import type { SessionNames } from './session-index.js';

export interface UpdateTargets {
  /** The sessions' runners. */
  runners(): Iterable<SessionNames & { sock: net.Socket; owner?: Owner }>;
  /** The pool's spares. */
  spares(): Iterable<{ sock: net.Socket }>;
  /** Credentials as the session's runner gets them. */
  forRunner(s: SessionNames, c: HostCredentials): HostCredentials | undefined;
  /** Spares start once there is a model route to park with. */
  fillPool(): void;
  /** A member the gateway just learned: prepare their workspace (a no-op without workspaces). */
  prepare(p: Person): void;
}

type Welcome = Extract<GatewayToHost, { t: 'welcome' }>;
type Credentials = Extract<GatewayToHost, { t: 'credentials' }>;
type People = Extract<GatewayToHost, { t: 'people' }>;

export function gatewayUpdates(o: UpdateTargets) {
  let creds: HostCredentials | undefined;
  let people: Person[] = [];
  const push = (r: SessionNames & { sock: net.Socket }, c: HostCredentials) =>
    send(r.sock, { t: 'credentials', credentials: o.forRunner(r, c)! } satisfies HostToRunner);

  return {
    get creds() {
      return creds;
    },
    get people() {
      return people;
    },
    welcome(m: Welcome) {
      creds = m.credentials;
      people = m.people;
      for (const r of o.runners()) push(r, creds);
      for (const r of o.spares()) push({ sessionId: '', sock: r.sock }, creds);
      o.fillPool();
    },
    credentials(m: Credentials) {
      creds = m.credentials;
      const spares = [...o.spares()];
      log.info(`credentials refreshed by the gateway; forwarding to ${[...o.runners()].length + spares.length} runner(s)`);
      for (const r of o.runners()) push(r, creds);
      for (const r of spares) push({ sessionId: '', sock: r.sock }, creds);
      o.fillPool();
    },
    peopleChanged(m: People) {
      const known = new Set(people.map((p) => p.dir));
      const added = m.people.filter((p) => !known.has(p.dir));
      people = m.people;
      for (const r of o.runners()) {
        const { owner } = r;
        if (!owner) continue;
        const p = m.people.find((p) => p.dir === owner.dir); // the folder and its commits only: never who owns the session
        if (!p || (p.gitName === owner.gitName && p.gitEmail === owner.gitEmail)) continue;
        r.owner = { ...owner, name: p.name ?? owner.name, email: p.email ?? owner.email, gitName: p.gitName, gitEmail: p.gitEmail };
        send(r.sock, { t: 'owner', owner: r.owner } satisfies HostToRunner);
      }
      for (const p of added) o.prepare(p);
    },
  };
}
