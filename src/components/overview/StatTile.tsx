import type { ReactNode } from 'react'

/**
 * The "at a glance" tile that opens the report.
 *
 * The icon sits on a PASTEL GRADIENT chip, never on the brand green: the icon
 * colour is what has to be legible, and every pairing below was chosen so the
 * glyph clears 3:1 against its own tile in BOTH themes.
 *
 *   mint  + text-primary    — #0B7C56 on #D3F2E6 light, #22C79A on #17342A dark
 *   sky   + text-info       — #2A78D6 on #DCE9FC light, #5EA0F0 on #16233F dark
 *   lilac + text-series-5   — #4A3AA7 on #E6DDF9 light, #9085E9 on #241E3D dark
 *   amber + text-warning    — #B45309 on #FBE8C9 light, #E0A93A on #33280F dark
 *
 * The value is `.tnum`, so a row of tiles does not shimmy when a figure changes.
 */

export type TileTone = 'mint' | 'sky' | 'lilac' | 'amber'
export type TileIcon = 'members' | 'wallet' | 'records' | 'calendar'

const TONE: Record<TileTone, { tile: string; ink: string }> = {
  mint: { tile: 'wk-mint', ink: 'text-primary' },
  sky: { tile: 'wk-sky', ink: 'text-info' },
  lilac: { tile: 'wk-lilac', ink: 'text-series-5' },
  amber: { tile: 'wk-amber', ink: 'text-warning' },
}

export function StatTile({
  label,
  value,
  hint,
  tone,
  icon,
}: {
  label: string
  /** Already formatted. An em dash here means "we could not read it", never zero. */
  value: string
  hint?: ReactNode
  tone: TileTone
  icon: TileIcon
}) {
  const t = TONE[tone]

  return (
    <div className="flex items-start gap-4 rounded-[var(--wk-radius-lg)] border border-line-soft bg-surface p-5 shadow-soft">
      <span
        aria-hidden
        className={`${t.tile} ${t.ink} grid h-11 w-11 shrink-0 place-items-center rounded-[14px]`}
      >
        <Icon name={icon} />
      </span>

      <div className="min-w-0">
        <div className="text-xs font-medium uppercase tracking-wide text-muted">{label}</div>
        <div className="tnum mt-1 text-[1.75rem] font-semibold leading-tight text-ink">{value}</div>
        {hint && <div className="mt-1 text-xs leading-relaxed text-muted">{hint}</div>}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------
   Icons. Inline, 20px, currentColor — no icon dependency, and they
   inherit the tile's ink token so both themes are handled for free.
   ------------------------------------------------------------------ */
function Icon({ name }: { name: TileIcon }) {
  const common = {
    width: 20,
    height: 20,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }

  switch (name) {
    case 'members':
      return (
        <svg {...common}>
          <path d="M16 20v-1.5a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4V20" />
          <circle cx="9" cy="7" r="3.2" />
          <path d="M22 20v-1.5a4 4 0 0 0-3-3.87M16.5 4.2a4 4 0 0 1 0 5.6" />
        </svg>
      )
    case 'wallet':
      return (
        <svg {...common}>
          <path d="M3 8.5A2.5 2.5 0 0 1 5.5 6H19a2 2 0 0 1 2 2v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17z" />
          <path d="M3 8.5V7a2 2 0 0 1 2-2h11" />
          <circle cx="16.5" cy="12.5" r="1.3" />
        </svg>
      )
    case 'records':
      return (
        <svg {...common}>
          <ellipse cx="12" cy="6" rx="8" ry="3" />
          <path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6" />
          <path d="M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
        </svg>
      )
    case 'calendar':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="18" height="16" rx="2.5" />
          <path d="M3 10h18M8 3v4M16 3v4" />
          <path d="M9 15h1.5M13.5 15H15" />
        </svg>
      )
  }
}
