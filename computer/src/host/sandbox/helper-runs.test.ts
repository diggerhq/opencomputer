// The one place where a helper's command line meets the token socket it names: that a published bot's helper reaches a
// socket of its own is only visible with both together.
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HostToGateway } from '../../gateway-protocol.js';
import { createTelemetry } from '../../telemetry/emitter.js';
import { tokenRelay } from '../tokens.js';
import { helperRuns } from './helper-runs.js';
import type { AsRunner } from './podman.js';
import { sandboxScripts } from './scripts.js';
import type { Use } from './use.js';

const BOT = 'bot-b1';
const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });

function setup(o: { session?: string } = { session: 'cs_bot' }) {
  const run = mkdtempSync(path.join(tmpdir(), 'hr-'));
  mkdirSync(path.join(run, 'helper'));
  const asked: Extract<HostToGateway, { t: 'token' }>[] = [];
  const relay = tokenRelay((m) => {
    asked.push(m);
    queueMicrotask(() => relay.answer({ id: m.id, result: { token: `t_${m.sessionId ?? 'nobody'}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() } }));
    return true;
  }, tm);
  const lists: Record<string, string[]> = { [BOT]: ['acme/site'], 'bot-b2': ['acme/other'] };
  let broken = false;
  const opened: string[] = [];
  const runs = helperRuns({
    run,
    serve: (socket) => relay.serveHelper(socket, () => ['acme/site', 'acme/secret'], () => true),
    serveBot: (socket, dir) => (opened.push(dir), relay.serveBotHelper(broken ? path.join(run, 'none', 's') : socket, () => lists[dir]!, () => o.session)),
  });
  const serving = runs.serve();
  const argvs: string[][] = [];
  /** What a command says when it starts: its token socket listens by then. */
  const started = (argv: string[]) => (argvs.push(argv), expect(existsSync(socketOf(argv))).toBe(true));
  const scripts = sandboxScripts({
    as: { settled: async () => {}, run: async (argv: string[]) => (started(argv), '') } as unknown as AsRunner,
    sudo: ['sudo'], spawn: (_cmd, args) => (started(args), Object.assign(new EventEmitter(), { kill: () => true }) as never),
    tm, root: '/r', dataDir: '/data', helperRun: runs.of, image: 'img', running: async () => false, execIn: async () => '',
    enter: async () => ({ place: { id: 'x', person: BOT, workspace: '/w', running: false }, leave() {} }) as unknown as Use,
  });
  return { run, runs, serving, asked, lists, argvs, opened, scripts, breaks: (b: boolean) => (broken = b) };
}
const socketOf = (argv: string[]) => argv.find((a) => a.startsWith('SP_TOKEN_SOCKET='))!.slice('SP_TOKEN_SOCKET='.length);
const ask = (socket: string, req: unknown) =>
  new Promise<{ token?: string; error?: string }>((resolve, reject) => {
    const c = net.connect(socket, () => c.write(JSON.stringify(req) + '\n'));
    let got = '';
    c.on('data', (d) => (got += d)).on('end', () => resolve(JSON.parse(got))).on('error', reject);
  });
const clone = (t: ReturnType<typeof setup>, person: string) => t.scripts.helperScripts(person).run('ws-clone.sh', [], { timeoutMs: 1000 });

describe("the helpers' run directories", () => {
  it("a bot's helper has a socket of its own, for its repositories and in its session's name; a person's is as it was", async () => {
    const t = setup();
    await clone(t, BOT);
    await clone(t, 'pat');
    const [bot, pat] = t.argvs.map(socketOf);
    expect(bot).toBe(path.join(t.run, 'helper-bots', BOT, 'token.sock'));
    expect(pat).toBe(path.join(t.run, 'helper', 'token.sock'));
    // Of the host's run directory it is given its own part and nothing else: no way to the people's socket.
    const mounts = (argv: string[]) => argv.filter((a) => a.startsWith(`${t.run}/`));
    expect(mounts(t.argvs[0]!)).toEqual([`${path.dirname(bot!)}:${path.dirname(bot!)}`]);
    expect(mounts(t.argvs[1]!)).toEqual([`${path.dirname(pat!)}:${path.dirname(pat!)}`]);
    expect(statSync(path.dirname(bot!)).mode & 0o7777).toBe(0o2750);

    // However it is spelled: asked for once, by the one name the platform knows it by.
    for (const repo of ['Acme/Site.git', 'acme/site']) expect(await ask(bot!, { repos: [repo] })).toMatchObject({ token: 't_cs_bot' });
    for (const repos of [['acme/secret'], ['acme/site', 'acme/secret'], [], undefined]) expect(await ask(bot!, { repos })).toEqual({ error: 'not a repository of this workspace' });
    for (const kind of ['memory-repo', 'user-memory-repo', 'thread-mirror', 'thread-history', 'automation-repo', 'opencomputer'])
      expect(await ask(bot!, { kind, repos: ['acme/site'] })).toEqual({ error: "a published bot's helper gets GitHub tokens only" });
    expect(await ask(bot!, { repos: ['acme/site', 'ACME/site.git', 'acme/Site.GIT'] })).toMatchObject({ token: 't_cs_bot' });
    expect(t.asked).toEqual([expect.objectContaining({ sessionId: 'cs_bot', repos: ['acme/site'] })]);

    expect(await ask(pat!, { repos: ['acme/secret'] })).toMatchObject({ token: 't_nobody' });
    expect(await ask(pat!, { kind: 'memory-repo' })).toMatchObject({ token: 't_nobody' });
    t.serving.close();
    await expect(ask(bot!, {})).rejects.toThrow();
  });

  it('follows the list as it is at each ask, and tells two bots apart', async () => {
    const t = setup();
    await Promise.all([clone(t, BOT), clone(t, 'bot-b2'), clone(t, BOT)]); // at once: one socket for each bot
    const [one, two] = [...new Set(t.argvs.map(socketOf))].sort();
    expect(await ask(one!, { repos: ['acme/site'] })).toMatchObject({ token: 't_cs_bot' });
    expect(await ask(two!, { repos: ['acme/site'] })).toEqual({ error: 'not a repository of this workspace' });
    t.lists[BOT] = [];
    expect(await ask(one!, { repos: ['acme/site'] })).toEqual({ error: 'not a repository of this workspace' });
    t.serving.close();
  });

  it('a bot with no session gets no token: nobody is asked in nobody\'s name', async () => {
    const t = setup({});
    await clone(t, BOT);
    expect(await ask(socketOf(t.argvs[0]!), { repos: ['acme/site'] })).toEqual({ error: 'this published bot has no session to ask a token for' });
    expect(t.asked).toEqual([]);
    t.serving.close();
  });

  it("the helper of a bot's `/files` script has the bot's socket too", async () => {
    const t = setup();
    await t.scripts.filesPlace({ id: 'x', person: BOT, workspace: '/w', running: false }).spawn(['/bin/sh', '-c', 'true'], { write: false } as never);
    expect(socketOf(t.argvs[0]!)).toBe(path.join(t.run, 'helper-bots', BOT, 'token.sock'));
    t.serving.close();
  });

  it("a bot's socket is closed when its folder is empty, and its next helper opens it again; no other's is touched", async () => {
    const t = setup();
    await Promise.all([clone(t, BOT), clone(t, 'bot-b2'), clone(t, 'pat')]);
    const [one, two, pat] = [BOT, 'bot-b2', 'pat'].map((p) => socketOf(t.argvs.find((a) => socketOf(a).includes(p === 'pat' ? '/helper/' : `/${p}/`))!));
    t.runs.forget(BOT);
    t.runs.forget('pat');
    await vi.waitFor(() => expect(existsSync(one!)).toBe(false));
    await expect(ask(one!, { repos: ['acme/site'] })).rejects.toThrow();
    expect(await ask(two!, { repos: ['acme/other'] })).toMatchObject({ token: 't_cs_bot' });
    expect(await ask(pat!, { repos: ['acme/secret'] })).toMatchObject({ token: 't_nobody' });
    await clone(t, BOT);
    t.runs.forget(BOT);
    await clone(t, BOT); // at once: the one closing does not take the new one's file with it
    expect(await ask(one!, { repos: ['acme/site'] })).toMatchObject({ token: 't_cs_bot' });
    t.serving.close();
  });

  it('a socket that does not open fails the helper, never the shared one instead, and the next tries again', async () => {
    const t = setup();
    t.breaks(true);
    await expect(clone(t, BOT)).rejects.toThrow();
    await expect(t.runs.of('bot-../../x')).rejects.toThrow('not a published bot');
    expect(t.argvs).toEqual([]);
    t.breaks(false);
    await clone(t, BOT);
    expect(t.argvs.length).toBe(1);
    t.serving.close();
  });

  it('one that fails to open after its folder was emptied does not take the next one with it', async () => {
    const t = setup();
    t.breaks(true);
    const first = expect(t.runs.of(BOT)).rejects.toThrow();
    while (!t.opened.length) await null; // tried, and its failure not said yet: that comes only after what follows
    t.runs.forget(BOT);
    t.breaks(false);
    const next = t.runs.of(BOT);
    await first;
    await next;
    await t.runs.of(BOT); // known still: not opened over the one that serves
    expect(t.opened.length).toBe(2);
    t.serving.close();
  });
});
