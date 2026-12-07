// Agents write one message for Slack and for this app, so it can hold Slack's
// own tokens: <!date^…|fallback>, <url|label>, <#C123|name>, <@U123>. Slack
// draws them; react-markdown shows them raw. This turns each into what Slack
// would show, as markdown, and leaves code spans and fences alone.

// Fenced blocks (closed or still streaming) and inline code spans.
const CODE =
  /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n[ \t]*\2[^\n]*(?=\n|$)|$)|(`+)[^`]*?\4/g

const TOKEN =
  /<([!@#])([^<>|\n]+)(?:\|([^<>]*))?>|<((?:https?|mailto):[^<>\s|]+)\|([^<>]+)>/g

function token(
  whole: string,
  sigil: string | undefined,
  body: string | undefined,
  label: string | undefined,
  url: string | undefined,
  urlLabel: string | undefined,
): string {
  if (url) return `[${urlLabel}](${url})`
  if (sigil === '@') return `@${label || body}`
  if (sigil === '#') return `#${label || body}`
  if (sigil === '!' && body) {
    // <!date^1764649744^{date_short_pretty}|Dec 2>: the fallback is the date
    // as the agent wrote it; without one, the epoch as an ISO time.
    if (body.startsWith('date^')) {
      if (label) return label
      const secs = Number(body.split('^')[1])
      return Number.isFinite(secs)
        ? new Date(secs * 1000).toISOString().slice(0, 16).replace('T', ' ') +
            ' UTC'
        : whole
    }
    if (/^(here|channel|everyone)$/.test(body)) return `@${body}`
    if (body.startsWith('subteam^')) return `@${label || body.slice(8)}`
  }
  return whole
}

function plain(text: string): string {
  return text.replace(TOKEN, token)
}

export function slackTokens(text: string): string {
  if (!text.includes('<')) return text
  let out = ''
  let at = 0
  for (const m of text.matchAll(CODE)) {
    out += plain(text.slice(at, m.index)) + m[0]
    at = m.index + m[0].length
  }
  return out + plain(text.slice(at))
}
