import { useState } from 'react'
import { Plug } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * A catalogue service's logo, kept with the web (public/catalogue, taken once from Composio's logos) so
 * the page never asks another site for it. A service without one shows the plug.
 */
export function CatalogueLogo({
  service,
  className,
}: {
  service: string
  className?: string
}) {
  const [missing, setMissing] = useState(false)
  if (missing || !/^[a-z0-9_]+$/.test(service))
    return <Plug aria-hidden className={cn('size-3.5', className)} />
  return (
    <img
      src={`/catalogue/${service}.svg`}
      alt=""
      aria-hidden
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setMissing(true)}
      className={cn(
        'size-5 shrink-0 object-contain dark:rounded-sm dark:bg-white dark:p-px',
        className,
      )}
    />
  )
}
