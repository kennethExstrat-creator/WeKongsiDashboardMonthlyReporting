-- =====================================================================
-- WeKongsi Reporting — 0010 data quality surface
--
-- WHY
-- ---
-- The pipeline already REPAIRS a lot (leading-zero NRICs, 13-digit NRICs with a
-- trailing dedup digit, two date formats in one column, the composite suspended-
-- date field, the fee-exempt sentinel) and REJECTS anything it will not guess at.
--
-- But repair is currently INVISIBLE. A row that was silently fixed looks exactly
-- like a row that was always clean. That is fine when the repair is right, and
-- dangerous when it isn't — and the source export has already changed format on
-- us once without warning.
--
-- So: surface every repair, not just every rejection. If next month's file is
-- worse, the number of repaired rows is the first thing that moves — and it
-- should be visible BEFORE anyone builds a board slide on it.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Per-period data quality. One row per snapshot month.
-- ---------------------------------------------------------------------
create or replace view mart.v_data_quality as
select
  sp.period_id,
  sp.period_month,
  sp.label,
  sp.state,
  sp.row_count,

  count(ms.membership_id)                                        as rows_loaded,

  -- REPAIRS: rows that loaded, but only because a rule fixed them.
  count(*) filter (where p.nric_repaired)                        as nric_repaired,
  count(*) filter (where not p.nric_is_valid)                    as nric_unparseable,
  count(*) filter (where p.birth_date is null)                   as birth_date_missing,
  count(*) filter (where ao.is_placeholder_contact)              as placeholder_contact,

  -- SUSPECT: loaded and plausible, but worth a human look.
  count(*) filter (where p.is_test)                              as test_accounts,
  count(*) filter (
    where st.is_paying and ms.wallet_balance = 0
  )                                                              as paying_but_empty_account,
  count(*) filter (
    where p.birth_date is not null
      and extract(year from age(sp.period_month, p.birth_date)) > 100
  )                                                              as implausible_age,
  count(*) filter (where ms.wallet_balance < 0)                  as negative_balance,

  -- the batch that produced this month
  max(ms.batch_id)                                               as batch_id

from core.snapshot_period sp
left join core.membership_snapshot ms on ms.period_id     = sp.period_id
left join core.membership          m  on m.membership_id  = ms.membership_id
left join core.person              p  on p.person_id      = m.person_id
left join core.account_owner       ao on ao.owner_id      = m.owner_id
left join core.ref_member_status   st on st.status_id     = ms.status_id
group by sp.period_id, sp.period_month, sp.label, sp.state, sp.row_count
order by sp.period_month;

comment on view mart.v_data_quality is
  'Per-month data quality. Surfaces REPAIRS (rows that only loaded because a rule '
  'fixed them) alongside rejects. A jump in nric_repaired or nric_unparseable is '
  'the earliest signal that the upstream export has degraded again.';

grant select on mart.v_data_quality to authenticated;

-- ---------------------------------------------------------------------
-- Month-over-month movement. This is the anomaly detector.
--
-- A snapshot that quietly loses 40% of its Active members is not a data-quality
-- problem the parsers can catch — every row is well-formed. It is only visible
-- by comparing against the previous month. So compare.
-- ---------------------------------------------------------------------
create or replace view mart.v_period_movement as
with per as (
  select
    sp.period_id,
    sp.period_month,
    sp.label,
    count(*)                                                as records,
    count(*) filter (where st.code = 'Active')              as active,
    count(*) filter (where st.is_at_risk)                   as at_risk,
    count(*) filter (where st.is_terminal)                  as terminal,
    count(*) filter (where ms.is_fee_exempt)                as fee_exempt,
    round(sum(ms.wallet_balance), 2)                        as pool
  from core.snapshot_period sp
  join core.membership_snapshot ms on ms.period_id = sp.period_id
  join core.ref_member_status   st on st.status_id = ms.status_id
  where sp.state = 'loaded'
  group by sp.period_id, sp.period_month, sp.label
)
select
  cur.period_id,
  cur.period_month,
  cur.label,
  prev.label                                          as prev_label,
  cur.records, cur.active, cur.at_risk, cur.terminal, cur.fee_exempt, cur.pool,

  cur.records    - prev.records                       as d_records,
  cur.active     - prev.active                        as d_active,
  cur.at_risk    - prev.at_risk                       as d_at_risk,
  cur.terminal   - prev.terminal                      as d_terminal,
  cur.fee_exempt - prev.fee_exempt                    as d_fee_exempt,
  cur.pool       - prev.pool                          as d_pool,

  -- percentage moves, guarded against divide-by-zero
  case when prev.active > 0
       then round(100.0 * (cur.active - prev.active) / prev.active, 1) end   as pct_active,
  case when prev.pool > 0
       then round(100.0 * (cur.pool - prev.pool) / prev.pool, 1) end         as pct_pool,
  case when prev.fee_exempt > 0
       then round(100.0 * (cur.fee_exempt - prev.fee_exempt) / prev.fee_exempt, 1) end
                                                                             as pct_fee_exempt,

  -- ⚠️ A month with a >20% swing in the paying base, or a collapse in the
  -- fee-exempt cohort, is either a real business event or a broken import.
  -- Either way a human must look at it. This is exactly the shape of the L&L
  -- collapse (689 fee-exempt members -> 0) that nobody noticed for six months.
  (
    (prev.active > 0 and abs(cur.active - prev.active)::numeric / prev.active > 0.20)
    or (prev.fee_exempt > 0 and abs(cur.fee_exempt - prev.fee_exempt)::numeric / prev.fee_exempt > 0.50)
    or (prev.pool > 0 and abs(cur.pool - prev.pool) / prev.pool > 0.30)
  )                                                                          as needs_review,

  -- gap-aware: was the previous LOADED month actually the previous CALENDAR
  -- month? If not, these deltas span a hole and cannot be read as a monthly move.
  -- NB: date - date yields an INTEGER number of days in Postgres, not an interval.
  (cur.period_month - prev.period_month) > 32                                as spans_gap,
  prev.period_month                                                          as prev_period_month

from per cur
left join lateral (
  select * from per p where p.period_month < cur.period_month
  order by p.period_month desc limit 1
) prev on true
order by cur.period_month;

comment on view mart.v_period_movement is
  'Month-over-month movement with an anomaly flag. needs_review fires on a >20% '
  'swing in Active, >50% in the fee-exempt cohort, or >30% in the Sharing Account '
  'pool. spans_gap is CRITICAL: when the previous loaded month is not the previous '
  'calendar month (Dec-25 -> Jun-26), these deltas cover a hole and must NOT be '
  'presented as a monthly change.';

grant select on mart.v_period_movement to authenticated;

-- ---------------------------------------------------------------------
-- The cleaning rules the pipeline actually applies, as data.
--
-- Not documentation that rots in a README — a table the UI reads, so what the
-- app SAYS it does and what it DOES cannot drift apart.
-- ---------------------------------------------------------------------
create table if not exists core.cleaning_rule (
  rule_id     smallint primary key,
  code        text not null unique,
  title       text not null,
  what        text not null,   -- what it does
  why         text not null,   -- the real defect it was written for
  action      text not null,   -- 'repair' | 'reject' | 'flag' | 'block'
  sort_order  smallint not null
);

insert into core.cleaning_rule (rule_id, code, title, what, why, action, sort_order) values
 (1,'header_guard','Export format guard',
  'Compares the CSV header row against the expected 24 columns. If a column is renamed, added or removed, the whole import is BLOCKED with a diff.',
  'The upstream export is not stable. A moved column would silently load nulls into the wrong field — a failed import you can see beats a successful one that lied.',
  'block',10),

 (2,'nric_leading_zero','NRIC leading zeros',
  'An NRIC shorter than 12 digits is zero-padded back to 12.',
  'A spreadsheet upstream treats NRIC as a number and eats the leading zeros. 6,769 of 45,418 rows were affected; 99.1% decode to a valid birth date once restored.',
  'repair',20),

 (3,'nric_trailing_digit','NRIC trailing sequence digit',
  'A 13-digit NRIC has its last digit stripped, but only when the remaining 12 form a valid NRIC.',
  'The legacy system appended 0/1 to disambiguate a re-registration. Dropping the LAST digit yields a valid birth date for 23/23; dropping the first works for only 4/23.',
  'repair',30),

 (4,'created_at_formats','Two date formats in one column',
  'Created At is parsed as both ISO (2025-11-09 20:57:03) and D-Mon-YYYY (4-Jul-2026).',
  'The export emits both. Three of the four D-Mon-YYYY rows are ACTIVE members — an ISO-only parser drops live members without a word.',
  'repair',40),

 (5,'suspend_composite','Composite suspension dates',
  'Recovers the end date hidden inside the start-date field (2025-11-11 ... - 2025-12-07 ... (26 day left)).',
  'The export changed format between two runs. 745 suspension end dates live inside the START column and would otherwise be silently lost.',
  'repair',50),

 (6,'fee_exempt_sentinel','Fee-exempt sentinel',
  'Next Membership Fee Due Date is days-left. A value >= 1000 (observed 35,545-35,782, all decoding to ~Nov 2123) means NO due date — fee-exempt.',
  'Real countdowns top out at 413. The gap is unambiguous, so the sentinel is split into is_fee_exempt + days_to_next_fee rather than being read as a date.',
  'repair',60),

 (7,'null_normalise','Placeholder nulls',
  $q$The export uses '' and '-' interchangeably for empty. Both become NULL.$q$,
  'Otherwise a dash is a value, and every count of "has a suspension reason" is wrong.',
  'repair',70),

 (8,'dedupe','Exact duplicate rows',
  'Rows identical on (NRIC, Created At) are collapsed to one.',
  'The export carries a genuine duplicate row. The natural key is the membership episode, not the person — a rejoiner legitimately has two.',
  'repair',80),

 (9,'unknown_status','Unknown member status',
  'A status not in the reference list REJECTS the row. It is never guessed at or mapped to the nearest match.',
  'A new status upstream is a business change we must be told about, not something to paper over.',
  'reject',90),

 (10,'nric_unrecoverable','Unrecoverable NRIC',
  'An NRIC that cannot be repaired to 12 valid digits rejects the row, with the original text kept.',
  'Guessing an identity is worse than refusing to load one.',
  'reject',100),

 (11,'phantom_period','Rows from the wrong month',
  'A row whose period disagrees with the batch is rejected.',
  $q$The file carried a 'Dec-99' row with every other field empty.$q$,
  'reject',110),

 (12,'test_account','Test accounts',
  $q$Members named TEST / TESTING / DUMMY are flagged and EXCLUDED from every report by default.$q$,
  'There is a member literally named TEST. Deleting it would lose the audit trail; counting it would corrupt every metric.',
  'flag',120),

 (13,'placeholder_contact','Placeholder phone numbers',
  'The contact 60160000000 is flagged as a placeholder.',
  'It appears on 2,832 rows. It is not a real number and must not be treated as one.',
  'flag',130),

 (14,'anomaly','Month-over-month anomaly',
  'A >20% swing in Active, >50% in the fee-exempt cohort, or >30% in the pool flags the month for review.',
  'The entire 689-member L&L fee-exempt cohort collapsed to zero and nobody noticed for six months. Every row was well-formed — only the comparison reveals it.',
  'flag',140)
on conflict (rule_id) do update set
  title = excluded.title, what = excluded.what, why = excluded.why,
  action = excluded.action, sort_order = excluded.sort_order;

alter table core.cleaning_rule enable row level security;
create policy cleaning_rule_read on core.cleaning_rule
  for select to authenticated using (true);
grant select on core.cleaning_rule to authenticated;

notify pgrst, 'reload config';
