import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELPER_SECONDS, WS_SCRIPT } from './scripts.js';

describe('workspace script names', () => {
  it('accepts every helper script, which is in bin/ (ws-restore-fetch.sh was refused: work 183)', () => {
    for (const script of Object.keys(HELPER_SECONDS)) {
      expect(script).toMatch(WS_SCRIPT);
      expect(existsSync(path.join(import.meta.dirname, '../../../bin', script))).toBe(true);
    }
  });

  it('refuses what is not a script name', () => {
    for (const bad of ['ws-.sh', 'ws--x.sh', 'ws-x-.sh', 'ws-../x.sh', 'ws-x.sh/..', 'x.sh', 'ws-X.sh', '../bin/ws-x.sh']) expect(bad).not.toMatch(WS_SCRIPT);
  });
});
