// A session's start on the host: what a `start`, or an `api` call that needs the agent, brings is in place before its
// runner is asked for anything (work 084; split out of host/main.ts for work 218). main.ts finds or launches the runner.
//
// Invariants:
// - A published bot's folder follows the frame's list before any runner of it is looked for; if it cannot, nothing starts.
// - A published bot runs in a container or not at all: elsewhere its runner would share the runners' user, its files and
//   the organization's Slack token with everyone's (design 031, section 3.2).
// - A runner is found by its session's id alone, so its folder is compared here: a bot's session is never served by a
//   runner in another's folder or in no container, nor another's session by one in a bot's.
// - Credentials, then secrets, then ports go ahead of the call on the same socket, so the turn starts with them.

import type net from 'node:net';
import type { ModelRoute } from '../gateway-protocol.js';
import { isBotDir } from '../../contracts/host/subject.js';
import { send } from '../ipc.js';
import type { HostCredentials, HostToRunner, SessionSpec, SessionStatus } from '../protocol.js';
import type { StartOptions } from './api-host-deps.js';
import { sendCredentials } from './runner-credentials.js';
import type { Runner } from './start-runner.js';

export interface StartSessionDeps {
  /** The host's containers (sandbox/host.ts); absent when it launches runners otherwise. */
  sandbox?: {
    bots: { follow(dir: string, bot: NonNullable<StartOptions['bot']>): Promise<void> };
    /** The preview ports of every container; one with no name is published nowhere. */
    previews: { ports: { all(): { id: string; port: number; name?: string }[] } };
    touch(id: string): void;
  };
  credentials(spec: SessionSpec, model: ModelRoute | undefined): Promise<HostCredentials | undefined>;
  /** The session's runner, launched if there is none. */
  runner(spec: SessionSpec, first: HostCredentials | undefined): Promise<Runner>;
  /** Told to go: it is on another harness or route. */
  leave(spec: SessionSpec, r: Runner): void;
  closed(sock: net.Socket): Promise<unknown>;
  /** Its bind at the model proxy answered: its first model request finds it. */
  ready(r: Runner): Promise<unknown>;
  /** A fork outside a container was used now. */
  touchFork(forkPath: string): void;
  status(spec: SessionSpec): SessionStatus | undefined;
}

/** Why `r` may not serve a session of the folder `dir`. */
function otherFolder(r: Runner, dir: string): string | undefined {
  const its = r.sandbox?.record.person;
  if (its === undefined) return isBotDir(dir) ? "a published bot's session, and a runner outside a container" : undefined;
  return its !== dir && (isBotDir(its) || isBotDir(dir)) ? "a published bot's session, and a runner in another folder" : undefined;
}

export function sessionStart(d: StartSessionDeps) {
  async function runnerFor(spec: SessionSpec, credentials: HostCredentials | undefined): Promise<Runner> {
    const r = await d.runner(spec, credentials);
    const refused = otherFolder(r, spec.owner.dir);
    if (refused) throw new Error(refused);
    return r;
  }

  /** Start the session's runner, or find it running; tell it the credentials, secrets and preview ports; its status. */
  return async function startSession(spec: SessionSpec, o: StartOptions): Promise<SessionStatus | undefined> {
    if (o.bot) {
      if (!d.sandbox) throw new Error('a published bot runs only in a container');
      await d.sandbox.bots.follow(spec.owner.dir, o.bot);
    }
    const credentials = await d.credentials(spec, o.model);
    for (let attempt = 0; ; attempt++) {
      let r = await runnerFor(spec, credentials);
      if (r.switching || (r.harness ?? 'claude') !== (spec.harness ?? 'claude')) {
        // On the other harness or route still (busy past the switch's wait, or started before it): not told this start.
        if (attempt) throw new Error(`session ${spec.sessionId}: its runner is still on its previous agent or model; try again when its turn ends`);
        d.leave(spec, r);
        await d.closed(r.sock); // at most 5 s
        continue;
      }
      // Reported `stopped` (idle exit, !restart): let it go, then start a new one from the current release.
      if (r.report?.status === 'stopped') {
        await d.closed(r.sock);
        r = await runnerFor(spec, credentials);
      }
      await d.ready(r);
      const cold = r.cold;
      r.cold = undefined;
      sendCredentials(r, credentials);
      const secrets = o.secrets?.(); // as they are now, not as the frame brought them
      if (secrets) send(r.sock, { t: 'secrets', secrets } satisfies HostToRunner);
      // A container that started for this call serves no preview yet: its runner is told the ports its thread had (work 103, "Previews").
      const ports = cold && r.sandbox ? d.sandbox!.previews.ports.all().flatMap((e) => (e.id === r.id && e.name ? [{ port: e.port, name: e.name }] : [])) : [];
      if (ports.length) send(r.sock, { t: 'preview-ports', ports } satisfies HostToRunner);
      r.lastDelivery = Date.now();
      r.owner = spec.owner;
      // Retention counts from the latest use; never awaited, so the start doesn't wait on the disk.
      if (r.sandbox) d.sandbox!.touch(r.id); // its record is its fork record
      else if (r.report?.forkPath) d.touchFork(r.report.forkPath);
      r.exiting = false;
      return d.status(spec); // its turns come through the session's writer (`api`)
    }
  };
}
