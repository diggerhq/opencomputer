import {
  Component,
  createContext,
  type ContextType,
  type ReactNode,
  useState,
} from 'react'
import type { Card } from '@opencomputer/sdk/computer'
import {
  JSONUIProvider,
  Renderer,
  type ComponentRegistry,
  type ComponentRenderProps,
} from '@json-render/react'
import { cn } from '@/lib/utils'
import { type CardComponent, drawable } from './card-spec'
import { CardChart, type ChartProps } from './CardChart'
import { Rich } from './Rich'

// A card the agent posted (design 022 5.2), drawn from its `card.posted`: the
// catalog's components as React components, through json-render's renderer
// (which resolves `$state`, `repeat` and `visible`). The runner held the spec
// to the catalog and its limits, so what it accepted is drawn here. A card of a
// catalog this app does not know, with a component it does not know, or that
// fails to draw, shows its fallback text instead.

type P<T> = ComponentRenderProps<T>
const str = (v: unknown) =>
  typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'boolean'
      ? String(v)
      : v == null
        ? ''
        : JSON.stringify(v)
const safeUrl = (v: unknown) =>
  typeof v === 'string' && /^https?:\/\//i.test(v) ? v : null

const Stack = ({
  children,
  className,
}: {
  children?: ReactNode
  className?: string
}) => <div className={cn('flex flex-col gap-3', className)}>{children}</div>

const components: ComponentRegistry & Record<CardComponent, unknown> = {
  Card: ({
    element,
    children,
  }: P<{ title?: string; subtitle?: string; imageUrl?: string }>) => {
    const img = safeUrl(element.props.imageUrl)
    return (
      <Stack>
        {(element.props.title || element.props.subtitle) && (
          <div>
            {element.props.title && (
              <div className="text-[15px] font-semibold">
                {element.props.title}
              </div>
            )}
            {element.props.subtitle && (
              <div className="text-muted-foreground text-sm">
                {element.props.subtitle}
              </div>
            )}
          </div>
        )}
        {img && (
          <img
            src={img}
            alt=""
            className="max-h-64 rounded-md object-contain"
          />
        )}
        {children}
      </Stack>
    )
  },
  Section: ({ children }: P<unknown>) => <Stack>{children}</Stack>,
  Text: ({
    element,
  }: P<{ content: string; style?: 'plain' | 'bold' | 'muted' }>) => (
    <div
      className={cn(
        element.props.style === 'bold' && 'font-semibold',
        element.props.style === 'muted' && 'text-muted-foreground',
      )}
    >
      <Rich text={str(element.props.content)} />
    </div>
  ),
  Fields: ({ children }: P<unknown>) => (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2">{children}</dl>
  ),
  Field: ({ element }: P<{ label: string; value: string | number }>) => (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-meta">
        {str(element.props.label)}
      </dt>
      <dd className="truncate text-sm font-medium tabular-nums">
        {str(element.props.value)}
      </dd>
    </div>
  ),
  Table: ({
    element,
  }: P<{
    headers: string[]
    rows: unknown[][]
    align?: string[]
    caption?: string
  }>) => {
    const align = (i: number) =>
      element.props.align?.[i] === 'right'
        ? 'text-right'
        : element.props.align?.[i] === 'center'
          ? 'text-center'
          : 'text-left'
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          {element.props.caption && (
            <caption className="text-muted-foreground text-meta mb-1 text-left">
              {element.props.caption}
            </caption>
          )}
          <thead>
            <tr className="border-b">
              {(element.props.headers ?? []).map((h, i) => (
                <th
                  key={i}
                  className={cn('px-2 py-1.5 font-medium first:pl-0', align(i))}
                >
                  {str(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {(element.props.rows ?? []).map((r, ri) => (
              <tr key={ri} className="border-b last:border-0">
                {r.map((c, i) => (
                  <td
                    key={i}
                    className={cn('px-2 py-1.5 first:pl-0', align(i))}
                  >
                    {str(c)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  },
  Chart: ({ element }: P<ChartProps>) => <CardChart {...element.props} />,
  Divider: () => <hr className="border-border" />,
  Image: ({ element }: P<{ url: string; alt: string }>) => {
    const url = safeUrl(element.props.url)
    return url ? (
      <img
        src={url}
        alt={str(element.props.alt)}
        className="max-h-80 rounded-md object-contain"
      />
    ) : null
  },
  Actions: ({ children }: P<unknown>) => (
    <div className="flex flex-wrap gap-2">{children}</div>
  ),
  LinkButton: ({ element }: P<{ label: string; url: string }>) => {
    const url = safeUrl(element.props.url)
    return url ? (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="bg-background hover:bg-accent inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium"
      >
        {str(element.props.label)}
      </a>
    ) : null
  },
}

function Fallback({ text }: { text: string }) {
  return <div className="text-sm whitespace-pre-wrap">{text}</div>
}

/** Tells the card one of its elements failed to draw. */
const Failed = createContext<() => void>(() => {})

// json-render 0.22 puts each element in an error boundary of its own that draws
// nothing, so a throw would leave a hole in the card, or an empty box. This one
// is nearer to the element: it tells the card, which shows its fallback.
class ElementGuard extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  static contextType = Failed
  declare context: ContextType<typeof Failed>
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch() {
    this.context()
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

const registry: ComponentRegistry = Object.fromEntries(
  Object.entries(components as ComponentRegistry).map(([type, C]) => [
    type,
    (p: P<unknown>) => (
      <ElementGuard>
        <C {...p} />
      </ElementGuard>
    ),
  ]),
)

export function CardBlock({ card, run }: { card: Card; run: string | null }) {
  const spec = drawable(card)
  const [failed, setFailed] = useState(false)
  return (
    <div className="max-w-140">
      {run && (
        <div className="text-muted-foreground text-meta mb-1">From {run}</div>
      )}
      <div className="bg-card rounded-lg border px-4 py-3" data-card={card.id}>
        {spec && !failed ? (
          <Failed.Provider value={() => setFailed(true)}>
            <JSONUIProvider registry={registry} initialState={spec.state ?? {}}>
              <Renderer spec={spec} registry={registry} />
            </JSONUIProvider>
          </Failed.Provider>
        ) : (
          <Fallback text={card.fallback} />
        )}
      </div>
    </div>
  )
}
