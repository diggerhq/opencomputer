import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'

// On a phone the list covers the page, and the only way back was a small
// icon. This is the way back, at a thumb-sized target.
export function BackToList() {
  const surface = useSurface()
  return (
    <Button
      type="button"
      variant="ghost"
      data-phone-only=""
      className="inline-flex size-11 shrink-0"
      aria-label="Back to threads"
      onClick={() => surface.toggleList()}
    >
      <ArrowLeft className="size-5" />
    </Button>
  )
}
