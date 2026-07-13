'use client'

import Image from 'next/image'
import { useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useState, type FormEvent } from 'react'

import { Button } from '@/components/ui'
import { supabaseBrowser } from '@/lib/supabase/client'

/**
 * Sign-in. Email + password — this is a small internal finance team and there is
 * deliberately NO public signup surface: an admin creates the user in the
 * Supabase dashboard, the DB trigger drops them into core.profile as 'viewer',
 * and that is the whole onboarding flow.
 *
 * Promoting someone is currently a manual SQL step, on purpose — a 'viewer'
 * never sees a row about an individual, an 'admin' can unmask NRICs and read
 * medical remarks. That gap should require someone to mean it:
 *
 *     update core.profile set role='admin' where email='...';
 *
 * NOTE ON LAYOUT: the root layout wraps every route in the app header/nav. A
 * signed-out visitor should not see that, so this screen paints a full-viewport
 * backdrop over it. The tidier fix is an (auth) route group with its own layout,
 * which belongs to whoever owns the layout files.
 */

const SUPABASE_CONFIGURED = Boolean(
  process.env.NEXT_PUBLIC_SUPABASE_URL &&
    (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
)

/**
 * Supabase's raw strings are terse and a little alarming. Say it plainly.
 *
 * Only ever called with a message from a Supabase response to a fetch WE made —
 * never with anything off the query string. See LINK_ERRORS for why that matters.
 */
function humanise(message: string): string {
  const m = message.toLowerCase()
  if (m.includes('invalid login credentials')) {
    return 'Incorrect email or password.'
  }
  if (m.includes('email not confirmed')) {
    return 'This account has not been confirmed yet. Check your email for the confirmation link.'
  }
  if (m.includes('rate limit') || m.includes('too many requests')) {
    return 'Too many attempts. Wait a moment and try again.'
  }
  if (m.includes('failed to fetch') || m.includes('networkerror')) {
    return 'Could not reach the server. Check your connection and try again.'
  }
  return message
}

/**
 * The ONLY messages a query string can put on this screen.
 *
 * /auth/callback hands us a fixed code, never prose. Rendering `?error=` verbatim
 * would let anyone put arbitrary official-looking text in the alert box on our
 * sign-in page — "Your account is locked, call +60..." — which React escapes (so
 * it is not XSS) but which is a perfectly good phishing lure on the front door of
 * a PDPA health-data system. An unknown code falls back to something generic.
 */
const LINK_ERRORS: Record<string, string> = {
  link_expired: 'That link has expired. Ask an administrator to send you a new one.',
  link_invalid: 'That sign-in link is invalid or has already been used.',
  auth_failed: 'We could not complete sign-in from that link. Try again, or sign in below.',
}

function linkErrorMessage(code: string | null): string | null {
  if (!code) return null
  return LINK_ERRORS[code] ?? 'We could not complete sign-in from that link. Sign in below.'
}

/**
 * Never bounce off-origin after sign-in.
 *
 * A prefix check alone is not enough. The WHATWG URL parser strips ASCII
 * tab/CR/LF *before* parsing, so `?next=%09//evil.example` arrives as
 * "/<TAB>//evil.example" — starts with "/", does not start with "//", sails past
 * a naive guard — and once the tab is dropped it is "//evil.example", a
 * protocol-relative URL pointing at another origin. Strip the control characters
 * first, then check the prefix, then confirm the resolved origin is still ours.
 */
function safeNext(raw: string | null): string {
  if (!raw) return '/'

  const cleaned = Array.from(raw)
    .filter((ch) => {
      const cp = ch.charCodeAt(0)
      return cp > 0x1f && cp !== 0x7f // drop C0 controls (incl. TAB/CR/LF) and DEL
    })
    .join('')
  if (!cleaned.startsWith('/') || cleaned.startsWith('//') || cleaned.startsWith('/\\')) {
    return '/'
  }

  const origin = window.location.origin
  try {
    const resolved = new URL(cleaned, origin)
    if (resolved.origin !== origin) return '/'
    return `${resolved.pathname}${resolved.search}`
  } catch {
    return '/'
  }
}

function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // An expired invite / reset link redirects back here with ?error=<code>.
  // Resolved through a fixed dictionary — the query string cannot dictate copy.
  const shown = error ?? linkErrorMessage(searchParams.get('error'))

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (pending) return

    setPending(true)
    setError(null)

    try {
      const supabase = supabaseBrowser()
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      })

      if (signInError) {
        setError(humanise(signInError.message))
        setPassword('')
        setPending(false)
        return
      }

      // @supabase/ssr's browser client stores the session in COOKIES, not
      // localStorage — which is the entire reason the server can see it. refresh()
      // re-renders the Server Components now that those cookies exist.
      const next = safeNext(searchParams.get('next'))
      router.replace(next)
      router.refresh()
    } catch (err) {
      setError(humanise(err instanceof Error ? err.message : 'Something went wrong.'))
      setPending(false)
    }
  }

  const inputCls =
    'w-full rounded-md border border-line bg-bg px-3 py-2 text-sm text-ink ' +
    'placeholder:text-muted/70 disabled:opacity-60'

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <div className="space-y-1.5">
        <label htmlFor="email" className="block text-xs font-medium text-ink">
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          required
          autoFocus
          disabled={pending || !SUPABASE_CONFIGURED}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@wekongsi.com"
          className={inputCls}
          aria-invalid={shown ? true : undefined}
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor="password" className="block text-xs font-medium text-ink">
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          disabled={pending || !SUPABASE_CONFIGURED}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputCls}
          aria-invalid={shown ? true : undefined}
        />
      </div>

      {shown && (
        <p
          role="alert"
          className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger"
        >
          {shown}
        </p>
      )}

      {/* bg-primary is the DEEP teal (4.75:1 with white). The bright teal would
          be 2.05:1 here and fail WCAG outright.

          Stretched from the parent, not via className: Button spreads {...props}
          AFTER its own className, so passing one would clobber bg-primary and
          quietly ship an unstyled button. */}
      <div className="[&>button]:w-full">
        <Button type="submit" disabled={pending || !SUPABASE_CONFIGURED}>
          {pending ? 'Signing in…' : 'Sign in'}
        </Button>
      </div>
    </form>
  )
}

/** Same visual footprint as the form, so the card doesn't jump when it hydrates. */
function FormSkeleton() {
  return (
    <div className="space-y-4" aria-hidden>
      <div className="h-[58px] rounded-md bg-surface-alt" />
      <div className="h-[58px] rounded-md bg-surface-alt" />
      <div className="h-[38px] rounded-md bg-surface-alt" />
    </div>
  )
}

export default function LoginPage() {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-ink-900 p-6">
      <div className="w-full max-w-sm">
        <div className="rounded-lg border border-line bg-surface p-8 shadow-[0_8px_30px_rgb(0_0_0_/_0.30)]">
          <div className="flex flex-col items-center">
            <Image
              src="/brand/wekongsi-logo.png"
              alt="WeKongsi"
              width={128}
              height={39}
              priority
            />
            <p className="mt-5 text-xs font-medium uppercase tracking-wide text-muted">
              Reporting
            </p>
            <h1 className="mt-1 text-lg font-semibold tracking-tight text-ink">Sign in</h1>
          </div>

          <div className="mt-7">
            {SUPABASE_CONFIGURED ? (
              <Suspense fallback={<FormSkeleton />}>
                <LoginForm />
              </Suspense>
            ) : (
              <p className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-warning">
                Supabase is not configured. Copy <code>.env.example</code> to{' '}
                <code>.env.local</code> and fill in the project URL and anon key.
              </p>
            )}
          </div>
        </div>

        <p className="mt-5 text-center text-xs leading-relaxed text-ink-300">
          Access is restricted to authorised WeKongsi staff. All access to member data is
          logged.
        </p>
      </div>
    </div>
  )
}
