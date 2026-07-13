import { NextResponse, type NextRequest } from 'next/server'

import { supabaseServer } from '@/lib/supabase/server'

/**
 * Auth code exchange.
 *
 * Nothing in the app links here directly — Supabase does. Every email Supabase
 * sends lands on this route:
 *
 *   invite    — an admin adds a user in the Supabase dashboard (there is no
 *               public signup surface, by design)
 *   recovery  — password reset
 *   magiclink / email — confirmation links
 *
 * Two link shapes exist depending on the age of the email template, so handle
 * both rather than guessing which one a given Supabase project emits:
 *   ?code=...                  -> PKCE, exchangeCodeForSession
 *   ?token_hash=...&type=...   -> OTP,  verifyOtp
 *
 * On success the session cookies are written by supabaseServer() (a Route
 * Handler is allowed to set cookies) and we redirect into the app.
 */

/**
 * Only ever redirect within this app.
 *
 * A PREFIX CHECK ALONE IS NOT ENOUGH, and the way it fails is nasty: the WHATWG
 * URL parser strips ASCII tab/CR/LF from its input *before* parsing. So
 * `?next=%09//evil.example` arrives as "/<TAB>//evil.example" — it starts with
 * "/", it does not start with "//", so a naive guard waves it through — and then
 * `new URL()` deletes the tab, leaving "//evil.example": a protocol-relative URL
 * resolving to https://evil.example. That is a live open redirect on our own
 * sign-in flow.
 *
 * So: strip the control characters FIRST, then check the prefix, then confirm the
 * fully-resolved origin is still ours. The last check is the only one that cannot
 * be outsmarted by URL-parser trivia, so it is the one that actually holds.
 */
function safeNext(raw: string | null, origin: string): string {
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

  let resolved: URL
  try {
    resolved = new URL(cleaned, origin)
  } catch {
    return '/'
  }
  if (resolved.origin !== origin) return '/'

  return `${resolved.pathname}${resolved.search}`
}

/**
 * Error CODES, never error prose.
 *
 * `error_description` is attacker-controlled — anyone can hit /auth/callback with
 * any query string — and whatever we forward gets rendered inside an official
 * looking alert box on our sign-in page. Reflecting it verbatim hands a stranger
 * a text box on our login screen ("Your account is locked, call +60...").
 * React escapes the HTML so it is not XSS, but it is a ready-made phishing lure
 * on the front door of a PDPA health-data system.
 *
 * So the wire format is a fixed code. /login owns the wording.
 */
type LinkErrorCode = 'link_expired' | 'link_invalid' | 'auth_failed'

function classify(message: string): LinkErrorCode {
  const m = message.toLowerCase()
  if (m.includes('expired')) return 'link_expired'
  if (m.includes('invalid') || m.includes('not found')) return 'link_invalid'
  return 'auth_failed'
}

function loginWithError(
  request: NextRequest,
  code: LinkErrorCode,
  detail: string,
): NextResponse {
  // The real reason goes to the server log, where it is useful and cannot be
  // weaponised. The browser only ever learns the code.
  console.error(`[auth/callback] ${code}: ${detail}`)

  const url = request.nextUrl.clone()
  url.pathname = '/login'
  url.search = ''
  url.searchParams.set('error', code)
  return NextResponse.redirect(url)
}

/**
 * Supabase's OTP types as an allowlist. `type` comes off the query string, so
 * casting it straight into verifyOtp() is an unchecked assertion on untrusted
 * input — precisely the hole `strict` exists to close.
 */
const OTP_TYPES = ['invite', 'recovery', 'magiclink', 'email', 'signup'] as const
type OtpType = (typeof OTP_TYPES)[number]

function asOtpType(raw: string | null): OtpType | null {
  return OTP_TYPES.includes(raw as OtpType) ? (raw as OtpType) : null
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  const origin = request.nextUrl.origin

  // Supabase reports failures (expired link, already used) on the query string.
  const errorDescription = params.get('error_description') ?? params.get('error')
  if (errorDescription) {
    return loginWithError(request, classify(errorDescription), errorDescription)
  }

  const code = params.get('code')
  const tokenHash = params.get('token_hash')
  const otpType = asOtpType(params.get('type'))
  const next = safeNext(params.get('next'), origin)

  const supabase = await supabaseServer()

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code)
    if (error) return loginWithError(request, classify(error.message), error.message)
  } else if (tokenHash && otpType) {
    const { error } = await supabase.auth.verifyOtp({
      type: otpType,
      token_hash: tokenHash,
    })
    if (error) return loginWithError(request, classify(error.message), error.message)
  } else {
    return loginWithError(
      request,
      'link_invalid',
      `missing or unrecognised params (code=${Boolean(code)}, token_hash=${Boolean(
        tokenHash,
      )}, type=${params.get('type') ?? 'none'})`,
    )
  }

  // `next` is already origin-checked and normalised to a path by safeNext().
  return NextResponse.redirect(new URL(next, origin))
}
