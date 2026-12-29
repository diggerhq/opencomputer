// The newest secrets the gateway sent for each session, held while they are wanted (work 218).
//
// A start waits for its workspace, its credentials and its runner before that runner can be told anything, and a secret
// can be taken off meanwhile. So a start does not send the set its frame brought: it asks here, as it sends.
//
// Invariants:
// - A set is never replaced by an older one (`secretsRev`; without numbers, by one that arrived before it).
// - A set is held only while a frame that may start the session's runner is being served, or a runner serves it.

import type { SessionSecret } from '../protocol.js';

interface SecretSet {
  secrets?: SessionSecret[];
  secretsRev?: number;
}

export function secretSets(running: (sessionId: string) => boolean) {
  const kept = new Map<string, SecretSet>();
  const serving = new Map<string, number>();

  function take(sessionId: string, { secrets, secretsRev }: SecretSet) {
    if (!secrets) return;
    const rev = kept.get(sessionId)?.secretsRev;
    if (rev === undefined || secretsRev === undefined || secretsRev >= rev) kept.set(sessionId, { secrets, secretsRev });
  }
  /** Lets go of a set nobody is left to be given. */
  function tidy(sessionId: string) {
    if (!serving.has(sessionId) && !running(sessionId)) kept.delete(sessionId);
  }

  return {
    /** A `secrets` frame. */
    changed(sessionId: string, set: SecretSet) {
      take(sessionId, set);
      tidy(sessionId);
    },
    /** A `start` or `api` frame arrived; the function returned is called once it is served. */
    arrived(sessionId: string, set: SecretSet): () => void {
      serving.set(sessionId, (serving.get(sessionId) ?? 0) + 1);
      take(sessionId, set);
      return () => {
        const left = serving.get(sessionId)! - 1;
        if (left) serving.set(sessionId, left);
        else serving.delete(sessionId);
        tidy(sessionId);
      };
    },
    newest: (sessionId: string): SessionSecret[] | undefined => kept.get(sessionId)?.secrets,
    /** The session's runner went. */
    gone: tidy,
  };
}
