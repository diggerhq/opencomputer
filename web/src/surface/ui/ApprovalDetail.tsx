import { Pressable } from '@/components/ui/pressable'
import { useId, useState, type ReactNode } from 'react'
import type { Ask } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import {
  headline,
  inputOf,
  mcpName,
  str,
  toolOf,
  type Input,
} from '../store/approval'
import { I } from './icons'
import { Rich } from './Rich'

// What an approval asks to run, read from its payload: `approval.input` is the
// tool's own input (Claude Code's or Codex's), so each known tool is shown the
// way a person checks it before allowing it, and anything else as its
// arguments. Ported from the old sessions view's ask-detail and ask-line.

/** The label over the detail: the tool, then where it acts. */
function head(ask: Ask): { tool: string; target: string | null } {
  const input = inputOf(ask)
  const tool = toolOf(ask)
  switch (tool) {
    case 'Bash':
      return { tool: 'Command', target: str(input.cwd) }
    case 'Edit':
    case 'MultiEdit':
      return { tool: 'Edit', target: str(input.file_path) }
    case 'NotebookEdit':
      return { tool: 'Edit', target: str(input.notebook_path) }
    case 'Write':
      return { tool: 'Write', target: str(input.file_path) }
    case 'ExitPlanMode':
      return { tool: 'Plan', target: null }
  }
  const mcp = mcpName(tool)
  if (mcp) return { tool: mcp.tool, target: mcp.server }
  return { tool, target: null }
}

function Block({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <pre
      className={cn(
        'bg-foreground/4 max-h-60 overflow-auto rounded-lg px-3 py-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap [font-variant-ligatures:none]',
        className,
      )}
    >
      {children}
    </pre>
  )
}

function Diff({ lines }: { lines: string[] }) {
  return (
    <Block className="px-0">
      {lines.map((l, i) => (
        <span
          key={i}
          className={cn(
            'block px-3',
            l.startsWith('+') &&
              'bg-status-running-bg/70 text-status-running dark:bg-status-running-bg/40',
            l.startsWith('-') &&
              'bg-status-error-bg/70 text-status-error dark:bg-status-error-bg/40',
          )}
        >
          {l || ' '}
        </span>
      ))}
    </Block>
  )
}

const lines = (s: string, mark: string) =>
  s ? s.split('\n').map((l) => mark + l) : []

function body(ask: Ask): ReactNode {
  const input = inputOf(ask)
  switch (toolOf(ask)) {
    case 'Bash':
      return (
        <Block>{str(input.command) ?? str(ask.approval?.command) ?? ''}</Block>
      )
    case 'Edit':
      if (str(input.diff)) return <Diff lines={str(input.diff)!.split('\n')} />
      return (
        <Diff
          lines={[
            ...lines(str(input.old_string) ?? '', '- '),
            ...lines(str(input.new_string) ?? '', '+ '),
          ]}
        />
      )
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? (input.edits as Input[]) : []
      return (
        <Diff
          lines={edits.flatMap((e, i) => [
            ...(i ? ['  ⋯'] : []),
            ...lines(str(e.old_string) ?? '', '- '),
            ...lines(str(e.new_string) ?? '', '+ '),
          ])}
        />
      )
    }
    case 'NotebookEdit':
      return <Block>{str(input.new_source) ?? ''}</Block>
    case 'Write':
      return <Block>{str(input.content) ?? ''}</Block>
    case 'ExitPlanMode':
      return (
        <div className="bg-card max-h-72 overflow-auto rounded-md border px-4 py-3">
          <Rich text={str(input.plan) ?? ''} />
        </div>
      )
  }
  const entries = Object.entries(input)
  if (!entries.length) {
    const command = str(ask.approval?.command)
    return command ? <Block>{command}</Block> : null
  }
  // Arguments as name and value; a value that is not text is shown as JSON.
  return (
    <Block className="grid grid-cols-[max-content_1fr] gap-x-4">
      {entries.map(([k, v]) => (
        <span key={k} className="contents">
          <span className="text-muted-foreground">{k}</span>
          <span>{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</span>
        </span>
      ))}
    </Block>
  )
}

/** A command on one line: its lines joined, the whitespace runs closed up. */
const oneLine = (s: string) =>
  s
    .replace(/\\\n/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ⏎ ')
    .replace(/\s+/g, ' ')

const count = (s: string) => (s ? s.split('\n').length : 0)

/** How much an edit changes, as a diff's counts: "+12 −3". */
function changes(input: Input): string | null {
  let add = 0
  let del = 0
  const diff = str(input.diff)
  if (diff) {
    for (const l of diff.split('\n')) {
      if (l.startsWith('+') && !l.startsWith('+++')) add++
      else if (l.startsWith('-') && !l.startsWith('---')) del++
    }
  } else {
    const edits = Array.isArray(input.edits)
      ? (input.edits as Input[])
      : [input]
    for (const e of edits) {
      add += count(str(e.new_string) ?? '')
      del += count(str(e.old_string) ?? '')
    }
  }
  return add || del ? `+${add} −${del}` : null
}

/**
 * The one line under an approval's headline that says what exactly runs: the
 * command itself, the file and how much changes, the tool and its server. The
 * rest is a click away (`ApprovalBrief`).
 */
function gist(ask: Ask): { text: string; mono: boolean } | null {
  const input = inputOf(ask)
  const tool = toolOf(ask)
  switch (tool) {
    case 'Bash': {
      const c = str(input.command) ?? str(ask.approval?.command)
      return c ? { text: oneLine(c), mono: true } : null
    }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const p = str(input.file_path) ?? str(input.notebook_path)
      const n = changes(input)
      return p ? { text: n ? `${p}  ${n}` : p, mono: true } : null
    }
    case 'Write': {
      const p = str(input.file_path)
      const n = count(str(input.content) ?? '')
      return p ? { text: n ? `${p}  ${n} lines` : p, mono: true } : null
    }
    case 'ExitPlanMode':
      return null
  }
  const mcp = mcpName(tool)
  const args = Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ')
  const where = mcp ? mcp.server : tool
  return args || where
    ? { text: [where, oneLine(args)].filter(Boolean).join(' · '), mono: !!args }
    : null
}

/**
 * An approval where the next step stands, above the box: its headline, one
 * line of what runs, and the call in full only when asked for. A plan is what
 * is being approved, so it shows open.
 */
export function ApprovalBrief({ ask }: { ask: Ask }) {
  const plan = toolOf(ask) === 'ExitPlanMode'
  const [open, setOpen] = useState(plan)
  const id = useId()
  const g = gist(ask)
  const detail = open ? body(ask) : null
  return (
    <div className="min-w-0">
      <div className="text-reading font-medium text-pretty">
        {headline(ask)}
      </div>
      {!plan && (
        // The line is its own control: pressed, it opens to the call in full.
        <Pressable
          type="button"
          aria-expanded={open}
          aria-controls={id}
          title={open ? undefined : 'Show in full'}
          className="text-muted-foreground hover:text-foreground focus-visible:focus-ring text-meta relative mt-1 flex max-w-full min-w-0 items-center gap-1.5 rounded-sm text-left outline-none after:absolute after:-inset-x-2 after:-inset-y-1 pointer-coarse:after:-inset-y-3"
          onClick={() => setOpen(!open)}
        >
          <span
            className={cn(
              'min-w-0 truncate',
              !open &&
                g?.mono &&
                'font-mono text-xs leading-5 [font-variant-ligatures:none]',
            )}
          >
            {open || !g ? head(ask).tool || 'Details' : g.text}
          </span>
          <span
            aria-hidden
            className={cn(
              'text-faint shrink-0 [&_svg]:size-3.5',
              open && 'rotate-180',
            )}
          >
            {I.chev}
          </span>
        </Pressable>
      )}
      {detail && (
        <div id={id} className="mt-2">
          {detail}
        </div>
      )}
    </div>
  )
}

/** The call an approval would make: what runs and where, in full. */
export function ApprovalDetail({ ask }: { ask: Ask }) {
  if (!ask.approval) return <div className="font-medium">Needs your OK</div>
  const { tool, target } = head(ask)
  const detail = body(ask)
  return (
    <>
      <div className="font-medium">{headline(ask)}</div>
      {(detail || tool) && (
        <div className="mt-2 space-y-1.5">
          {tool && (
            <p className="flex min-w-0 items-baseline gap-2 text-xs">
              <span className="text-muted-foreground shrink-0 font-medium">
                {tool}
              </span>
              {target && (
                <span className="truncate font-mono" title={target}>
                  {target}
                </span>
              )}
            </p>
          )}
          {detail}
        </div>
      )}
    </>
  )
}
