import type { HostToGateway } from '../gateway-protocol.js';
import { log } from '../log.js';
import type { CheckoutResult } from '../protocol.js';
import { definitionOf } from '../workspaces/bot-definition.js';
import { checkedOutFromGitHub, loadDefinition } from '../workspaces/definition.js';

/**
 * Tells the gateway what a session checked out, for what a bot is seen to use (design 031 3.4). Said once: with
 * the gateway away, it is not known. The checkout is never held up or failed by it: what is
 * returned is `checkout` itself. `dir`: the folder it was made in, whose definition says what each name stands for; none
 * outside a container, where only the organization's is used.
 */
export function sayCheckedOut(link: { ask(m: HostToGateway): boolean }, sessionId: string | undefined, dir: string | undefined, checkout: Promise<CheckoutResult[]>): Promise<CheckoutResult[]> {
  if (!sessionId) return checkout;
  checkout
    .then((result) => {
      const repos = checkedOutFromGitHub(result, () => (dir === undefined ? loadDefinition() : definitionOf({ dir })));
      if (repos.length) link.ask({ t: 'checked-out', sessionId, repos });
    }, () => {}) // the session is told of a failed checkout where it asked
    .catch((e) => log.warn(`checkout not reported: ${String(e?.message ?? e)}`));
  return checkout;
}
