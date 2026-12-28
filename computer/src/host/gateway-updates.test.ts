import { describe, expect, it } from 'vitest';
import net from 'node:net';
import type { HostCredentials, HostToRunner, Person, RunnerModel } from '../protocol.js';
import { gatewayUpdates } from './gateway-updates.js';

/** A runner's end as the host sees it: a socket whose writes are kept as parsed messages. */
function runner(key: string, owner?: Person) {
  const sent: HostToRunner[] = [];
  const sock = new net.Socket();
  Object.assign(sock, { writable: true, write: (d: string) => (sent.push(JSON.parse(d)), true) });
  return { key, sock, owner, sent };
}
const person = (slackUserId: string, gitName = 'A', gitEmail = 'a@x'): Person => ({ slackUserId, dir: slackUserId, gitName, gitEmail });
const creds = (slackBotToken: string): HostCredentials => ({ slackBotToken, slackBotUserId: 'B' });
const model = (profile: string): RunnerModel => ({ profile, key: 'k', harness: {}, endpoint: { unixSocket: '/s' }, placeholder: 'ph' });
/** model-access.ts's shape: Slack's fields, plus the session's model (a spare's is key ''). */
const shaped = ({ key }: { key: string }, c: HostCredentials): HostCredentials => ({ ...c, model: model(key || 'spare') });

function setup() {
  const a = runner('a', person('U1'));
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
  it('a welcome without Slack values (multi-workspace gateway) leaves live runners theirs; spares still take it', () => {
    const t = setup();
    t.org.welcome({ t: 'welcome', protocol: 1, credentials: creds(''), people: [] });
    expect(t.a.sent).toEqual([]);
    expect(t.spare.sent.length).toBe(1);
  });

  it("a people update changes how a session's owner signs commits, never who the owner is", () => {
    const t = setup();
    t.a.owner = { ...person('U1'), userId: 'usr_1', admin: true };
    t.org.peopleChanged({ t: 'people', people: [{ slackUserId: 'U9', dir: 'U1', gitName: 'New', gitEmail: 'new@x' }] });
    const owner = { slackUserId: 'U1', userId: 'usr_1', admin: true, dir: 'U1', gitName: 'New', gitEmail: 'new@x' };
    expect(t.a.sent).toEqual([{ t: 'owner', owner }]);
    expect(t.a.owner).toMatchObject(owner);
  });
});
