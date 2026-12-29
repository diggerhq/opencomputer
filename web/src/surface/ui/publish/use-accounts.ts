import { useQuery } from '@tanstack/react-query'
import { SERVICES } from '@/managed-agents/connectors/services'
import { useSurface } from '../../hooks'
import type { Entry } from './publish-form'

/** The person's own accounts, which they may give a bot of theirs. Read when `wanted`. */
export function useAccounts(bot: string, wanted: boolean) {
  const surface = useSurface()
  return useQuery({
    queryKey: ['surface', 'accounts-to-give', bot],
    queryFn: async (): Promise<Entry[]> => {
      const read = await Promise.allSettled(
        SERVICES.map((s) => surface.connectionOptions(bot, s.id)),
      )
      // One service that cannot be read does not hide the others; none read is a failure.
      if (read.every((r) => r.status === 'rejected'))
        throw new Error('Your accounts could not be read.')
      return read.flatMap((r) =>
        r.status === 'fulfilled'
          ? (r.value.connections ?? []).map((c) => ({
              kind: 'connection' as const,
              id: c.id,
              label: `${r.value.name} · ${c.displayName ?? c.label}`,
            }))
          : [],
      )
    },
    enabled: wanted,
    retry: false,
  })
}
