// The bytes a session leaves outside itself, for the shapes of spec the gateway has sent: the ids in its Slack buttons,
// which the gateway decodes back to the session (a prompt posted before a release is pressed after it), and the names its
// files have on disk. They are written out here, not computed, so a change to where the runner reads them from the spec
// cannot change them unseen.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WebClient } from '@slack/web-api';
import { describe, expect, it } from 'vitest';
import { codexHome } from '../codex-home.js';
import type { SessionSpec } from '../protocol.js';
import { attachmentsDir } from './attachment-dir.js';
import { Session } from './session.js';
import { sessionVars } from './session-secrets.js';
import { workSession } from './work.js';

const owner = { dir: 'ada', name: 'Ada', email: 'ada@example.com', gitName: 'Ada', gitEmail: 'ada@example.com' };
const common = { title: 't', mode: 'default' as const, sessionId: 'cs_0123456789abcdef' };
const slack = { kind: 'thread' as const, channel: 'C0BBB2222', threadTs: '1791822033.482119', teamId: 'T0AAA1111', owner: { ...owner, slackUserId: 'U0CCC3333' } };

const RECORDED = [
  {
    name: 'a Slack thread',
    spec: { ...common, ...slack, key: 'T0AAA1111:C0BBB2222:1791822033.482119' },
    address: 'VDBBQUExMTExOkMwQkJCMjIyMjoxNzkxODIyMDMzLjQ4MjExOQ',
    dir: 'T0AAA1111-C0BBB2222-1791822033-482119',
    codex: '71e44d999d096839744c9331',
    slackThread: 'T0AAA1111:C0BBB2222:1791822033.482119',
  },
  {
    name: 'a Slack thread keyed before keys had a team',
    spec: { ...common, ...slack, key: 'C0BBB2222:1791822033.482119' },
    address: 'QzBCQkIyMjIyOjE3OTE4MjIwMzMuNDgyMTE5',
    dir: 'C0BBB2222-1791822033-482119',
    codex: 'e30e6809676f887d34f20f68',
    slackThread: 'T0AAA1111:C0BBB2222:1791822033.482119',
  },
  {
    name: 'a session of the API',
    spec: { ...common, kind: 'api' as const, owner, key: 'cs_0123456789abcdef' },
    address: 'Y3NfMDEyMzQ1Njc4OWFiY2RlZg',
    dir: 'cs-0123456789abcdef',
    codex: '5431b1fe44e232003c730633',
    slackThread: undefined,
  },
] satisfies { name: string; spec: SessionSpec; address: string; dir: string; codex: string; slackThread?: string }[];

/** As main.ts binds it. */
const infoOf = (b: SessionSpec) => ({
  key: b.key, kind: b.kind === 'api' ? ('thread' as const) : b.kind, channel: b.channel, threadTs: b.threadTs, userId: b.owner.slackUserId, teamId: b.teamId,
  title: b.title, mode: b.mode, cwd: mkdtempSync(path.join(tmpdir(), 'spec-view-')),
});

/** Every action id in the messages a new session posts: its first reply, a permission prompt and a question. */
async function buttons(spec: SessionSpec) {
  const ids: string[] = [];
  const texts: string[] = [];
  const node = (): unknown =>
    new Proxy(() => {}, {
      get: (_, k) => (k === 'then' ? undefined : node()),
      apply: async (_, __, [args]) => {
        for (const m of JSON.stringify(args ?? {}).matchAll(/"action_id":"([^"]+)"/g)) ids.push(m[1]);
        if (args?.text) texts.push(args.text);
        return { ok: true, ts: '1.1' };
      },
    });
  const s = new Session(infoOf(spec), node() as WebClient, () => {});
  const ask = (id: string) => ({ id, signal: new AbortController().signal, canRemember: true });
  await (s as unknown as { intro(): Promise<void> }).intro();
  void s.gate('Bash', { command: 'ls' }, { ...ask('a'), kind: 'command' });
  void s.gate('AskUserQuestion', { questions: [{ question: 'Which?', header: 'Q', options: [{ label: 'A' }, { label: 'B' }] }] }, { ...ask('b'), kind: 'question' });
  await expect.poll(() => ids.length).toBe(6);
  // The prompt's own id is random; what is around it is not.
  return { ids: ids.map((id) => id.replace(/^(p:[^:]+):[^:]+:/, '$1:<prompt>:')), intro: texts[0] };
}

describe.each(RECORDED)('$name', ({ spec, address, dir, codex, slackThread }) => {
  it('posts buttons with the ids the gateway decodes', async () => {
    expect(await buttons(spec)).toEqual({
      ids: [
        `ac:${address}:open`,
        `p:${address}:<prompt>:allow`,
        `p:${address}:<prompt>:always`,
        `p:${address}:<prompt>:deny`,
        `p:${address}:<prompt>:0.0`,
        `p:${address}:<prompt>:0.1`,
      ],
      intro: `Thread ${dir}`,
    });
  });

  it('keeps the names of its files and variables', () => {
    expect(attachmentsDir(spec.key, '/h')).toBe(`/h/attachments/${dir}`);
    expect(codexHome('/c', spec.key)).toBe(`/c/${codex}`);
    expect(sessionVars(spec)).toMatchObject({ SP_SESSION_KEY: spec.key, SP_SESSION_ID: 'cs_0123456789abcdef' });
    expect(workSession(spec).slackThread).toBe(slackThread);
  });
});
