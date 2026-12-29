import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionSecrets } from './session-secrets.js';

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
    const f = s.stream();
    const out = f.push('key ghp_abc') + f.push('defghij done') + f.flush();
    expect(out).toBe('key [secret:TOKEN] done');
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

  // Claude Code starts with the secrets of then in its environment, so a line that unsets one is needed for as long as it runs.
  it('keeps a removed secret unset through later changes, in a process that started with it', () => {
    const s = secrets();
    const seen = () => execFileSync('bash', ['-c', `. "${s.envFile}"; echo "\${TOKEN-none} \${OTHER-none}"`], { env: { ...process.env, TOKEN: 'old' }, encoding: 'utf8' }).trim();
    s.apply([{ name: 'TOKEN', value: 'one', scope: 'bot' }]);
    expect(seen()).toBe('one none');
    s.apply([]);
    s.apply([]);
    expect(seen()).toBe('none none');
    s.layer('tool', { OTHER: 'x' });
    expect(seen()).toBe('none x');
    s.apply([{ name: 'TOKEN', value: 'two', scope: 'bot' }]);
    expect(seen()).toBe('two x');
  });

  // A person's or a bot's secret may have a name the image has too.
  it('puts back what the image had set once the secret that covered it is gone, here and in a process that started with it', () => {
    process.env.TOKEN = "the image's";
    const s = secrets();
    const seen = () => execFileSync('bash', ['-c', `. "${s.envFile}"; echo "$TOKEN"`], { env: { ...process.env, TOKEN: 'old' }, encoding: 'utf8' }).trim();
    s.apply([{ name: 'TOKEN', value: 'one', scope: 'bot' }]);
    s.apply([{ name: 'TOKEN', value: 'two', scope: 'bot' }]);
    expect([seen(), process.env.TOKEN]).toEqual(['two', 'two']);
    s.layer('tool', { TOKEN: 'layered' });
    s.apply([]);
    expect([seen(), process.env.TOKEN]).toEqual(['layered', 'layered']);
    s.layer('tool', {});
    expect([seen(), process.env.TOKEN]).toEqual(["the image's", "the image's"]);
  });

  it('finds a value inside a file about to be sent', () => {
    const s = secrets();
    s.apply([{ name: 'TOKEN', value: 'ghp_abcdefghij', scope: 'user' }]);
    expect(s.foundIn(Buffer.from('x\nghp_abcdefghij\n'))).toBe('TOKEN');
    expect(s.foundIn(Buffer.from('nothing here'))).toBeUndefined();
  });
});
