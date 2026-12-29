import type { ProposalRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'

// Accept or dismiss a change to a Doc; one that can't be read, or no longer holds, can only be dismissed.

export function ProposalButtons({
  p,
  accept,
}: {
  p: ProposalRow
  accept: boolean
}) {
  const surface = useSurface()
  return (
    <>
      {accept && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => surface.accept(p.id)}
        >
          Accept
        </Button>
      )}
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
