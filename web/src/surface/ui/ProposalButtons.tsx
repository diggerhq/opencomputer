import type { ProposalRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'

// Accept or dismiss a track agent's proposal.

export function ProposalButtons({ p }: { p: ProposalRow }) {
  const surface = useSurface()
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => surface.accept(p.id)}>
        Accept
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={() => surface.dismissProposal(p.id)}
      >
        Dismiss
      </Button>
    </>
  )
}
