// People's Slack files on a Slack turn (design 022 5.3, work 150 piece 8): each is an entry on the message's
// `message.received`; the copy is asked for at the agent's first reply text or tool call in that turn, never on a
// turn it lets pass (SILENT), and never for a file of a message linked from elsewhere.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertEvent, openLog, tempSession } from '../../api/testing.js';
import type { JournalEvent } from '../../protocol.js';
import { SILENT } from '../system-prompt.js';
import type { PersonFile, Waiting } from './person-files.js';
import type { SentFrom } from './tap.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const SLACK = 'sf_cccccccccccccccc';
const ANN = { actor: { id: 'usr_ann', name: 'Ann', via: 'slack' as const, client: null }, member: 'usr_ann', surfaceId: SLACK };

const photo = (id: string, copy = true): PersonFile => ({
  ref: { id, name: 'photo.png', mimetype: 'image/png', bytes: 10, external: { surfaceId: SLACK, url: `https://acme.slack.com/files/U1/${id}/photo.png` } },
  ...(copy ? { copy: { file: { id: 'F1', name: 'photo.png', url_private_download: 'https://files.slack.com/x' }, author: 'user:usr_ann', messageTs: '1.2' } } : {}),
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

async function world(files: PersonFile[]) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-12-24T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const t = T.fakeSession([]);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const copied: Waiting[][] = [];
  // As main.ts: the runner's Slack handling adds the message's files to the `from` it was given.
  const slack = async (text: string, m: { userId: string }, from: SentFrom) => t.sess.send(text, m.userId, [], undefined, { ...from, personFiles: files });
  const api = new SessionApi(log, t.sess, { owner: OWNER, slack, suspend: () => {}, copyPersonFiles: (w) => void copied.push(w) });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const send = async () => {
    const p = api.call('turns.send', { sessionId: tmp.sessionId, input: 'look', turnId: 'tn_0000000000s1', slack: { userId: 'U_ANN', ts: '1.2' } }, ANN);
    await t.settle();
    expect((await p).error).toBeUndefined();
  };
  const received = () => (log.journal.read(0, 10_000) as JournalEvent[]).filter((e) => e.type === 'message.received');
  return { T, t, send, received, copied };
}

describe("people's Slack files on a Slack turn", () => {
  it('records each as an entry with its permalink, and copies it once the agent replies', async () => {
    const w = await world([photo('at_0000000000000001')]);
    await w.send();
    const [m] = w.received();
    assertEvent(m!);
    expect((m!.data as { attachments: unknown }).attachments).toEqual([photo('at_0000000000000001').ref]);
    expect(w.copied).toEqual([]);
    await w.t.feed(w.T.first(), ...w.T.text('0', 'nice photo'));
    expect(w.copied).toEqual([[{ file: photo('at_0000000000000001'), eventId: m!.id, turnId: 'tn_0000000000s1' }]]);
    // Once: the next reply in the turn asks for nothing.
    await w.t.feed(...w.T.text('1', 'more'), w.T.done());
    expect(w.copied).toHaveLength(1);
  });

  it('a tool call takes the turn too', async () => {
    const w = await world([photo('at_0000000000000001')]);
    await w.send();
    await w.t.feed(w.T.first(), ...w.T.tool('c1', 'Read', { file_path: '/x' }));
    expect(w.copied.flat().map((x) => x.file.ref.id)).toEqual(['at_0000000000000001']);
  });

  it('a turn the agent lets pass copies nothing: the file stays a link', async () => {
    const w = await world([photo('at_0000000000000001')]);
    await w.send();
    await w.t.feed(w.T.first(), ...w.T.text('0', SILENT), w.T.done());
    expect((w.received()[0]!.data as { attachments: unknown[] }).attachments).toHaveLength(1);
    expect(w.copied).toEqual([]);
  });

  it("a linked message's file is an entry and never copied", async () => {
    const w = await world([photo('at_0000000000000001', false), photo('at_0000000000000002')]);
    await w.send();
    await w.t.feed(w.T.first(), ...w.T.text('0', 'ok'), w.T.done());
    expect((w.received()[0]!.data as { attachments: unknown[] }).attachments).toHaveLength(2);
    expect(w.copied.flat().map((x) => x.file.ref.id)).toEqual(['at_0000000000000002']);
  });
});

describe('a steered message’s files (TakenFiles)', () => {
  const setup = async () => {
    const { TakenFiles } = await import('./person-files.js');
    const copied: string[][] = [];
    return { files: new TakenFiles((w) => void copied.push(w.map((x) => x.file.ref.id))), copied };
  };

  it('wait for the harness to take the steer in: output already under way does not copy them', async () => {
    const { files, copied } = await setup();
    files.received('ev_1', 'tn_a', [photo('at_0000000000000001')], true);
    files.taken('tn_a');
    expect(copied).toEqual([]);
    files.steeredInto('tn_a');
    files.taken('tn_a');
    expect(copied).toEqual([['at_0000000000000001']]);
  });

  it('a turn that ends before taking the steer in hands its files to the next turn, which the harness starts with it', async () => {
    const { files, copied } = await setup();
    files.received('ev_1', 'tn_a', [photo('at_0000000000000001')], true);
    files.ended('tn_a');
    files.steeredInto('tn_b');
    files.taken('tn_b');
    expect(copied).toEqual([['at_0000000000000001']]);
  });

  it('a steer taken in and let pass stays a link', async () => {
    const { files, copied } = await setup();
    files.received('ev_1', 'tn_a', [photo('at_0000000000000001')], true);
    files.steeredInto('tn_a');
    files.ended('tn_a');
    files.steeredInto('tn_b');
    files.taken('tn_b');
    expect(copied).toEqual([]);
  });
});

describe('two messages before the first output (TakenFiles.moved)', () => {
  it("the first message's files wait for the turn that replaced its own, which never begins", async () => {
    const { TakenFiles } = await import('./person-files.js');
    const copied: string[][] = [];
    const files = new TakenFiles((w) => void copied.push(w.map((x) => x.file.ref.id)));
    files.received('ev_1', 'tn_a', [photo('at_0000000000000001')]);
    files.received('ev_2', 'tn_b', [photo('at_0000000000000002')]);
    files.moved('tn_a', 'tn_b');
    files.taken('tn_b');
    expect(copied).toEqual([['at_0000000000000001', 'at_0000000000000002']]);
  });
});
