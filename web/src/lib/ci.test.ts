import { describe, expect, it } from 'vitest'
import {
  CI_LABELS,
  CI_WAIT_MINUTES,
  ciReason,
  formatCiUsd,
  parseCap,
  switchWorkflowsPrompt,
  topupNudge,
} from './ci'

describe('switchWorkflowsPrompt', () => {
  const prompt = switchWorkflowsPrompt({ owner: 'acme', name: 'app' })

  it('names the repository and the one pull request', () => {
    expect(prompt).toContain('acme/app')
    expect(prompt).toContain('one pull request')
    expect(prompt).toContain('"Run CI on OpenComputer"')
  })

  it('switches hosted Ubuntu labels to the small label', () => {
    for (const label of ['ubuntu-latest', 'ubuntu-24.04', 'ubuntu-22.04'])
      expect(prompt).toContain(label)
    expect(prompt).toContain(`runs-on: ${CI_LABELS.small}`)
    expect(prompt).toContain(CI_LABELS.medium)
    expect(prompt).toContain(CI_LABELS.large)
  })

  it('leaves macOS, Windows and self-hosted jobs alone', () => {
    expect(prompt).toMatch(/Leave macOS, Windows, ARM .*self-hosted/)
    expect(prompt).toContain('Change nothing else.')
  })
})

describe('ciReason', () => {
  it('says a job waited 10 minutes, as the router does', () => {
    expect(CI_WAIT_MINUTES).toBe(10)
    expect(ciReason('overflow_off', null)?.text).toBe(
      'Your computer was busy for 10 minutes and overflow is off.',
    )
  })

  it('is null for a job that ran', () => {
    expect(ciReason(null, null)).toBeNull()
  })

  it('gives words and a fix for a known reason', () => {
    expect(ciReason('credits_empty', null)).toMatchObject({
      action: 'Add credits',
      href: '/billing#credits',
    })
    expect(ciReason('cap_reached', null)?.href).toBe('/ci#overflow')
    expect(ciReason('plan_required', null)?.href).toBe('/billing?plan=max')
  })

  it("falls back to the server's sentence for an unknown reason", () => {
    expect(ciReason('new_thing', 'Something new.')).toEqual({
      text: 'Something new.',
    })
  })
})

describe('topupNudge', () => {
  it('says nothing with overflow off or auto top-up on', () => {
    expect(
      topupNudge({
        overflow: false,
        autoTopup: false,
        creditsRemainingCents: 0,
      }),
    ).toBeNull()
    expect(
      topupNudge({ overflow: true, autoTopup: true, creditsRemainingCents: 0 }),
    ).toBeNull()
  })

  it('is urgent with no credits, a hint otherwise', () => {
    expect(
      topupNudge({
        overflow: true,
        autoTopup: false,
        creditsRemainingCents: 0,
      }),
    ).toBe('empty')
    expect(
      topupNudge({
        overflow: true,
        autoTopup: false,
        creditsRemainingCents: 500,
      }),
    ).toBe('off')
  })
})

describe('parseCap', () => {
  it('takes whole dollars from 1 to 10,000', () => {
    expect(parseCap('50')).toBe(50)
    expect(parseCap(' 120 ')).toBe(120)
    expect(parseCap('10000')).toBe(10_000)
  })

  it('refuses anything else', () => {
    for (const v of ['', '0', '-5', '12.5', 'abc', '10001'])
      expect(parseCap(v)).toBeNull()
  })
})

describe('formatCiUsd', () => {
  it('drops cents on whole dollars', () => {
    expect(formatCiUsd(5000)).toBe('$50')
    expect(formatCiUsd(220.8)).toBe('$2.21')
    expect(formatCiUsd(42)).toBe('$0.42')
  })
})
