/**
 * The contract with the upstream export.
 *
 * We know for a fact this export is not stable — between two runs it changed the
 * format of `Suspended Start Date`, and it emits two different date formats in
 * `Created At`. The parsers handle those. What the parsers CANNOT silently
 * survive is a column being renamed, added, or removed.
 *
 * So the header row is checked strictly. If it drifts, the import fails loudly
 * with a diff, instead of quietly loading nulls into a column that moved. A
 * failed import you can see beats a successful one that lied.
 */

/**
 * Exact header row, in order, as produced by the source system.
 *
 * NOTE for the vocabulary audit: 'Wallet Balance' below is the SOURCE SYSTEM's column
 * name and must match it byte-for-byte or the header check fails. It is not UI copy.
 * Everywhere a user can see it, this value is labelled "Sharing Account".
 */
export const EXPECTED_HEADERS = [
  'Retrieving At',
  'Retrieving For Month',
  'Name',
  'Account Owner',
  'Account Owner Contact',
  'Referrer',
  'NRIC',
  'Status',
  'Package',
  'Payment Frequency',
  'First Payment Date',
  'Benefit Upgrade Countdown',
  'Next Membership Fee Due Date',
  'Wallet Balance',
  'Suspended Start Date',
  'Suspended End Date',
  'Suspended Outstanding Amount',
  'Suspended Reason',
  'Terminated At',
  'Created At',
  'Medical Remark',
  'Withdrawing In',
  'Time taken to Activate',
  'Active Status',
] as const

/** CSV header -> raw.member_export_raw column */
export const HEADER_TO_COLUMN: Record<string, string> = {
  'Retrieving At': 'retrieving_at',
  'Retrieving For Month': 'retrieving_for_month',
  Name: 'name',
  'Account Owner': 'account_owner',
  'Account Owner Contact': 'account_owner_contact',
  Referrer: 'referrer',
  NRIC: 'nric',
  Status: 'status',
  Package: 'package',
  'Payment Frequency': 'payment_frequency',
  'First Payment Date': 'first_payment_date',
  'Benefit Upgrade Countdown': 'benefit_upgrade_countdown',
  'Next Membership Fee Due Date': 'next_membership_fee_due_date',
  'Wallet Balance': 'wallet_balance',
  'Suspended Start Date': 'suspended_start_date',
  'Suspended End Date': 'suspended_end_date',
  'Suspended Outstanding Amount': 'suspended_outstanding_amount',
  'Suspended Reason': 'suspended_reason',
  'Terminated At': 'terminated_at',
  'Created At': 'created_at',
  'Medical Remark': 'medical_remark',
  'Withdrawing In': 'withdrawing_in',
  'Time taken to Activate': 'time_taken_to_activate',
  'Active Status': 'active_status',
}

export type HeaderCheck =
  | { ok: true }
  | { ok: false; missing: string[]; unexpected: string[]; message: string }

export function checkHeaders(actual: string[]): HeaderCheck {
  const clean = actual.map((h) => h.replace(/^﻿/, '').trim())
  const expected = new Set<string>(EXPECTED_HEADERS)
  const seen = new Set(clean)

  const missing = [...expected].filter((h) => !seen.has(h))
  const unexpected = clean.filter((h) => h && !expected.has(h))

  if (missing.length === 0 && unexpected.length === 0) return { ok: true }

  const parts: string[] = ['The export format has changed.']
  if (missing.length) parts.push(`Missing column(s): ${missing.join(', ')}.`)
  if (unexpected.length) parts.push(`New/renamed column(s): ${unexpected.join(', ')}.`)
  parts.push(
    'Nothing was imported. Confirm what changed upstream before loading this file — ' +
      'a moved column would silently corrupt the data.',
  )

  return { ok: false, missing, unexpected, message: parts.join(' ') }
}
