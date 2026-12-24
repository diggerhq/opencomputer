import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { unnamedPeople } from './housekeep.js';

// Work 180: a member with no Slack identity is never named by the gateway, and their forks were never pruned.
test('every person directory the gateway does not name is kept too', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'people-'));
  for (const d of ['slack-u1', 'user-usr_x1', 'slack-']) await mkdir(path.join(root, d));
  await writeFile(path.join(root, 'stray-file'), '');
  const named = [{ slackUserId: 'U1', dir: 'slack-u1', gitName: 'A', gitEmail: 'a@x' }];
  expect((await unnamedPeople(named, root)).map((p) => p.dir).sort()).toEqual(['slack-', 'user-usr_x1']);
  expect(await unnamedPeople(named, path.join(root, 'missing'))).toEqual([]);
});
