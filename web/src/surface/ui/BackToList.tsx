import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { goBack } from '../phone/nav'

// A phone's way back, at a thumb-sized target.
export function BackToList() {
  const surface = useSurface()
  return (
    <Button type="button" variant="ghost" className="-mr-1 -ml-3 inline-flex size-11 shrink-0" aria-label="Back" onClick={() => goBack(surface)}>
      <ChevronLeft className="size-5" />
    </Button>
  )
}
