'use client'

import Image from 'next/image'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'

import { SignOutButton } from '@/components/SignOutButton'

/**
 * The app rail. Mirrors the B2C member portal: white, quiet, icon + label, and
 * the active route sits in a mint pill.
 *
 * This is a client component ONLY because it needs usePathname() to know which
 * pill is lit. It deliberately fetches nothing — the signed-in user and their
 * role are resolved in the server layout and handed down as props, so no auth
 * call is ever made from the browser bundle.
 */

export type SidebarUser = {
  name: string
  email: string
  /** core.profile.role — 'admin' | 'viewer'. Shown, never trusted for access. */
  role: string
}

/* --------------------------------------------------------------------------
   Icons. Drawn here rather than pulled from a library: five icons is not worth
   a dependency, and hand-rolling them keeps the stroke weight consistent with
   the portal (1.6 on a 24 grid — lighter than most icon sets ship).
   -------------------------------------------------------------------------- */

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className="shrink-0"
    >
      {children}
    </svg>
  )
}

const HomeIcon = (
  <Icon>
    <path d="M3.5 10.2 12 3.8l8.5 6.4V19a1.5 1.5 0 0 1-1.5 1.5h-3.4v-6h-7.2v6H5A1.5 1.5 0 0 1 3.5 19z" />
  </Icon>
)

const TableIcon = (
  <Icon>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M3.5 9.5h17M9.5 9.5v10M3.5 14.5h17" />
  </Icon>
)

const UploadIcon = (
  <Icon>
    <path d="M12 15.5V4.2M8.2 8 12 4.2 15.8 8" />
    <path d="M4.5 14.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5" />
  </Icon>
)

const ClockIcon = (
  <Icon>
    <circle cx="12" cy="12" r="8.2" />
    <path d="M12 7.4V12l3 1.8" />
  </Icon>
)

/**
 * A heartbeat trace. /calendar is the Data Health module now — the month strip is
 * only one of the things it reports on — so the rail should read as a vital sign,
 * not as a date picker.
 */
const PulseIcon = (
  <Icon>
    <path d="M2.8 12h3.4l2-6.6 3.4 13.2 2.6-8 1.6 2.2h5" />
  </Icon>
)

const GearIcon = (
  <Icon>
    <circle cx="12" cy="12" r="2.9" />
    <path d="M19.1 14.4a1.5 1.5 0 0 0 .3 1.66l.06.05a1.8 1.8 0 1 1-2.55 2.55l-.05-.06a1.5 1.5 0 0 0-1.66-.3 1.5 1.5 0 0 0-.91 1.38v.16a1.8 1.8 0 0 1-3.6 0v-.09a1.5 1.5 0 0 0-.98-1.37 1.5 1.5 0 0 0-1.66.3l-.05.06A1.8 1.8 0 1 1 4.45 16.2l.06-.05a1.5 1.5 0 0 0 .3-1.66 1.5 1.5 0 0 0-1.38-.91h-.16a1.8 1.8 0 0 1 0-3.6h.09a1.5 1.5 0 0 0 1.37-.98 1.5 1.5 0 0 0-.3-1.66l-.06-.05A1.8 1.8 0 1 1 7.8 4.45l.05.06a1.5 1.5 0 0 0 1.66.3h.07a1.5 1.5 0 0 0 .91-1.38v-.16a1.8 1.8 0 0 1 3.6 0v.09a1.5 1.5 0 0 0 .91 1.37 1.5 1.5 0 0 0 1.66-.3l.05-.06a1.8 1.8 0 1 1 2.55 2.55l-.06.05a1.5 1.5 0 0 0-.3 1.66v.07a1.5 1.5 0 0 0 1.38.91h.16a1.8 1.8 0 0 1 0 3.6h-.09a1.5 1.5 0 0 0-1.37.91z" />
  </Icon>
)

type NavItem = { href: string; label: string; icon: ReactNode }

const MAIN: NavItem[] = [
  { href: '/', label: 'Overview', icon: HomeIcon },
  { href: '/explorer', label: 'Data Explorer', icon: TableIcon },
  { href: '/import', label: 'Import', icon: UploadIcon },
  { href: '/import/history', label: 'History', icon: ClockIcon },
  // Route stays /calendar — other pages link to it. Only the name and icon change.
  { href: '/calendar', label: 'Data Health', icon: PulseIcon },
]

const WORKSPACE: NavItem[] = [{ href: '/settings', label: 'Settings', icon: GearIcon }]

/**
 * Which pill is lit.
 *
 * '/' and '/import' must match EXACTLY. A naive startsWith would light Import
 * whenever you were on /import/history — two pills on at once, and the one you
 * are actually looking at is the second.
 */
function isActive(href: string, pathname: string): boolean {
  if (href === '/' || href === '/import') return pathname === href
  return pathname === href || pathname.startsWith(`${href}/`)
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = parts[0]?.[0] ?? ''
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : ''
  return (first + last).toUpperCase() || '?'
}

/**
 * text-muted, not text-faint. --wk-text-faint (#8792A6) is 3.14:1 on white — below
 * AA for text at any size, and this is 11px. --wk-text-muted is 4.97:1 on white and
 * 7.67:1 on the dark surface, and still reads as a quiet, recessive label.
 */
function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pb-2 pt-5 text-[0.6875rem] font-semibold uppercase tracking-wider text-muted">
      {children}
    </div>
  )
}

function NavLink({ item, pathname }: { item: NavItem; pathname: string }) {
  const active = isActive(item.href, pathname)
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      className={`flex items-center gap-3 rounded-pill px-3 py-2.5 text-sm font-medium transition-colors ${
        active
          ? 'bg-nav-active-bg text-nav-active-fg'
          : 'text-muted hover:bg-surface-alt hover:text-ink'
      }`}
    >
      {/* the icon inherits currentColor, so the pill colours it for free */}
      {item.icon}
      <span className="truncate">{item.label}</span>
    </Link>
  )
}

export function Sidebar({ user }: { user: SidebarUser }) {
  const pathname = usePathname()

  return (
    <aside className="sticky top-0 flex h-svh w-[248px] shrink-0 flex-col border-r border-line-soft bg-surface">
      <div className="px-5 py-6">
        <Link href="/" className="inline-flex items-center" aria-label="WeKongsi Reporting — Overview">
          <Image
            src="/brand/wekongsi-logo.png"
            alt="WeKongsi"
            width={128}
            height={39}
            priority
            className="h-8 w-auto"
          />
        </Link>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-4">
        <SectionLabel>Main</SectionLabel>
        <div className="flex flex-col gap-1">
          {MAIN.map((item) => (
            <NavLink key={item.href} item={item} pathname={pathname} />
          ))}
        </div>

        <SectionLabel>Workspace</SectionLabel>
        <div className="flex flex-col gap-1">
          {WORKSPACE.map((item) => (
            <NavLink key={item.href} item={item} pathname={pathname} />
          ))}
        </div>
      </nav>

      <div className="border-t border-line-soft p-4">
        <div className="flex items-center gap-3">
          {/* The initials are 12px TEXT, so they need 4.5:1 at the gradient's DARKEST
              point (#D3F2E6), not its average. text-primary there is 4.37:1 — a fail.
              nav-active-fg is the token designed to sit on mint: 5.96:1 light,
              7.71:1 dark. Same colour family, no visible change, passes. */}
          <div
            aria-hidden="true"
            className="wk-mint flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-nav-active-fg"
          >
            {initialsOf(user.name)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-ink" title={user.email}>
              {user.name}
            </div>
            <div className="truncate text-xs capitalize text-muted">{user.role}</div>
          </div>
        </div>

        {/* SignOutButton takes no className, so the width is set from out here. */}
        <div className="mt-3 [&>button]:w-full">
          <SignOutButton variant="secondary" />
        </div>
      </div>
    </aside>
  )
}
