import net from 'node:net';
import { describe, expect, it } from 'vitest';
import type { HostCredentials, SessionSpec } from '../protocol.js';
import type { Runner } from './start-runner.js';
import { type StartSessionDeps, sessionStart } from './start-session.js';

const BOT = 'bot-cs_abcdefgh12345678';
const bot = { id: 'cs_abcdefgh12345678', revision: 1, repos: [] };
const creds = { slack: { botToken: 'xoxb-1', botUserId: 'U' }, model: {} } as unknown as HostCredentials;
const spec = (dir: string) => ({ sessionId: 'cs_1', owner: { dir } }) as SessionSpec;

/** `person`: whose folder the runner found is in. */
function rig(o: { person: string; container?: boolean; follow?: () => Promise<void> }) {
  const did: string[] = [];
  const sock = Object.assign(new net.Socket(), { writable: true, write: (d: string) => (did.push(`sent ${JSON.parse(d).t}`), true) });
  const r = { id: 'r1', sessionId: 'cs_1', sock, calls: new Map(), sandbox: { record: { person: o.person } } } as unknown as Runner;
  const d: StartSessionDeps = {
    sandbox: o.container === false ? undefined : { bots: { follow: async (dir, b) => (did.push(`follow ${dir} ${b.revision}`), o.follow?.()) }, ports: () => [], touch: () => {} },
    credentials: async () => creds, runner: async () => (did.push('runner'), r), leave: () => {}, closed: async () => {},
    ready: async () => {}, touchFork: () => {}, status: () => 'idle',
  };
  return { start: sessionStart(d), did };
}

describe("a session's start", () => {
  it("has a published bot's folder follow its list before any runner is looked for", async () => {
    const t = rig({ person: BOT });
    expect(await t.start(spec(BOT), { bot })).toBe('idle');
    expect(t.did).toEqual([`follow ${BOT} 1`, 'runner', 'sent credentials']);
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

  it("follows no list for a person's thread, whose folder may have got another name", async () => {
    const t = rig({ person: 'slack-U1' });
    await t.start(spec('user-usr_1'), { secrets: [] });
    expect(t.did).toEqual(['runner', 'sent credentials', 'sent secrets']);
  });
});
