import { describe, expect, it } from 'vitest';
import { AgentsPanel } from './agents.js';
import { nullClient } from './api/surface.js';
import { runCommand, type CommandHost } from './commands.js';

const started = (id: string) => ({ t: 'task', id, state: 'started', title: id, background: true }) as const;

describe('stopping background agents is its own act (work 172)', () => {
  it('stopAll stops each running agent once, and only those', async () => {
    const stopped: string[] = [];
    const p = new AgentsPanel(nullClient(), { channel: '', recipientUserId: '' }, async (id) => void stopped.push(id));
    for (const id of ['a', 'b', 'c']) p.onEvent(started(id));
    p.onEvent({ t: 'task', id: 'b', state: 'done' });
    expect(await p.stopAll()).toBe(2);
    expect(await p.stopAll()).toBe(0); // already stopping
    expect(stopped).toEqual(['a', 'c']);
    p.dispose();
  });

  it('`!stop agents` stops the agents and leaves the turn; `!stop` stops the turn and leaves the agents', async () => {
    const did: string[] = [];
    const said: string[] = [];
    const host = {
      interrupt: async () => void did.push('interrupt'),
      stopAgents: async () => (did.push('agents'), 2),
      say: async (t: string) => void said.push(t),
    } as unknown as CommandHost;
    await runCommand(host, 'stop', 'agents');
    await runCommand(host, 'stop', '');
    expect(did).toEqual(['agents', 'interrupt']);
    expect(said).toEqual(['stopping 2 background agents']);
  });
});
