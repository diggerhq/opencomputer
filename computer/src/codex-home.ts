// Where a session's Codex keeps its state (work 082): one CODEX_HOME per
// session under the runner user's ~/.calvin/codex, by the name its spec has for
// it (`storage.codexName`): a hash of the key the session was created with. Shared by the runner, which makes it (harness/codex), and the
// host, which removes it with the session's fork (workspaces/codex-homes.ts).
//
// Invariants: both sides take the name from the session's record or spec, so
// they find the same directory; the key is hashed, never a path component itself.

import { createHash } from 'node:crypto';
import path from 'node:path';

/** The directory of every session's CODEX_HOME, under the runner user's `home`. */
export const codexRoot = (home: string) => path.join(home, '.calvin', 'codex');

/** The name of the CODEX_HOME of a session created with `key`. */
export const codexNameOf = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 24);

/** The session's CODEX_HOME under `root`. */
export const codexHome = (root: string, codexName: string) => path.join(root, codexName);
