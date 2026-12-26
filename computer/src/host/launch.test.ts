import { describe, expect, it } from 'vitest';
import { launchCommand } from './launch.js';
import { RUNNER_ENV } from '../runner-env.js';

describe('launchCommand', () => {
  const rs = { id: 'r1', session: { key: 'k', forkPath: '/w' } } as never;
  /** The --setenv variables of a systemd launch. */
  const setenv = (env: NodeJS.ProcessEnv) => {
    const vars = new Map<string, string>();
    for (const a of launchCommand(rs, 'systemd', env, '/r', 'systemd-run --user').args) {
      const m = /^--setenv=([^=]+)=(.*)$/s.exec(a);
      if (m) vars.set(m[1], m[2]);
    }
    return vars;
  };

  it('pins every runner variable, empty when the host has none', () => {
    const vars = setenv({ PATH: '/bin', SP_COMPACT_AT: '0.8' });
    for (const k of RUNNER_ENV) expect(vars.has(k), k).toBe(true);
    expect(vars.get('PATH')).toBe('/bin');
    expect(vars.get('SP_COMPACT_AT')).toBe('0.8');
    // Empty, not absent: absent would let the user manager's environment (set by any session) through.
    expect(vars.get('SP_CODEX_BIN')).toBe('');
  });
});
