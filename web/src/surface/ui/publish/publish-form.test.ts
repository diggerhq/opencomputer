import { describe, expect, it } from 'vitest'
import { audienceOf, grantsOf, stillHere, suggested } from './publish-form'

describe('what Publish sends', () => {
  it('sends everyone, or only the people ticked, never both', () => {
    const named = new Set(['usr_a', 'usr_b'])
    expect(audienceOf({ everyone: true, named })).toBe('org')
    expect(audienceOf({ everyone: false, named })).toEqual({
      people: ['usr_a', 'usr_b'],
    })
  })

  it('gives a repository to read and an account to use, by id', () => {
    expect(
      grantsOf(
        [
          { kind: 'repository', id: '101', label: 'acme/api' },
          { kind: 'connection', id: 'conn_1', label: 'Linear as Dana' },
        ],
        new Set(),
      ),
    ).toEqual([
      { kind: 'repository', id: '101', rights: 'read' },
      { kind: 'connection', id: 'conn_1', rights: 'use' },
    ])
  })

  it('drops who has left, and nobody while the members are not known', () => {
    const who = { everyone: false, named: new Set(['usr_a', 'usr_left']) }
    expect([
      ...stillHere(who, [{ id: 'usr_a' }, { id: 'usr_b' }]).named,
    ]).toEqual(['usr_a'])
    expect(stillHere(who, undefined)).toBe(who)
  })

  it('ticks from the start only a repository it was seen to read', () => {
    expect(suggested({ kind: 'repository', checkedOut: true })).toBe(true)
    expect(suggested({ kind: 'repository', checkedOut: false })).toBe(false)
    // An account acts as a person, whatever is said of it.
    expect(suggested({ kind: 'connection', checkedOut: true })).toBe(false)
  })
})
