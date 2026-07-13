const MYR = new Intl.NumberFormat('en-MY', {
  style: 'currency',
  currency: 'MYR',
  minimumFractionDigits: 2,
})
const NUM = new Intl.NumberFormat('en-MY')

export const money = (n: number | null | undefined) => (n == null ? '—' : MYR.format(n))
export const num = (n: number | null | undefined) => (n == null ? '—' : NUM.format(n))

export const pct = (n: number | null | undefined, dp = 1) =>
  n == null ? '—' : `${(n * 100).toFixed(dp)}%`

export function date(d: string | null | undefined) {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('en-MY', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

export function dateTime(d: string | null | undefined) {
  if (!d) return '—'
  return new Date(d).toLocaleString('en-MY', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export const bytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`

/**
 * The DB already masks NRIC for non-admins (mart.v_member). This only formats
 * whatever we were given — it is presentation, not a security control. Never
 * rely on it to hide anything.
 */
export function nric(v: string | null | undefined) {
  if (!v) return '—'
  if (v.includes('•')) return v // already masked server-side
  return `${v.slice(0, 6)}-${v.slice(6, 8)}-${v.slice(8)}`
}
