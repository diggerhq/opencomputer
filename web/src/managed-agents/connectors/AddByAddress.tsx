import { useId, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ApiError } from '@/api/client'
import { Field, Input } from '@/components/form'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { addConnector, type Connector } from './api'

const sameAddress = (a: string, b: string) => {
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return false
  }
}

/** A tool server by its address, once for the organization. `onAdded` goes on to the person's own account. */
export function AddByAddress({
  org,
  known,
  onAdded,
  onClose,
}: {
  org: string
  /** What the organization has already: the same address is not added twice. */
  known: Connector[]
  onAdded: (connector: Connector) => Promise<unknown>
  onClose: () => void
}) {
  const id = useId()
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const already = known.find((c) => sameAddress(c.url, url.trim()))
  // The same words sent again find what the first try made.
  const retry = useRef({ of: '', key: '' })
  const add = useMutation({
    mutationFn: async (withKey: boolean) => {
      if (already) return onAdded(already)
      const body = {
        name: name.trim(),
        url: url.trim(),
        ...(withKey ? { auth: 'header' as const } : {}),
      }
      const of = JSON.stringify(body)
      if (retry.current.of !== of)
        retry.current = { of, key: crypto.randomUUID() }
      return onAdded(await addConnector(body, retry.current.key))
    },
  })
  const { error } = add
  const reason = error instanceof ApiError ? error.type : undefined
  // The service signs people in in a way that is not possible here; it may still take a key.
  const keyInstead =
    reason === 'sign_in_not_supported' || reason === 'server_not_supported'
  const said = !error
    ? undefined
    : reason === 'server_unreachable'
      ? 'Nothing answered there as a tool server. Check the address with whoever runs the service.'
      : reason === 'sign_in_not_supported'
        ? 'This service signs people in on its own site, which isn’t possible here yet. If it also gives out keys, you can use one.'
        : error.message
  const field = error instanceof ApiError ? error.details?.field : undefined
  const atName = field === 'name'
  const atAddress = field === 'url' || !!reason?.startsWith('server_')
  const ready = !!url.trim() && (!!already || !!name.trim())
  const change = (set: (value: string) => void) => (value: string) => {
    add.reset()
    set(value)
  }
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready && !add.isPending) add.mutate(false)
      }}
    >
      <TaskHead title="Add a tool by its address">
        For a service that isn’t in the list. You add it once for {org}; each
        person then signs in with their own account.
      </TaskHead>
      <TaskBody className="space-y-4 px-5 py-4">
        <Field
          label="Name"
          htmlFor={`${id}-name`}
          error={atName ? said : undefined}
        >
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(e) => change(setName)(e.target.value)}
            placeholder="Sentry"
            autoComplete="off"
            aria-invalid={atName || undefined}
            className="phone:h-11"
          />
        </Field>
        <Field
          label="Address"
          htmlFor={`${id}-url`}
          description={
            already
              ? `${org} has this one already, as ${already.name}. You go on to connect your account to it.`
              : 'The address the service gives for connecting AI tools. It starts with https://.'
          }
          error={atAddress ? said : undefined}
        >
          <Input
            id={`${id}-url`}
            value={url}
            onChange={(e) => change(setUrl)(e.target.value)}
            placeholder="https://mcp.sentry.dev/mcp"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            aria-invalid={atAddress || undefined}
            className="phone:h-11 text-meta font-mono"
          />
        </Field>
        {keyInstead ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={add.isPending}
            onClick={() => add.mutate(true)}
          >
            Use a key instead
          </Button>
        ) : null}
      </TaskBody>
      <TaskFoot
        note="Next you sign in there, then pick its tools and where they work."
        error={atName || atAddress ? undefined : said}
      >
        <Button type="button" size="choice" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="choice" disabled={!ready || add.isPending}>
          {add.isPending ? <Spinner /> : null}
          Continue to sign in
        </Button>
      </TaskFoot>
    </form>
  )
}
