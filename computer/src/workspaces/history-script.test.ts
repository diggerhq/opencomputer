// bin/ws-history.sh against a local object store (work 183): the transcripts go up as one archive and come back into
// a home that has none (Claude's and Codex's); a home with transcripts is kept, a missing object is `none`, and an archive with anything but
// transcripts is refused. The script takes https URLs only; the copy here also takes the local http one.
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const tmp = mkdtempSync(path.join(tmpdir(), 'ws-history-'));
const bin = path.join(tmp, 'bin');
mkdirSync(bin);
writeFileSync(path.join(bin, 'ws-history.sh'), readFileSync(path.resolve('bin/ws-history.sh'), 'utf8').replace('case $url in https://*)', 'case $url in http://* | https://*)'));
copyFileSync(path.resolve('bin/ws-lib.sh'), path.join(bin, 'ws-lib.sh'));
let object: Buffer | undefined;
let url = '';
const server: Server = createServer((req, res) => {
  if (req.method === 'PUT') {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c)).on('end', () => ((object = Buffer.concat(parts)), res.end()));
  } else if (!object) res.writeHead(404).end();
  else res.end(object);
});

function history(op: 'push' | 'pull', home: string, u = url): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = execFile('sh', [path.join(bin, 'ws-history.sh'), op, home], { env: { PATH: process.env.PATH } }, (e, out) => (e ? reject(e) : resolve(out)));
    p.stdin!.end(`${u}\n`);
  });
}

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/acme/p/T1/claude.tar.gz`;
});
afterAll(() => {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('ws-history.sh (work 183)', () => {
  it('saves the transcripts and brings them back into a new home only', async () => {
    const home = path.join(tmp, 'h1');
    expect(await history('push', home)).toBe('history\tnone\n');
    expect(object).toBeUndefined();
    expect(await history('pull', path.join(tmp, 'h0'))).toBe('history\tnone\n');
    mkdirSync(path.join(home, '.claude', 'projects', '-workspace'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'projects', '-workspace', 's1.jsonl'), '{"turn":1}\n');
    writeFileSync(path.join(home, '.claude', '.credentials.json'), 'secret');
    expect(await history('push', home)).toMatch(/^history\tok\t\d+\n$/);
    expect(execFileSync('tar', ['-tzf', '-'], { input: object }).toString()).not.toMatch(/credentials/);
    const fresh = path.join(tmp, 'h2');
    expect(await history('pull', fresh)).toMatch(/^history\tok\t\d+\n$/);
    expect(readFileSync(path.join(fresh, '.claude', 'projects', '-workspace', 's1.jsonl'), 'utf8')).toBe('{"turn":1}\n');
    expect(existsSync(path.join(fresh, '.claude', '.credentials.json'))).toBe(false); // only the transcripts leave
    writeFileSync(path.join(fresh, '.claude', 'projects', '-workspace', 's1.jsonl'), 'newer');
    expect(await history('pull', fresh)).toBe('history\tkept\n');
    expect(readFileSync(path.join(fresh, '.claude', 'projects', '-workspace', 's1.jsonl'), 'utf8')).toBe('newer');
  });

  it("saves Codex's sessions with Claude's, and nothing else of a Codex home", async () => {
    const home = path.join(tmp, 'c1');
    const codex = path.join(home, '.calvin', 'codex', 'a'.repeat(24));
    mkdirSync(path.join(codex, 'sessions', '2026', '12', '25'), { recursive: true });
    writeFileSync(path.join(codex, 'sessions', '2026', '12', '25', 'rollout-1.jsonl'), '{"codex":1}\n');
    writeFileSync(path.join(codex, 'config.toml'), 'model = "x"\n');
    expect(await history('push', home)).toMatch(/^history\tok\t\d+\n$/);
    const fresh = path.join(tmp, 'c2');
    expect(await history('pull', fresh)).toMatch(/^history\tok\t\d+\n$/);
    const back = path.join(fresh, '.calvin', 'codex', 'a'.repeat(24));
    expect(readFileSync(path.join(back, 'sessions', '2026', '12', '25', 'rollout-1.jsonl'), 'utf8')).toBe('{"codex":1}\n');
    expect(existsSync(path.join(back, 'config.toml'))).toBe(false);
    expect(statSync(back).mode & 0o777).toBe(0o700);
    expect(await history('pull', fresh)).toBe('history\tkept\n');
  });

  it('brings back an archive from before Codex (projects/ alone)', async () => {
    const old = path.join(tmp, 'old');
    mkdirSync(path.join(old, 'projects', '-workspace'), { recursive: true });
    writeFileSync(path.join(old, 'projects', '-workspace', 's0.jsonl'), 'old\n');
    object = execFileSync('tar', ['-czf', '-', 'projects'], { cwd: old });
    const fresh = path.join(tmp, 'o2');
    expect(await history('pull', fresh)).toMatch(/^history\tok\t\d+\n$/);
    expect(readFileSync(path.join(fresh, '.claude', 'projects', '-workspace', 's0.jsonl'), 'utf8')).toBe('old\n');
  });

  it('refuses an archive with more than transcripts, a link, or no URL', async () => {
    const evil = path.join(tmp, 'evil');
    mkdirSync(path.join(evil, '.claude', 'projects'), { recursive: true });
    symlinkSync('/etc', path.join(evil, '.claude', 'projects', 'etc'));
    expect(await history('push', evil)).toMatch(/^history\tok/);
    expect(await history('pull', path.join(tmp, 'h3'))).toBe('history\tfailed\tthe archive holds more than transcripts\n');
    expect(existsSync(path.join(tmp, 'h3', '.claude', 'projects'))).toBe(false);
    expect(await history('pull', path.join(tmp, 'h4'), 'file:///etc/passwd')).toBe('history\tfailed\tno URL\n');
  });
});
