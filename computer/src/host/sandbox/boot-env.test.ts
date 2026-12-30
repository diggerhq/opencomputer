import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMAGE_ENV } from '../../../contracts/host/session-env.js';
import { RUNNER_ENV } from '../../runner-env.js';
import { BOOT_ENV, HOST_ONLY, bootEnv } from './boot-env.js';

const spec = { id: 'abc', socket: '/run/x/runners/abc.sock', version: 'v1', session: { key: "it's", forkPath: '/workspace' } } as never;

describe('boot.env', () => {
  it('every runner variable is in exactly one of the two lists', () => {
    const both = [...BOOT_ENV, ...HOST_ONLY] as string[];
    expect(new Set(both).size).toBe(both.length);
    expect([...both].sort()).toEqual([...RUNNER_ENV].sort());
  });

  it("the image's variables are the list a bot's secrets are refused by", () => {
    const file = readFileSync(new URL('../../../deploy/image/Containerfile', import.meta.url), 'utf8');
    const set = [...file.matchAll(/^ENV ((?:.*\\\n)*.*)$/gm)].flatMap(([, body]) => [...body.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)].map((m) => m[1]));
    expect(set.sort()).toEqual([...IMAGE_ENV].sort());
  });

  it('a shell reads back exactly what was written', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'boot-env-'));
    try {
      const nasty = `a'b"c $(id) \`id\` \\ $HOME; x`;
      const file = path.join(dir, 'boot.env');
      writeFileSync(file, bootEnv({ root: '/r', spec, vars: { MODEL: nasty } }));
      const out = execFileSync('/bin/sh', ['-c', 'set -a; . "$1"; set +a; printf "%s\\n%s" "$MODEL" "$RUNNER_SPEC"', 'sh', file], { encoding: 'utf8', env: {} });
      const [model, ...rest] = out.split('\n');
      expect(model).toBe(nasty);
      expect(JSON.parse(rest.join('\n'))).toEqual(spec);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
