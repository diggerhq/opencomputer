import { expect, it } from 'vitest'
import { sayFailure } from './failure-text'

it('says our own words before the API’s, and never a code where there are words', () => {
  const detail = { message: 'Written for a caller of the API.' }
  expect(sayFailure({ code: 'refused', reason: 'not_in_audience', detail })).toBe('you can no longer write to this bot')
  expect(sayFailure({ code: 'forbidden', reason: 'some_new_reason', detail })).toBe('you do not have access to this')
  expect(sayFailure({ code: 'refused', reason: 'some_new_reason', detail })).toBe(detail.message)
})
