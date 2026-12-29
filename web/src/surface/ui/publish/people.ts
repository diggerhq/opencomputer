import { useQuery } from '@tanstack/react-query'
import { useSurface } from '../../hooks'

/** The members of the reader's organization, and its name; null until read, or where the host cannot say. */
export function usePeople() {
  const { host } = useSurface()
  const q = useQuery({
    queryKey: ['surface', 'people'],
    queryFn: () => host.people?.() ?? null,
    staleTime: 60_000,
    retry: false,
  })
  return q.data ?? null
}

export type People = NonNullable<ReturnType<typeof usePeople>>
