import { useState } from 'react'
import { Copy, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Field, Input, Select } from '@/components/form'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Kbd } from '@/components/ui/kbd'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { Toaster } from '@/components/ui/sonner'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { Line, Section } from './kit'

// What opens over the page, behind the control that opens it. `data-shot` names a picture of it
// open: scripts/gallery-shots.mjs presses each in turn (or points at it, for `data-shot-hover`).

export function Overlays() {
  const [confirming, setConfirming] = useState(false)
  const [region, setRegion] = useState('eu')
  return (
    <Section title="Over the page">
      <Line label="DropdownMenu" note="Acts on one thing.">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" data-shot="menu">
              Open menu
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuLabel>Billing service</DropdownMenuLabel>
            <DropdownMenuItem>
              <Pencil /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem>
              <Copy /> Copy link
              <DropdownMenuShortcut>⌘L</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive">
              <Trash2 /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </Line>
      <Line label="Select" note="One of a few, from components/form.">
        <Select
          className="w-40"
          value={region}
          onValueChange={setRegion}
          options={[
            { value: 'eu', label: 'Europe', hint: 'UTC+1' },
            { value: 'us', label: 'United States', hint: 'UTC−5' },
          ]}
        />
      </Line>
      <Line label="Popover" note="A small form or a detail, beside its button.">
        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline" data-shot="popover">
              Open popover
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 p-4">
            <Field label="Name" htmlFor="gallery-name">
              <Input id="gallery-name" defaultValue="Billing service" />
            </Field>
          </PopoverContent>
        </Popover>
      </Line>
      <Line label="Tooltip" note="What an icon does, and its key.">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Copy"
                data-shot="tooltip"
                data-shot-hover
              >
                <Copy />
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              Copy <Kbd>⌘C</Kbd>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </Line>
      <Line label="Dialog" note="A task that takes over for a moment.">
        <Dialog>
          <DialogTrigger asChild>
            <Button size="sm" variant="outline" data-shot="dialog">
              Open dialog
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Rename the service</DialogTitle>
              <DialogDescription>
                Everyone in the project sees the new name.
              </DialogDescription>
            </DialogHeader>
            <Input defaultValue="Billing service" aria-label="Name" />
            <DialogFooter>
              <Button variant="outline">Cancel</Button>
              <Button>Save</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Line>
      <Line label="ConfirmDialog" note="Before what cannot be taken back.">
        <Button
          size="sm"
          variant="outline"
          data-shot="confirm"
          onClick={() => setConfirming(true)}
        >
          Open confirm
        </Button>
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title="Delete the billing service?"
          description="Its sessions and files go with it."
          confirmLabel="Delete"
          destructive
          onConfirm={() => setConfirming(false)}
        />
      </Line>
      <Line label="Sheet" note="A side panel, over the page.">
        <Sheet>
          <SheetTrigger asChild>
            <Button size="sm" variant="outline" data-shot="sheet">
              Open sheet
            </Button>
          </SheetTrigger>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>Billing service</SheetTitle>
              <SheetDescription>Last changed yesterday</SheetDescription>
            </SheetHeader>
          </SheetContent>
        </Sheet>
      </Line>
      <Line label="Toast" note="It happened; nothing to answer.">
        <Button
          size="sm"
          variant="outline"
          data-shot="toast"
          onClick={() => toast.success('Link copied')}
        >
          Show toast
        </Button>
        <Toaster />
      </Line>
      <Line label="Command" note="Find and act by typing.">
        <Command className="shadow-overlay w-72 max-w-full border">
          <CommandInput placeholder="Find a thread" aria-label="Find" />
          <CommandList>
            <CommandGroup heading="Recent">
              <CommandItem>
                Billing service <CommandShortcut>⏎</CommandShortcut>
              </CommandItem>
              <CommandItem>Release notes</CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </Line>
    </Section>
  )
}
