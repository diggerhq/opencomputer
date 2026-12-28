import type { ResultRow } from '@opencomputer/sdk/computer'
import type { ComponentProps } from 'react'
import { Button } from '@/components/ui/button'
import { useMerge, useMergeable } from '../held'
import { pullNumber } from '../store/pulls'

// Merge, wherever a pull request result is drawn (work 118): one click, nothing
// asked, and nothing at all where the pull request cannot merge or one waits for
// its Undo (a phone). It sits inside rows and cards that are themselves clicked,
// so its click and its Enter are its own.
export function MergeButton({
  result,
  variant = 'secondary',
  size = 'xs',
  phone,
  className,
}: { result: ResultRow } & Pick<ComponentProps<typeof Button>, 'variant' | 'size' | 'phone' | 'className'>) {
  const merge = useMerge()
  if (!useMergeable(result)) return null
  return (
    <Button
      variant={variant}
      size={size}
      phone={phone}
      data-merge
      className={className}
      title={`Merge #${pullNumber(result)} into its base branch`}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        merge(result)
      }}
    >
      Merge
    </Button>
  )
}
