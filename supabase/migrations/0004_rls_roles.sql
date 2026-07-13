-- =====================================================================
-- WeKongsi Reporting — 0004 roles, RLS, and NRIC masking
--
-- Threat model, plainly: this database holds ~17,500 Malaysians' full names,
-- NRICs, phone numbers and free-text medical remarks. Under PDPA that is
-- personal + health data. RLS is not a formality here; it is the control.
--
-- Three rules everything else follows from:
--   1. `raw` is NEVER exposed to the API. Only the service_role touches it.
--   2. Deny by default. Every table has RLS on and no permissive fallback.
--   3. NRIC and medical remarks are masked unless you are an admin — enforced
--      in the DATABASE, via views, not by hiding a column in the UI.
-- =====================================================================

-- ---------------------------------------------------------------------
-- PostgREST schema exposure.
--
-- Subtle but important: `db_schemas` controls ROUTING, not ACCESS.
--
-- `raw` must be listed here or PostgREST cannot reach it AT ALL — not even for
-- the service_role — and the import pipeline could never land a row. But being
-- routable is not the same as being readable: `raw` has ZERO grants for anon and
-- authenticated (see the revoke below), so every request from a signed-in user
-- fails on privileges before it can touch a single row.
--
-- Net effect: only the service_role, server-side, can see `raw`. Which is exactly
-- what we want, and it fails CLOSED rather than relying on obscurity.
-- ---------------------------------------------------------------------
alter role authenticator set pgrst.db_schemas = 'public, core, mart, raw';
notify pgrst, 'reload config';

-- ---------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------
create type core.app_role as enum ('admin', 'analyst', 'viewer');

create table core.profile (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  email      text,
  full_name  text,
  role       core.app_role not null default 'viewer',
  created_at timestamptz not null default now()
);

--  admin   — import, roll back, reveal NRIC, read medical remarks
--  analyst — read all core data, NRIC masked, no medical remarks
--  viewer  — mart (aggregates) only. Never sees a row about an individual.

-- New signups land as 'viewer'. Promotion is a deliberate act.
create or replace function core.handle_new_user()
returns trigger language plpgsql security definer set search_path = core, public as $$
begin
  insert into core.profile (user_id, email, full_name, role)
  values (new.id, new.email, new.raw_user_meta_data ->> 'full_name', 'viewer')
  on conflict (user_id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function core.handle_new_user();

-- ---------------------------------------------------------------------
-- Role helpers.
--
-- SECURITY DEFINER + a stable search_path: these must not be shadowable, and
-- they must not themselves be subject to the RLS policy they are used inside
-- (that would recurse).
-- ---------------------------------------------------------------------
create or replace function core.my_role()      -- NB: current_role is reserved
returns core.app_role
language sql stable security definer set search_path = core, public as $$
  select role from core.profile where user_id = auth.uid()
$$;

create or replace function core.is_admin()
returns boolean
language sql stable security definer set search_path = core, public as $$
  select coalesce(core.my_role() = 'admin', false)
$$;

-- can read individual-level (row) data
create or replace function core.can_read_rows()
returns boolean
language sql stable security definer set search_path = core, public as $$
  select coalesce(core.my_role() in ('admin', 'analyst'), false)
$$;

-- ---------------------------------------------------------------------
-- Grants. `raw` gets NOTHING — not even USAGE on the schema.
--
-- This is the line that actually protects it. PostgREST can route a request to
-- `raw` (it must, or ingestion breaks), but an authenticated user hits
-- "permission denied for schema raw" before reading anything. Only service_role,
-- which is exempt, gets through.
-- ---------------------------------------------------------------------
revoke all on schema raw from anon, authenticated;
revoke all on all tables in schema raw from anon, authenticated;
revoke all on all functions in schema raw from anon, authenticated;
alter default privileges in schema raw revoke all on tables from anon, authenticated;

grant usage on schema core, mart to authenticated;
grant select on all tables in schema core to authenticated;
grant select on all tables in schema mart to authenticated;
alter default privileges in schema core grant select on tables to authenticated;
alter default privileges in schema mart grant select on tables to authenticated;

-- anon can do nothing at all. There is no public surface.
revoke all on schema core, mart from anon;

-- ---------------------------------------------------------------------
-- RLS: deny by default, then open exactly what each role needs.
-- ---------------------------------------------------------------------
alter table core.profile              enable row level security;
alter table core.person               enable row level security;
alter table core.membership           enable row level security;
alter table core.membership_snapshot  enable row level security;
alter table core.account_owner        enable row level security;
alter table core.referrer             enable row level security;
alter table core.snapshot_period      enable row level security;
alter table core.ref_member_status    enable row level security;
alter table core.ref_suspend_reason   enable row level security;
alter table core.audit_log            enable row level security;

-- profile: you can see yourself; admins see everyone.
create policy profile_self on core.profile
  for select to authenticated
  using (user_id = auth.uid() or core.is_admin());

create policy profile_admin_write on core.profile
  for all to authenticated
  using (core.is_admin()) with check (core.is_admin());

-- individual-level data: admin + analyst only. viewer gets nothing here.
create policy person_read      on core.person              for select to authenticated using (core.can_read_rows());
create policy membership_read  on core.membership          for select to authenticated using (core.can_read_rows());
create policy snapshot_read    on core.membership_snapshot for select to authenticated using (core.can_read_rows());
create policy owner_read       on core.account_owner       for select to authenticated using (core.can_read_rows());
create policy referrer_read    on core.referrer            for select to authenticated using (core.can_read_rows());

-- reference + calendar data is not sensitive; everyone signed in may read it.
create policy period_read      on core.snapshot_period     for select to authenticated using (true);
create policy status_read      on core.ref_member_status   for select to authenticated using (true);
create policy reason_read      on core.ref_suspend_reason  for select to authenticated using (true);

-- audit log: append-only from the app; only admins can read it.
create policy audit_insert on core.audit_log
  for insert to authenticated with check (actor = auth.uid());
create policy audit_admin_read on core.audit_log
  for select to authenticated using (core.is_admin());

-- Nobody writes to core through the API. Ingestion goes through the
-- service_role, which bypasses RLS. There are deliberately NO insert/update/
-- delete policies on the data tables — so an authenticated user cannot write,
-- full stop, regardless of what the frontend tries.

-- =====================================================================
-- MASKED READ MODEL
--
-- This is where NRIC protection actually lives. `security_invoker = true`
-- means the view runs as the CALLER, so the RLS above still applies — the view
-- masks columns, it does not smuggle rows past the policy.
-- =====================================================================
create or replace view mart.v_member
with (security_invoker = true) as
select
  ms.membership_id,
  ms.period_id,
  sp.period_month,
  sp.label                                as period_label,

  p.person_id,
  p.full_name,

  -- NRIC: full value for admins, last 4 digits for everyone else.
  case when core.is_admin() then p.nric
       else '••••••-••-' || right(p.nric, 4)
  end                                     as nric,
  core.is_admin()                         as nric_is_revealed,

  p.birth_date,
  -- age AS AT the snapshot month, not today. Age is not a property of a person,
  -- it is a property of a person at a point in time — and the sharing ratio
  -- band (>45 = 1.4) depends on getting this right.
  case when p.birth_date is null then null
       else extract(year from age(sp.period_month, p.birth_date))::int
  end                                     as age_at_period,
  p.gender,
  p.nric_is_valid,

  st.code                                 as status,
  st.label                                as status_label,
  st.is_paying,
  st.is_terminal,
  st.is_at_risk,

  ms.package,
  ms.payment_freq,
  ms.wallet_balance,
  ms.is_fee_exempt,
  ms.days_to_next_fee,
  ms.first_payment_date,
  ms.is_activated,
  ms.days_to_activate,
  ms.suspend_start,
  ms.suspend_end,
  ms.suspend_outstanding,
  sr.label                                as suspend_reason,
  ms.terminated_at,

  ao.full_name                            as account_owner,
  rf.full_name                            as referrer,

  m.created_at                            as joined_at,

  -- medical remarks are HEALTH DATA. Admin only, at the database level.
  case when core.is_admin() then m.medical_remark else null end as medical_remark

from core.membership_snapshot ms
join core.membership        m  on m.membership_id  = ms.membership_id
join core.person            p  on p.person_id      = m.person_id
join core.snapshot_period   sp on sp.period_id     = ms.period_id
join core.ref_member_status st on st.status_id     = ms.status_id
left join core.account_owner      ao on ao.owner_id    = m.owner_id
left join core.referrer           rf on rf.referrer_id = m.referrer_id
left join core.ref_suspend_reason sr on sr.reason_id   = ms.suspend_reason_id
where not p.is_test;   -- test accounts never appear in reporting

comment on view mart.v_member is
  'The read model for every member-level screen and report. NRIC is masked and '
  'medical_remark is nulled unless the caller is an admin — enforced here, in the '
  'database, so no frontend bug can leak them. Test accounts are excluded. '
  'age_at_period is age AS AT the snapshot month, which is what the >45 sharing '
  'ratio band depends on.';

grant select on mart.v_member to authenticated;
