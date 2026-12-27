import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionSecrets } from './session-secrets.js';
import { ReminderFilter } from './stream.js';

const dirs: string[] = [];
function secrets() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss-'));
  dirs.push(dir);
  return new SessionSecrets(path.join(dir, 's'));
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.TOKEN;
});

describe('SessionSecrets', () => {
  it('redacts known values, and leaves short ones alone', () => {
    const s = secrets();
    s.apply([
      { name: 'TOKEN', value: 'ghp_abcdefghij', scope: 'user' },
      { name: 'PIN', value: '1234', scope: 'session' },
    ]);
    expect(s.redact('use ghp_abcdefghij and 1234')).toBe('use [secret:TOKEN] and 1234');
  });

  it('holds back a streamed value split across deltas until it can tell', () => {
    const s = secrets();
    s.apply([{ name: 'TOKEN', value: 'ghp_abcdefghij', scope: 'user' }]);
    const f = new ReminderFilter((t, end) => s.filter(t, end));
    const out = f.push('key ghp_abc') + f.push('defghij done') + f.flush();
    expect(out).toBe('key [secret:TOKEN] done');
  });

  it('tells once when one a person was asked for is set', () => {
    const s = secrets();
    const token = { name: 'TOKEN', value: 'ghp_abcdefghij', scope: 'user' as const };
    expect(s.apply([token])).toBe(false);
    s.wanted.add('KEY');
    expect(s.apply([token])).toBe(false);
    const both = [token, { ...token, name: 'KEY' }];
    expect(s.apply(both)).toBe(true);
    expect(s.apply(both)).toBe(false);
  });

  it('writes an env file that drops reserved names and unsets removed ones', () => {
    const s = secrets();
    s.apply([
      { name: 'TOKEN', value: "it's", scope: 'user' },
      { name: 'PATH', value: '/evil', scope: 'user' },
    ]);
    const values = path.join(path.dirname(s.envFile), 'values.sh');
    expect(readFileSync(values, 'utf8')).toContain(`export TOKEN='it'\\''s'`);
    expect(readFileSync(values, 'utf8')).not.toContain('PATH');
    expect(s.names).toEqual(['TOKEN']);
    s.apply([]);
    expect(readFileSync(values, 'utf8')).toContain('unset TOKEN');
    expect(process.env.TOKEN).toBeUndefined();
  });

  it('finds a value inside a file about to be sent', () => {
    const s = secrets();
    s.apply([{ name: 'TOKEN', value: 'ghp_abcdefghij', scope: 'user' }]);
    expect(s.foundIn(Buffer.from('x\nghp_abcdefghij\n'))).toBe('TOKEN');
    expect(s.foundIn(Buffer.from('nothing here'))).toBeUndefined();
  });
});
