-- =====================================================================
-- WeKongsi Reporting — 0001 core schema
-- Layers:  raw (land)  ->  core (truth)  ->  mart (report)
-- =====================================================================

create schema if not exists raw;   -- server-side only, NEVER exposed to PostgREST
create schema if not exists core;
create schema if not exists mart;

-- =====================================================================
-- ENUMS  (stable, tiny, 4 bytes)
-- =====================================================================
create type core.package_t  as enum ('standard','deluxe');
create type core.pay_freq_t as enum ('MONTHLY','QUARTERLY','ANNUALLY');
create type core.batch_state_t as enum ('uploaded','validating','ready','committed','failed','rolled_back');

-- =====================================================================
-- LOOKUP: member status
-- A table, not an enum: statuses carry reporting semantics that the
-- dashboard needs (is this status paying? churned? at risk?) and the
-- list will change over time.
-- =====================================================================
create table core.ref_member_status (
  status_id    smallint primary key,
  code         text     not null unique,   -- exactly as it appears in the CSV
  label        text     not null,
  is_paying    boolean  not null default false,  -- counts toward active/MRR
  is_terminal  boolean  not null default false,  -- left the program
  is_at_risk   boolean  not null default false,  -- payment problem
  sort_order   smallint not null
);

insert into core.ref_member_status (status_id, code, label, is_paying, is_terminal, is_at_risk, sort_order) values
  ( 1,'Active',                       'Active',                    true,  false, false,  10),
  ( 2,'Reactivating From Suspended',  'Reactivating (Suspended)',  true,  false, true,   20),  -- ⚠ confirm: treated as paying
  ( 3,'Reactivating From Terminated', 'Reactivating (Terminated)', true,  false, true,   30),  -- ⚠ confirm: treated as paying
  ( 4,'Suspended',                    'Suspended',                 false, false, true,   40),
  ( 5,'Pending Payment',              'Pending Payment',           false, false, true,   50),
  ( 6,'Probation',                    'Probation',                 false, false, false,  60),
  ( 7,'Created',                      'Created',                   false, false, false,  70),
  ( 8,'Probation Rejected',           'Probation Rejected',        false, true,  false,  80),
  ( 9,'Refunding',                    'Refunding',                 false, false, false,  90),
  (10,'Refunded',                     'Refunded',                  false, true,  false, 100),
  (11,'Terminated',                   'Terminated',                false, true,  false, 110);

create table core.ref_suspend_reason (
  reason_id smallint generated always as identity primary key,
  code      text not null unique,
  label     text not null
);

-- =====================================================================
-- RAW: import batches (the audit spine)
-- =====================================================================
create table raw.import_batch (
  batch_id        bigint generated always as identity primary key,
  file_name       text        not null,
  file_sha256     text        not null,          -- blocks accidental re-upload of an identical file
  file_bytes      bigint      not null,
  storage_path    text,                          -- gzipped original in Supabase Storage
  period_month    date,                          -- parsed from 'Retrieving For Month'
  retrieved_at    date,                          -- parsed from 'Retrieving At'
  state           core.batch_state_t not null default 'uploaded',
  rows_in_file    integer,
  rows_loaded     integer,
  rows_rejected   integer,
  error_text      text,
  uploaded_by     uuid references auth.users(id),
  uploaded_at     timestamptz not null default now(),
  committed_at    timestamptz,
  constraint uq_batch_file unique (file_sha256)
);

-- =====================================================================
-- RAW: the CSV, landed verbatim. EVERY column TEXT.
-- This table can never reject a row for a type error. That is the point.
-- Retention: 3 most recent batches (see prune_raw()). Originals live in Storage.
-- =====================================================================
create table raw.member_export_raw (
  raw_id      bigint generated always as identity primary key,
  batch_id    bigint not null references raw.import_batch(batch_id) on delete cascade,
  line_no     integer not null,                  -- line in the source file, for error reporting

  retrieving_at                text,
  retrieving_for_month         text,
  name                         text,
  account_owner                text,
  account_owner_contact        text,
  referrer                     text,
  nric                         text,
  status                       text,
  package                      text,
  payment_frequency            text,
  first_payment_date           text,
  benefit_upgrade_countdown    text,
  next_membership_fee_due_date text,   -- DAYS LEFT until next fee. >=1000 is a "never due" sentinel (fee-exempt).
  wallet_balance               text,
  suspended_start_date         text,   -- ⚠ two formats in the wild — parsed defensively
  suspended_end_date           text,   -- ⚠ two formats in the wild
  suspended_outstanding_amount text,
  suspended_reason             text,
  terminated_at                text,
  created_at                   text,
  medical_remark               text,
  withdrawing_in               text,
  time_taken_to_activate       text,
  active_status                text
);
create index ix_raw_batch on raw.member_export_raw (batch_id);

-- =====================================================================
-- RAW: rejects. Nothing is ever silently dropped.
-- =====================================================================
create table raw.rejected_row (
  reject_id  bigint generated always as identity primary key,
  batch_id   bigint not null references raw.import_batch(batch_id) on delete cascade,
  line_no    integer,
  reason     text   not null,     -- 'nric_unparseable' | 'unknown_status' | 'phantom_period' | ...
  detail     text,
  payload    jsonb  not null,     -- the original row, verbatim
  created_at timestamptz not null default now()
);
create index ix_reject_batch on raw.rejected_row (batch_id);

-- =====================================================================
-- CORE: the snapshot calendar.
--
-- This table is the timeline's source of truth, and it records ABSENCE as
-- explicitly as it records presence. Jan-May 2026 were never downloaded and
-- the source system does not retain them — that data is gone permanently.
--
-- A missing month must be a ROW, not a gap. If it's just "not there", every
-- chart will happily interpolate a straight line across five months of
-- nothing and present it as fact. Declaring it 'unavailable' lets the chart
-- layer break the line and label the hole.
-- =====================================================================
create type core.period_state_t as enum (
  'loaded',       -- we have the snapshot
  'unavailable',  -- permanently lost; source system does not retain it
  'expected'      -- due, not yet imported (drives the monthly reminder)
);

create table core.snapshot_period (
  period_id    smallint generated always as identity primary key,
  period_month date     not null unique,   -- first day of month, e.g. 2026-06-01
  label        text     not null,          -- 'Jun-26'
  state        core.period_state_t not null default 'loaded',
  note         text,                       -- why it's unavailable
  retrieved_at date,
  batch_id     bigint references raw.import_batch(batch_id),
  row_count    integer,
  loaded_at    timestamptz
);

-- The permanent hole. Recorded once, deliberately, so it can never be
-- mistaken for "we just haven't imported it yet".
insert into core.snapshot_period (period_month, label, state, note) values
  ('2026-01-01','Jan-26','unavailable','Manual download window missed; old system does not log historical snapshots. Data permanently lost.'),
  ('2026-02-01','Feb-26','unavailable','Manual download window missed; old system does not log historical snapshots. Data permanently lost.'),
  ('2026-03-01','Mar-26','unavailable','Manual download window missed; old system does not log historical snapshots. Data permanently lost.'),
  ('2026-04-01','Apr-26','unavailable','Manual download window missed; old system does not log historical snapshots. Data permanently lost.'),
  ('2026-05-01','May-26','unavailable','Manual download window missed; old system does not log historical snapshots. Data permanently lost.');

-- =====================================================================
-- CORE: person — one row per human. Key = normalised 12-digit NRIC.
-- =====================================================================
create table core.person (
  person_id      bigint generated always as identity primary key,
  nric           char(12) not null unique,        -- normalised; leading zeros restored
  nric_raw       text,                            -- what the CSV actually said
  full_name      text     not null,

  -- derived from NRIC at import (see core.nric_birth_date / core.nric_gender)
  birth_date     date,
  gender         char(1),                         -- 'M' | 'F'
  birth_state    char(2),
  nric_is_valid  boolean  not null default true,

  -- there is a member literally named 'TEST'. Flag, don't delete —
  -- but every report must exclude these by default.
  is_test        boolean  not null default false,

  -- true when the source NRIC carried a trailing disambiguation digit that we
  -- stripped. Keeps the repair auditable rather than invisible.
  nric_repaired  boolean  not null default false,

  first_batch_id bigint references raw.import_batch(batch_id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index ix_person_name on core.person using gin (to_tsvector('simple', full_name));
create index ix_person_birth on core.person (birth_date);

-- =====================================================================
-- CORE: account owner + referrer
-- =====================================================================
create table core.account_owner (
  owner_id   bigint generated always as identity primary key,
  full_name  text not null,
  contact    text,
  is_placeholder_contact boolean not null default false,  -- 60160000000 appears 2,832x
  unique nulls not distinct (full_name, contact)
);

create table core.referrer (
  referrer_id bigint generated always as identity primary key,
  full_name   text not null unique
);

-- =====================================================================
-- CORE: membership — an ENROLMENT EPISODE, not a person.
-- A person who terminates and rejoins has TWO memberships.
-- Natural key (person_id, created_at) verified stable across snapshots.
-- =====================================================================
create table core.membership (
  membership_id  bigint generated always as identity primary key,
  person_id      bigint      not null references core.person(person_id),
  owner_id       bigint      references core.account_owner(owner_id),
  referrer_id    bigint      references core.referrer(referrer_id),
  created_at     timestamptz not null,        -- CSV 'Created At' — the episode identifier
  medical_remark text,                        -- ⚠ HEALTH DATA. admin-only (see 0003_rls.sql)
  first_batch_id bigint references raw.import_batch(batch_id),
  constraint uq_membership_episode unique (person_id, created_at)
);
create index ix_membership_person   on core.membership (person_id);
create index ix_membership_referrer on core.membership (referrer_id);
create index ix_membership_owner    on core.membership (owner_id);

-- =====================================================================
-- CORE: membership_snapshot  ★ THE FACT TABLE
-- Grain: one row per membership per month.
-- PK (membership_id, period_id) is what makes imports idempotent.
-- Deliberately narrow — this is the table that grows forever.
-- =====================================================================
create table core.membership_snapshot (
  membership_id   bigint   not null references core.membership(membership_id),
  period_id       smallint not null references core.snapshot_period(period_id),

  status_id       smallint not null references core.ref_member_status(status_id),
  package         core.package_t  not null,
  payment_freq    core.pay_freq_t,
  is_active_flag  boolean  not null default false,   -- CSV 'Active Status'

  wallet_balance  numeric(10,2) not null default 0,  -- the Sharing Account

  first_payment_date        date,
  benefit_upgrade_countdown smallint,
  days_to_activate          smallint,     -- 'Not Activated' -> null
  is_activated              boolean not null default false,
  withdrawing_in            smallint,

  suspend_start        date,
  suspend_end          date,
  suspend_outstanding  numeric(10,2),
  suspend_reason_id    smallint references core.ref_suspend_reason(reason_id),

  terminated_at        timestamptz,

  -- Membership fee billing.
  -- Source column is DAYS LEFT until the next membership fee is due.
  -- A sentinel (~35,545-35,782 — all decoding to a constant due date of ~Nov 2123)
  -- means the account has NO due date: fee-exempt, nothing to pay.
  -- Real values observed: 0..413. Sentinel: >=1000. The gap is unambiguous.
  days_to_next_fee  smallint,           -- null when fee-exempt or not billable
  is_fee_exempt     boolean not null default false,

  batch_id        bigint   not null references raw.import_batch(batch_id),

  primary key (membership_id, period_id),

  -- a fee-exempt account has no countdown; a countdown is a real, sane number of days
  constraint ck_fee_exempt_has_no_countdown
    check (not (is_fee_exempt and days_to_next_fee is not null)),
  constraint ck_days_to_next_fee_sane
    check (days_to_next_fee is null or days_to_next_fee between 0 and 999)
);

-- Report access patterns: "everything in month M", "this membership over time",
-- "active members in month M".
create index ix_snap_period        on core.membership_snapshot (period_id);
create index ix_snap_period_status on core.membership_snapshot (period_id, status_id);
create index ix_snap_batch         on core.membership_snapshot (batch_id);

-- =====================================================================
-- AUDIT: every NRIC reveal, every export. PDPA.
-- =====================================================================
create table core.audit_log (
  audit_id   bigint generated always as identity primary key,
  actor      uuid references auth.users(id),
  action     text not null,          -- 'nric_reveal' | 'export_csv' | 'batch_commit' | 'batch_rollback'
  target     text,
  detail     jsonb,
  ip         inet,
  created_at timestamptz not null default now()
);
create index ix_audit_actor_time on core.audit_log (actor, created_at desc);
