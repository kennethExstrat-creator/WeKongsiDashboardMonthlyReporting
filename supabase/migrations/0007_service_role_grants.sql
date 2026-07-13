-- =====================================================================
-- WeKongsi Reporting — 0007 grants for service_role
--
-- THE BUG THIS FIXES
-- ------------------
-- `service_role` has BYPASSRLS, and it is tempting to read that as "can do
-- anything". It cannot. BYPASSRLS skips row-level *policies*; it does nothing
-- at all about table and schema *grants*, which are checked first.
--
-- We created raw / core / mart as new schemas and granted `authenticated` what
-- it needs — but never granted `service_role` anything. Postgres does not hand
-- a new schema to a role just because that role is privileged. Result:
--
--     permission denied for schema raw
--
-- ...from the one key whose entire job is writing to `raw`. The import pipeline
-- could not touch its own tables.
--
-- Note this does NOT weaken anything: `anon` and `authenticated` are still
-- revoked from `raw` (0004), so the landed CSV rows — full NRICs, names, phone
-- numbers, medical remarks — remain unreachable by any signed-in user. Only the
-- server-side secret key, which never reaches a browser, gets through.
-- =====================================================================

grant usage on schema raw, core, mart to service_role;

grant all on all tables    in schema raw, core, mart to service_role;
grant all on all sequences in schema raw, core, mart to service_role;
grant all on all functions in schema raw, core, mart to service_role;

-- Future objects too, or the next migration that adds a table reintroduces the
-- exact same failure.
alter default privileges in schema raw  grant all on tables    to service_role;
alter default privileges in schema raw  grant all on sequences to service_role;
alter default privileges in schema raw  grant all on functions to service_role;
alter default privileges in schema core grant all on tables    to service_role;
alter default privileges in schema core grant all on sequences to service_role;
alter default privileges in schema core grant all on functions to service_role;
alter default privileges in schema mart grant all on tables    to service_role;
alter default privileges in schema mart grant all on functions to service_role;

-- `authenticated` needs the identity sequences in core to be readable for the
-- views to resolve, and EXECUTE on the role helpers the RLS rules call.
grant usage, select on all sequences in schema core to authenticated;
grant execute on all functions in schema core to authenticated;

-- ...but never in raw. Re-assert it, so this migration cannot be misread as
-- loosening the boundary.
revoke all on schema raw               from anon, authenticated;
revoke all on all tables in schema raw from anon, authenticated;

notify pgrst, 'reload config';
