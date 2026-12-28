import { describe, expect, it } from 'vitest';
import type { Access, Actor } from './access.js';
import {
  readSubmission,
} from './access-views.js';

const KEY = 'C0B:1791495325.000001';
const owner: Actor = { id: 'UOWNER01', member: true, admin: false };
const member: Actor = { id: 'UMEMBER1', member: true, admin: false };
const named: Access = { owner: owner.id, drivers: ['UA000001', 'UB000001'] };

describe('readSubmission', () => {
  const submit = (who: string, picked: string[] = []) => ({
    private_metadata: JSON.stringify({ key: KEY }),
    state: { values: { who: { v: { selected_option: { value: who } } }, people: { v: { selected_users: picked } } } },
  });
  it('refuses nobody left, too many, and someone who cannot grant', () => {
    expect(readSubmission(submit('people', [owner.id]), named, owner)).toEqual({
      ok: false,
      errors: { people: 'Pick at least one person, or choose “Only me”.' },
    });
    const many = Array.from({ length: 51 }, (_, i) => `U${String(i).padStart(7, '0')}`);
    expect(readSubmission(submit('people', many), named, owner)).toEqual({ ok: false, errors: { people: 'At most 50 people can be named.' } });
    expect(readSubmission(submit('open'), named, member)).toEqual({
      ok: false,
      errors: { who: 'Only <@UOWNER01> or an admin can change who drives this session.' },
    });
  });
});
