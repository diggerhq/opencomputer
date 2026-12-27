// The names a session's files have on disk, spelled out: a change to one loses the workspace, the snapshots or the
// Codex rollouts of every session of its shape. The gateway stores the same two (its session-drain.ts).
import { describe, expect, it } from 'vitest';
import { storageNames } from './clones.js';

describe('storageNames', () => {
  it.each([
    ['a Slack thread', 'T0EXAMPLE1:C0EXAMPLE2:1790000000.123456', 'T0EXAMPLE1-C0EXAMPLE2-1790000000-123456', '30ec40e595afc805feb9a07d'],
    ['a direct message', 'T0EXAMPLE1:D0EXAMPLE3:1790000000.000100', 'T0EXAMPLE1-D0EXAMPLE3-1790000000-000100', '10afcbc48e0717e3b46312d2'],
    ['a session of the API', 'cs_0123456789abcdef', 'cs-0123456789abcdef', '5431b1fe44e232003c730633'],
    ['a child session', 'cs_zyxwvtsrqpnmkjhg', 'cs-zyxwvtsrqpnmkjhg', '40c29cd0d7bbc439ed8a7228'],
  ])('%s: %s', (_shape, key, dir, codexName) => {
    expect(storageNames({ key })).toEqual({ dir, codexName });
  });
});
