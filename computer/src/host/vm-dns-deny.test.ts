// The sessions' DNS deny-list lives in a shell script (deploy/vm/dns-deny.sh,
// run at provision time); this checks the resolver config it writes.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/dns-deny.sh');
const conf = () => execFileSync('bash', [SCRIPT, '--print-conf'], { encoding: 'utf8' });

describe('deploy/vm/dns-deny.sh', () => {
  it('answers NXDOMAIN for file-drop and paste hosts and their subdomains', () => {
    const denied = [...conf().matchAll(/^address=\/([^/]+)\/$/gm)].map((m) => m[1]);
    expect(denied).toEqual(expect.arrayContaining(['tmpfiles.org', 'transfer.sh', '0x0.st', 'file.io', 'pastebin.com']));
  });

  it('leaves storage people use on purpose alone', () => {
    expect(conf()).not.toMatch(/github|amazonaws|google|dropbox|npmjs/);
  });

  it('listens on loopback only, on the port the redirect points at, and forwards everything else', () => {
    const c = conf();
    expect(readFileSync(SCRIPT, 'utf8')).toMatch(/^PORT=5399$/m);
    expect(c).toMatch(/^port=5399$/m);
    expect(c).toMatch(/^listen-address=127\.0\.0\.1$/m);
    expect(c).toMatch(/^bind-interfaces$/m);
    expect(c).toMatch(/^resolv-file=\/etc\/resolv\.conf$/m);
    expect(c).not.toMatch(/^no-resolv$/m);
  });
});
