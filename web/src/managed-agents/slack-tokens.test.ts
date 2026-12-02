import { describe, expect, it } from 'vitest'
import { slackTokens } from './slack-tokens'

describe('slackTokens', () => {
  it('shows a date token as its fallback text', () => {
    expect(
      slackTokens(
        'merged <!date^1796185744^{date_short_pretty} at {time}|2026-12-02 04:29 UTC>.',
      ),
    ).toBe('merged 2026-12-02 04:29 UTC.')
    expect(slackTokens('<!date^1796185744^{date}>')).toBe(
      '2026-12-02 04:29 UTC',
    )
  })

  it('turns links, channels, mentions and broadcasts into text', () => {
    expect(slackTokens('<https://x.dev/a?b=1|the PR>')).toBe(
      '[the PR](https://x.dev/a?b=1)',
    )
    expect(slackTokens('in <#C123|eng> and <#C456>')).toBe('in #eng and #C456')
    expect(slackTokens('ask <@U123> or <@U456|sam>')).toBe('ask @U123 or @sam')
    expect(slackTokens('<!here> <!subteam^S1|devs>')).toBe('@here @devs')
  })

  it('leaves code, HTML and plain autolinks alone', () => {
    const code = 'use `<!date^1^x|y>` or\n```\n<@U1>\n```\nthen <@U2>'
    expect(slackTokens(code)).toBe(
      'use `<!date^1^x|y>` or\n```\n<@U1>\n```\nthen @U2',
    )
    expect(slackTokens('```\n<@U1> still streaming')).toBe(
      '```\n<@U1> still streaming',
    )
    expect(slackTokens('<https://x.dev> a <b> c < d')).toBe(
      '<https://x.dev> a <b> c < d',
    )
  })
})
