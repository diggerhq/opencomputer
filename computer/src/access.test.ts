import { describe, expect, it } from 'vitest';
import {
  ACCESS_ACTIONS,
  type Access,
  type AccessAction,
  type Actor,
  accessCommandNeeds,
  can,
  commandAction,
  decodeDrivers,
  type Drivers,
  editDrivers,
  role,
} from './access.js';

const OWNER = 'UOWNER01';
const LISTED = 'ULISTED1';
const MEMBER = 'UMEMBER1';
const GUEST = 'UGUEST01';
const ADMIN = 'UADMIN01';

const actors: Record<string, Actor> = {
  owner: { id: OWNER, member: true, admin: false },
  listed: { id: LISTED, member: true, admin: false },
  member: { id: MEMBER, member: true, admin: false },
  outsider: { id: GUEST, member: false, admin: false },
  admin: { id: ADMIN, member: true, admin: true },
};
const shapes: Record<string, Drivers> = { open: '*', owner: [], named: [LISTED] };

// shape, actor → role and every action it may do. The whole table of work 112's "Model".
const TABLE: [string, string, string, string][] = [
  ['open', 'owner', 'owner', 'instruct settings answer stop view grant'],
  ['open', 'listed', 'driver', 'instruct answer stop view'],
  ['open', 'member', 'driver', 'instruct answer stop view'],
  ['open', 'outsider', 'outsider', ''],
  ['open', 'admin', 'driver', 'instruct answer stop view grant'],
  ['owner', 'owner', 'owner', 'instruct settings answer stop view grant'],
  ['owner', 'listed', 'participant', 'stop view request'],
  ['owner', 'member', 'participant', 'stop view request'],
  ['owner', 'outsider', 'outsider', ''],
  ['owner', 'admin', 'participant', 'stop view request grant'],
  ['named', 'owner', 'owner', 'instruct settings answer stop view grant'],
  ['named', 'listed', 'driver', 'instruct answer stop view'],
  ['named', 'member', 'participant', 'stop view request'],
  ['named', 'outsider', 'outsider', ''],
  ['named', 'admin', 'participant', 'stop view request grant'],
];

describe('role and can', () => {
  it('match the table for 5 actors × 3 shapes × 7 actions', () => {
    expect(TABLE).toHaveLength(15);
    for (const [shape, who, r, allowed] of TABLE) {
      const a: Access = { owner: OWNER, drivers: shapes[shape]! };
      const u = actors[who]!;
      expect(role(a, u), `${shape} ${who}`).toBe(r);
      const got = ACCESS_ACTIONS.filter((act: AccessAction) => can(a, u, act)).join(' ');
      expect(got, `${shape} ${who}`).toBe(allowed);
    }
  });

  it('an admin who is not a full member cannot grant', () => {
    expect(can({ owner: OWNER, drivers: [] }, { id: ADMIN, member: false, admin: true }, 'grant')).toBe(false);
  });
});

describe('encodeDrivers / decodeDrivers', () => {
  it('read malformed text as [] (owner only)', () => {
    for (const t of ['', 'open', '**', '{"a":1}', '[1,2]', '["U1",2]', '"U1"', 'null', '[', null, undefined]) expect(decodeDrivers(t)).toEqual([]);
  });
});

describe('commandAction', () => {
  it('classes every command of runner/commands.ts', () => {
    const expected: Record<string, string> = {
      help: 'view',
      stop: 'stop',
      esc: 'stop',
      mode: 'settings',
      model: 'instruct',
      effort: 'instruct',
      speed: 'instruct',
      status: 'view',
      diff: 'instruct',
      restart: 'settings',
      done: 'settings',
    };
    for (const [word, action] of Object.entries(expected)) expect(commandAction(`!${word} x`), word).toBe(action);
  });
  it('reads the word as the runner does: any case, after spaces', () => {
    expect(commandAction('!MODE plan')).toBe('settings');
    expect(commandAction('  ! stop')).toBe('stop');
  });
});

describe('parseAccessCommand', () => {
  it('says what each form needs', () => {
    expect(accessCommandNeeds({ kind: 'show' })).toBe('view');
    expect(accessCommandNeeds({ kind: 'usage' })).toBe('view');
    expect(accessCommandNeeds({ kind: 'set', drivers: '*' })).toBe('grant');
    expect(accessCommandNeeds({ kind: 'remove', ids: ['U1'] })).toBe('grant');
    expect(accessCommandNeeds({ kind: 'default', value: 'owner' })).toBe('admin');
  });
  it("edits the current list, and refuses add and remove on an open session", () => {
    expect(editDrivers('*', { kind: 'add', ids: ['U1'] })).toBeUndefined();
    expect(editDrivers(['U2'], { kind: 'add', ids: ['U1'] })).toEqual(['U2', 'U1']);
    expect(editDrivers(['U1', 'U2'], { kind: 'remove', ids: ['U1'] })).toEqual(['U2']);
    expect(editDrivers('*', { kind: 'remove', ids: ['U1'] })).toBeUndefined();
    expect(editDrivers(['U1'], { kind: 'set', drivers: '*' })).toBe('*');
  });
});
