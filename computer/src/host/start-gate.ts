// What a session's start waits for before it makes a runner (work 211, W2):
// whoever still serves the session's files is gone first.
//
// - A runner of another release, fenced when it was found (start-runner.ts):
//   the start waits until it has gone, at most the 10 s after which it is
//   killed, and its journal is settled.
// - A runner that serves the same files under another id: the session's row
//   got a new one while the host was down, and the runner found running still
//   says the old. An idle one is closed; a busy one is told to exit when its
//   turn ends, and until then the start fails as `RunnerLeaving`: the call is
//   answered `computer_unavailable`, for which the gateway keeps the message
//   and asks again, so the person has nothing to send twice.
//   Nothing on the wire says a session had another id: its files say it.
//
// Invariant: with neither, a start waits for nothing here.

import type { SessionSpec } from '../protocol.js';
import { forkDir, storageNames } from '../workspaces/clones.js';
import { closed } from './runner-sockets.js';
import type { SandboxRecord } from './sandbox/records.js';
import type { Runner } from './start-runner.js';

/** Whether the files of a sandbox are the session's. */
const holds = (record: SandboxRecord, s: SessionSpec) => record.person === s.owner.dir && storageNames(record).dir === s.storage.dir;

/** The session cannot start yet, and will once a runner that is told to exit has ended its turn. */
export class RunnerLeaving extends Error {}

export function startGate(d: { runners(): Iterable<Runner>; exit(r: Runner): void }) {
  const leaving = new Set<{ sessionId?: string; record?: SandboxRecord; gone: Promise<void> }>();
  return {
    /** The runner is on its way out; `gone` settles, never rejects, once its session may start again. */
    fence(r: { sessionId?: string; record?: SandboxRecord }, gone: Promise<void>) {
      const x = { sessionId: r.sessionId, record: r.record, gone };
      leaving.add(x);
      void gone.then(() => leaving.delete(x));
    },
    async clear(s: SessionSpec): Promise<void> {
      const old = [...leaving].filter((x) => x.sessionId === s.sessionId || (x.record && holds(x.record, s)));
      if (old.length) await Promise.all(old.map((x) => x.gone));
      for (const r of d.runners()) {
        if (r.sessionId === s.sessionId) continue;
        if (!(r.sandbox ? holds(r.sandbox.record, s) : r.report?.forkPath && r.report.forkPath === forkDir(s.owner, s.storage.dir))) continue;
        d.exit(r);
        if (r.report?.status === 'busy') throw new RunnerLeaving(`its runner is still on its previous id, ${r.sessionId}, until its turn ends`);
        await closed(r.sock); // at most 5 s
      }
    },
  };
}
