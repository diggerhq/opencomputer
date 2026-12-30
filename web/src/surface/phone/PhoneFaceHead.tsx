import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { goBack } from './nav'

/** The head of a bot's Settings, or About, on a phone: a screen of its own over the bot's chat. */
export function PhoneFaceHead({ title }: { title: string }) {
  const surface = useSurface()
  return (
    <header className="flex h-12 flex-none items-center px-1 select-none">
      <Button
        variant="ghost"
        size="icon-touch"
        aria-label="Back"
        onClick={() => goBack(surface)}
      >
        <ChevronLeft className="size-5" />
      </Button>
      <h1 className="text-strong text-reading min-w-0 flex-1 truncate font-medium">
        {title}
      </h1>
    </header>
  )
}
