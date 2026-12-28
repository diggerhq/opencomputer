// deploy/vm/sp-host.sh runs as root on a computer whose host is running; this runs the one part of it that
// goes through the running host's files, with a chown that only prints what it is given.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/sp-host.sh');
const OWN_STATE = /^own_state\(\) \{\n[\s\S]*?^\}$/m.exec(readFileSync(SCRIPT, 'utf8'))![0];

let root: string;
let state: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'sp-host-'));
  state = path.join(root, 'state');
  mkdirSync(state);
  mkdirSync(path.join(root, 'bin'));
  writeFileSync(path.join(root, 'bin', 'chown'), '#!/bin/sh\nshift 2\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  writeFileSync(path.join(state, 'open.ndjson'), '{}\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function chowned(hostUser: string): string[] {
  const out = execFileSync('bash', ['-euo', 'pipefail', '-c', `${OWN_STATE}\nown_state "$1"`, 'bash', state], {
    env: { ...process.env, HOST_USER: hostUser, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  return out.split('\n').filter(Boolean).sort();
}

it("sp-host.sh apply leaves the running host's own files alone: one it renames meanwhile fails no update", () => {
  expect(chowned(os.userInfo().username)).toEqual([]);
});

it('sp-host.sh apply gives the host the files that are not its own', () => {
  expect(chowned('root')).toEqual([state, path.join(state, 'open.ndjson')]);
});
