import net from 'node:net';
import { describe, expect, it } from 'vitest';
import type { HostCredentials } from '../protocol.js';
import { type Receiver, sendCredentials } from './runner-credentials.js';

const creds = { slack: { botToken: 'xoxb-1', botUserId: 'U' }, model: { refused: 'x' } } as unknown as HostCredentials;
const BOT = 'bot-cs_abcdefgh12345678';

function sent(r: Omit<Receiver, 'sock'>) {
  const out: string[] = [];
  const sock = Object.assign(new net.Socket(), { writable: true, write: (d: string) => (out.push(d), true) });
  sendCredentials({ ...r, sock }, creds);
  return JSON.parse(out.join('')).credentials;
}

describe('who is sent the Slack token', () => {
  it.each([
    ["a person's thread in a container", { sessionId: 'cs_1', sandbox: { record: { person: 'slack-U1' } } }, true],
    ["a person's thread outside one", { sessionId: 'cs_1' }, true],
    ["a published bot's, by its record alone, as after a restart of the host", { sessionId: 'cs_1', sandbox: { record: { person: BOT } } }, false],
    ["a published bot's, by its owner", { sessionId: 'cs_1', owner: { dir: BOT } }, false],
    ['a spare', { sessionId: '' }, false],
  ])('%s', (_n, r, gets) => {
    // null, not absent: a runner that finds no `slack` takes the host for an older one and leaves.
    expect(sent(r)).toEqual({ slack: gets ? creds.slack : null, model: { refused: 'x' } });
  });
});
