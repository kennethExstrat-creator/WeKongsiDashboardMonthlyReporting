/**
 * Chart primitives — scales, ticks, path builders.
 *
 * No charting dependency. Every mark is SVG we control, which is the only way to
 * hit the spec exactly: 2px lines, 4px rounded data-ends square at the baseline,
 * ≥8px markers with a 2px surface ring, 10% area washes, hairline recessive grid.
 * A library would fight us on half of those.
 */

export type Point = { x: string; y: number | null }

/**
 * How a chart formats its numbers.
 *
 * This is a STRING, not a function, and that is the whole point. The charts are
 * client components; almost every caller is a Server Component. A function prop
 * cannot cross the RSC boundary — React throws
 *
 *   "Functions cannot be passed directly to Client Components"
 *
 * — so `format={money}` from a server page is a runtime error, not a style
 * choice. A declarative spec serializes cleanly and is resolved on the client.
 *
 * A client-side caller may still pass its own function; the union allows it.
 */
export type FormatSpec = 'number' | 'money' | 'compact' | 'percent' | 'integer'

export type Formatter = FormatSpec | ((n: number) => string)

const MYR = new Intl.NumberFormat('en-MY', {
  style: 'currency',
  currency: 'MYR',
  minimumFractionDigits: 2,
})

export function resolveFormat(f: Formatter = 'number'): (n: number) => string {
  if (typeof f === 'function') return f
  switch (f) {
    case 'money':
      return (n) => MYR.format(n)
    case 'compact':
      return compact
    case 'percent':
      return (n) => `${n.toFixed(1)}%`
    case 'integer':
      return (n) => Math.round(n).toLocaleString('en-MY')
    default:
      return (n) => n.toLocaleString('en-MY')
  }
}

export type Series = {
  /** Stable key. Colour follows the ENTITY, never its rank — filtering the
   *  series list must not repaint the survivors. */
  key: string
  label: string
  data: Point[]
  /** Explicit slot 1-8. Omit and it takes its index. NEVER cycle past 8 —
   *  a 9th series folds into "Other" or becomes a small multiple. */
  slot?: number
}

/** The validated categorical order. Fixed. Assign in order; never cycle. */
export const SERIES_VAR = (slot: number) => `var(--wk-series-${Math.min(Math.max(slot, 1), 8)})`

export type Scale = (v: number) => number

export function linearScale(d0: number, d1: number, r0: number, r1: number): Scale {
  const span = d1 - d0 || 1
  return (v) => r0 + ((v - d0) / span) * (r1 - r0)
}

/**
 * Y-axis ticks rounded to clean numbers. They carry every value you did not
 * directly label, so they have to be readable at a glance — 0 / 250k / 500k,
 * never 0 / 237,412 / 474,824.
 */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) return [min]
  const raw = (max - min) / Math.max(count - 1, 1)
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag
  const lo = Math.floor(min / step) * step
  const hi = Math.ceil(max / step) * step
  const out: number[] = []
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v * 1e6) / 1e6)
  return out
}

/** Compact axis labels: 1,240,000 -> 1.24M. Axis text must never wrap. */
export function compact(n: number): string {
  const a = Math.abs(n)
  if (a >= 1e9) return `${trim(n / 1e9)}B`
  if (a >= 1e6) return `${trim(n / 1e6)}M`
  if (a >= 1e3) return `${trim(n / 1e3)}k`
  return trim(n)
}
const trim = (n: number) => {
  const r = Math.round(n * 100) / 100
  return String(r)
}

/**
 * Catmull-Rom -> cubic Bézier. A gentle curve reads as a trend; a spline that
 * overshoots invents data that isn't there, so tension is held at 0.5 and the
 * curve is kept monotone-ish rather than "smooth".
 */
export function linePath(pts: Array<[number, number]>, curve = true): string {
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]}`
  if (!curve) return pts.map((p, i) => `${i ? 'L' : 'M'} ${p[0]} ${p[1]}`).join(' ')

  let d = `M ${pts[0][0]} ${pts[0][1]}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] ?? p2
    const t = 0.5
    const c1x = p1[0] + ((p2[0] - p0[0]) / 6) * t
    const c1y = p1[1] + ((p2[1] - p0[1]) / 6) * t
    const c2x = p2[0] - ((p3[0] - p1[0]) / 6) * t
    const c2y = p2[1] - ((p3[1] - p1[1]) / 6) * t
    d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2[0]} ${p2[1]}`
  }
  return d
}

/** A column with a 4px rounded cap and a SQUARE baseline — it grows from the
 *  axis, so only the data-end is rounded. Rounding both ends makes short bars
 *  read as capsules and lie about their magnitude. */
export function columnPath(x: number, y: number, w: number, h: number, r = 4): string {
  if (h <= 0.5) return ''
  const rr = Math.min(r, w / 2, h)
  return [
    `M ${x} ${y + h}`,
    `L ${x} ${y + rr}`,
    `Q ${x} ${y} ${x + rr} ${y}`,
    `L ${x + w - rr} ${y}`,
    `Q ${x + w} ${y} ${x + w} ${y + rr}`,
    `L ${x + w} ${y + h}`,
    'Z',
  ].join(' ')
}

/** Donut/arc segment. */
export function arcPath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  a0: number,
  a1: number,
): string {
  const large = a1 - a0 > Math.PI ? 1 : 0
  const p = (r: number, a: number): [number, number] => [cx + r * Math.cos(a), cy + r * Math.sin(a)]
  const [x0, y0] = p(rOuter, a0)
  const [x1, y1] = p(rOuter, a1)
  const [x2, y2] = p(rInner, a1)
  const [x3, y3] = p(rInner, a0)
  return [
    `M ${x0} ${y0}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${x1} ${y1}`,
    `L ${x2} ${y2}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${x3} ${y3}`,
    'Z',
  ].join(' ')
}

/** Fixed mark specs. Referenced, never re-typed at each call site. */
export const MARK = {
  lineWidth: 2,
  dotRadius: 4.5, // >= 8px diameter
  dotRing: 2, // surface-coloured ring so dots stay legible where they overlap
  areaOpacity: 0.12,
  barMax: 24, // never fill the band — the leftover IS the design
  barRadius: 4,
  barGap: 2, // surface gap between touching marks
  gridWidth: 1,
} as const
