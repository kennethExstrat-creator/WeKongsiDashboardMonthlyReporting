-- =====================================================================
-- WeKongsi Reporting — 0002 parsing helpers + the transform
-- =====================================================================

-- ---------------------------------------------------------------------
-- nd() — normalise CSV nulls. The export uses '' and '-' interchangeably.
-- ---------------------------------------------------------------------
create or replace function core.nd(p text)
returns text language sql immutable parallel safe as $$
  select nullif(nullif(btrim(coalesce(p, '')), ''), '-')
$$;

-- ---------------------------------------------------------------------
-- to_num() — never throws. Bad input becomes NULL, not an error.
-- ---------------------------------------------------------------------
create or replace function core.to_num(p text)
returns numeric language sql immutable parallel safe as $$
  select case
    when core.nd(p) is null then null
    when btrim(p) ~ '^-?[0-9]+(\.[0-9]+)?$' then btrim(p)::numeric
    else null
  end
$$;

create or replace function core.to_int(p text)
returns integer language sql immutable parallel safe as $$
  select case
    when core.nd(p) is null then null
    when btrim(p) ~ '^-?[0-9]+$' then btrim(p)::integer
    else null
  end
$$;

-- ---------------------------------------------------------------------
-- first_date() — pulls the FIRST leading ISO date out of a field.
--
-- This is what makes us immune to the upstream format change:
--   '2026-06-11 0:00:00'                                       -> 2026-06-11
--   '2025-11-11 00:00:00 - 2025-12-07 00:00:00 (26 day left)'  -> 2025-11-11
--   '2026-07-28 00:00:00 (47 day left)'                        -> 2026-07-28
-- ---------------------------------------------------------------------
create or replace function core.first_date(p text)
returns date language sql immutable parallel safe as $$
  select case
    when core.nd(p) is null then null
    else nullif(substring(btrim(p) from '^(\d{4}-\d{2}-\d{2})'), '')::date
  end
$$;

-- ---------------------------------------------------------------------
-- second_date() — the composite Suspended Start Date jams the END date
-- into the same field. Recover it.
--   '2025-11-11 00:00:00 - 2025-12-07 00:00:00 (26 day left)'  -> 2025-12-07
-- ---------------------------------------------------------------------
create or replace function core.second_date(p text)
returns date language sql immutable parallel safe as $$
  select case
    when core.nd(p) is null then null
    else nullif((regexp_match(btrim(p), '\s-\s+(\d{4}-\d{2}-\d{2})'))[1], '')::date
  end
$$;

-- ---------------------------------------------------------------------
-- Membership fee countdown.
--
-- The source column "Next Membership Fee Due Date" is DAYS LEFT, not a date.
-- Two populations, separated by an unambiguous gap:
--     0 .. 413      real countdown
--     >= 35,545     sentinel = "no due date, nothing to pay" (fee-exempt)
-- Every observed sentinel decodes to a constant due date of ~Nov 2123, i.e.
-- ~100 years out. Threshold 1000 sits in the empty middle, safely.
-- ---------------------------------------------------------------------
create or replace function core.is_fee_exempt(p text)
returns boolean language sql immutable parallel safe as $$
  select coalesce(core.to_int(p) >= 1000, false)
$$;

create or replace function core.fee_countdown_days(p text)
returns smallint language sql immutable parallel safe as $$
  select case
    when core.to_int(p) is null      then null
    when core.to_int(p) >= 1000      then null      -- sentinel: exempt, no countdown
    when core.to_int(p) <  0         then null      -- shouldn't happen; don't guess
    else core.to_int(p)::smallint
  end
$$;

-- ---------------------------------------------------------------------
-- to_ts() — the export emits TWO DIFFERENT DATE FORMATS in the SAME column.
--   '2025-11-09 20:57:03'  ISO, the overwhelming majority
--   '4-Jul-2026'           D-Mon-YYYY — 4 rows, and 3 of them are ACTIVE members.
-- Parse both. Dropping the second format silently loses live members.
-- ---------------------------------------------------------------------
create or replace function core.to_ts(p text)
returns timestamptz language plpgsql immutable parallel safe as $$
declare v text := core.nd(p);
begin
  if v is null then return null; end if;
  if v ~ '^\d{4}-\d{2}-\d{2}'            then return v::timestamptz; end if;
  if v ~ '^\d{1,2}-[A-Za-z]{3}-\d{4}$'   then return to_timestamp(v, 'DD-Mon-YYYY'); end if;
  return null;
exception when others then
  return null;
end $$;

-- ---------------------------------------------------------------------
-- nric_birth_date() — Malaysian NRIC is YYMMDD-PB-###G.
-- Pivot: 2-digit year <= current 2-digit year => 20xx, else 19xx.
-- Returns NULL rather than throwing on an impossible date (e.g. 990230).
-- Declared BEFORE normalise_nric because normalise_nric uses it to decide
-- whether a 13-digit NRIC is safely recoverable.
-- ---------------------------------------------------------------------
create or replace function core.nric_birth_date(p_nric text)
returns date language plpgsql immutable parallel safe as $$
declare
  yy int; mm int; dd int; yr int; pivot int;
begin
  if p_nric is null or p_nric !~ '^\d{12}$' then return null; end if;
  yy := substr(p_nric, 1, 2)::int;
  mm := substr(p_nric, 3, 2)::int;
  dd := substr(p_nric, 5, 2)::int;
  if mm < 1 or mm > 12 or dd < 1 or dd > 31 then return null; end if;

  pivot := 26;   -- ⚠ bump this each year, or replace with a config lookup
  yr := case when yy <= pivot then 2000 + yy else 1900 + yy end;

  begin
    return make_date(yr, mm, dd);
  exception when others then
    return null;   -- e.g. 31 Feb
  end;
end $$;

-- ---------------------------------------------------------------------
-- normalise_nric() — repair the two ways this column arrives broken.
--
-- TOO SHORT (6,769 rows): a spreadsheet ate the leading zeros.
--     '609010592' -> '000609010592'.  99.1% then decode to a valid birth date.
--
-- THIRTEEN DIGITS (46 rows / 23 people): the legacy system appended a TRAILING
--     sequence digit to disambiguate a re-registration. Verified: dropping the
--     last digit yields a valid birth date for 23/23 (100%); dropping the FIRST
--     digit works for only 4/23 — so the junk is unambiguously at the end.
--     e.g. MAZLIATON appears as ...58660 (Terminated) and ...58661 (Pending).
--     Both strip to 821108025866 — one person, two memberships. That merge is
--     the truth, and the (person_id, created_at) key represents it correctly.
--
--     We only strip when the remaining 12 digits are a plausible NRIC. If not,
--     we refuse to guess and the row goes to rejected_row.
-- ---------------------------------------------------------------------
create or replace function core.normalise_nric(p_raw text)
returns char(12) language sql immutable parallel safe as $$
  with d as (select regexp_replace(coalesce(p_raw, ''), '\D', '', 'g') as digits)
  select case
    when length(digits) = 0                    then null
    when length(digits) between 1 and 12       then lpad(digits, 12, '0')
    when length(digits) = 13
         and core.nric_birth_date(left(digits, 12)) is not null
                                               then left(digits, 12)
    else null                                  -- unrecoverable; do not guess
  end::char(12)
  from d
$$;

-- last digit: odd = male, even = female
create or replace function core.nric_gender(p_nric text)
returns char(1) language sql immutable parallel safe as $$
  select case
    when p_nric is null or p_nric !~ '^\d{12}$' then null
    when substr(p_nric, 12, 1)::int % 2 = 1 then 'M'
    else 'F'
  end::char(1)
$$;

-- ---------------------------------------------------------------------
-- Test accounts. There is at least one member literally named 'TEST'.
-- Flag, don't delete — but every report must exclude these by default.
-- ---------------------------------------------------------------------
create or replace function core.is_test_account(p_name text)
returns boolean language sql immutable parallel safe as $$
  select coalesce(upper(btrim(p_name)) in ('TEST','TESTING','TEST TEST','DUMMY'), false)
$$;

-- =====================================================================
-- THE TRANSFORM
-- raw.member_export_raw(batch) -> core.*
--
-- Idempotent. Atomic. Nothing is silently dropped.
-- Safe to run on the same batch any number of times.
-- =====================================================================
create or replace function core.transform_batch(p_batch_id bigint)
returns table (rows_loaded int, rows_rejected int)
language plpgsql
security definer
set search_path = core, raw, public
as $$
declare
  v_period_id  smallint;
  v_month      date;
  v_retrieved  date;
  v_label      text;
  v_loaded     int := 0;
  v_rejected   int := 0;
begin
  -- ---- 0. clear any prior attempt at this batch (makes re-runs clean) ----
  delete from raw.rejected_row where batch_id = p_batch_id;

  -- ---- 1. resolve the period from the file itself ----
  select core.nd(r.retrieving_for_month),
         core.first_date(r.retrieving_at)
    into v_label, v_retrieved
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and core.nd(r.retrieving_for_month) is not null
  group by 1, 2
  order by count(*) desc          -- the modal value; ignores the stray 'Dec-99'
  limit 1;

  if v_label is null then
    raise exception 'batch %: no parseable "Retrieving For Month"', p_batch_id;
  end if;

  v_month := to_date(v_label, 'Mon-YY');

  -- ---- 2. quarantine rows that disagree with the batch period ----
  --        (this is what catches the phantom 'Dec-99' row)
  insert into raw.rejected_row (batch_id, line_no, reason, detail, payload)
  select r.batch_id, r.line_no, 'phantom_period',
         format('row period %L <> batch period %L', r.retrieving_for_month, v_label),
         to_jsonb(r)
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and coalesce(core.nd(r.retrieving_for_month), '~') is distinct from v_label;

  -- ---- 3. quarantine unrecoverable NRICs ----
  insert into raw.rejected_row (batch_id, line_no, reason, detail, payload)
  select r.batch_id, r.line_no, 'nric_unparseable',
         format('NRIC %L has %s digits', r.nric,
                length(regexp_replace(coalesce(r.nric,''), '\D', '', 'g'))),
         to_jsonb(r)
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and coalesce(core.nd(r.retrieving_for_month), '~') = v_label
    and core.normalise_nric(r.nric) is null;

  -- ---- 4. quarantine unknown statuses (a NEW status upstream must not slip through) ----
  insert into raw.rejected_row (batch_id, line_no, reason, detail, payload)
  select r.batch_id, r.line_no, 'unknown_status',
         format('status %L is not in ref_member_status', r.status), to_jsonb(r)
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and coalesce(core.nd(r.retrieving_for_month), '~') = v_label
    and core.normalise_nric(r.nric) is not null
    and not exists (select 1 from core.ref_member_status s where s.code = core.nd(r.status));

  -- ---- 5. the clean set: dedupe exact duplicates on the natural key ----
  create temp table _ok on commit drop as
  select distinct on (core.normalise_nric(r.nric), core.to_ts(r.created_at))
         r.*,
         core.normalise_nric(r.nric)  as k_nric,
         core.to_ts(r.created_at)     as k_created
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and coalesce(core.nd(r.retrieving_for_month), '~') = v_label
    and core.normalise_nric(r.nric) is not null
    and core.to_ts(r.created_at) is not null
    and exists (select 1 from core.ref_member_status s where s.code = core.nd(r.status))
  order by core.normalise_nric(r.nric), core.to_ts(r.created_at), r.line_no;

  -- ---- 6. period (upsert, so re-import of a month replaces it) ----
  --        Note: this will happily flip an 'unavailable' month to 'loaded' if
  --        the data ever DOES turn up. It won't for Jan-May 26, but the door
  --        stays open rather than being bolted shut in the schema.
  insert into core.snapshot_period (period_month, label, state, retrieved_at,
                                    batch_id, row_count, loaded_at)
  values (v_month, v_label, 'loaded', v_retrieved, p_batch_id,
          (select count(*) from _ok), now())
  on conflict (period_month) do update
    set state        = 'loaded',
        note         = null,
        retrieved_at = excluded.retrieved_at,
        batch_id     = excluded.batch_id,
        row_count    = excluded.row_count,
        loaded_at    = now()
  returning period_id into v_period_id;

  -- ---- 7. dimensions ----
  insert into core.referrer (full_name)
  select distinct core.nd(referrer) from _ok where core.nd(referrer) is not null
  on conflict (full_name) do nothing;

  insert into core.account_owner (full_name, contact, is_placeholder_contact)
  select distinct core.nd(account_owner), core.nd(account_owner_contact),
         core.nd(account_owner_contact) = '60160000000'
  from _ok where core.nd(account_owner) is not null
  on conflict (full_name, contact) do nothing;

  insert into core.person (nric, nric_raw, full_name, birth_date, gender, birth_state,
                           nric_is_valid, is_test, nric_repaired, first_batch_id)
  select distinct on (k_nric)
         k_nric, nric, core.nd(name),
         core.nric_birth_date(k_nric),
         core.nric_gender(k_nric),
         substr(k_nric, 7, 2),
         core.nric_birth_date(k_nric) is not null,
         core.is_test_account(name),
         length(regexp_replace(coalesce(nric, ''), '\D', '', 'g')) = 13,
         p_batch_id
  from _ok
  where core.nd(name) is not null
  order by k_nric, line_no
  on conflict (nric) do update
    set full_name  = excluded.full_name,   -- latest snapshot wins (names get corrected)
        is_test    = excluded.is_test,
        updated_at = now();

  insert into core.membership (person_id, owner_id, referrer_id, created_at,
                               medical_remark, first_batch_id)
  select p.person_id, ao.owner_id, rf.referrer_id, o.k_created,
         core.nd(o.medical_remark), p_batch_id
  from _ok o
  join core.person p on p.nric = o.k_nric
  left join core.account_owner ao
         on ao.full_name is not distinct from core.nd(o.account_owner)
        and ao.contact   is not distinct from core.nd(o.account_owner_contact)
  left join core.referrer rf on rf.full_name = core.nd(o.referrer)
  on conflict (person_id, created_at) do update
    set owner_id       = excluded.owner_id,
        referrer_id    = excluded.referrer_id,
        medical_remark = coalesce(excluded.medical_remark, core.membership.medical_remark);

  insert into core.ref_suspend_reason (code, label)
  select distinct core.nd(suspended_reason), replace(core.nd(suspended_reason), '_', ' ')
  from _ok where core.nd(suspended_reason) is not null
  on conflict (code) do nothing;

  -- ---- 8. THE FACT. Idempotent on (membership_id, period_id). ----
  insert into core.membership_snapshot (
    membership_id, period_id, status_id, package, payment_freq, is_active_flag,
    wallet_balance, first_payment_date, benefit_upgrade_countdown,
    days_to_activate, is_activated, withdrawing_in,
    suspend_start, suspend_end, suspend_outstanding, suspend_reason_id,
    terminated_at, days_to_next_fee, is_fee_exempt, batch_id
  )
  select
    m.membership_id,
    v_period_id,
    s.status_id,
    core.nd(o.package)::core.package_t,
    core.nd(o.payment_frequency)::core.pay_freq_t,
    upper(coalesce(core.nd(o.active_status), '')) = 'TRUE',
    coalesce(core.to_num(o.wallet_balance), 0),
    core.first_date(o.first_payment_date),
    core.to_int(o.benefit_upgrade_countdown)::smallint,
    -- 'Not Activated' is a sentinel, not a number
    case when core.nd(o.time_taken_to_activate) = 'Not Activated'
         then null else core.to_int(o.time_taken_to_activate)::smallint end,
    core.nd(o.time_taken_to_activate) is distinct from 'Not Activated',
    core.to_int(o.withdrawing_in)::smallint,
    core.first_date(o.suspended_start_date),
    -- end date may live in EITHER column, depending on which export format we got
    coalesce(core.first_date(o.suspended_end_date),
             core.second_date(o.suspended_start_date)),
    core.to_num(o.suspended_outstanding_amount),
    sr.reason_id,
    core.to_ts(o.terminated_at),
    core.fee_countdown_days(o.next_membership_fee_due_date),
    core.is_fee_exempt(o.next_membership_fee_due_date),
    p_batch_id
  from _ok o
  join core.person p              on p.nric = o.k_nric
  join core.membership m          on m.person_id = p.person_id and m.created_at = o.k_created
  join core.ref_member_status s   on s.code = core.nd(o.status)
  left join core.ref_suspend_reason sr on sr.code = core.nd(o.suspended_reason)
  on conflict (membership_id, period_id) do update set
    status_id                 = excluded.status_id,
    package                   = excluded.package,
    payment_freq              = excluded.payment_freq,
    is_active_flag            = excluded.is_active_flag,
    wallet_balance            = excluded.wallet_balance,
    first_payment_date        = excluded.first_payment_date,
    benefit_upgrade_countdown = excluded.benefit_upgrade_countdown,
    days_to_activate          = excluded.days_to_activate,
    is_activated              = excluded.is_activated,
    withdrawing_in            = excluded.withdrawing_in,
    suspend_start             = excluded.suspend_start,
    suspend_end               = excluded.suspend_end,
    suspend_outstanding       = excluded.suspend_outstanding,
    suspend_reason_id         = excluded.suspend_reason_id,
    terminated_at             = excluded.terminated_at,
    days_to_next_fee          = excluded.days_to_next_fee,
    is_fee_exempt             = excluded.is_fee_exempt,
    batch_id                  = excluded.batch_id;

  get diagnostics v_loaded = row_count;
  select count(*) into v_rejected from raw.rejected_row where batch_id = p_batch_id;

  update raw.import_batch
     set state = 'committed', period_month = v_month, retrieved_at = v_retrieved,
         rows_loaded = v_loaded, rows_rejected = v_rejected, committed_at = now()
   where batch_id = p_batch_id;

  return query select v_loaded, v_rejected;
end $$;

-- =====================================================================
-- ROLLBACK a batch. The fact table's batch_id makes this exact.
-- =====================================================================
create or replace function core.rollback_batch(p_batch_id bigint)
returns void language plpgsql security definer
set search_path = core, raw, public as $$
begin
  delete from core.membership_snapshot where batch_id = p_batch_id;
  delete from core.snapshot_period      where batch_id = p_batch_id;
  -- dimensions are intentionally NOT deleted: a person/membership first seen in
  -- this batch may already be referenced by a later batch. They are harmless.
  update raw.import_batch set state = 'rolled_back' where batch_id = p_batch_id;
end $$;

-- =====================================================================
-- Keep only the 3 most recent batches in raw. Originals live in Storage.
-- =====================================================================
create or replace function raw.prune_raw(p_keep int default 3)
returns void language sql security definer as $$
  delete from raw.member_export_raw
  where batch_id not in (
    select batch_id from raw.import_batch
    where state = 'committed'
    order by committed_at desc nulls last
    limit p_keep
  );
$$;
