'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'

import { Button } from '@/components/ui'
import { supabaseBrowser } from '@/lib/supabase/client'

/**
 * Sign out. Exported for the header to pick up later.
 *
 * signOut() clears the auth cookies; refresh() then forces the Server Components
 * to re-render without a session. Without that refresh the user stays on a
 * cached, signed-in-looking page until the next navigation — which, on a screen
 * showing member NRICs, is exactly the wrong thing to leave on a shared monitor.
 */
export function SignOutButton({
  variant = 'ghost',
}: {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
}) {
  const router = useRouter()
  const [pending, setPending] = useState(false)

  async function onClick() {
    if (pending) return
    setPending(true)
    try {
      await supabaseBrowser().auth.signOut()
    } catch {
      // Already signed out, or the network is down. Either way the destination
      // is the same — middleware will bounce them to /login if the cookie lives.
    }
    router.replace('/login')
    router.refresh()
  }

  return (
    <Button variant={variant} onClick={onClick} disabled={pending}>
      {pending ? 'Signing out…' : 'Sign out'}
    </Button>
  )
}
