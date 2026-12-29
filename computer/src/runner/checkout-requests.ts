// checkout_repo: the runner asks, the host clones if needed and adds the
// worktree (workspaces). A first clone of a large repository takes a while.

import type { CheckoutResult, HostToRunner, RunnerToHost } from '../protocol.js';
import { Waiters } from './waiters.js';

/** The runner's side of `checkout`. */
export function checkoutRequests(send: (m: RunnerToHost) => boolean) {
  const w = new Waiters<RunnerToHost, { result?: CheckoutResult[]; error?: string }>({
    send,
    ms: 10 * 60_000,
    late: 'no answer from the host within 10 minutes; the clone may still finish, try again shortly',
  });
  return {
    ask: (repos: string[]) =>
      w.ask((id) => ({ t: 'checkout', id, repos }), (m) => {
        if (!m.result) throw new Error(m.error ?? 'checkout failed');
        return m.result;
      }),
    answer: (m: Extract<HostToRunner, { t: 'checked-out' }>) => w.answer(m.id, m),
    /** The host restarted: its answer never comes (the clone may still finish; checking out again joins it). */
    hostGone: () => w.answerAll({ error: 'the host restarted during the checkout; check out again' }),
  };
}
