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
writeFileSync(path.join(bin, 'ws-history.sh'), readFileSync(path.resolve('bin/ws-history.sh'), 'utf8').replaceAll('case $url in https://*)', 'case $url in http://* | https://*)').replace('case $turn_url in https://*)', 'case $turn_url in http://* | https://*)'));
copyFileSync(path.resolve('bin/ws-lib.sh'), path.join(bin, 'ws-lib.sh'));
let object: Buffer | undefined;
const turns = new Map<string, Buffer>();
let url = '';
let base = '';
const server: Server = createServer((req, res) => {
  if (req.url?.includes('/fail/')) return void res.writeHead(500).end();
  const turn = req.url?.includes('/turn-');
  if (req.method === 'PUT') {
    const parts: Buffer[] = [];
    req.on('data', (c) => parts.push(c)).on('end', () => {
      if (turn) turns.set(req.url!, Buffer.concat(parts));
      else object = Buffer.concat(parts);
      res.end();
    });
  } else if (!object) res.writeHead(404).end();
  else res.end(object);
});

function history(op: 'push' | 'pull', home: string, u = url, more = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = execFile('sh', [path.join(bin, 'ws-history.sh'), op, home], { env: { PATH: process.env.PATH } }, (e, out) => (e ? reject(e) : resolve(out)));
    p.stdin!.end(`${u}\n${more}`);
  });
}

/** A push with this turn's object: its rows, and the turn's archive as name → content. */
async function pushTurn(home: string, n: number, manifest: string, turnUrl = `${base}/acme/p/T9/turn-${String(n).padStart(6, '0')}.tar.gz`) {
  const out = await history('push', home, url, `${turnUrl}\n{"turn":${n}}\n${manifest}`);
  const row = out.split('\n').find((l) => l.startsWith('turn\t'))!.split('\t');
  const files = new Map<string, string>();
  const tgz = turns.get(new URL(turnUrl).pathname);
  if (row[1] === 'ok' && tgz) {
    const x = mkdtempSync(path.join(tmp, 'x-'));
    execFileSync('tar', ['-xzf', '-', '-C', x], { input: tgz });
    for (const f of execFileSync('find', ['.', '-type', 'f'], { cwd: x }).toString().trim().split('\n')) files.set(f.slice(2), readFileSync(path.join(x, f), 'utf8'));
  }
  return { out, row, files, manifest: row[1] === 'ok' ? Buffer.from(row[3] ?? '', 'base64').toString() : '' };
}

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  url = `${base}/acme/p/T1/claude.tar.gz`;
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

  it('runs nothing a directory is named after, and saves the rest', async () => {
    const home = path.join(tmp, 'n1');
    const ran = path.join(home, 'ran');
    const names = ['a --checkpoint=1 --checkpoint-action=exec=sh${IFS}evil b', '--checkpoint=1 --checkpoint-action=exec=sh${IFS}evil', '*', '-delete'];
    for (const name of [...names, 'b'.repeat(24)]) {
      mkdirSync(path.join(home, '.calvin', 'codex', name, 'sessions'), { recursive: true });
      writeFileSync(path.join(home, '.calvin', 'codex', name, 'sessions', 'r.jsonl'), 'r\n');
    }
    // A name with a line break reads as two paths: the second is outside the transcripts.
    mkdirSync(path.join(home, '.claude', 'projects', 'x\n..', 'n1'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'projects', 'x\n..', 'n1', 'evil'), '');
    writeFileSync(path.join(home, 'evil'), `touch ${ran}\n`);
    const { out, files, manifest } = await pushTurn(home, 9, '');
    expect(existsSync(ran)).toBe(false);
    expect(out).toMatch(/^history\tok\t/);
    expect([...files.keys()].sort()).toEqual([`.calvin/codex/${'b'.repeat(24)}/sessions/r.jsonl`, 'turn.json']);
    expect(manifest).not.toContain('..');
    expect(execFileSync('tar', ['-tzf', '-'], { input: object }).toString().split('\n').filter((l) => l.startsWith('.calvin') && !l.includes('b'.repeat(24)))).toEqual([]);
  });

  it('takes no file from outside the home by a name with a line break', async () => {
    const home = path.join(tmp, 'n2');
    const outside = path.join(tmp, 'outside');
    const projects = path.join(home, '.claude', 'projects');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret'), 'secret\n');
    mkdirSync(projects, { recursive: true });
    symlinkSync(outside, path.join(projects, 'out'));
    // Its path is two lines, the second one `.claude/projects/out/secret`, through the link; also with a byte that is no character.
    for (const first of [Buffer.from('x\n'), Buffer.from([0xff, 0x0a])]) {
      const dir = Buffer.concat([Buffer.from(`${projects}/`), first, Buffer.from('.claude/projects/out')]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(Buffer.concat([dir, Buffer.from('/secret')]), 'bait\n');
    }
    writeFileSync(path.join(projects, 's.jsonl'), 's\n');
    const { files } = await pushTurn(home, 10, '');
    expect([...files.keys()].sort()).toEqual(['.claude/projects/s.jsonl', 'turn.json']);
  });

  it('neither saves nor writes through a link on the way to the transcripts', async () => {
    const other = path.join(tmp, 'other');
    const hash = 'c'.repeat(24);
    for (const d of ['projects', 'sessions', `${hash}/sessions`, `codex/${hash}/sessions`]) {
      mkdirSync(path.join(other, d), { recursive: true });
      writeFileSync(path.join(other, d, 'r.jsonl'), 'theirs\n');
    }
    const links: [string, string][] = [['.claude', '.'], ['.claude/projects', 'projects'], ['.calvin', '.'], ['.calvin/codex', '.'], [`.calvin/codex/${hash}`, '.'], [`.calvin/codex/${hash}/sessions`, 'sessions']];
    for (const [i, [link, to]] of links.entries()) {
      const home = path.join(tmp, `l${i}`);
      mkdirSync(path.dirname(path.join(home, link)), { recursive: true });
      symlinkSync(path.join(other, to), path.join(home, link));
      for (const op of ['push', 'pull'] as const) expect(await history(op, home), `${op} ${link}`).toBe(`history\tfailed\t${link} is a link; left as it is\n`);
    }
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

  it('saves each turn as what it added: whole at first, appended bytes after, whole again when rewritten', async () => {
    const home = path.join(tmp, 't1');
    const dir = path.join(home, '.claude', 'projects', '-workspace');
    mkdirSync(dir, { recursive: true });
    const s = path.join(dir, 's1.jsonl');
    writeFileSync(s, '{"turn":1}\n');
    const t1 = await pushTurn(home, 1, '');
    expect(t1.out).toMatch(/^history\tok\t\d+\n/);
    expect(t1.row[1]).toBe('ok');
    expect(t1.files.get('turn.json')).toBe('{"turn":1}\n');
    expect(t1.files.get('.claude/projects/-workspace/s1.jsonl')).toBe('{"turn":1}\n');
    expect(t1.manifest).toMatch(/^11 [0-9a-f]{64} \.claude\/projects\/-workspace\/s1\.jsonl\n$/);

    writeFileSync(s, '{"turn":1}\n{"turn":2}\n');
    const t2 = await pushTurn(home, 2, t1.manifest);
    expect(t2.files.get('.claude/projects/-workspace/s1.jsonl.append')).toBe('{"turn":2}\n');
    expect(t2.files.has('.claude/projects/-workspace/s1.jsonl')).toBe(false);

    const t3 = await pushTurn(home, 3, t2.manifest); // nothing new: the index alone
    expect([...t3.files.keys()]).toEqual(['turn.json']);

    writeFileSync(s, '{"rewritten":true}\n{"turn":2}\n{"turn":4}\n');
    const t4 = await pushTurn(home, 4, t3.manifest);
    expect(t4.files.get('.claude/projects/-workspace/s1.jsonl')).toBe('{"rewritten":true}\n{"turn":2}\n{"turn":4}\n');
    expect(t4.files.has('.claude/projects/-workspace/s1.jsonl.append')).toBe(false);
  });
});
