import { useQuery } from '@tanstack/react-query'
import { useSurface } from '../../hooks'

/** The members of the reader's organization, and whether they could be read. `on`: whether they are wanted. */
export function useMembers(on = true) {
  const { host } = useSurface()
  const q = useQuery({
    queryKey: ['surface', 'people'],
    queryFn: () => host.people?.() ?? null,
    staleTime: 60_000,
    retry: false,
    enabled: on,
  })
  return {
    people: q.data ?? null,
    /** They could not be read, or the host cannot say. */
    unread: !q.data && !q.isLoading,
    again: () => void q.refetch(),
  }
}

/** The members of the reader's organization, and its name; null until read, or where they cannot be. */
export const usePeople = (on = true) => useMembers(on).people

export type People = NonNullable<ReturnType<typeof usePeople>>
