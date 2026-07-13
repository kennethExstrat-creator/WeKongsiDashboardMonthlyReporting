import { Card, PageHeader } from '@/components/ui'
import { supabaseServer } from '@/lib/supabase/server'

/**
 * Placeholder. The sidebar's WORKSPACE section needs a destination, and linking
 * a visible nav item at a 404 is worse than linking it at an honest stub.
 *
 * It shows only what the signed-in user can already see about themselves. Role
 * changes are still a deliberate manual SQL step (see login/page.tsx) — there is
 * no UI to grant admin, on purpose.
 */
export default async function SettingsPage() {
  let email = ''
  let role = ''

  try {
    const sb = await supabaseServer()
    const {
      data: { user },
    } = await sb.auth.getUser()

    if (user) {
      email = user.email ?? ''
      const { data } = await sb
        .schema('core')
        .from('profile')
        .select('role')
        .eq('user_id', user.id)
        .maybeSingle()
      role = (data as { role?: string } | null)?.role ?? 'viewer'
    }
  } catch {
    // Not configured. Fall through to the empty values below.
  }

  return (
    <>
      <PageHeader
        title="Settings"
        subtitle="Your account. Nothing here is configurable yet."
      />

      <Card className="max-w-xl p-6">
        <dl className="divide-y divide-line-soft text-sm">
          <div className="flex items-center justify-between gap-4 pb-3">
            <dt className="text-muted">Signed in as</dt>
            <dd className="font-medium text-ink">{email || '—'}</dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-3">
            <dt className="text-muted">Role</dt>
            <dd className="font-medium capitalize text-ink">{role || '—'}</dd>
          </div>
          <div className="flex items-center justify-between gap-4 pt-3">
            <dt className="text-muted">Theme</dt>
            <dd className="text-ink">Follows your system</dd>
          </div>
        </dl>

        <p className="mt-5 text-xs leading-relaxed text-muted">
          A viewer never sees an individual member&apos;s NRIC or medical remarks. Changing a
          role is a deliberate database operation performed by an administrator.
        </p>
      </Card>
    </>
  )
}
