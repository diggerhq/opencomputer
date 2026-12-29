// The one place that sends a runner its credentials, and so the one that says who gets the organization's Slack token.
//
// Invariants:
// - A runner whose session acts as a published bot is never sent the token: it can post anywhere and read files as the
//   organization's app, which is more than any list of a bot's (design 031, section 3.2).
// - A spare holds none: it is sent the token when a person's thread takes it, before the claim.
// - `slack: null` is what they get. A runner takes it as "nothing to change", never as "forget yours", so who a runner
//   works for must be known before the first send; it is, from its record, also after a restart of the host.
import type net from 'node:net';
import { isBotDir } from '../../contracts/host/subject.js';
import { send } from '../ipc.js';
import type { HostCredentials, HostToRunner } from '../protocol.js';

/** What is asked of a runner here. `sessionId` is '' while it is a spare. */
export interface Receiver {
  sessionId: string;
  sock: net.Socket;
  owner?: { dir: string };
  sandbox?: { record: { person: string } };
}

/** Whether a runner, or the session of a spec, acts as a published bot. */
export const actsAsBot = (r: Partial<Pick<Receiver, 'owner' | 'sandbox'>>) => [r.sandbox?.record.person, r.owner?.dir].some((dir) => dir !== undefined && isBotDir(dir));

const mayHoldSlack = (r: Receiver) => !!r.sessionId && !actsAsBot(r);

export function sendCredentials(r: Receiver, c: HostCredentials | undefined): void {
  if (c) send(r.sock, { t: 'credentials', credentials: mayHoldSlack(r) ? c : { ...c, slack: null } } satisfies HostToRunner);
}
