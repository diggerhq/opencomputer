import { Refused } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import {
  audienceOf,
  canUseLine,
  docMoved,
  grantsOf,
  refusedEntry,
  stillHere,
  suggested,
  whyNotGiven,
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

  it('says beside the button what is given, by name or counted', () => {
    const repo = (id: string) =>
      ({ kind: 'repository', id, label: `acme/${id}` }) as const
    const linear = {
      kind: 'connection',
      id: 'c',
      label: 'Linear as Dana',
    } as const
    expect(canUseLine([], new Set())).toBe('It starts with nothing to use.')
    expect(canUseLine([repo('api'), linear], new Set())).toBe(
      'It can read acme/api and act through Linear as Dana.',
    )
    expect(canUseLine([repo('a'), repo('b'), repo('c')], new Set())).toBe(
      'It can read 3 repositories.',
    )
  })

  it('ticks from the start only a repository it was seen to read', () => {
    expect(suggested({ kind: 'repository', checkedOut: true })).toBe(true)
    expect(suggested({ kind: 'repository', checkedOut: false })).toBe(false)
    // An account acts as a person, whatever is said of it.
    expect(suggested({ kind: 'connection', checkedOut: true })).toBe(false)
  })
})

describe('a publish that did not go through', () => {
  it('names the entry it was about, and knows an answer from none', () => {
    const refused = new Refused('not_found', 'You have no such connection.', {
      grant: { kind: 'repository', id: '101' },
    })
    expect(refusedEntry(refused)).toBe('repository:101')
    expect(whyNotPublished(refused, true)).toBe(
      'Not published yet. One thing above needs you.',
    )
    const lost = new TypeError('fetch failed')
    expect(refusedEntry(lost)).toBeNull()
    expect(whyNotPublished(lost, false)).toContain('we don’t know')
  })

  it('never shows a person the code of a reason', () => {
    const entry = { kind: 'connection', id: 'conn_1', label: 'Linear' } as const
    const refused = new Refused('refused', 'no_approved_tools', {
      reason: 'no_approved_tools',
      message: 'None of its tools is approved now. Approve some first.',
    })
    expect(whyNotGiven(entry, refused)).toBe(
      'None of its tools is approved now, so approve some first. Untick it to publish without it.',
    )
  })

  it('says GitHub only of a repository', () => {
    const gone = new Refused('not_found', 'x')
    const said = (kind: 'repository' | 'connection') =>
      whyNotGiven({ kind, id: '1', label: 'It' }, gone)
    expect(said('repository')).toContain('GitHub')
    expect(said('connection')).not.toContain('GitHub')
  })

  it('is about no entry where the platform does not say which one', () => {
    const grant = { kind: 'connection' }
    expect(refusedEntry(new Refused('refused', 'x', { grant }))).toBeNull()
  })

  it('tells a Doc that moved, and a bot already published, from other conflicts', () => {
    const refused = (reason: string) =>
      new Refused('conflict', reason, { rev: 7 })
    expect(docMoved(refused('rev_moved'))).toBe(7)
    expect(docMoved(refused('already_published'))).toBeNull()
    expect(whyNotPublished(refused('rev_moved'), false)).toContain('Doc')
    expect(whyNotPublished(refused('already_published'), false)).toContain(
      'Close this to find the published one',
    )
  })
})
