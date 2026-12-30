import type { ApiEvent, Bot, BotAudience, BotCard, BotGitHub, BotGitHubFailure, BotGitHubLeft, BotGrant, BotSlack, BotUse, Conversation, PublishBotBody, Row, SessionRow } from '@opencomputer/sdk/computer'

// What the demo host answers about publishing a bot (`?fake=bot`), and about one that is published
// (`?fake=published`; design 031 7). In the address: `uses=many|long|none|unread|slow` for a bot that has used forty
// things, things with long names or nothing, and for a list that is not read the first time, or never comes; `people=slow|unread` for the
// members; `doc=empty` and `plans=1` for a bot that was told nothing, and one with a schedule;
// `doc=slow|unread` for a newer Doc (`publish=moved`) that does not come, or could not be read the first time;
// `publish=refused|admin|moved|already|half` for a Publish that is refused, as the publish route does; `half` leaves the bot unfinished;
// `publish=slow|lost` for one that is not answered yet, or whose answer never came;
// `ended=no` for a repository lowered or taken off whose token GitHub did not confirm ended;
// `ask=stale|tools|schedule` for a yes that is refused, an ask for a connector, and a schedule of the bot's that was paused;
// `access=yes|removed` for a chat the reader has with a teammate's bot, and may or may no longer write in;
// `people=named|left|none` for a published bot three people can talk to, one of whom may have left, or nobody yet; `grants=none|many` for one that may use nothing,
// or everything a row can say; `names=long` for names no row has room for; `closed=yes` for one that was closed;
// `fails=` and `waits=`, any of `bot,grants,uses,slack,github` by commas: reads that are refused, or never answered;
// `list=many` for a page of bots with more of them and long names (also `?fake=empty&list=many`: none of the reader's own),
// `list=failed|loading` for their cards refused or not come yet;
// `app=` and a state of a bot's Slack app, or why it failed (`app=active`, `app=token_expired`), and `made=` for what the paste of a token comes to (`made=slow`: nothing yet);
// `gone=no` for an app that could not be forgotten.
// An app that waits for Allow is allowed by the time it is asked about again.
// `own=` and a state of a bot's own GitHub App, or why it failed (`own=active`, `own=removed_on_github`), `start=two|unconnected|reconnect` for two accounts
// to choose from, or none that will do, and `left=pending|manual|none` for what GitHub says to its removal. `github=error&reason=` is the way back from there.

const ME = 'usr_igor'
const PRIVATE = 'cs_demo0releases00'
const PUBLISHED = 'cs_demo0relspub000'
const OWN_CHAT = 'cs_demo0relspubme0'
// A teammate's bot, which no row of the feed is of: its page is opened by its link.
const DANAS = 'cs_demo0danabot000'
const DANAS_CHAT = 'cs_demo0danatalk00'
const HOUR = 3_600_000
const DAY = 24 * HOUR

const NAMES = ['Igor Novak', 'Dana Okafor', 'Priya Nair', 'Tom Becker', 'Mei Tanaka', 'Luis Ortega', 'Anna Lindqvist', 'Samir Haddad', 'Julia Weiss', 'Owen Clarke', 'Fatima Zahra', 'Pavel Dvorak', 'Grace Kim', 'Noah Fischer', 'Ines Moreau', 'Kofi Mensah', 'Sara Rossi', 'Ben Whitaker', 'Yuki Mori', 'Elif Demir', 'Marcus Webb', 'Chloe Martin', 'Arjun Mehta', 'Hanna Virtanen', 'Diego Santos', 'Leila Farah', 'Peter Novotny', 'Amara Obi', 'Jonas Berg', 'Nina Petrova', 'Felix Braun', 'Rosa Delgado', 'Ethan Cole', 'Maja Kowalska', 'Omar Said', 'Lucy Hart', 'Viktor Horvat', 'Emma Dubois', 'Ravi Patel', 'Tessa Vos', 'Hugo Silva', 'Alice Moretti']
const idOf = (name: string) => `usr_${name.split(' ')[0].toLowerCase()}`
export const demoPeople = { org: 'Acme', admin: true, members: NAMES.map((name) => ({ id: idOf(name), name })) }

let unreadPeople = true
export function demoMembers(): Promise<typeof demoPeople> {
  const asked = new URLSearchParams(window.location.search).get('people')
  if (asked === 'slow') return new Promise(() => {})
  if (asked !== 'unread' || !unreadPeople) return Promise.resolve(demoPeople)
  unreadPeople = false
  return Promise.reject(new Error('unread'))
}

export const DOC = `# Releases

Drafts the release notes each Thursday from what merged, and asks before it tags.

## How we release

- The notes are grouped as CHANGELOG.md groups them.
- Dependency bumps are left out, unless they fix a security issue.
- Nothing is tagged until Igor says so.

## Where things are

- The changelog is \`CHANGELOG.md\` in \`acme/api\`.
- The billing work is in \`acme/billing\`.

## People

- Priya answers for billing.
- Tom answers for the website.

## Lately

- 3.10 went out on 11 December.
- 3.11 is drafted: 23 commits, two of them fixes people asked for.
`

const TEAM = { id: 'T0ACME', name: 'Acme' }
const SAID: Partial<Record<NonNullable<BotSlack['failure']>['code'], string>> = {
  app_limit_reached: "Acme's Slack already has ten apps, the most a free Slack allows. Remove one there, or upgrade Slack.",
  token_expired: "That token has expired. Slack's tokens last twelve hours: make a new one and paste it.",
  not_allowed: "Nobody clicked Allow for Releases. Open Slack's page again. If it says an admin has to approve the app, ask an admin of Acme's Slack, then click Allow.",
  removed_from_slack: "Someone removed Releases from Acme's Slack. Its Slack chats stay readable here.",
}
/** A bot's Slack app by the name the address gives it: a state, or why it failed. */
function slackOf(is: string): BotSlack {
  const code = is as keyof typeof SAID
  const state = (SAID[code] ? (code === 'not_allowed' ? 'awaiting_consent' : 'failed') : is) as BotSlack['state']
  if (is === 'unconnected') return { state: 'none' }
  if (state === 'none') return { state, team: TEAM }
  const click = state === 'awaiting_consent' || state === 'awaiting_approval' || code === 'removed_from_slack'
  return {
    attempt: 'bsa_demo', state, team: TEAM,
    ...(click ? { installUrl: 'https://slack.com/oauth/v2/authorize' } : {}),
    ...(SAID[code] ? { failure: { code, message: SAID[code] } } : {}),
    ...(click || state === 'active' ? { app: { id: 'A0DEMO', name: 'Releases', ...(state === 'active' ? { url: 'https://slack.com/app_redirect?app=A0DEMO' } : {}) } } : {}),
  }
}

const ACCOUNT = { id: 583231, login: 'acme' }
const OWN_APP = { id: 1187001, slug: 'acme-releases', name: 'acme-releases', settingsUrl: 'https://github.com/organizations/acme/settings/apps/acme-releases' }
const REFUSED_MEANWHILE = 'Until then the bot cannot use GitHub in acme.'
const OWN_SAID: Record<BotGitHubFailure['code'], string> = {
  expired: 'GitHub did not hand the app over within the hour. If it is among your GitHub Apps, delete it there, then start again.',
  other_account: 'The app was created in another GitHub account than acme. Delete it on GitHub, then start again.',
  not_as_asked: 'The app is not as we asked GitHub to make it: anyone could install it. Delete it on GitHub, then start again.',
  no_webhook_secret: 'GitHub created the app without a webhook secret, so it could not tell us when the app is removed. Delete it on GitHub, then start again.',
  removed_on_github: `The app was uninstalled on GitHub. Remove it here to go on as OpenComputer or to start again. ${REFUSED_MEANWHILE}`,
  key_rejected: `GitHub does not accept the app's key any more. Remove it here to go on as OpenComputer or to start again. ${REFUSED_MEANWHILE}`,
}
/** A bot's own GitHub App by the name the address gives it: a state, or why it failed. */
function gitHubOf(is: string, account = ACCOUNT): BotGitHub {
  const attempt = { id: 'gha_demo', since: new Date(Date.now() - HOUR).toISOString(), account }
  switch (is) {
    case 'none':
      return { state: is }
    case 'awaiting_creation':
      return { ...attempt, state: is, createUrl: 'https://github.com/settings/apps/new' }
    case 'awaiting_install':
      return { ...attempt, state: is, app: OWN_APP, installUrl: 'https://github.com/apps/acme-releases/installations/new' }
    case 'active':
    case 'suspended':
      return { ...attempt, state: is, app: OWN_APP }
  }
  const code = is as BotGitHubFailure['code']
  return { ...attempt, state: 'failed', failure: { code, message: OWN_SAID[code] }, ...(code === 'expired' ? {} : { app: OWN_APP }) }
}

/** The cards of teammates' bots the page of bots lists; Dana's alone unless the address asks for more. */
export function demoTeamCards(list: string | null): BotCard[] {
  const at = (days: number) => new Date(Date.now() - days * DAY).toISOString()
  const card = (id: string, name: string, who: string, summary: string | null, slack = false): BotCard => {
    const maker = demoPeople.members.find((p) => p.name === who)!
    return { id, name, summary, state: 'published', maker, canUse: [], notice: `${who.split(' ')[0]} can read this chat. ${name} may use what you say with anyone it talks to.`, slack: slack ? { team: TEAM, url: 'https://slack.com/app_redirect?app=A0DEMO' } : null, createdAt: at(12), endedAt: null }
  }
  const danas = card(DANAS, 'Release notes', 'Dana Okafor', 'Knows what went out in each release, and which one has the fix you ask about.', true)
  return list !== 'many' ? [danas] : [
    danas,
    card('cs_demo0team000001', 'On-call', 'Tom Becker', 'Says who is on call, what paged last night and what was done about it.', true),
    card('cs_demo0team000002', 'Customer research and interview notes for the whole product organization', 'Anna Lindqvist', 'Keeps what customers said in interviews and support threads, finds the quotes for a question and says how many people asked for the same thing this quarter.'),
    card('cs_demo0team000003', 'Expenses', 'Mei Tanaka', null),
  ]
}

/** `silent`: no answer comes, or the way to it was lost. */
type Heard = { status: number; body: unknown; silent?: 'never' | 'lost'; rows?: Row[]; gone?: { kind: Row['kind']; id: string }[] }

export function demoPublish(o: {
  published: boolean
  thread: (id: string, title: string, events: ApiEvent[], more: Partial<SessionRow>) => SessionRow
  log: (sid: string, turns: { by: 'me'; input: string; answer: string; at: number; steps?: string[] }[]) => ApiEvent[]
  logs: Record<string, ApiEvent[]>
  uses: BotUse[]
}) {
  const now = Date.now()
  const iso = (at: number) => new Date(at).toISOString()
  const asked = new URLSearchParams(window.location.search)
  const refuse = (status: number, code: string, message: string, more: object = {}): Heard => ({ status, body: { error: { code, message, ...more } } })
  const ok = (body: unknown, rows?: Row[], gone?: Heard['gone']): Heard => ({ status: 200, body, rows, gone })
  const labels = new Map<string, string>()
  const reads = (param: string) => asked.get(param)?.split(',') ?? []
  const long = asked.get('names') === 'long'
  const NAME = long ? 'Release notes, changelogs and everything else that goes out on a Thursday' : 'Releases'

  const used = (kind: BotUse['kind'], id: string, label: string, operation: BotUse['operation'], last: number): BotUse =>
    ({ kind, id, label, operation, first: iso(now - 7 * DAY), last: iso(last), suggested: operation === 'checkout' })
  const LONG = [
    used('repository', '101', 'acme-platform-engineering/customer-facing-billing-and-invoicing-service', 'checkout', now - HOUR),
    used('connection', 'conn_0', 'Google Calendar as igor.novak-the-third@platform-engineering.acme.example', 'call', now - HOUR),
  ]
  const which = asked.get('uses')
  // The column reads it first, then the dialog.
  let unread = which === 'unread' ? 2 : 0
  const uses = which === 'none' ? [] : which === 'long' ? LONG : which !== 'many' ? o.uses : [
    ...['acme/api', 'acme/website', 'acme/billing'].map((r, i) => used('repository', `${101 + i}`, r, 'checkout', now - (2 + 5 * i) * HOUR)),
    ...['Linear as Igor', 'Notion as Igor', 'Sentry as Igor', 'Google Calendar as Igor'].map((a, i) => used('connection', `conn_${i}`, a, 'call', now - (3 + 20 * i) * HOUR)),
    ...['mobile', 'infra', 'docs', 'design-tokens', 'search', 'payments', 'emails', 'admin', 'webhooks', 'sdk-go', 'sdk-python', 'sdk-ruby', 'cli', 'terraform', 'status', 'auth', 'ledger', 'exports', 'reports', 'imports', 'queue', 'scheduler', 'gateway', 'edge', 'assets', 'icons', 'blog', 'careers', 'handbook', 'playground', 'examples', 'fixtures', 'benchmarks'].map((r, i) => used('repository', `${200 + i}`, `acme/${r}`, 'mint', now - (1 + (i % 9)) * DAY)),
  ]
  if (long) uses[0] = { ...uses[0], label: 'acme/a-repository-named-by-someone-who-wanted-its-name-to-say-all-that-it-holds' }
  for (const u of uses) labels.set(`${u.kind}:${u.id}`, u.label)

  const card = (id: string, name: string, more: Partial<Bot>): Bot => ({
    id, name, summary: 'Drafts the release notes each Thursday from what merged, and asks before it tags.', doc: { rev: 4, at: iso(now - 4 * DAY) },
    settings: { model: null, effort: null, speed: null, mode: null } as unknown as Bot['settings'], state: 'private', audience: null, maker: ME, publishedFrom: null, publishedAs: null,
    metadata: {}, cursor: 'b1.0', createdAt: iso(now - 12 * DAY), lastActiveAt: iso(now - 4 * DAY), endedAt: null, ...more,
  })
  const bots = new Map<string, Bot>([
    [PRIVATE, card(PRIVATE, 'Releases', {})],
    ['cs_demo0triage0000', card('cs_demo0triage0000', 'Support triage', { summary: null, createdAt: iso(now - DAY) })],
    [DANAS, card(DANAS, 'Release notes', { state: 'published', audience: 'org', maker: 'usr_dana' })],
  ])
  let grants: BotGrant[] = []
  let slack = slackOf(asked.get('app') ?? 'none')
  let github = gitHubOf(asked.get('own') ?? 'none')
  let rev = 1
  let danasInSlack = true
  // How often an app that waits for Allow was asked about.
  let looked = 0
  let docRev = 4
  let docAsked = 0
  const chats: Conversation[] = []
  const rows: Row[] = []
  const given = (g: Pick<BotGrant, 'kind' | 'id'> & { rights?: BotGrant['rights'] }): BotGrant => ({ kind: g.kind, id: g.id, rights: g.kind === 'repository' ? (g.rights ?? 'read') : 'use', label: labels.get(`${g.kind}:${g.id}`) ?? g.id, name: (labels.get(`${g.kind}:${g.id}`) ?? g.id).split(/ as | · /)[0], available: true, addedBy: ME, addedAt: iso(Date.now()) })
  const chat = (bot: string, sessionId: string, key: string, last: number | null): Conversation => ({ key, botId: bot, sessionId, status: 'idle', needs: [], createdAt: iso(now - 2 * DAY), lastMessageAt: last === null ? null : iso(last) })
  const doc = (id: string, text: string, version: number): Row => ({ kind: 'doc', id, version, trackId: id, sessionId: id, rev: 4, text, spans: [] })

  function make(body: PublishBotBody, version: number, state: 'published' | 'publishing' = 'published'): Row[] {
    const bot = card(PUBLISHED, NAME, { state, audience: body.audience, publishedFrom: PRIVATE, createdAt: iso(Date.now()), lastActiveAt: null })
    bots.set(PUBLISHED, bot)
    if (state === 'published') bots.set(PRIVATE, { ...bots.get(PRIVATE)!, publishedAs: PUBLISHED })
    grants = body.grants.map(given)
    o.logs[PUBLISHED] = []
    o.logs[OWN_CHAT] = []
    chats.push(chat(PUBLISHED, OWN_CHAT, `user:${ME}`, null))
    const at = { version, createdAt: iso(Date.now()), lastActiveAt: iso(Date.now()) }
    return [
      o.thread(PUBLISHED, NAME, [], { ...at, bot: true, published: true, botFromSeq: null, page: { summary: bot.summary!, at: iso(now), replies: [], hiddenAt: null } }),
      o.thread(OWN_CHAT, 'Releases', [], { ...at, parentSession: PUBLISHED, conversation: `user:${ME}` }),
      doc(PUBLISHED, body.doc, version),
    ]
  }

  const need = 'nd_demo0relsbill00'
  const paused = 'nd_demo0relspause0'
  let open = false
  if (o.published) {
    const people = { named: ['usr_dana', 'usr_priya', 'usr_tom'], left: ['usr_dana', 'usr_gone'], none: [] }[asked.get('people') ?? '']
    rows.push(...make({ doc: DOC, docRev: 4, audience: people ? { people } : 'org', grants: [{ kind: 'repository', id: '101', rights: 'read' }] }, rows.length || 1))
    grants[0].addedAt = iso(now - 9 * DAY)
    if (asked.get('grants') === 'none') grants = []
    if (asked.get('grants') === 'many') {
      labels.set('repository:102', long ? 'acme/another-repository-whose-name-goes-on-past-the-end-of-any-row' : 'acme/website').set('repository:104', 'acme/ledger').set('connection:conn_linear', 'Linear as Igor').set('connection:conn_notion', 'Notion as Igor').set('secret:STRIPE_KEY', 'STRIPE_KEY')
      grants.push(
        given({ kind: 'repository', id: '102', rights: 'write' }),
        { ...given({ kind: 'repository', id: '104' }), available: false },
        given({ kind: 'connection', id: 'conn_linear' }),
        { ...given({ kind: 'connection', id: 'conn_notion' }), available: false },
        given({ kind: 'secret', id: 'STRIPE_KEY' }),
      )
    }
    if (asked.get('closed')) {
      const endedAt = iso(now - DAY)
      bots.set(PUBLISHED, { ...bots.get(PUBLISHED)!, endedAt })
      Object.assign(rows.find((r) => r.id === PUBLISHED)!, { doneAt: endedAt })
    }
    const inSlack = asked.get('app') === 'active' ? [
      { who: 'usr_tom', key: 'slack:T0DEMO:D0TOM', at: now - 40 * 60_000, q: 'Did 3.11 go out?', a: 'Not yet. It is tagged on Thursday.' },
      { who: 'usr_mei', key: 'slack:T0DEMO:C0RELEASES:1.1', at: now - 2 * HOUR, q: 'Who fixed the export bug?', a: 'Dana, in a change merged on Monday.' },
    ] : []
    ;[
      ...inSlack,
      { who: 'usr_priya', at: now - 10 * 60_000, q: 'Is the billing fix in 3.11?', a: 'I can’t see `acme/billing`, so I can’t say yet. I’ve asked Igor whether I may read it.' },
      { who: 'usr_tom', at: now - 3 * HOUR, q: 'What goes out on Thursday?', a: '3.11: 23 commits, two of them fixes people asked for. The notes are drafted.' },
      { who: 'usr_mei', at: now - DAY, q: 'What changed in 3.10?', a: 'Search got faster, and exports now carry their time zone.' },
    ].forEach(({ who, at, q, a, ...more }: { who: string; at: number; q: string; a: string; key?: string }, i) => {
      const key = more.key ?? `user:${who}`
      const id = `cs_demo0relschat0${more.key ? `s${i}` : i - inSlack.length}`
      const events = o.log(id, [{ by: 'me', input: q, answer: a, at }])
      o.logs[id] = events.map((e) => (e.type === 'message.received' ? ({ ...e, actor: { id: who, name: demoPeople.members.find((m) => m.id === who)!.name, via: 'app', client: null } }) : e))
      rows.push(o.thread(id, 'Releases', events, { parentSession: PUBLISHED, conversation: key, holder: key.includes(':C0') ? null : who, lastText: a.replace(/`/g, '') }))
      chats.push(chat(PUBLISHED, id, key, at))
    })
    open = true
    labels.set('repository:103', 'acme/billing')
    rows.push({
      kind: 'need', id: need, version: 1, sessionId: PUBLISHED, state: 'open', turnId: null, atSeq: null, atCall: null, what: 'Let Releases read acme/billing?',
      options: [{ label: 'Allow' }, { label: 'No' }], recommend: null, holds: null, answer: null, answeredBy: null, answeredAt: null, createdAt: iso(now - 10 * 60_000),
      proposal: { kind: 'repository', id: '103', name: 'acme/billing', label: 'acme/billing', rights: 'read', audience: 'org', asked: { sessionId: 'cs_demo0relschat00', reason: 'to see whether the billing fix is in 3.11', at: iso(now - 10 * 60_000) } },
    } as unknown as Row)
    if (asked.get('ask') === 'tools') {
      const row = rows[rows.length - 1] as unknown as { what: string; options: object[]; proposal: object }
      const tools = ['list_issues', 'get_issue', 'search_issues', 'create_comment', 'list_releases'].map((name) => ({ name, digest: 'demo' }))
      labels.set('connection:conn_tracker', 'Tracker as Igor')
      Object.assign(row, { what: 'Let Releases use Tracker as Igor?', options: [{ label: 'Allow' }, { label: 'No' }] })
      Object.assign(row.proposal, { kind: 'connection', id: 'conn_tracker', name: 'Tracker', label: 'Tracker as Igor', rights: 'use', tools })
    }
    if (asked.get('ask') === 'write') {
      const row = rows[rows.length - 1] as unknown as { proposal: object }
      Object.assign(row, { what: "Let Releases push to acme/billing, and open, approve and merge pull requests there, as far as its branch rules allow? Anyone who can talk to it can ask it to. What it pushes runs that repository's CI with its secrets, and a person's thread may run it later.", options: [{ label: 'Allow' }, { label: 'No' }] })
      Object.assign(row.proposal, { rights: 'write' })
    }
    if (asked.get('ask') === 'secret') {
      const row = rows[rows.length - 1] as unknown as { proposal: object }
      labels.set('secret:STRIPE_KEY', 'STRIPE_KEY')
      Object.assign(row, { what: 'Releases asks you for the secret STRIPE_KEY. Anyone who can talk to it can get the value out of it, so give it one made for this bot, which reaches no more than it needs.', options: [{ label: 'Give it' }, { label: 'No' }] })
      Object.assign(row.proposal, { kind: 'secret', id: 'STRIPE_KEY', name: 'STRIPE_KEY', label: 'STRIPE_KEY', rights: 'use' })
    }
    if (asked.get('ask') === 'schedule') {
      const input = 'Draft the release notes from what merged since the last release'
      const at = iso(now - 5 * HOUR)
      rows.pop()
      rows.push(
        { kind: 'schedule', id: 'sch_demo0relsnotes0', version: 1, sessionId: PUBLISHED, action: { type: 'turn' }, overlap: 'skip', when: { type: 'cron', cron: '0 9 * * 4', timezone: 'Europe/London' }, input, status: 'paused', statusBy: null, statusReason: 'failures', nextAt: null, endsAt: null, lastRun: null, createdBy: { kind: 'user', id: ME }, createdAt: at, updatedAt: at, endedAt: null } as unknown as Row,
        {
          kind: 'need', id: paused, version: 1, sessionId: PUBLISHED, state: 'open', turnId: null, atSeq: null, atCall: null, options: [{ label: 'Resume' }, { label: 'Stop it' }], recommend: null, holds: null, answer: null, answeredBy: null, answeredAt: null, createdAt: at,
          what: `Paused after 3 failed runs in a row: "${input}". The repository acme/api could not be checked out, as the GitHub App no longer reaches it.`,
        } as unknown as Row,
      )
    }
  }

  const answered = (r: Row | undefined, version: number, option: number): Row[] =>
    r ? [{ ...r, version, state: 'answered', answer: { option }, answeredAt: iso(Date.now()) } as unknown as Row] : []

  if (asked.get('access'))
    o.logs[DANAS_CHAT] = o.log(DANAS_CHAT, [{ by: 'me', input: 'Which release has the export fix?', answer: '3.10, which went out on 11 December. Exports now carry their time zone.', at: now - 2 * DAY }])

  const cardOf = ({ id, name, summary, state, maker: by, createdAt, endedAt }: Bot): BotCard => {
    const maker = demoPeople.members.find((p) => p.id === by)!
    const canUse: BotCard['canUse'] = grants.map(({ kind, name: label, rights, available }) => ({ kind, label, rights, available }))
    const inSlack = slack.state === 'active' && slack.app?.url ? { team: slack.team!, url: slack.app.url } : null
    return { id, name, summary, state, maker, canUse, notice: `${maker.name.split(' ')[0]} can read this chat. ${name} may use what you say with anyone it talks to.`, slack: inSlack, createdAt, endedAt }
  }

  /** The answer to a read or a write of a bot; undefined for another path. */
  function api(method: string, url: URL, body: Record<string, unknown> = {}, next: () => number = () => 1): Heard | undefined {
    const path = url.pathname
    if (method === 'GET' && path === '/bots/cards') {
      const own = [...bots.values()].filter((b) => b.maker === ME && b.state === 'published').map(cardOf)
      return ok({ cards: [...own, ...demoTeamCards(asked.get('list'))], nextCursor: null })
    }
    const what = /^\/bots(?:\/[^/]+(?:\/(grants|uses|slack|github))?)?$/.exec(path)
    if (what && method === 'GET') {
      const read = what[1] ?? 'bot'
      if (reads('waits').includes(read)) return { ...ok(null), silent: 'never' }
      if (reads('fails').includes(read)) return refuse(503, 'unavailable', 'It could not be read just now.')
    }
    if (method === 'GET' && path === '/bots') return ok({ bots: [...bots.values()].filter((b) => b.maker === ME), nextCursor: null })
    const reply = /^\/(?:work|bots\/[^/]+)\/needs\/([^/]+)\/answer$/.exec(path)
    if (reply && reply[1] === paused) {
      const version = next()
      return ok({ version }, answered(rows.find((r) => r.id === paused), version, body.option as number))
    }
    if (reply && reply[1] === need && open) {
      if (asked.get('ask') === 'stale') return refuse(409, 'refused', 'It asked before who can talk to it changed.', { reason: 'stale' })
      open = false
      const version = next()
      const option = (body.option as number | undefined) ?? 1
      if (option === 0) {
        grants = [...grants, given(asked.get('ask') === 'tools' ? { kind: 'connection', id: 'conn_tracker' } : { kind: 'repository', id: '103' })]
        rev++
      }
      return ok({ version }, answered(rows.find((r) => r.id === need), version, option))
    }
    const thread = /^\/work\/threads\/([^/]+)$/.exec(path)
    if (thread && thread[1] === DANAS) return refuse(404, 'session_not_found', 'There is no such session.')
    if (thread && thread[1] === DANAS_CHAT) return ok({ rows: [o.thread(DANAS_CHAT, 'Releases', o.logs[DANAS_CHAT] ?? [], { version: next(), parentSession: DANAS, conversation: `user:${ME}`, owner: { id: 'usr_dana', name: 'Dana Okafor' } as SessionRow['owner'] })] })
    if (method === 'GET' && path === `/work/threads/${PRIVATE}/doc`) {
      if (asked.get('doc') === 'unread' && !docAsked++) return refuse(503, 'unavailable', 'The Doc could not be read.')
      return ok({ doc: { ...doc(PRIVATE, `${DOC}- 3.12 is planned for January.\n`, next()), rev: docRev } })
    }
    const m = /^\/bots\/([^/]+)(?:\/([^/]+)(?:\/([^/]+)\/?(.*))?)?$/.exec(path)
    const bot = m && bots.get(m[1])
    if (!m || !bot) return undefined
    const [, id, part, a, b] = m
    if (!part) {
      if (method === 'PATCH') {
        if (body.name === 'refused') return refuse(503, 'unavailable', 'It could not be changed just now.')
        bots.set(id, { ...bot, name: (body.name as string | undefined) ?? bot.name, audience: (body.audience as BotAudience | undefined) ?? bot.audience })
        const row = rows.find((r) => r.kind === 'session' && r.id === id)
        if (body.name && row) return ok(bots.get(id), [Object.assign(row, { title: body.name, version: next() })])
      }
      if (method === 'DELETE' && bot.state === 'publishing') {
        bots.delete(id)
        return ok(undefined, [], [{ kind: 'session', id }])
      }
      return method === 'DELETE' ? undefined : ok(bots.get(id))
    }
    if (part === 'card') {
      if (id === DANAS && asked.get('access') === 'removed') return refuse(404, 'not_found', 'There is no such bot.')
      if (id !== DANAS) return ok(cardOf(bot))
      return ok({ ...demoTeamCards(null)[0], ...(danasInSlack ? {} : { slack: null }), canUse: [{ kind: 'repository', label: 'acme/api', rights: 'read', available: true }, { kind: 'connection', label: 'Linear', rights: 'use', available: true }] } satisfies BotCard)
    }
    if (part === 'uses' && unread) {
      unread--
      return refuse(503, 'unavailable', 'What it has used could not be read.')
    }
    if (part === 'uses') return ok({ uses: id === PRIVATE ? uses : [], nextCursor: null, observedSince: iso(now - 8 * DAY) })
    if (part === 'conversations' && method === 'GET' && !a) return ok({ conversations: id === PUBLISHED ? [...chats].sort((x, y) => (y.lastMessageAt ?? '').localeCompare(x.lastMessageAt ?? '')) : [], nextCursor: null })
    if (part === 'conversations' && method === 'GET' && a === 'me')
      return id === DANAS && o.logs[DANAS_CHAT] ? ok(chat(DANAS, DANAS_CHAT, `user:${ME}`, now - 2 * DAY)) : refuse(404, 'conversation_not_found', 'You have not talked to it yet.')
    if (part === 'conversations' && method === 'PUT' && id === DANAS) {
      if (asked.get('access') === 'removed') return refuse(409, 'refused', 'You can no longer write to this bot. What was said here stays yours to read.', { reason: 'not_in_audience' })
      o.logs[DANAS_CHAT] ??= []
      return ok(chat(DANAS, DANAS_CHAT, `user:${ME}`, null))
    }
    if (part === 'grants' && id === PUBLISHED) {
      if (method !== 'GET' && Number(body.rev ?? url.searchParams.get('rev')) !== rev) return refuse(409, 'conflict', 'What it can use changed meanwhile.')
      if (method === 'PUT') grants = [...grants.filter((g) => g.id !== b), given({ kind: a as BotGrant['kind'], id: b, rights: body.rights as BotGrant['rights'] | undefined })]
      if (method === 'DELETE') grants = grants.filter((g) => g.id !== b)
      if (method !== 'GET') rev++
      const closes = method === 'PUT' && a === 'secret' && open
      if (closes) open = false
      const notice = [
        ...(method === 'DELETE' && a === 'repository' ? ['Commits the bot has not pushed to this repository will be lost.'] : []),
        ...(method !== 'GET' && a === 'repository' && body.rights !== 'write' && asked.get('ended') === 'no' ? ["GitHub did not confirm that the bot's token for this repository has ended. It may work until it expires, within an hour."] : []),
      ].join(' ')
      return ok({ grants, rev, ...(notice ? { notice } : {}) }, closes ? answered(rows.find((r) => r.id === need), next(), 0) : [])
    }
    if (part === 'slack') {
      if (id === DANAS && method === 'DELETE') {
        if (asked.get('gone') === 'no') return { ...ok(null), silent: 'lost' }
        danasInSlack = false
        return asked.get('gone') === 'left' ? ok({ app: { id: 'A0DEMO', name: 'Release notes' }, message: 'It is yours to delete.' }) : { status: 204, body: null }
      }
      // Its owner's to read.
      if (bot.maker !== ME) return refuse(404, 'not_found', 'There is no such bot.')
      if (method === 'POST') {
        if (!/^xoxe\.xox[bp]-[\w-]+$/.test(String(body.configurationToken))) return refuse(400, 'invalid_request', 'configurationToken is not valid.', { field: 'configurationToken' })
        if (asked.get('made') === 'slow') return { ...ok(null), silent: 'never' }
        slack = slackOf(asked.get('made') ?? 'awaiting_consent')
        looked = 1
        return { status: 201, body: slack }
      }
      if (method === 'DELETE') {
        if (asked.get('gone') === 'no') return { ...ok(null), silent: 'lost' }
        slack = slackOf('none')
        return { status: 204, body: null }
      }
      if (slack.state === 'awaiting_consent' && looked++) slack = slackOf('active')
      return ok(slack)
    }
    if (part === 'github') {
      if (method === 'GET') return ok(bot.maker === ME ? github : { state: 'none' })
      if (method === 'DELETE') {
        const how = (asked.get('left') ?? 'uninstalled') as BotGitHubLeft['github']
        const here = 'It is removed here, and the bot no longer uses it.'
        const message = {
          uninstalled: `acme-releases is no longer installed. The app itself is yours, to keep or to delete: ${OWN_APP.settingsUrl}`,
          pending: `${here} GitHub did not answer when we uninstalled it, so we try again. You can also delete it yourself: ${OWN_APP.settingsUrl}`,
          manual: `${here} GitHub did not let us uninstall it. Delete it there: ${OWN_APP.settingsUrl}`,
          none: `We hold no key to acme-releases, so we did not uninstall it, and never asked anyone to install it. It is yours to delete: ${OWN_APP.settingsUrl}`,
        }[how]
        const app = 'app' in github ? github.app : undefined
        github = gitHubOf('none')
        return ok((app ? { removed: true, github: how, app, message } : { removed: true, github: 'none', message: 'If you created the app on GitHub, it is yours to delete there, among your GitHub Apps.' }) satisfies BotGitHubLeft)
      }
      const accounts = [ACCOUNT, { id: 583232, login: 'acme-labs' }]
      const starts = asked.get('start')
      if (starts === 'unconnected') return refuse(409, 'refused', 'Connect GitHub to the organization first.', { reason: 'github_not_connected' })
      if (starts === 'reconnect') return refuse(409, 'refused', "The organization's GitHub connection to acme is from before a bot could have its own app. Connect GitHub again, then start here.", { reason: 'github_reconnect' })
      if (starts === 'two' && body.account === undefined) return refuse(409, 'refused', 'Say which GitHub account the app is for.', { reason: 'account_ambiguous', accounts })
      github = gitHubOf('awaiting_creation', accounts.find((a) => a.id === body.account))
      return { status: 201, body: github }
    }
    if (part === 'publish' && method === 'POST') {
      const to = body as unknown as PublishBotBody
      if (asked.get('publish') === 'refused' && to.grants.some((g) => g.id === '101'))
        return refuse(404, 'not_found', "You have no such connection, or the organization's GitHub App does not reach the repository.", { grant: { kind: 'repository', id: '101' } })
      const account = to.grants.find((g) => g.kind === 'connection')
      if (asked.get('publish') === 'admin' && account && to.audience === 'org')
        return refuse(403, 'forbidden', 'Only an organization admin can let a bot for everyone use a connection.', { reason: 'owner_cannot_give', grant: { kind: account.kind, id: account.id } })
      if (asked.get('publish') === 'slow' || asked.get('publish') === 'lost') return { ...ok(null), silent: asked.get('publish') === 'slow' ? 'never' : 'lost' }
      if (asked.get('publish') === 'moved' && to.docRev === docRev && docRev === 4) {
        docRev = 5
        // The feed has not brought it yet: the dialog asks for it.
        return refuse(409, 'conflict', "The bot's Doc has changed since docRev.", { reason: 'rev_moved', rev: docRev })
      }
      if (asked.get('publish') === 'already') return refuse(409, 'refused', 'This bot is published already. Change the published one, or send a name to publish a second.', { reason: 'already_published', bot: PUBLISHED })
      const version = next()
      if (asked.get('publish') === 'half' && !bots.has(PUBLISHED)) {
        const rows = make(to, version, 'publishing').filter((r) => r.id !== OWN_CHAT)
        return { ...refuse(503, 'unavailable', 'Its accounts could not be read just now.', { bot: PUBLISHED }), rows }
      }
      const made = make(to, version)
      return { status: 201, body: bots.get(PUBLISHED), rows: made }
    }
    return undefined
  }
  if (asked.get('plans')) {
    const at = iso(now - 9 * DAY)
    rows.push({ kind: 'schedule', id: 'sch_demo0relsplan00', version: 1, sessionId: PRIVATE, action: { type: 'turn' }, overlap: 'skip', when: { type: 'cron', cron: '0 9 * * 4', timezone: 'Europe/London' }, input: 'Draft the release notes from what merged since the last release', status: 'active', statusBy: null, statusReason: null, nextAt: iso(now + 2 * DAY), endsAt: null, lastRun: null, createdBy: { kind: 'user', id: ME }, createdAt: at, updatedAt: at, endedAt: null } as unknown as Row)
  }
  return { rows: [doc(PRIVATE, asked.get('doc') === 'empty' ? '' : DOC, 1), ...rows], api }
}
