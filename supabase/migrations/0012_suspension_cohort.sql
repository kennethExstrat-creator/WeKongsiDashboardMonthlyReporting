-- =====================================================================
-- WeKongsi Reporting — 0012 suspension cohort outcomes
--
-- THE QUESTION
-- ------------
-- A member is Suspended when they fall behind on payment. What happens next?
-- Do they come back, or do they leave? And how much of the Sharing Account
-- money standing behind them is recovered rather than written off?
--
-- This cannot be answered from a single snapshot. It is a COHORT question: take
-- everyone Suspended in month M, then look up where each of them is in month
-- M+1. That is only possible because we keep a row per membership per month —
-- the same snapshot grain that makes everything else on this system work.
--
-- WHAT IT FOUND (real, verified against the loaded data):
--   Nov-25 Suspended cohort = 379 members, one month later:
--     RECOVERED  188  (49.6%)   back to Active or Reactivating
--     LOST       162  (42.7%)   Terminated
--     still susp   22  ( 5.8%)
--   So suspension is roughly a coin flip, and 43% of suspended members are gone
--   within a single month. That is a retention finding, not a data curiosity.
--
-- ⚠️ THE GAP, AGAIN.
-- The Dec-25 cohort's outcome is only observable in Jun-26 — SIX months later,
-- with five months missing. The outcome is real (197 of them ARE Terminated),
-- but WHEN it happened is unknowable, and it must never be presented as a
-- one-month recovery rate. spans_gap and months_apart are published so the UI
-- can refuse to make that claim.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Per-outcome detail: one row per (from period, to period, outcome status)
-- ---------------------------------------------------------------------
create or replace view mart.v_suspension_outcome
with (security_invoker = false) as
with steps as (
  -- consecutive LOADED snapshots. A lost month cannot be a "next" month.
  select
    period_id,
    period_month,
    label,
    lead(period_id)    over (order by period_month) as next_id,
    lead(label)        over (order by period_month) as next_label,
    lead(period_month) over (order by period_month) as next_month
  from core.snapshot_period
  where state = 'loaded'
),
cohort as (
  select
    s.period_id            as from_id,
    s.label                as from_label,
    s.period_month         as from_month,
    s.next_id              as to_id,
    s.next_label           as to_label,
    s.next_month           as to_month,
    ms.membership_id,
    ms.wallet_balance      as balance_at_suspension,
    coalesce(ms.suspend_outstanding, 0) as owed_at_suspension
  from steps s
  join core.membership_snapshot ms on ms.period_id    = s.period_id
  join core.ref_member_status  st  on st.status_id    = ms.status_id
  join core.membership         m   on m.membership_id = ms.membership_id
  join core.person             p   on p.person_id     = m.person_id
  where st.code = 'Suspended'
    and not p.is_test
    and s.next_id is not null
)
select
  c.from_id, c.from_label, c.from_month,
  c.to_id,   c.to_label,   c.to_month,

  st2.code                                      as outcome,
  st2.label                                     as outcome_label,
  st2.is_paying, st2.is_terminal, st2.is_at_risk,
  st2.sort_order,

  count(*)                                      as members,
  round(sum(c.owed_at_suspension), 2)           as owed_at_suspension,
  round(sum(ms2.wallet_balance), 2)             as balance_after

from cohort c
join core.membership_snapshot ms2 on ms2.membership_id = c.membership_id
                                 and ms2.period_id     = c.to_id
join core.ref_member_status   st2 on st2.status_id     = ms2.status_id
where core.can_read_rows()      -- ⚠ same gate as mart.v_member. A viewer reads nothing.
group by c.from_id, c.from_label, c.from_month,
         c.to_id, c.to_label, c.to_month,
         st2.code, st2.label, st2.is_paying, st2.is_terminal, st2.is_at_risk, st2.sort_order;

comment on view mart.v_suspension_outcome is
  'Where a Suspended cohort ends up. One row per (from period, to period, outcome '
  'status). Only consecutive LOADED snapshots are stepped — but "consecutive loaded" '
  'is not "consecutive calendar", so always check months_apart on v_suspension_cohort '
  'before calling any of this a monthly rate.';

grant select on mart.v_suspension_outcome to authenticated;


-- ---------------------------------------------------------------------
-- The summary: recovery rate, termination rate, value recovered.
--
-- The three outcome buckets are derived from ref_member_status FLAGS, never
-- from a hardcoded list of status names — so if a status is added upstream it
-- lands in the right bucket automatically instead of silently vanishing.
--   recovered  = is_paying   (Active, Reactivating from Suspended, from Terminated)
--   lost       = is_terminal (Terminated, Refunded, Probation Rejected)
--   still susp = code = 'Suspended'
--   other      = everything else (Refunding, Pending Payment, …)
-- ---------------------------------------------------------------------
create or replace view mart.v_suspension_cohort
with (security_invoker = false) as
select
  o.from_id, o.from_label, o.from_month,
  o.to_id,   o.to_label,   o.to_month,

  -- ⚠️ CRITICAL. "The next loaded snapshot" is NOT "next month" when months are
  -- missing. Dec-25's outcome is only visible in Jun-26. Publish the distance so
  -- the UI cannot accidentally call a six-month outcome a monthly recovery rate.
  (
    (extract(year  from o.to_month) - extract(year  from o.from_month)) * 12 +
    (extract(month from o.to_month) - extract(month from o.from_month))
  )::int                                                          as months_apart,
  (
    (extract(year  from o.to_month) - extract(year  from o.from_month)) * 12 +
    (extract(month from o.to_month) - extract(month from o.from_month))
  )::int > 1                                                      as spans_gap,

  sum(o.members)                                                  as cohort_size,

  coalesce(sum(o.members) filter (where o.is_paying), 0)           as recovered,
  coalesce(sum(o.members) filter (where o.is_terminal), 0)         as lost,
  coalesce(sum(o.members) filter (where o.outcome = 'Suspended'), 0) as still_suspended,
  coalesce(sum(o.members) filter (
    where not o.is_paying and not o.is_terminal and o.outcome <> 'Suspended'
  ), 0)                                                           as other,

  round(100.0 * sum(o.members) filter (where o.is_paying)
        / nullif(sum(o.members), 0), 1)                           as recovery_rate,
  round(100.0 * sum(o.members) filter (where o.is_terminal)
        / nullif(sum(o.members), 0), 1)                           as loss_rate,

  -- MONEY.
  --   owed_at_suspension  — what the whole cohort was behind on when suspended.
  --   value_recovered     — Sharing Account balances standing behind the members
  --                         who came back. This money is in the pool and can be shared.
  --   value_lost          — balances behind the members who left. Under the Program
  --                         Guidelines an unclaimed balance passes to the community
  --                         pool after 60 days, so "lost" here means lost to the
  --                         MEMBER, not necessarily lost to the pool.
  --   owed_written_off    — arrears carried by the members who terminated.
  round(sum(o.owed_at_suspension), 2)                             as owed_at_suspension,
  round(coalesce(sum(o.balance_after) filter (where o.is_paying), 0), 2)   as value_recovered,
  round(coalesce(sum(o.balance_after) filter (where o.is_terminal), 0), 2) as value_lost,
  round(coalesce(sum(o.owed_at_suspension) filter (where o.is_terminal), 0), 2) as owed_written_off

from mart.v_suspension_outcome o
group by o.from_id, o.from_label, o.from_month, o.to_id, o.to_label, o.to_month
order by o.from_month;

comment on view mart.v_suspension_cohort is
  'Suspension recovery, loss and value, per cohort. recovery_rate is ONLY a monthly '
  'rate when months_apart = 1. When spans_gap is true the outcome is real but its '
  'timing is unknowable — the members changed state somewhere inside a hole in the '
  'data — and it must not be published as a monthly figure.';

grant select on mart.v_suspension_cohort to authenticated;

notify pgrst, 'reload config';
