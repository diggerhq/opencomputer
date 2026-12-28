import { describe, expect, it } from 'vitest';
import { mintId } from '../session-ids.js';
import { checkCliFrame } from './cli-telemetry.js';

const NOW = Date.UTC(2026, 9, 26);
const mine = mintId('cs');
const theirs = mintId('cs');
const ctx = { member: 'usr_me', maySee: (s: string) => s === mine, now: () => NOW };
const client = { name: 'opc', version: '0.1.0-rc.4', os: 'darwin', arch: 'arm64' };
const frame = (...events: unknown[]) => ({ v: 1, client, events });
const turn = { name: 'cli.turn', at: NOW - 1000, sessionId: mine, turnId: 'tn_1', data: { first_event_ms: 640, first_output_ms: 812.6 } };

describe('checkCliFrame', () => {

  it('drops events with content, paths, unknown keys or sessions the connection may not see (forbidden shapes)', () => {
    const bad = [
      { ...turn, sessionId: theirs },
      { ...turn, sessionId: 'not-a-session' },
      { ...turn, turnId: 'a b' },
      { ...turn, data: { first_event_ms: 1, prompt: 'what is in /etc/passwd' } },
      { ...turn, data: { first_event_ms: '1' } },
      { ...turn, data: { first_event_ms: -5 } },
      { name: 'cli.control', data: { kind: 'rm -rf' } },
      { name: 'cli.error', data: { class: 'TypeError: x is undefined at /Users/me/app.js' } },
      { name: 'cli.secret', data: {} },
      { name: 'cli.turn', data: null },
      null,
    ];
    const r = checkCliFrame(frame(turn, ...bad), 2000, ctx);
    expect(r.events).toHaveLength(1);
    expect(r.rejected).toBe(bad.length);
    expect(JSON.stringify(r.events)).not.toMatch(/passwd|rm -rf|Users/);
  });
});
