-- =====================================================================
-- WeKongsi Reporting — 0011 status counts per period
--
-- WHY
-- ---
-- The Overview's status chart currently derives its counts by keyset-scanning
-- the whole month through PostgREST — up to 19 round trips for an 18k-row
-- snapshot. Adding a "compare with the previous month" toggle would double that
-- to ~38. That is absurd for eleven numbers.
--
-- This view answers the question in ONE row per (period × status): about 11 rows
-- a month, ~120 rows for the whole history. A single request, no paging, no scan.
--
-- SECURITY: this is an AGGREGATE — no NRIC, no name, no individual. But it must
-- still respect who may see member data at all, so it carries the same gate as
-- mart.v_member: core.can_read_rows(). A `viewer` (aggregates-only role) reads
-- zero rows here, exactly as they do from v_member, rather than getting a
-- backdoor to the member base through a COUNT.
--
-- Test accounts are excluded here for the same reason v_member excludes them:
-- if the two disagreed, the chart and the KPI beside it would print different
-- totals under the same label — which is the wrong-ratio bug this report exists
-- to avoid.
-- =====================================================================

create or replace view mart.v_status_by_period
with (security_invoker = false) as
select
  sp.period_id,
  sp.period_month,
  sp.label                                       as period_label,

  st.status_id,
  st.code                                        as status,
  st.label                                       as status_label,
  st.is_paying,
  st.is_terminal,
  st.is_at_risk,
  st.sort_order,

  count(*)                                       as members,
  round(coalesce(sum(ms.wallet_balance), 0), 2)  as pool,
  count(*) filter (where ms.is_fee_exempt)       as fee_exempt,
  count(*) filter (where ms.wallet_balance = 0)  as empty_account

from core.membership_snapshot ms
join core.snapshot_period   sp on sp.period_id    = ms.period_id
join core.membership        m  on m.membership_id = ms.membership_id
join core.person            p  on p.person_id     = m.person_id
join core.ref_member_status st on st.status_id    = ms.status_id
where not p.is_test              -- same exclusion as mart.v_member. Must not drift.
  and core.can_read_rows()       -- ⚠ the authorisation gate. A viewer reads nothing.
group by sp.period_id, sp.period_month, sp.label,
         st.status_id, st.code, st.label, st.is_paying, st.is_terminal,
         st.is_at_risk, st.sort_order;

comment on view mart.v_status_by_period is
  'Status counts and Sharing Account totals, one row per (period, status). ~11 rows '
  'per month. Lets the Overview draw its status chart — and compare two months — in '
  'a single request instead of keyset-scanning 18k rows twice. Excludes test accounts '
  'and carries the same core.can_read_rows() gate as mart.v_member, so it is not a '
  'backdoor to the member base for a viewer.';

grant select on mart.v_status_by_period to authenticated;

notify pgrst, 'reload config';
