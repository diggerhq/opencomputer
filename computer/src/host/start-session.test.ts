import net from 'node:net';
import { describe, expect, it } from 'vitest';
import type { HostCredentials, SessionSpec } from '../protocol.js';
import type { Runner } from './start-runner.js';
import { type StartSessionDeps, sessionStart } from './start-session.js';

const BOT = 'bot-cs_abcdefgh12345678';
const bot = { id: 'cs_abcdefgh12345678', revision: 1, repos: [] };
const creds = { slack: { botToken: 'xoxb-1', botUserId: 'U' }, model: {} } as unknown as HostCredentials;
const spec = (dir: string) => ({ sessionId: 'cs_1', owner: { dir } }) as SessionSpec;

/** `person`: whose folder the runner found is in; none: it has no container. `cold`: it was started for this call. */
function rig(o: { person?: string; cold?: boolean; container?: boolean; follow?: () => Promise<void> }) {
  const did: string[] = [];
  const sock = Object.assign(new net.Socket(), { writable: true, write: (d: string) => {
    const m = JSON.parse(d);
    return did.push(`sent ${m.t}${m.ports || m.secrets ? ` ${JSON.stringify(m.ports ?? m.secrets)}` : ''}`) > 0;
  } });
  const r = { id: 'r1', sessionId: 'cs_1', sock, calls: new Map(), cold: o.cold, report: { forkPath: '/fork' }, sandbox: o.person && { record: { person: o.person } } } as unknown as Runner;
  const d: StartSessionDeps = {
    sandbox: o.container === false ? undefined : { bots: { follow: async (dir, b) => (did.push(`follow ${dir} ${b.revision}`), o.follow?.()) }, touch: (id) => void did.push(`touch ${id}`),
      previews: { ports: { all: () => [{ id: 'r1', port: 80, name: 'mine' }, { id: 'r1', port: 81 }, { id: 'r2', port: 82, name: 'other' }] } } },
    credentials: async () => creds, runner: async () => (did.push('runner'), r), leave: () => {}, closed: async () => {},
    ready: async () => {}, touchFork: (p) => void did.push(`touch ${p}`), status: () => 'idle',
  };
  return { start: sessionStart(d), did };
}

describe("a session's start", () => {
  it("has a published bot's folder follow its list before any runner is looked for", async () => {
    const t = rig({ person: BOT });
    expect(await t.start(spec(BOT), { bot })).toBe('idle');
    expect(t.did).toEqual([`follow ${BOT} 1`, 'runner', 'sent credentials', 'touch r1']);
  });

  it('tells the runner the secrets as they are when it is up, not when the start began', async () => {
    let token = ['old'];
    const t = rig({ person: BOT, follow: async () => void (token = []) });
    await t.start(spec(BOT), { bot, secrets: () => token.map((value) => ({ name: 'TOKEN', value, scope: 'bot' })) });
    expect(t.did).toContain('sent secrets []');
  });

  it('starts nothing when the folder could not follow, or outside a container', async () => {
    const t = rig({ person: BOT, follow: () => Promise.reject(new Error('rm: failed')) });
    await expect(t.start(spec(BOT), { bot })).rejects.toThrow('rm: failed');
    expect(t.did).toEqual([`follow ${BOT} 1`]);
    const bare = rig({ person: BOT, container: false });
    await expect(bare.start(spec(BOT), { bot })).rejects.toThrow('only in a container');
    expect(bare.did).toEqual([]);
  });

  it("sends nothing to a runner in another's folder, where either is a published bot's", async () => {
    for (const [its, asked] of [['slack-U1', BOT], [BOT, 'slack-U1'], ['bot-cs_other', BOT]] as const) {
      const t = rig({ person: its });
      await expect(t.start(spec(asked), asked === BOT ? { bot } : {})).rejects.toThrow('a runner in another folder');
      expect(t.did.filter((x) => x.startsWith('sent'))).toEqual([]);
    }
  });

  it("tells a container started for this call its own thread's preview ports, and no other", async () => {
    const t = rig({ person: 'slack-U1', cold: true });
    await t.start(spec('slack-U1'), {});
    expect(t.did).toEqual(['runner', 'sent credentials', 'sent preview-ports [{"port":80,"name":"mine"}]', 'touch r1']);
  });

  it("serves a person's thread on a runner outside a container, and no published bot's", async () => {
    const t = rig({ container: false, cold: true });
    await t.start(spec('slack-U1'), {});
    expect(t.did).toEqual(['runner', 'sent credentials', 'touch /fork']);
    await expect(rig({}).start(spec(BOT), { bot })).rejects.toThrow('a runner outside a container');
  });
});
