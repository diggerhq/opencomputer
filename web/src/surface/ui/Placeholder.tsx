import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { useAreas } from '../areas-hooks'
import { I } from './icons'
import { HD, MEASURE } from './pane-classes'

// The frame of a screen that is not built yet: its top bar with the way
// back, its title, and one paragraph of what it will hold. The screens that
// use it (Needs.tsx, Focus.tsx, Sessions.tsx, AreaSettings.tsx) each replace
// their own body and keep nothing of this file.
export function Placeholder({
  title,
  where,
  children,
}: {
  // The bar's words: what the screen is.
  title: string
  // What it is about, beside the title.
  where?: ReactNode
  children: ReactNode
}) {
  const areas = useAreas()
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header className={HD}>
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground -ml-2" aria-label="Back" onClick={() => areas.leave()}>
          {I.back}
        </Button>
        <h1 className="text-strong flex-none font-semibold">{title}</h1>
        {where && <span className="text-muted-foreground min-w-0 truncate">{where}</span>}
        <span className="flex-1" />
        <span className="text-faint text-meta flex items-center gap-1.5 pr-2 max-[700px]:hidden">
          <Kbd>Esc</Kbd> back
        </span>
      </header>
      <div className={`flex min-h-0 flex-1 flex-col justify-center pb-[12vh] ${MEASURE}`}>
        <div className="bg-card mx-auto w-full max-w-120 rounded-lg border border-dashed px-5 py-4">
          <p className="text-strong font-medium">{title}</p>
          <div className="text-muted-foreground mt-1">{children}</div>
        </div>
      </div>
    </div>
  )
}
