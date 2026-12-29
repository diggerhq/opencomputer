import { describe, expect, it } from 'vitest';
import { checkWireEvent } from './wire-events.js';


describe('checkWireEvent', () => {

  it('drops the whole event on an unknown name, key or value (forbidden shapes)', () => {
    const bad: [string, Record<string, unknown>][] = [
      ['wire.nope', {}],
      ['wire.connect', { connection_id: 'wc_1', path: '/etc/passwd' }],
      ['wire.connect', { connection_id: '../x' }],
      ['wire.error', { method: 'turns.send', code: 'Not A Code' }],
      ['wire.error', { method: 'rm -rf /', code: 'x' }],
      ['wire.files', { op: 'delete' }],
      ['wire.files', { op: 'get', bytes: -1 }],
      ['wire.files', { op: 'get', bytes: Number.NaN }],
      ['wire.flush', { frames: '3' }],
      ['wire.flush', { paused: 'yes' }],
      ['wire.close', { code: 1234 }],
      ['wire.refused', { status: 500 }],
      ['wire.detached', { reason: 'because I said so' }],
      ['wire.attach', { session_key: 'not-a-session' }],
      ['wire.attach', { person_id: 'a person with spaces' }],
      ['wire.attach', { outcome: 'maybe' }],
      ['wire.attach', { error_code: 'ENOENT: /home/x' }],
      ['wire.telemetry', { result: 'ok', text: 'hello world' }],
    ];
    for (const [name, fields] of bad) expect(checkWireEvent(name, fields), `${name} ${JSON.stringify(fields)}`).toBeUndefined();
    expect(checkWireEvent('wire.connect', null)).toBeUndefined();
    expect(checkWireEvent('wire.connect', [])).toBeUndefined();
  });
});
