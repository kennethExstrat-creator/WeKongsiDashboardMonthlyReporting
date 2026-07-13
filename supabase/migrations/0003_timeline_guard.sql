-- =====================================================================
-- WeKongsi Reporting — 0003 timeline integrity + missed-import guard
--
-- Jan–May 2026 are gone for good: the manual download window was missed and
-- the source system does not retain historical snapshots.
--
-- Two jobs here:
--   1. Make the hole IMPOSSIBLE TO DRAW OVER.  Any chart that plots a trend
--      must break its line across an unavailable month, not interpolate a
--      confident straight line through five months of nothing.
--   2. Make sure it NEVER HAPPENS AGAIN.  A month that should have been
--      imported and wasn't must scream, not sit quietly absent.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. THE MONTH SPINE
--
-- A gap-free month series from the first snapshot to today, LEFT JOINed to
-- what we actually have. Every trend query must drive off this, not off
-- membership_snapshot directly — otherwise missing months simply don't
-- appear as x-axis points and the line closes over them silently.
-- ---------------------------------------------------------------------
create or replace view mart.v_timeline as
with spine as (
  select generate_series(
           (select min(period_month) from core.snapshot_period),
           date_trunc('month', current_date)::date,
           interval '1 month'
         )::date as period_month
)
select
  s.period_month,
  to_char(s.period_month, 'Mon-YY')                as label,
  coalesce(p.state, 'expected')                    as state,
  p.period_id,
  p.row_count,
  p.retrieved_at,
  p.note,
  -- the flag every chart must respect
  coalesce(p.state, 'expected') <> 'loaded'        as is_gap
from spine s
left join core.snapshot_period p using (period_month)
order by s.period_month;

comment on view mart.v_timeline is
  'Gap-free month spine. ALWAYS drive trend charts off this view and break the '
  'series wherever is_gap = true. Never interpolate across an unavailable month.';

-- ---------------------------------------------------------------------
-- 2. THE GUARD
--
-- Any month at or before the current one that we do not have, and that is not
-- explicitly written off as permanently lost, is an OVERDUE IMPORT.
-- Surface this on the dashboard and wire it to an email/Slack nudge.
-- ---------------------------------------------------------------------
create or replace view mart.v_import_overdue as
select
  period_month,
  label,
  (current_date - period_month) as days_overdue
from mart.v_timeline
where state = 'expected'
  and period_month <= date_trunc('month', current_date)::date
order by period_month;

comment on view mart.v_import_overdue is
  'Months that should have been imported and were not. Should always be empty. '
  'If a row appears here, the monthly snapshot is at risk of being lost forever — '
  'the source system does not retain history. Alert on this.';

-- ---------------------------------------------------------------------
-- 3. Data-integrity guard rails, queryable from the Import screen
-- ---------------------------------------------------------------------
create or replace view mart.v_data_health as
select
  (select count(*) from core.snapshot_period where state = 'loaded')      as months_loaded,
  (select count(*) from core.snapshot_period where state = 'unavailable') as months_lost,
  (select count(*) from mart.v_import_overdue)                            as months_overdue,
  (select count(*) from core.person)                                      as people,
  (select count(*) from core.person where not nric_is_valid)              as people_bad_nric,
  (select count(*) from core.membership)                                  as memberships,
  (select count(*) from core.membership_snapshot)                         as snapshot_rows,
  (select count(*) from raw.rejected_row)                                 as rejected_rows_all_time,
  (select max(period_month) from core.snapshot_period where state = 'loaded') as latest_month;
