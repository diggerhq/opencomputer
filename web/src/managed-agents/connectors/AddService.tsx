import { useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { Input } from '@/components/form'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { AddByAddress } from './AddByAddress'
import { CatalogueLogo } from './CatalogueLogo'
import {
  addFromCatalogue,
  listCatalogue,
  type CatalogueService,
  type Connector,
} from './api'

const plain = (text: string) =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')

/**
 * A service from the platform's catalogue, by its name, or any other by its address. Each is added once
 * for the organization; `onAdded` goes on to the person's own account at it.
 */
export function AddService({
  org,
  known,
  onAdded,
  onByAddress,
  onClose,
}: {
  org: string
  /** What the organization has already: a service is not added twice. */
  known: Connector[]
  onAdded: (connector: Connector) => Promise<unknown>
  onByAddress: () => void
  onClose: () => void
}) {
  const id = useId()
  const catalogue = useQuery({
    queryKey: ['connectors', 'catalogue'],
    queryFn: listCatalogue,
    staleTime: 5 * 60_000,
  })
  const [query, setQuery] = useState('')
  const shown = useMemo(() => {
    const words = plain(query)
    return (catalogue.data ?? []).filter(
      (service) => !words || plain(service.name).includes(words),
    )
  }, [catalogue.data, query])
  // The same service tried again after it failed finds what the first try made.
  const keys = useRef(new Map<string, string>())
  const add = useMutation({
    mutationFn: async (service: CatalogueService) => {
      const there = known.find(
        (c) => c.id === service.connector || c.catalogue === service.id,
      )
      if (there) return onAdded(there)
      const key = keys.current.get(service.id) ?? crypto.randomUUID()
      keys.current.set(service.id, key)
      return onAdded(await addFromCatalogue(service.id, key))
    },
  })

  // Where the platform has no catalogue, a service is added by its address.
  if (catalogue.isSuccess && !catalogue.data.length)
    return (
      <AddByAddress
        org={org}
        known={known}
        onAdded={onAdded}
        onClose={onClose}
      />
    )

  return (
    <>
      <TaskHead title="Add a service">
        Add it once for {org}; each person then signs in with their own account.
      </TaskHead>
      <div className="px-5 pb-3">
        <div className="relative">
          <Search
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
          />
          <Input
            id={`${id}-search`}
            value={query}
            onChange={(e) => {
              add.reset()
              setQuery(e.target.value)
            }}
            placeholder="Search services"
            aria-label="Search services"
            autoComplete="off"
            spellCheck={false}
            className="phone:h-11 pl-8"
          />
        </div>
      </div>
      <TaskBody>
        {catalogue.isPending ? (
          <div
            role="status"
            aria-label="Reading the services"
            className="space-y-3 px-5 py-4"
          >
            {['w-24', 'w-32', 'w-20'].map((width) => (
              <Skeleton key={width} className={`h-4 ${width}`} />
            ))}
          </div>
        ) : catalogue.isError ? (
          <div className="px-5 py-4 text-sm">
            <p>The list of services couldn’t be read.</p>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void catalogue.refetch()}
            >
              Try again
            </Button>
          </div>
        ) : shown.length ? (
          <ul className="divide-y" aria-label="Services">
            {shown.map((service) => {
              const pending = add.isPending && add.variables.id === service.id
              return (
                <li key={service.id}>
                  <Pressable
                    disabled={add.isPending}
                    onClick={() => add.mutate(service)}
                    className="hover:bg-muted/60 flex w-full items-center justify-between gap-3 px-5 py-2.5 text-left text-sm disabled:opacity-60"
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="flex size-6 shrink-0 items-center justify-center">
                        <CatalogueLogo service={service.id} />
                      </span>
                      <span className="truncate">{service.name}</span>
                    </span>
                    {pending ? (
                      <Spinner />
                    ) : service.connector ? (
                      <span className="text-muted-foreground text-xs">
                        Added
                      </span>
                    ) : null}
                  </Pressable>
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-muted-foreground px-5 py-4 text-sm text-pretty">
            No service called that. If it has a tool server, add it by its
            address.
          </p>
        )}
      </TaskBody>
      <TaskFoot
        note="Next you sign in there, then pick its tools and where they work."
        error={add.error?.message}
      >
        <Button type="button" size="choice" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          size="choice"
          variant="outline"
          onClick={onByAddress}
        >
          Add by address
        </Button>
      </TaskFoot>
    </>
  )
}
