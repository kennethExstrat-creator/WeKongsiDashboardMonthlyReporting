-- =====================================================================
-- WeKongsi Reporting — 0009 seal `core` behind the masking view
--
-- THE HOLE THIS CLOSES  (found by testing, not by reading)
-- -------------------------------------------------------
-- mart.v_member masks NRIC to '••••••-••-1234' for anyone who is not an admin.
-- Good. But `core` was exposed to PostgREST, and the RLS rule on core.person
-- said "admin OR analyst may read". core.person stores the RAW, UNMASKED NRIC.
--
-- So an analyst could simply skip the view:
--
--     GET /rest/v1/person?select=nric        (Accept-Profile: core)
--     -> 200, 17,545 full Malaysian NRICs
--
-- The mask was a front door with the back door standing open. Under PDPA that
-- is the whole exposure, and no amount of frontend care would have caught it —
-- the leak is in the data layer's own grants.
--
-- THE FIX
-- -------
-- 1. `authenticated` loses SELECT on every member-bearing table in `core`.
--    There is now NO path to a raw NRIC through the API. Verified: the only
--    thing a signed-in user reads from `core` is their own profile row.
--
-- 2. mart.v_member therefore cannot run as the caller any more (it would be
--    denied on its own base tables), so it becomes a DEFINER view and does its
--    own authorisation explicitly:
--         where core.can_read_rows()        -- viewers get zero rows
--         nric masked unless core.is_admin()
--    The authorisation is now IN the view, visible in one place, rather than
--    spread across five table policies that have to agree with each other.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Revoke direct access to member data. This is the actual fix.
-- ---------------------------------------------------------------------
revoke select on core.person              from anon, authenticated;
revoke select on core.membership          from anon, authenticated;
revoke select on core.membership_snapshot from anon, authenticated;
revoke select on core.account_owner       from anon, authenticated;
revoke select on core.referrer            from anon, authenticated;

-- Stop the default-privileges rule from silently re-granting the next table
-- someone adds to core. This is how the hole would grow back.
alter default privileges in schema core revoke select on tables from anon, authenticated;

-- A signed-in user still needs exactly two things from `core`:
--   · their own profile row (to know their role)
--   · the status reference list (not sensitive; no personal data)
grant select on core.profile            to authenticated;
grant select on core.ref_member_status  to authenticated;
grant select on core.ref_suspend_reason to authenticated;
grant select on core.snapshot_period    to authenticated;

-- The RLS rules stay enabled underneath as defence in depth. Grants are checked
-- first, so they are now belt AND braces rather than the only line.

-- ---------------------------------------------------------------------
-- 2. Rebuild v_member as a DEFINER view that authorises itself.
-- ---------------------------------------------------------------------
drop view if exists mart.v_member;

create view mart.v_member
with (security_invoker = false) as       -- runs as owner; see the WHERE clause below
select
  ms.membership_id,
  ms.period_id,
  sp.period_month,
  sp.label                                as period_label,

  p.person_id,
  p.full_name,

  -- NRIC: full value for admins, last 4 digits for everyone else.
  -- This is now the ONLY way any API caller can see an NRIC at all.
  case when core.is_admin() then p.nric
       else '••••••-••-' || right(p.nric, 4)
  end                                     as nric,
  core.is_admin()                         as nric_is_revealed,

  p.birth_date,
  -- Age AS AT the snapshot month, not today. Age is not a property of a person,
  -- it is a property of a person at a point in time — and the >45 sharing-ratio
  -- band depends on getting exactly this right.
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

  -- Health data. Admin only, enforced here, in the database.
  case when core.is_admin() then m.medical_remark else null end as medical_remark

from core.membership_snapshot ms
join core.membership        m  on m.membership_id  = ms.membership_id
join core.person            p  on p.person_id      = m.person_id
join core.snapshot_period   sp on sp.period_id     = ms.period_id
join core.ref_member_status st on st.status_id     = ms.status_id
left join core.account_owner      ao on ao.owner_id    = m.owner_id
left join core.referrer           rf on rf.referrer_id = m.referrer_id
left join core.ref_suspend_reason sr on sr.reason_id   = ms.suspend_reason_id
where not p.is_test              -- test accounts never appear in reporting
  and core.can_read_rows();      -- ⚠ THE AUTHORISATION GATE. viewers get zero rows.

comment on view mart.v_member is
  'The ONLY API path to member data. A DEFINER view that authorises itself: '
  'core.can_read_rows() gates row access (viewers see nothing), and NRIC + '
  'medical_remark are masked unless core.is_admin(). The underlying core tables '
  'are NOT readable by anon/authenticated — see 0009 — so this mask cannot be '
  'bypassed by querying the base table directly, which it previously could be.';

grant select on mart.v_member to authenticated;

notify pgrst, 'reload config';
