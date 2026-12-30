import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'

import { cn } from '@/lib/utils'

// What each variant is for:
//   default      commits: Send, Save, Connect. At most one on a screen's form or dialog.
//   secondary    the one the person most likely wants among several, at most one in a row
//   outline      the others beside it
//   ghost        acts that should not draw the eye: icons, Undo, Dismiss
//   destructive  cannot be taken back
//   chip         a named thing that opens: a result, a pull request in a line of text; it shrinks to fit, so a long title truncates instead of widening its line
//   field        sits among inputs and opens a list to pick from; drawn as Input
//   float        lies over what scrolls under it: Jump to latest, +3 more
//   link         words in a sentence that act; it has no box, so no height or padding
// Beside variant and size, the few things a place may still choose, by name rather than by class:
//   tone   how loud the label is: muted, faint, strong; danger turns red under the pointer, destructive is red
//          (with the default variant, solid red: the commit of a dialog that cannot be taken back)
//   shape  pill, for a round one; flush, for one that fills a card edge to edge
//   phone  act: on a phone it is the app's small button there, which hugs its label, wraps a long
//          one and is pressed at a thumb's size though drawn smaller (work 195)
// aria-disabled looks disabled but keeps the pointer, so a tooltip can say why (disabled drops it).
// How they look (the dashboard's crisp look, the work app's soft one) is tokens in index.css.
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-button border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,scale] duration-150 ease-snappy outline-none select-none focus-visible:focus-ring active:not-aria-[haspopup]:not-aria-disabled:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-(--button-shadow-solid) hover:bg-primary/90 disabled:shadow-none disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100',
        outline:
          'border-button-edge bg-button-outline text-button-quiet font-(number:--button-quiet-weight) shadow-(--button-shadow) hover:border-button-edge-hover hover:bg-button-outline-hover hover:text-foreground active:bg-button-outline-pressed aria-expanded:bg-button-outline-hover aria-expanded:text-foreground aria-disabled:hover:border-button-edge aria-disabled:hover:bg-button-outline aria-disabled:hover:text-button-quiet aria-disabled:active:bg-button-outline',
        secondary:
          'bg-button-tint text-secondary-foreground hover:bg-button-tint-hover active:bg-button-tint-pressed aria-expanded:bg-button-tint aria-expanded:text-secondary-foreground',
        // Lit while the menu it opened is open; a fold's toggle has no menu, and stays as it is.
        ghost:
          'text-button-quiet font-(number:--button-quiet-weight) hover:bg-hover hover:text-foreground active:bg-pressed aria-[haspopup]:aria-expanded:bg-hover aria-[haspopup]:aria-expanded:text-foreground',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40',
        float:
          'border-button-edge bg-popover text-button-quiet font-(number:--button-quiet-weight) shadow-overlay hover:border-button-edge-hover hover:bg-panel-2 hover:text-foreground active:bg-panel-2',
        chip: 'min-w-0 max-w-full shrink bg-button-tint font-normal text-secondary-foreground hover:bg-button-tint-hover active:bg-button-tint-pressed',
        field:
          'border-input bg-transparent font-normal text-foreground aria-expanded:border-ring/60',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default:
          'h-8 gap-1.5 px-[calc(--spacing(2.5)+var(--button-pad))] has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        xs: "h-6 gap-1 rounded-button-sm px-[calc(--spacing(2)+var(--button-pad))] text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-button-sm px-[calc(--spacing(2.5)+var(--button-pad))] text-meta has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-9 gap-1.5 px-[calc(--spacing(2.5)+var(--button-pad))] has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        // An answer the person picks: a sentence wraps, so it grows down rather than out.
        // On a phone it is drawn small and pressed at a thumb's size (its ::after), as ACT in surface/ui/press.ts.
        choice:
          'h-auto min-h-7.5 max-w-full gap-2 px-3.5 py-1 text-left text-meta whitespace-normal wide:pointer-coarse:min-h-11 wide:pointer-coarse:rounded-[1.375rem] wide:pointer-coarse:px-4 phone:relative phone:min-h-8 phone:gap-1.5 phone:rounded-2xl phone:px-3 phone:py-1.5 phone:leading-5 phone:after:absolute phone:after:inset-x-0 phone:after:-inset-y-1.5',
        icon: 'size-8',
        'icon-xs':
          "size-6 rounded-button-sm [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-7 rounded-button-sm',
        'icon-lg': 'size-9',
        // An icon under a thumb: the size a phone's own controls are pressed at.
        'icon-touch': 'size-11',
        // The same for one with a label: sign in, a drawer's own buttons.
        touch: 'h-11 gap-2 px-4',
        // One of a list, across the width of what holds it: a model, a way to send, a plan.
        row: 'h-auto min-h-10 w-full gap-2 rounded-lg px-3 py-2 text-left whitespace-normal aria-[current=page]:bg-row-selected aria-[current=page]:text-strong pointer-coarse:min-h-11',
        // A quiet act in words on a line of them: Done, Dismiss, 2 of 3.
        meta: 'h-7 gap-1.5 rounded-button-sm px-2 text-meta pointer-coarse:min-h-11',
      },
      tone: {
        muted: 'text-muted-foreground',
        faint: 'text-faint',
        strong: 'text-foreground',
        danger: 'text-muted-foreground hover:text-destructive',
        destructive: 'text-destructive',
      },
      shape: {
        pill: 'rounded-full',
        flush: 'rounded-none px-3',
      },
      phone: {
        act: 'phone:relative phone:h-auto phone:min-h-8 phone:max-w-full phone:rounded-lg phone:px-3 phone:py-1.5 phone:text-left phone:text-meta phone:leading-5 phone:whitespace-normal phone:after:absolute phone:after:inset-x-0 phone:after:-inset-y-1.5',
      },
    },
    compoundVariants: [
      {
        variant: 'default',
        tone: 'destructive',
        className:
          'bg-destructive text-destructive-foreground hover:bg-destructive/90 focus-visible:border-destructive focus-visible:ring-destructive/30',
      },
      {
        variant: 'field',
        className: 'justify-between gap-2 rounded-md px-2.5',
      },
      { variant: 'secondary', size: 'choice', className: 'text-strong' },
      // A phone's answers have no edge: the others are a fainter tint than the recommended one.
      {
        variant: 'outline',
        size: 'choice',
        className:
          'phone:border-transparent phone:bg-foreground/5 phone:text-foreground phone:hover:bg-foreground/5 phone:active:bg-foreground/12',
      },
      // A link is words, whatever size its text is.
      { variant: 'link', className: 'h-auto px-0' },
      // The phone's small button, filled: the one most likely wanted is a tint of the ink, the others
      // beside it a fainter one, and neither has an edge.
      {
        variant: ['default', 'secondary', 'outline'],
        phone: 'act',
        className: 'phone:rounded-2xl',
      },
      { variant: 'secondary', phone: 'act', className: 'phone:text-strong' },
      {
        variant: 'outline',
        phone: 'act',
        className:
          'phone:border-transparent phone:bg-foreground/5 phone:text-foreground phone:hover:bg-foreground/5 phone:active:bg-foreground/12',
      },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Button({
  className,
  variant = 'default',
  size = 'default',
  tone,
  shape,
  phone,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : 'button'

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(
        buttonVariants({ variant, size, tone, shape, phone, className }),
      )}
      {...props}
    />
  )
}

export { Button, buttonVariants }
