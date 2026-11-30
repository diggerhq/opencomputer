// A card's chart (design 022 5.2), drawn as SVG from the catalog's Chart
// props: a pie, or bars, lines or areas over categories. The runner holds every
// chart to Slack's limits (12 series, 20 points, labels of 20 characters), so
// one fixed layout fits them all. Colours are the theme's chart tokens.

type Pie = { type: 'pie'; segments: { label: string; value: number }[] }
type Series = {
  type: 'bar' | 'line' | 'area'
  categories: string[]
  series: { name: string; values: number[] }[]
  xLabel?: string
  yLabel?: string
}
export type ChartProps = { title: string; chart: Pie | Series }

const color = (i: number) => `var(--chart-${(i % 5) + 1})`
const num = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0
const short = (n: number) =>
  Math.abs(n) >= 1e6
    ? `${+(n / 1e6).toFixed(1)}M`
    : Math.abs(n) >= 1e3
      ? `${+(n / 1e3).toFixed(1)}k`
      : `${+n.toFixed(2)}`

function Legend({ items }: { items: { label: string; value?: number }[] }) {
  return (
    <ul className="text-meta text-muted-foreground mt-2 flex flex-wrap gap-x-3 gap-y-1">
      {items.map((it, i) => (
        <li key={i} className="flex items-center gap-1.5">
          <span
            className="size-2 rounded-full"
            style={{ background: color(i) }}
          />
          {it.label}
          {it.value !== undefined && (
            <span className="text-foreground tabular-nums">
              {short(it.value)}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

function PieChart({ chart }: { chart: Pie }) {
  const segs = chart.segments.map((s) => ({
    ...s,
    value: Math.max(0, num(s.value)),
  }))
  const total = segs.reduce((a, s) => a + s.value, 0) || 1
  // Each segment's start angle: the sum of those before it, from twelve o'clock.
  const starts = segs.map(
    (_, i) =>
      -Math.PI / 2 +
      (segs.slice(0, i).reduce((a, s) => a + s.value, 0) / total) * Math.PI * 2,
  )
  const arcs = segs.map((s, i) => {
    const a = (s.value / total) * Math.PI * 2
    const [x0, y0] = [Math.cos(starts[i]), Math.sin(starts[i])]
    const [x1, y1] = [Math.cos(starts[i] + a), Math.sin(starts[i] + a)]
    const d =
      a >= Math.PI * 2 - 1e-9
        ? 'M 0 -1 A 1 1 0 1 1 0 1 A 1 1 0 1 1 0 -1 Z'
        : `M 0 0 L ${x0} ${y0} A 1 1 0 ${a > Math.PI ? 1 : 0} 1 ${x1} ${y1} Z`
    return (
      <path
        key={i}
        d={d}
        fill={color(i)}
        stroke="var(--card)"
        strokeWidth={0.02}
      />
    )
  })
  return (
    <div className="flex items-center gap-4">
      <svg
        viewBox="-1.05 -1.05 2.1 2.1"
        className="size-28 flex-none"
        role="img"
      >
        {arcs}
      </svg>
      <Legend items={segs} />
    </div>
  )
}

const W = 400
const H = 160
const PAD = { l: 36, r: 8, t: 8, b: 22 }

function SeriesChart({ chart }: { chart: Series }) {
  const cats = chart.categories
  const series = chart.series.map((s) => ({
    ...s,
    values: cats.map((_, i) => num(s.values[i])),
  }))
  const all = series.flatMap((s) => s.values)
  const max = Math.max(0, ...all)
  const min = Math.min(0, ...all)
  const span = max - min || 1
  const iw = W - PAD.l - PAD.r
  const ih = H - PAD.t - PAD.b
  const y = (v: number) => PAD.t + ih - ((v - min) / span) * ih
  const band = iw / Math.max(1, cats.length)
  const cx = (i: number) => PAD.l + band * i + band / 2
  const ticks = [min, min + span / 2, max]
  const bars = chart.type === 'bar'
  const bw = (band * 0.7) / Math.max(1, series.length)
  return (
    <div>
      {chart.yLabel && (
        <div className="text-meta text-muted-foreground mb-1">
          {chart.yLabel}
        </div>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img">
        {ticks.map((t, i) => (
          <g key={i}>
            <line
              x1={PAD.l}
              x2={W - PAD.r}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--border)"
              strokeWidth={1}
            />
            <text
              x={PAD.l - 4}
              y={y(t) + 3}
              textAnchor="end"
              className="fill-muted-foreground text-[9px]"
            >
              {short(t)}
            </text>
          </g>
        ))}
        {cats.map((c, i) => (
          <text
            key={i}
            x={cx(i)}
            y={H - 6}
            textAnchor="middle"
            className="fill-muted-foreground text-[9px]"
          >
            {c}
          </text>
        ))}
        {series.map((s, si) =>
          bars ? (
            s.values.map((v, i) => (
              <rect
                key={`${si}-${i}`}
                x={cx(i) - (bw * series.length) / 2 + bw * si}
                y={Math.min(y(v), y(0))}
                width={Math.max(1, bw - 1)}
                height={Math.abs(y(v) - y(0))}
                rx={1.5}
                fill={color(si)}
              />
            ))
          ) : (
            <g key={si}>
              {chart.type === 'area' && (
                <path
                  d={`M ${cx(0)} ${y(0)} ${s.values.map((v, i) => `L ${cx(i)} ${y(v)}`).join(' ')} L ${cx(s.values.length - 1)} ${y(0)} Z`}
                  fill={color(si)}
                  opacity={0.18}
                />
              )}
              <polyline
                points={s.values.map((v, i) => `${cx(i)},${y(v)}`).join(' ')}
                fill="none"
                stroke={color(si)}
                strokeWidth={2}
                strokeLinejoin="round"
              />
            </g>
          ),
        )}
      </svg>
      {chart.xLabel && (
        <div className="text-meta text-muted-foreground text-center">
          {chart.xLabel}
        </div>
      )}
      {series.length > 1 && (
        <Legend items={series.map((s) => ({ label: s.name }))} />
      )}
    </div>
  )
}

export function CardChart({ title, chart }: ChartProps) {
  return (
    <figure>
      <figcaption className="mb-2 text-sm font-medium">{title}</figcaption>
      {chart?.type === 'pie' ? (
        <PieChart chart={chart} />
      ) : chart ? (
        <SeriesChart chart={chart} />
      ) : null}
    </figure>
  )
}
