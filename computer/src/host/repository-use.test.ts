import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-uses-'));
process.env.SP_DATA = data;
process.env.SP_DEFINITION = path.join(data, 'acme.json');
const { saveBotList } = await import('../workspaces/bot-definition.js');
const { sayCheckedOut } = await import('./repository-use.js');

const BOT = 'bot-cs_abcdefgh12345678';

it('says which repository a name stands for in the folder it was checked out in', async () => {
  writeFileSync(process.env.SP_DEFINITION!, JSON.stringify({ repos: [{ name: 'web', remote: 'https://github.com/acme/web' }] }));
  saveBotList(BOT, { repos: [{ name: 'web', remote: 'https://github.com/other/web' }], revision: 1, removing: [] });
  const said: unknown[] = [];
  for (const person of [BOT, 'slack-U1', undefined])
    await sayCheckedOut({ ask: (m) => said.push('repos' in m && m.repos) > 0 }, { sessionId: 'cs_1', sandbox: person && { record: { person } } } as never, Promise.resolve([{ name: 'web', path: '/workspace/web' }] as never));
  await new Promise((r) => setImmediate(r));
  expect(said).toEqual([['other/web'], ['acme/web'], ['acme/web']]);
});
