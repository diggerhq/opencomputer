import { ArrowLeft, ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { goBack } from '../phone/nav'

// On a phone, opening a thread steps the list aside. This brings it back,
// at a thumb-sized target. Hidden while the list is already on screen, so
// it never sits on the composer. In the phone's own layout it is the way
// back, as the browser's button would go.
export function BackToList() {
  const surface = useSurface()
  const listHidden = useS((s) => s.listHidden)
  const phone = useIsPhone()
  if (phone)
    return (
      <Button type="button" variant="ghost" className="-mr-1 -ml-3 inline-flex size-11 shrink-0" aria-label="Back" onClick={() => goBack(surface)}>
        <ChevronLeft className="size-5" />
      </Button>
    )
  if (!listHidden) return null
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
