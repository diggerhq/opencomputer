import {
  useContext,
  useMemo,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button } from '@/components/ui/button'
import { CopyLabel } from '@/components/copy-row'
import { useCopy } from '@/lib/use-copy'
import { cn } from '@/lib/utils'
import { MarkdownLinkContext } from './markdown-link'
import { MermaidBlock } from './MermaidBlock'
import { remarkFenceClosed } from './mermaid'

// A list's markers sit in its left padding. A reader with room beside the text
// sets --marks to 0 (the conversation does), and they hang in the margin there,
// so items start on the same edge as the prose. A list in a list is always indented.
const LIST =
  'marker:text-faint mb-3 space-y-1 pl-[var(--marks,1.25rem)] last:mb-0 [&_ol]:pl-5 [&_ul]:pl-5'

// A short table is set as in a book: a rule under its head, one over its total
// (a last row that opens in bold), and nothing between the rows. A long one
// keeps its hairlines, which hold the eye on a row. Their colour changes, not
// their width, so a table growing past eight rows does not move. The total's
// rule is the row above's lower border: where borders collapse, that one wins.
const TWO_RULES =
  '[&_tbody:not(:has(tr:nth-child(9)))_td]:border-b-transparent [&_tbody_tr:has(+tr:last-child>td:first-child>strong:only-child)>td]:border-b-border'

// Two sizes. sm sits in the dashboard's panels and tables. reading is for a
// thread, read for long stretches: a larger body, prose held to a measure
// while code and tables keep the full column.
const SIZE = {
  sm: {
    wrap: 'text-sm leading-6',
    prose: '',
    h1: 'mt-6 mb-3 text-xl',
    h2: 'mt-5 mb-2 text-lg',
    h3: 'mt-4 mb-2 text-base',
    pre: 'text-xs leading-5',
    prePad: '',
    table: 'w-full text-xs',
    cell: 'py-2',
    code: 'px-1',
  },
  reading: {
    wrap: 'text-reading',
    prose: 'max-w-prose',
    h1: 'mt-7 mb-2 text-xl',
    h2: 'mt-7 mb-1.5 text-lg',
    h3: 'mt-5 mb-1 text-reading',
    pre: 'my-3.5 text-mono',
    prePad: 'px-3.5',
    // As wide as its columns need, not stretched over the measure.
    table: cn('text-meta', TWO_RULES),
    cell: 'py-1.5',
    // Close to its words: a wider chip reads as a gap in the sentence.
    code: 'px-[0.2em]',
  },
}

export function AgentMarkdown({
  children,
  resolveUrl,
  inline = false,
  size = 'sm',
}: {
  children: string
  // One line set inside other text: no block wrapper, no paragraph margins.
  inline?: boolean
  size?: keyof typeof SIZE
  // Rewrites a link or image address before the usual sanitizing, such as a
  // relative link in a working doc to its place on GitHub.
  resolveUrl?: (url: string) => string
}) {
  const components = useMemo(
    () => markdownComponents(size, inline),
    [size, inline],
  )
  const Wrap = inline ? 'span' : 'div'
  return (
    <Wrap className={inline ? undefined : SIZE[size].wrap}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={
          resolveUrl
            ? (url) => defaultUrlTransform(resolveUrl(url))
            : defaultUrlTransform
        }
        components={components}
      >
        {children}
      </ReactMarkdown>
    </Wrap>
  )
}

// A column of figures (durations, sizes, counts, money) reads down its
// right edge, as in a ledger, unless the table set its own alignment.
const FIGURE = /^[~≈<>+\-−]?[$€£]?\d[\d.,:]*\s*(%|[a-zµ]{1,3}|×)?(\s+\d[\d.,]*\s*[a-zµ]{1,3})*$/i
type MdNode = { type: string; align?: (string | null)[]; children?: MdNode[]; value?: string }
const textOf = (n: MdNode): string =>
  n.value ?? (n.children ?? []).map(textOf).join('')
function remarkFigures() {
  const walk = (n: MdNode) => {
    if (n.type === 'table' && n.align && n.children) {
      const body = n.children.slice(1)
      n.align = n.align.map((a, i) => {
        if (a || !body.length) return a
        const cells = body.map((r) => textOf(r.children?.[i] ?? { type: 'text' }).trim())
        return cells.every((c) => !c || FIGURE.test(c)) && cells.some(Boolean)
          ? 'right'
          : a
      })
    }
    n.children?.forEach(walk)
  }
  return walk
}

const REMARK_PLUGINS = [remarkGfm, remarkFenceClosed, remarkFigures]

// A link, or what the markdown's reader draws in its place (markdown-link.ts).
function Anchor({ children, ...props }: ComponentProps<'a'>) {
  const link = useContext(MarkdownLinkContext)
  const plain = (
    <a
      className="underline decoration-current/40 underline-offset-3 transition-colors hover:decoration-current"
      target="_blank"
      rel="noreferrer"
      {...props}
    >
      {children}
    </a>
  )
  return link ? link(props.href, plain) : plain
}

// react-markdown hands each component its syntax node, which is not an attribute.
function bare<P extends { node?: unknown }>(props: P): Omit<P, 'node'> {
  const rest = { ...props }
  delete rest.node
  return rest
}

// A double click on inline code takes all of it, a path or a flag whole, where
// the browser would stop at the first slash or dash.
function takeWhole(e: MouseEvent<HTMLElement>) {
  if (e.currentTarget.closest('pre')) return
  window.getSelection()?.selectAllChildren(e.currentTarget)
}

// A code block with Copy in its top right corner, shown on hover, the same as a
// diagram's. A touch screen has no hover, and a button always shown there would
// sit on the first line, so it goes under the block's right corner instead.
function CopyableBlock({
  source,
  children,
}: {
  source: string
  children: ReactNode
}) {
  const [copied, copy] = useCopy(source.replace(/\n$/, ''))
  return (
    <div className="group/code relative my-3 flex flex-col [&>div:first-child]:my-0">
      {children}
      <Button
        variant="ghost"
        size="xs"
        className="bg-background/80 absolute top-1.5 right-1.5 opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:mt-1 [@media(hover:none)]:self-end [@media(hover:none)]:bg-transparent [@media(hover:none)]:opacity-100"
        onClick={copy}
        aria-label="Copy code"
      >
        <CopyLabel copied={copied} />
      </Button>
    </div>
  )
}

// Made once per size, not per render: a component made anew each render is a
// new type to React, which would remount every block, and a diagram with it,
// on each token of a streaming reply.
function markdownComponents(
  size: keyof typeof SIZE,
  inline: boolean,
): ComponentProps<typeof ReactMarkdown>['components'] {
  const s = SIZE[size]
  return {
    h1: ({ children, ...props }) => (
      <h1
        className={cn('text-strong font-semibold first:mt-0', s.h1, s.prose)}
        {...bare(props)}
      >
        {children}
      </h1>
    ),
    h2: ({ children, ...props }) => (
      <h2
        className={cn('text-strong font-semibold first:mt-0', s.h2, s.prose)}
        {...bare(props)}
      >
        {children}
      </h2>
    ),
    h3: ({ children, ...props }) => (
      <h3
        className={cn('text-strong font-semibold first:mt-0', s.h3, s.prose)}
        {...bare(props)}
      >
        {children}
      </h3>
    ),
    p: inline
      ? ({ children }) => <>{children}</>
      : (props) => <p className={cn('mb-3 last:mb-0', s.prose)} {...bare(props)} />,
    strong: (props) => (
      <strong className="text-strong font-semibold" {...bare(props)} />
    ),
    ul: (props) => (
      <ul
        className={cn(
          LIST,
          'list-disc',
          s.prose,
        )}
        {...bare(props)}
      />
    ),
    ol: (props) => (
      <ol
        className={cn(
          LIST,
          'list-decimal tabular-nums',
          s.prose,
        )}
        {...bare(props)}
      />
    ),
    li: (props) => <li className="pl-[min(var(--marks,1.25rem),0.125rem)]" {...bare(props)} />,
    blockquote: (props) => (
      <blockquote
        className={cn('text-muted-foreground my-3 border-l-2 pl-4', s.prose)}
        {...bare(props)}
      />
    ),
    a: (props) => <Anchor {...bare(props)} />,
    code: (props) => (
      <code
        className={cn('bg-muted text-strong rounded py-0.5 font-mono text-[0.85em]', s.code)}
        onDoubleClick={takeWhole}
        {...bare(props)}
      />
    ),
    // The frame sits on a wrapper so the scrolling pre can fade its
    // right edge: a line that runs on shows that it does.
    pre: ({ node, ...props }) => {
      const block = (
        <div
          className={cn(
            'bg-muted my-3 max-w-full min-w-0 rounded-md',
            s.pre,
          )}
        >
          <pre
            className={cn(
              'max-w-full overflow-x-auto mask-r-from-[calc(100%-1.5rem)] p-3 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[1em] [&_code]:text-inherit',
              s.prePad,
            )}
            {...props}
          />
        </div>
      )
      const code = node?.children[0]
      if (code?.type !== 'element') return block
      const source = code.children
        .map((c) => (c.type === 'text' ? c.value : ''))
        .join('')
      if (
        !String(code.properties.className ?? '')
          .split(/[\s,]+/)
          .includes('language-mermaid')
      ) {
        return <CopyableBlock source={source}>{block}</CopyableBlock>
      }
      return (
        <MermaidBlock
          source={source}
          closed={code.properties['data-fence-closed'] === 'true'}
        >
          {block}
        </MermaidBlock>
      )
    },
    hr: (props) => <hr className="my-5" {...bare(props)} />,
    table: (props) => (
      <div className="my-4 w-fit max-w-full overflow-x-auto">
        <table
          className={cn(
            'border-collapse text-left tabular-nums [&_tr:last-child>td]:border-b-0',
            s.table,
          )}
          {...bare(props)}
        />
      </div>
    ),
    th: (props) => (
      <th
        className={cn(
          'text-muted-foreground border-b px-3 font-medium first:pl-0 last:pr-0',
          s.cell,
        )}
        {...bare(props)}
      />
    ),
    td: (props) => (
      <td className={cn('border-border/50 border-b px-3 first:pl-0 last:pr-0', s.cell)} {...bare(props)} />
    ),
  }
}
