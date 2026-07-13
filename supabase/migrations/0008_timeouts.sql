-- =====================================================================
-- WeKongsi Reporting — 0008 statement timeouts
--
-- THE BUG THIS FIXES
-- ------------------
--     transform failed: canceling statement due to statement timeout
--
-- transform_batch() is a BATCH job: for one month it dedups ~18k rows, upserts
-- 4 dimension tables, then upserts ~18k fact rows. On the Free tier's Nano
-- compute (shared CPU, 0.5 GB RAM) that comfortably exceeds the 8s timeout that
-- `service_role` inherits from `authenticator`.
--
-- This is NOT just a backfill problem. The Import screen calls the very same
-- RPC through PostgREST as service_role — so every monthly import would have
-- died at 8 seconds, after landing the raw rows, leaving a half-finished batch.
-- The bug would have shown up on the first real month-end.
--
-- We deliberately do NOT raise the timeout for `authenticated`. Dashboard
-- queries SHOULD die at 8s — a report that takes longer than that is a bug to
-- fix, not a limit to raise. Only the ingestion role gets room to breathe.
-- =====================================================================

-- Ingestion (service_role): long-running batch work. 5 minutes is generous
-- headroom for ~20k rows on shared compute, and still bounded — a runaway
-- transform gets killed rather than pinning the database indefinitely.
alter role service_role set statement_timeout = '300s';

-- Interactive reads stay honest.
alter role authenticated set statement_timeout = '8s';
alter role anon          set statement_timeout = '3s';

notify pgrst, 'reload config';
