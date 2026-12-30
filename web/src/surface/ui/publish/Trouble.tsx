import type { ComponentProps, ReactNode } from 'react'
import { Button } from '@/components/ui/button'

/** What went wrong, and what changes that: beside it, or together under it where there is no room. */
export const Trouble = ({
  steps,
  children,
}: {
  steps?: ReactNode
  children: ReactNode
}) => (
  <span className="phone:gap-y-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
    <span>{children}</span>
    {steps ? <span className="flex flex-none gap-2">{steps}</span> : null}
  </span>
)

export const Step = (
  props: Pick<
    ComponentProps<typeof Button>,
    'disabled' | 'onClick' | 'children'
  >,
) => <Button size="xs" variant="outline" phone="act" {...props} />
