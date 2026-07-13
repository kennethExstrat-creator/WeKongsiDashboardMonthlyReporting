import type { ReactNode } from 'react'

/**
 * The primitive set. Every screen is built from these, so a change here
 * re-skins the whole app — and breaking a prop signature here breaks five
 * pages at once. Restyle freely; add props additively; never remove one.
 *
 * The look is the B2C member portal: white cards, 16px radii, shadows so soft
 * they read as depth rather than as a border, pill buttons, mint accents.
 *
 * COLOUR DISCIPLINE: only tokens. The brand green #0F9E6E is 3.42:1 on white —
 * a chart mark and an icon colour, never a button background and never small
 * text. Anything a user has to READ uses --wk-primary (#0B7C56, 5.21:1).
 */

export function Card({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <div
      className={`rounded-lg border border-line-soft bg-surface shadow-soft ${className}`}
    >
      {children}
    </div>
  )
}

/* --------------------------------------------------------------------------
   IconTile — the pastel chip the portal puts behind every quick-action and KPI
   icon. 40×40, gradient fill, icon in a colour that survives BOTH themes.

   The four text colours below are chosen, not decorative: the brand and ink
   ramps do not flip in dark mode, so text-brand-700 on the dark mint tile would
   be dark-on-dark. primary / info / warning / series-5 all re-map in the dark
   block and stay legible on their own tile.
   -------------------------------------------------------------------------- */

export type IconTone = 'mint' | 'sky' | 'lilac' | 'amber'

const TILE: Record<IconTone, string> = {
  mint: 'wk-mint text-primary',
  sky: 'wk-sky text-info',
  lilac: 'wk-lilac text-series-5',
  amber: 'wk-amber text-warning',
}

export function IconTile({
  tone = 'mint',
  children,
  className = '',
}: {
  tone?: IconTone
  children: ReactNode
  className?: string
}) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${TILE[tone]} ${className}`}
    >
      {children}
    </span>
  )
}

export function PageHeader({
  title,
  subtitle,
  action,
  greeting,
}: {
  title: string
  subtitle?: ReactNode
  action?: ReactNode
  /** Optional friendly line above the title, e.g. "Good morning, Aida". */
  greeting?: ReactNode
}) {
  return (
    <div className="mb-7 flex flex-wrap items-start justify-between gap-4">
      <div>
        {/* text-primary, not text-brand-600: the brand ramp is a fixed hex that does
            NOT re-map in the dark block, so #0B7C56 on the dark surface (#141A34)
            is 3.29:1 and fails AA for text. --wk-primary flips to #22C79A there
            (7.91:1) and is 5.21:1 on white. */}
        {greeting && <p className="mb-1 text-sm font-medium text-primary">{greeting}</p>}
        <h1 className="text-[1.75rem] font-semibold leading-tight tracking-tight text-ink">
          {title}
        </h1>
        {subtitle && <p className="mt-1.5 max-w-3xl text-sm text-muted">{subtitle}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

/**
 * KPI tile. Numbers are tabular so a row of tiles doesn't shimmy as the digits
 * change.
 *
 * `tone` was already load-bearing when this was restyled — page.tsx and
 * calendar/page.tsx use it to turn a value amber or red ('warn' | 'bad'). It
 * keeps that meaning. The pastel icon tile is a SEPARATE axis (`iconTone`), so
 * a stat can be both "bad" and wear a mint chip without the two fighting. For
 * convenience `tone` also accepts a pastel name, which tints the chip and
 * leaves the value in default ink.
 */
type StatTone = 'default' | 'good' | 'warn' | 'bad'

const VALUE_TONE: Record<StatTone, string> = {
  default: 'text-ink',
  good: 'text-success',
  warn: 'text-warning',
  bad: 'text-danger',
}

function isIconTone(t: StatTone | IconTone): t is IconTone {
  return t === 'mint' || t === 'sky' || t === 'lilac' || t === 'amber'
}

export function Stat({
  label,
  value,
  hint,
  tone = 'default',
  icon,
  iconTone,
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: StatTone | IconTone
  /** Rendered inside a pastel gradient IconTile. Usually a 20–24px inline SVG. */
  icon?: ReactNode
  iconTone?: IconTone
}) {
  const valueTone: StatTone = isIconTone(tone) ? 'default' : tone
  const chipTone: IconTone = iconTone ?? (isIconTone(tone) ? tone : 'mint')

  return (
    <Card className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {/* text-primary, not text-brand-600 — see PageHeader: brand-600 is dark
              green on a dark surface in dark mode (3.29:1), and this is 11px text. */}
          <div className="text-[0.6875rem] font-semibold uppercase tracking-wider text-primary">
            {label}
          </div>
          <div className={`tnum mt-2 text-[1.75rem] font-semibold leading-none ${VALUE_TONE[valueTone]}`}>
            {value}
          </div>
          {hint && <div className="mt-2 text-xs text-muted">{hint}</div>}
        </div>
        {icon && <IconTile tone={chipTone}>{icon}</IconTile>}
      </div>
    </Card>
  )
}

type BadgeTone = 'active' | 'risk' | 'terminal' | 'neutral' | 'info'

/**
 * Tints are token-derived (`/10` of a semantic colour) rather than Tailwind's
 * stock palette, so they follow the theme into dark mode instead of staying a
 * bright chip on a navy card.
 *
 * THE LABEL IS 12px, SO IT NEEDS 4.5:1 — and two of these semantic colours cannot
 * deliver that as text (all figures computed against the light surfaces the badge
 * actually lands on: white card, surface-alt row, sunk row):
 *
 *   warning #B45309 on its own 10% tint  4.05–4.39:1  FAIL  (5.02:1 even on bare white)
 *   info    #2A78D6 on its own 10% tint  3.91:1       FAIL  (4.42:1 even on bare white)
 *   danger  #BE123C on its own 10% tint  4.71–5.29:1  pass
 *   nav-active pair                      6.29 / 6.65  pass
 *
 * Amber and blue are ICON/CHART colours here, exactly like the brand green. So for
 * those two the semantic colour moves to the CHIP and the RING, and the label is set
 * in ink (13.6–15.5:1 on every surface, both themes). No tint alpha rescues them:
 * the ceiling on bare white is already below 4.5:1.
 */
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: BadgeTone }) {
  const cls: Record<BadgeTone, string> = {
    active: 'bg-nav-active-bg text-nav-active-fg ring-nav-active-fg/15',
    risk: 'bg-warning/10 text-ink ring-warning/35',
    terminal: 'bg-danger/10 text-danger ring-danger/20',
    neutral: 'bg-surface-alt text-muted ring-line/60',
    info: 'bg-info/10 text-ink ring-info/35',
  }
  return (
    <span
      className={`inline-flex items-center rounded-pill px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${cls[tone]}`}
    >
      {children}
    </span>
  )
}

/** Maps a member status to a tone using its DB semantics, not a hardcoded list. */
export function statusTone(s: {
  is_paying?: boolean
  is_terminal?: boolean
  is_at_risk?: boolean
}): BadgeTone {
  if (s.is_terminal) return 'terminal'
  if (s.is_at_risk) return 'risk'
  if (s.is_paying) return 'active'
  return 'neutral'
}

export function Button({
  children,
  variant = 'primary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
}) {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-pill px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50'
  const variants = {
    // Deep green + white = 5.21:1 (AA). The BRIGHT brand green would be 3.42:1
    // and fail as button text — never use it as a button background. In dark
    // mode the token flips to bright green with ink text, which is 8.64:1.
    primary: 'bg-primary text-primary-fg shadow-brand hover:bg-primary-hover',
    secondary: 'border border-line bg-surface text-ink hover:bg-surface-alt',
    // Its own token pair: the semantic --wk-danger lightens in dark mode, where
    // white-on-it is 2.69:1 and fails. danger-bg/fg is checked in BOTH themes.
    danger: 'bg-danger-bg text-danger-fg hover:opacity-90',
    ghost: 'text-muted hover:bg-surface-alt hover:text-ink',
  }
  // className is APPENDED, not spread over — putting {...props} after className
  // would let any caller passing className silently wipe the brand colour.
  return (
    <button className={`${base} ${variants[variant]} ${className}`} {...props}>
      {children}
    </button>
  )
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <Card className="px-6 py-14 text-center">
      <p className="text-base font-semibold text-ink">{title}</p>
      {children && (
        <div className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">{children}</div>
      )}
    </Card>
  )
}

/** Dense financial table. Numerics right-aligned + tabular by convention. */
export function Table({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  )
}

export function Th({
  children,
  numeric = false,
}: {
  children: ReactNode
  numeric?: boolean
}) {
  return (
    <th
      className={`whitespace-nowrap border-b border-line-soft bg-surface-alt px-4 py-3 text-[0.6875rem] font-semibold uppercase tracking-wider text-muted ${
        numeric ? 'text-right' : 'text-left'
      }`}
    >
      {children}
    </th>
  )
}

export function Td({
  children,
  numeric = false,
  className = '',
}: {
  children: ReactNode
  numeric?: boolean
  className?: string
}) {
  return (
    <td
      className={`border-b border-line-soft px-4 py-3 ${
        numeric ? 'tnum text-right' : 'text-left'
      } ${className}`}
    >
      {children}
    </td>
  )
}
