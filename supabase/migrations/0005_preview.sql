-- =====================================================================
-- WeKongsi Reporting — 0005 dry-run preview
--
-- An import is irreversible in practice even when it is reversible in theory:
-- once numbers land, people screenshot them. So no batch is ever committed
-- until a human has seen exactly what it will do.
--
-- preview_batch() reads the landed raw rows and computes the full effect
-- WITHOUT WRITING A SINGLE ROW to core. Same parsing functions as the real
-- transform, so what you see is what you get.
-- =====================================================================

create or replace function core.preview_batch(p_batch_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = core, raw, public
as $$
declare
  v_label     text;
  v_retrieved date;
  v_month     date;
  v_existing  core.snapshot_period%rowtype;
  v_prev      core.snapshot_period%rowtype;
  v_result    jsonb;
begin
  -- period, taken as the modal value so a stray junk row can't hijack it
  select core.nd(r.retrieving_for_month), core.first_date(r.retrieving_at)
    into v_label, v_retrieved
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and core.nd(r.retrieving_for_month) is not null
  group by 1, 2
  order by count(*) desc
  limit 1;

  if v_label is null then
    return jsonb_build_object('ok', false,
      'error', 'No parseable "Retrieving For Month" in this file.');
  end if;

  v_month := to_date(v_label, 'Mon-YY');
  select * into v_existing from core.snapshot_period where period_month = v_month;
  select * into v_prev from core.snapshot_period
   where state = 'loaded' and period_month < v_month
   order by period_month desc limit 1;

  -- the rows that would survive the transform, deduped exactly as it dedupes
  create temp table _pv on commit drop as
  select distinct on (core.normalise_nric(r.nric), core.to_ts(r.created_at))
         core.normalise_nric(r.nric) as k_nric,
         core.to_ts(r.created_at)    as k_created,
         core.nd(r.status)           as status,
         core.nd(r.package)          as package,
         coalesce(core.to_num(r.wallet_balance), 0) as balance,
         core.is_fee_exempt(r.next_membership_fee_due_date) as fee_exempt
  from raw.member_export_raw r
  where r.batch_id = p_batch_id
    and coalesce(core.nd(r.retrieving_for_month), '~') = v_label
    and core.normalise_nric(r.nric) is not null
    and core.to_ts(r.created_at) is not null
    and exists (select 1 from core.ref_member_status s where s.code = core.nd(r.status))
  order by 1, 2, r.line_no;

  select jsonb_build_object(
    'ok', true,
    'period', jsonb_build_object(
      'label', v_label,
      'month', v_month,
      'retrieved_at', v_retrieved,
      -- re-importing a month is allowed and idempotent, but the user must know
      'already_loaded', v_existing.period_id is not null and v_existing.state = 'loaded',
      'replaces_row_count', v_existing.row_count,
      'previous_period', v_prev.label
    ),

    'rows', jsonb_build_object(
      'in_file',   (select count(*) from raw.member_export_raw where batch_id = p_batch_id),
      'will_load', (select count(*) from _pv),
      'rejected',  (select count(*) from raw.member_export_raw r
                     where r.batch_id = p_batch_id
                       and not exists (
                         select 1 from _pv v
                         where v.k_nric   = core.normalise_nric(r.nric)
                           and v.k_created = core.to_ts(r.created_at)))
    ),

    -- what this batch ADDS to the world
    'new_entities', jsonb_build_object(
      'people', (select count(*) from (select distinct k_nric from _pv) x
                  where not exists (select 1 from core.person p where p.nric = x.k_nric)),
      'memberships', (select count(*) from _pv v
                       where not exists (
                         select 1 from core.membership m
                         join core.person p on p.person_id = m.person_id
                         where p.nric = v.k_nric and m.created_at = v.k_created))
    ),

    'status_breakdown', (
      select jsonb_agg(jsonb_build_object('status', status, 'count', n) order by n desc)
      from (select status, count(*) n from _pv group by status) s
    ),

    'money', jsonb_build_object(
      'total_wallet_balance', (select round(coalesce(sum(balance), 0), 2) from _pv),
      'fee_exempt_members',   (select count(*) from _pv where fee_exempt)
    ),

    -- the number that actually matters: what CHANGED since last month
    'transitions', case when v_prev.period_id is null then null else (
      select jsonb_agg(t order by t->>'count' desc) from (
        select jsonb_build_object(
                 'from', prev.code, 'to', v.status, 'count', count(*)
               ) as t
        from _pv v
        join core.person p           on p.nric = v.k_nric
        join core.membership m       on m.person_id = p.person_id and m.created_at = v.k_created
        join core.membership_snapshot ms on ms.membership_id = m.membership_id
                                        and ms.period_id = v_prev.period_id
        join core.ref_member_status prev on prev.status_id = ms.status_id
        where prev.code is distinct from v.status
        group by prev.code, v.status
      ) x
    ) end,

    'rejects', (
      select coalesce(jsonb_agg(jsonb_build_object('reason', reason, 'count', n)), '[]'::jsonb)
      from (
        select case
                 when coalesce(core.nd(r.retrieving_for_month), '~') <> v_label then 'phantom_period'
                 when core.normalise_nric(r.nric) is null then 'nric_unparseable'
                 when core.to_ts(r.created_at) is null then 'no_created_at'
                 when not exists (select 1 from core.ref_member_status s
                                   where s.code = core.nd(r.status)) then 'unknown_status'
                 else 'duplicate_row'
               end as reason,
               count(*) n
        from raw.member_export_raw r
        where r.batch_id = p_batch_id
          and not exists (
            select 1 from _pv v
            where v.k_nric = core.normalise_nric(r.nric)
              and v.k_created = core.to_ts(r.created_at))
        group by 1
      ) y
    )
  ) into v_result;

  return v_result;
end $$;

comment on function core.preview_batch is
  'Dry run. Computes the full effect of a landed batch WITHOUT writing to core. '
  'Uses the same parsers as transform_batch, so the preview is exact, not an estimate.';
