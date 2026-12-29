import { Fragment, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { SearchField } from '@/components/search-field'
import { TickRow } from '@/components/tick-row'
import { plural } from '@/managed-agents/connectors/accounts'
import { agoInWords, type Used } from '../bot-uses'
import { when } from '../day-label'
import { I } from '../icons'
import { AddAccount } from './AddAccount'
import { groupsOf, keyOf, type Entry } from './publish-form'
import { WriteWarning } from './WriteWarning'

// More than these are grouped, with a field to find in them.
const FEW = 8
const ACCOUNTS_SHOWN = 2

const seen = (u: Used) =>
  u.kind === 'connection'
    ? `Used ${agoInWords(u.last)}`
    : u.checkedOut
      ? `Checked out by this bot · last ${agoInWords(u.last)}`
      : `Given a token ${agoInWords(u.last)}, never checked out`

/** "Linear as Dana" acts in Linear. */
const serviceOf = (label: string) => label.split(/ as | · /)[0]

export function UsesPart({
  bot,
  used,
  added,
  since,
  unread,
  reading,
  ticked,
  onTick,
  writes,
  onWrite,
  onAdd,
  refused,
}: {
  bot: string
  used: Used[]
  added: Entry[]
  since: string | null
  /** Reads again what could not be read; null when all that was asked for is here. */
  unread: (() => void) | null
  /** There is more of it still to come. */
  reading: boolean
  ticked: (e: Entry | Used) => boolean
  onTick: (e: Entry, on: boolean) => void
  /** The repositories it may write to, by key. */
  writes: ReadonlySet<string>
  onWrite: (e: Entry, on: boolean) => void
  onAdd: (e: Entry) => void
  refused: { key: string; why: string } | null
}) {
  const [find, setFind] = useState('')
  const [accountsOpen, setAccountsOpen] = useState(false)
  const [tokensOpen, setTokensOpen] = useState(false)
  const many = used.length > FEW

  const row = (e: Entry | Used) => {
    const on = ticked(e)
    const key = keyOf(e)
    const repository = on && e.kind === 'repository'
    const tick = (
      <TickRow
        key={key}
        checked={on}
        onChange={(next) => onTick(e, next)}
        icon={e.kind === 'repository' ? I.repo : I.connection}
        title={
          <>
            <span className="min-w-0 truncate font-medium">{e.label}</span>
            {repository && !writes.has(key) ? (
              <span className="text-muted-foreground text-xs">read only</span>
            ) : null}
          </>
        }
        error={refused?.key === key ? refused.why : undefined}
      >
        {'last' in e ? seen(e) : 'Added by you'}
        {on && e.kind === 'connection' ? (
          <span className="text-status-pending block">
            It would act as you in {serviceOf(e.label)} for everyone it talks
            to.
          </span>
        ) : null}
      </TickRow>
    )
    if (!repository) return tick
    return (
      <Fragment key={key}>
        {tick}
        <div className="pl-7">
          <TickRow
            checked={writes.has(key)}
            onChange={(next) => onWrite(e, next)}
            title={
              <span>
                Let it write there too
                <span className="sr-only">: {e.label}</span>
              </span>
            }
          >
            {writes.has(key) ? <WriteWarning /> : null}
          </TickRow>
        </div>
      </Fragment>
    )
  }

  const head = (title: string, n: number) => (
    <h4 className="text-muted-foreground px-2 pt-2 pb-0.5 text-xs font-medium">
      {title} · {n}
    </h4>
  )
  const more = (label: string, open: () => void) => (
    <Pressable
      type="button"
      className="text-muted-foreground hover:text-foreground phone:min-h-11 min-h-8 w-full rounded-md px-2 text-left text-xs"
      onClick={open}
    >
      {label}
    </Pressable>
  )

  const { checkedOut, accounts, tokenOnly } = groupsOf(used)
  // What is ticked or refused is never behind a line.
  const shows = (e: Used) => ticked(e) || refused?.key === keyOf(e)
  const words = find.trim().toLowerCase()
  const found = used.filter((u) => u.label.toLowerCase().includes(words))
  const accountsShown = accounts.filter(
    (a, i) => accountsOpen || i < ACCOUNTS_SHOWN || shows(a),
  )
  const tokensShown = tokenOnly.filter((t) => tokensOpen || shows(t))
  const accountsLeft = accounts.length - accountsShown.length
  const tokensLeft = tokenOnly.length - tokensShown.length

  return (
    <>
      {many ? (
        <>
          <SearchField
            className="mx-2 mb-1"
            label={`Find in the ${used.length} things it has used`}
            value={find}
            onChange={setFind}
          />
          {words ? (
            <>
              {found.map(row)}
              {found.length ? null : (
                <p className="text-muted-foreground px-2 py-1.5 text-xs">
                  It has used nothing by that name.
                </p>
              )}
            </>
          ) : (
            <>
              {checkedOut.length
                ? head('Checked out by this bot', checkedOut.length)
                : null}
              {checkedOut.map(row)}
              {accounts.length
                ? head('Accounts it acted through', accounts.length)
                : null}
              {accountsShown.map(row)}
              {accountsLeft
                ? more(`Show ${plural(accountsLeft, 'more account')}`, () =>
                    setAccountsOpen(true),
                  )
                : null}
              {tokensShown.map(row)}
              {tokensLeft
                ? more(
                    `Show ${plural(tokensLeft, 'repository', 'repositories')} it was only given a token for`,
                    () => setTokensOpen(true),
                  )
                : null}
            </>
          )}
        </>
      ) : (
        used.map(row)
      )}
      {added.map(row)}
      {unread ? (
        <p role="alert" className="px-2 py-1.5 text-xs text-pretty">
          {used.length
            ? 'The rest of what it has used could not be read.'
            : 'What it has used could not be read.'}{' '}
          <Button variant="link" size="xs" onClick={unread}>
            Try again
          </Button>
        </p>
      ) : reading ? (
        <p role="status" className="text-muted-foreground px-2 py-1.5 text-xs">
          Reading the rest of what it has used…
        </p>
      ) : used.length || added.length ? null : (
        <div className="mx-2 rounded-lg border border-dashed px-3 py-3">
          <p className="text-sm">Nothing yet, and that’s fine.</p>
          <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
            We haven’t seen this bot use anything. It starts with nothing; when
            it needs something it asks you, and you say yes or no.
          </p>
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <AddAccount
          bot={bot}
          have={new Set([...used, ...added].map(keyOf))}
          onAdd={onAdd}
        />
        {used.length && since ? (
          <span className="text-muted-foreground phone:px-2 text-xs">
            Seen since {when(since)}, when we began keeping track.
          </span>
        ) : null}
      </div>
    </>
  )
}
