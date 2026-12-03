import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useS, useSurface } from '../hooks'

// On a phone, opening a thread steps the list aside. This brings it back,
// at a thumb-sized target. Hidden while the list is already on screen, so
// it never sits on the composer.
export function BackToList() {
  const surface = useSurface()
  const listHidden = useS((s) => s.listHidden)
  if (!listHidden) return null
  return (
    <Button
      type="button"
      variant="ghost"
      data-phone-only=""
      className="inline-flex size-11 shrink-0"
      aria-label="Back to threads"
      onClick={() => {
        if (window.matchMedia('(max-width: 700px)').matches) surface.showList()
        else surface.toggleList()
      }}
    >
      <ArrowLeft className="size-5" />
    </Button>
  )
}
