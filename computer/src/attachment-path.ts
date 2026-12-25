// The path of a session's attachments, for the runner that writes them
// (runner/attachment-dir.ts) and the host that copies them for a fork
// (host/sandbox/fork-thread.ts). A path only: nothing here touches a file.

import os from 'node:os';
import path from 'node:path';

/** Every session's attachments on this machine. */
export const attachmentsRoot = (home = os.homedir()) => path.join(home, 'attachments');

/** One session's attachments. */
export const attachmentsDir = (sessionKey: string, home?: string) => path.join(attachmentsRoot(home), sessionKey.replace(/[^a-zA-Z0-9]+/g, '-'));
