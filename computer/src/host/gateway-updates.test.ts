import { describe, expect, it } from 'vitest';
import net from 'node:net';
import type { HostCredentials, HostToRunner, Owner, Person, RunnerModel } from '../protocol.js';
import { gatewayUpdates } from './gateway-updates.js';

/** A runner's end as the host sees it: a socket whose writes are kept as parsed messages. */
function runner(sessionId: string, owner?: Owner) {
  const sent: HostToRunner[] = [];
  const sock = new net.Socket();
  Object.assign(sock, { writable: true, write: (d: string) => (sent.push(JSON.parse(d)), true) });
  return { sessionId, sock, owner, sent };
}
const person = (dir: string, gitName = 'A', gitEmail = 'a@x'): Person => ({ dir, gitName, gitEmail });
const creds: HostCredentials = { slack: null };
const model = (profile: string): RunnerModel => ({ profile, key: 'k', harness: {}, endpoint: { unixSocket: '/s' }, placeholder: 'ph' });
/** model-access.ts's shape: Slack's fields, plus the session's model (a spare's session id is ''). */
const shaped = ({ sessionId }: { sessionId: string }, c: HostCredentials): HostCredentials => ({ ...c, model: model(sessionId || 'spare') });

function setup() {
  const a = runner('a', { ...person('U1'), id: 'usr_1' });
  const spare = runner('');
  const prepared: Person[] = [];
  let filled = 0;
  const org = gatewayUpdates({
    runners: () => [a],
    spares: () => [spare],
    forRunner: shaped,
    fillPool: () => filled++,
    prepare: (p) => prepared.push(p),
  });
  return { a, spare, org, prepared, fill: () => filled };
}

describe('gateway updates (welcome, credentials, people)', () => {
  it("a welcome reaches live runners and spares, each with its own session's model", () => {
    const t = setup();
    t.org.welcome({ t: 'welcome', protocol: 9, credentials: creds, models: { claude: { mode: 'refuse', reason: 'x' }, codex: { mode: 'refuse', reason: 'x' } }, people: [] });
    expect(t.a.sent).toEqual([{ t: 'credentials', credentials: { slack: null, model: model('a') } }]);
    expect(t.spare.sent).toEqual([{ t: 'credentials', credentials: { slack: null, model: model('spare') } }]);
  });

  it("a people update changes how a session's owner signs commits, never who the owner is", () => {
    const t = setup();
    t.a.owner = { ...person('U1'), id: 'usr_1' };
    t.org.peopleChanged({ t: 'people', people: [{ dir: 'U1', gitName: 'New', gitEmail: 'new@x' }] });
    const owner = { id: 'usr_1', dir: 'U1', gitName: 'New', gitEmail: 'new@x' };
    expect(t.a.sent).toEqual([{ t: 'owner', owner }]);
    expect(t.a.owner).toMatchObject(owner);
  });
});
