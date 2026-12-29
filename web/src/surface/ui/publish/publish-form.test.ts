import { Refused } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import {
  audienceOf,
  grantsOf,
  refusedEntry,
  suggested,
  whyNotPublished,
} from './publish-form'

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
      grantsOf([
        { kind: 'repository', id: '101', label: 'acme/api' },
        { kind: 'connection', id: 'conn_1', label: 'Linear as Dana' },
      ]),
    ).toEqual([
      { kind: 'repository', id: '101', rights: 'read' },
      { kind: 'connection', id: 'conn_1', rights: 'use' },
    ])
  })

  it('ticks from the start only a repository it was seen to read', () => {
    expect(suggested({ kind: 'repository', checkedOut: true })).toBe(true)
    expect(suggested({ kind: 'repository', checkedOut: false })).toBe(false)
    expect(suggested({ kind: 'connection', checkedOut: false })).toBe(false)
  })
})

describe('a publish that did not go through', () => {
  it('says nothing was made only when the platform refused it', () => {
    const refused = new Refused('not_available', 'not_available', {
      grant: { kind: 'repository', id: '101' },
    })
    expect(refusedEntry(refused)).toBe('repository:101')
    expect(whyNotPublished(refused, true)).toContain('Nothing was made')
    const lost = new TypeError('fetch failed')
    expect(refusedEntry(lost)).toBeNull()
    expect(whyNotPublished(lost, false)).toContain('we don’t know')
  })
})
