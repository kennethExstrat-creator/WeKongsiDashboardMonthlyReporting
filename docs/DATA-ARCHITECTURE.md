# WeKongsi Reporting — Data Architecture

> Scope: the **write path** only — upload, validate, store, browse raw data.
> Charts and dashboards are deliberately out of scope; they get built one at a time on top of this.

---

## 1. What the data actually is

This is the single most important finding, and it changes the whole design.

`Dataroom for Reporting - Member Data.csv` is **not a transaction log**. It is a **monthly snapshot of the entire member base**. Every row is one membership's *state* at the moment the export was taken.

| Snapshot | Rows | Retrieved |
|---|---|---|
| Nov-25 | 13,415 | 20 Nov 2025 |
| Dec-25 | 13,932 | 19 Dec 2025 |
| Jun-26 | 18,071 | 29 Jun 2026 |
| `Dec-99` | 1 | — corrupt row |

**45,419 rows ≠ 45,419 members.** It is 3 snapshots of a base that grew 13.4k → 18.1k. Only **17,566 distinct people** exist in the entire file.

The "10–20K new entries per month" you described is simply **one new snapshot per month** — the whole member base re-dumped.

### Consequence

If we naively append every CSV to one table, we duplicate every member's name, NRIC, contact and referrer *every single month*, forever. That is the difference between the system fitting on a free Supabase account for **5+ years** versus **blowing past the cap in ~2 years**. It is also the difference between "what changed this month?" being a one-line query versus an expensive self-join.

So the model is:

```
person            one row per human            (~17.5k, grows ~1-2k/mo)
  └── membership  one row per enrolment episode (~19k)
        └── membership_snapshot   one row per membership per month   ← the fact table
```

---

## 2. Data quality: what I found

These are all real, all in your current file, and all must be handled by the ingestion layer. **This list is the reason the design is staging-first.**

### 2.1 Duplicate NRICs are rejoiners, not errors — the key is not NRIC

471 NRICs appear more than once in the Jun-26 snapshot alone. They are not corruption. They are **people who terminated and rejoined**:

```
NRIC 100203100676  ADRIANA QAISARA  Active      deluxe    created 2026-07-04
NRIC 100203100676  ADRIANA QAISARA  Terminated  standard  created 2024-11-29
```

One person, two *memberships*. So the natural key of a membership is **`(NRIC, Created At)`**, not NRIC.

I verified this key holds:
- Unique within every snapshot ✅ (one single genuine duplicate row — see 2.5)
- Stable across snapshots for **99.91%** of members ✅

This is what makes imports idempotent. Re-running the same CSV cannot create duplicates.

### 2.2 The NRIC column arrives broken in two different ways — both repairable

**Too short (6,769 rows).** NRICs of 9, 10 or 11 digits. The classic **spreadsheet-ate-the-leading-zero** bug — somewhere upstream the NRIC was treated as a number. Zero-padding back to 12 digits produces a valid birth date for **99.1%** of them.

```
'609010592'  →  '000609010592'
```

**Thirteen digits (46 rows / 23 people).** Not malformed — the legacy system appended a **trailing sequence digit** to disambiguate a re-registration. Proven by elimination:

| Repair attempted | Yields a valid birth date |
|---|---|
| Drop the **last** digit | **23 / 23 (100%)** ✅ |
| Drop the **first** digit | 4 / 23 (17%) ❌ |

The junk is unambiguously at the end. The clinching example:

```
8211080258660   MAZLIATON BT CHE MI      Terminated       created 2023-05-21
8211080258661   MAZLIATON BINTI CHE MI   Pending Payment  created 2024-11-23
```

Both strip to `821108025866` — **one person, two memberships**. The old system's `0`/`1` suffix is exactly what our `(person_id, created_at)` key models properly. Merging them is the truth, not a compromise.

Both repairs are applied on ingest and recorded (`nric_repaired`), so the fix is auditable rather than invisible. **If we didn't do this, the same human would silently fragment into two different people.**

### 2.3 `Created At` also mixes two date formats — and it costs you live members

```
2025-11-09 20:57:03   ← ISO, the overwhelming majority
4-Jul-2026            ← D-Mon-YYYY, 4 rows
```

Three of those four rows are **Active members**. A parser that only understands ISO drops them on the floor without a word. Both formats are now parsed.

### 2.4 The upstream export format is NOT stable

`Suspended Start Date` arrives in **two different formats in different snapshots**:

```
2026-06-11 0:00:00                                          ← clean
2025-11-11 00:00:00 - 2025-12-07 00:00:00 (26 day left)     ← start + end + countdown jammed into one field
```

Same for `Suspended End Date` (`2026-07-28 00:00:00 (47 day left)`).

This is why `Suspended End Date` appeared to "change" for **100%** of members between Dec-25 and Jun-26 — the *format* changed, not the data. Whoever generates this export changed it between runs.

**This single fact justifies the entire architecture below.** The source is not a contract we control, so we land the raw text first, parse defensively, and never let a format change silently corrupt the warehouse.

### 2.5 `Next Membership Fee Due Date` is **days left**, with a fee-exempt sentinel — RESOLVED

The column is a **countdown in days**, not a date. It holds two populations, separated by an unambiguous gap:

| Range | Meaning | Rows |
|---|---|---|
| `0` – `413` | Real countdown to the next membership fee | 20,610 |
| `35,545` – `35,782` | **Sentinel: no due date. Fee-exempt, nothing to pay.** | 1,340 |
| blank / `-` | Not billable (Terminated, Created, Probation…) | 23,468 |

Confirmed by decoding: every sentinel value, added to its own snapshot date, lands on the **same constant far-future due date of ~November 2123** — i.e. ~100 years out, the system's way of saying "never".

| Snapshot | Sentinel | + retrieved | = due date |
|---|---|---|---|
| Nov-25 | 35,782 | 2025-11-20 | 2123-11-09 |
| Dec-25 | 35,758 | 2025-12-19 | 2123-11-14 |
| Jun-26 | 35,545 | 2026-06-29 | 2123-10-24 |

Real values never exceed 413; sentinels never fall below 35,545. Nothing lives in between, so the threshold is set at **`>= 1000`** with a wide margin on both sides.

Modelled as two columns — never one:

```sql
days_to_next_fee  smallint,   -- 0..413, NULL when exempt or not billable
is_fee_exempt     boolean     -- true when the sentinel is present
```

A `CHECK` constraint enforces that an exempt account can never also carry a countdown, so this can't silently rot.

### 2.6 Smaller issues

| Issue | Count | Handling |
|---|---|---|
| `Dec-99` phantom row (completely empty) | 1 | **Reject** — the only row we drop |
| Exact duplicate row (KHAULAH BINTI IMRAN, identical in every field) | 1 per snapshot | Dedupe on the natural key |
| Test accounts (`TEST`, `TESTING`, `DUMMY`) | 5 people | Flag `is_test`; excluded from all reports by default |
| Placeholder phone `60160000000` | 2,832 rows | Flag `is_placeholder_contact` |
| `Time taken to Activate` = `'Not Activated'` | 15,620 | Parse to `NULL` + `is_activated = false` |
| `-` used as null | pervasive | Normalise to `NULL` |
| `Medical Remark` — free-text **health data** | 6 rows | Sensitive. Restricted column (see §6) |
| NRIC still unparseable after repair | 11 people | Loaded, flagged `nric_is_valid = false` |

### 2.7 Ingestion result — measured, not estimated

The transform was simulated against all 45,419 real rows:

| | Rows |
|---|---|
| Loaded to `membership_snapshot` | **45,415** |
| Rejected | **1** ← the empty `Dec-99` row |
| Deduped (exact duplicates) | 3 |
| **Reconciles to** | **45,419** ✅ |

Resulting entities: **17,545 people · 18,081 memberships** (536 of them rejoiners) · 45,415 snapshot rows.

Every single row is either loaded, repaired-and-loaded, or explicitly rejected with a reason. **Nothing is silently dropped.**

---

## 3. Can you use a free Supabase account?

**Verified against Supabase's live pricing and docs (13 Jul 2026), not from memory.**

### Short answer: yes to build on, no to run on.

**Storage is a non-issue** — *if* we use the normalised model. This is the whole payoff of §1:

| | Today | +12 mo | +24 mo | +36 mo | +60 mo |
|---|---|---|---|---|---|
| **Naive** (append every CSV row flat) | 22 MB | 126 MB | 229 MB | 333 MB | ⚠️ over cap |
| **Normalised** (this design) | **12 MB** | **40 MB** | **67 MB** | **95 MB** | **150 MB** |

Free cap is 500 MB. The normalised design gives you **5+ years of headroom**. Storage does not decide this.

### What actually decides it — three things that have nothing to do with row count:

**1. The free tier has no backups. At all.**
Supabase's own docs tell free users to "regularly export their data using the Supabase CLI and maintain off-site backups." Pro gives you 7 days of daily backups. You are holding **17,566 Malaysians' NRICs, names, phone numbers and medical remarks**. Zero automated backup on that is not a cost decision, it's a governance failure — and under **PDPA** it's your exposure, not Supabase's.

**2. Free projects are paused after 7 days of inactivity.**
A month-end reporting tool is *precisely* the usage profile that gets paused. You'd open it on the 1st to do the monthly import and find the database asleep.

**3. Hitting 500 MB doesn't slow it down — it stops all writes.**
The project flips to read-only. `cannot execute INSERT in a read-only transaction`. Your next monthly import would just fail.

### Recommendation

**Build on Free now. Move to Pro before real member data goes in.**

Pro is **$25/month** (~RM118). Against the ~**RM208,000/month** in membership fees this data represents, that is a rounding error. It buys you daily backups, no pausing, 8 GB, and more RAM. Pay it at go-live.

Use region **Singapore (`ap-southeast-1`)** for latency from Malaysia.

> Two free-tier gotchas that will bite regardless of plan, so I've designed around them:
> - PostgREST returns max **1,000 rows** per request by default → the raw-data browser must paginate server-side.
> - Queries via the `authenticated` role are killed at **8 seconds** → aggregates go through views/RPC, never a fat client-side query.

---

## 4. Architecture

Four layers. Data only ever flows downhill. Each layer is allowed to be wrong in exactly one way, and the next layer fixes it.

```
    Browser: admin uploads the monthly CSV
                     │
                     ▼
    ┌────────────────────────────────────────────────┐
    │  Next.js server action (service_role, server   │
    │  only — never in the browser)                  │
    │  · sha256 the file → reject exact re-uploads   │
    │  · gzip + archive original to Supabase Storage │
    └────────────────────────────────────────────────┘
                     │
                     ▼
  ┌── raw ─────────────────────────────────────────────────────┐
  │  import_batch        who / when / file hash / row counts    │
  │  member_export_raw   EVERY column as TEXT, exactly as CSV   │
  │  rejected_row        anything that fails validation + why   │
  └────────────────────────────────────────────────────────────┘
                     │  transform_batch()  ← one idempotent SQL function
                     ▼
  ┌── core ────────────────────────────────────────────────────┐
  │  person            17.5k   NRIC normalised, DOB+gender derived
  │  account_owner     11k
  │  referrer          1.3k
  │  membership        19k     ← key: (person_id, created_at)
  │  membership_snapshot       ← PK (membership_id, period_id)  ★ the fact table
  │  snapshot_period           ← the calendar, incl. known gaps
  └────────────────────────────────────────────────────────────┘
                     │
                     ▼
  ┌── mart ────────────────────────────────────────────────────┐
  │  plain views for now. Materialise only if something is slow.│
  │  (at 700k rows, indexed queries are fine — do not           │
  │   pre-optimise)                                             │
  └────────────────────────────────────────────────────────────┘
```

### Why `raw` exists

Because of §2.3. The upstream export changed format between two exports **and nobody noticed**. When it changes again — and it will — you need to be able to answer *"what did the file actually say?"* without going back to whoever generated it. `raw.member_export_raw` is all-TEXT, so it can never reject a row for a type error. It always lands. Then we parse.

**Retention:** keep raw rows for the **3 most recent batches** (~54k rows, negligible). Every original CSV is gzipped (9.8 MB → ~1.5 MB) and kept in Supabase Storage **forever** — 36 months of archives is ~54 MB, well inside the free 1 GB.

### Why the transform is one SQL function, not application code

`core.transform_batch(batch_id)` runs entirely in Postgres. It is:
- **Idempotent** — the fact table's primary key is `(membership_id, period_id)`, so `ON CONFLICT DO UPDATE`. Re-run the same CSV ten times, get the same result.
- **Atomic** — one transaction. It fully succeeds or the batch stays `failed` and `core` is untouched.
- **Auditable** — every row that doesn't make it lands in `raw.rejected_row` with the reason and the original text.

---

## 5. Screens (write path only)

| Screen | What it does |
|---|---|
| **Import** | Drag the CSV in. Shows a **dry-run diff before you commit**: “18,071 rows · 4,029 new people · 1,043 new terminations · 12 rejects”. Nothing touches `core` until you click Confirm. |
| **Import History** | Every batch: who, when, file hash, rows in / loaded / rejected, duration. Download the original CSV. **Roll back a batch.** |
| **Rejects** | The rows that didn't make it, the reason, and the raw text. Exportable so you can send it back to whoever produces the export. |
| **Data Explorer** | The "view raw data" screen. Paginated, filterable, sortable table over the joined core tables. Filter by month / status / package / referrer. Export to CSV/Excel. NRIC masked by default (`######-##-1234`), reveal is a permissioned action and is **logged**. |
| **Snapshot Calendar** | Every month on one strip: loaded / **permanently lost** (Jan–May 26) / **overdue**. Row counts per month. An overdue month shows as a red banner across the whole app — because the source keeps no history, a missed month is a month lost forever (§9). |

---

## 6. Security — this is PDPA-regulated data

You are storing NRIC + full name + phone + **medical remarks**. Treat it accordingly.

- **`service_role` key never leaves the server.** Imports run in a Next.js server action. The browser never holds a key that can read `raw`.
- **RLS on every table**, deny by default.
- Roles: `admin` (import, reveal NRIC, roll back) · `analyst` (read core + mart, NRIC masked) · `viewer` (mart only).
- `raw` schema is **not exposed to PostgREST at all**. Server-side only.
- `membership.medical_remark` is admin-only, enforced by a column-level grant, not by hiding it in the UI.
- Every NRIC reveal and every data export writes to an `audit_log`.

---

## 7. Build order

| # | Step | Est. |
|---|---|---|
| 1 | Supabase project (Singapore), schemas, DDL, RLS | 0.5 d |
| 2 | `transform_batch()` + reject handling | 1 d |
| 3 | Backfill the 3 existing snapshots, reconcile counts | 0.5 d |
| 4 | Next.js app skeleton + auth + WeKongsi theme tokens | 1 d |
| 5 | Import screen (upload → dry-run diff → confirm) | 1.5 d |
| 6 | Import History + Rejects + rollback | 1 d |
| 7 | Data Explorer (paginated, filtered, masked, export) | 1.5 d |
| 8 | Snapshot Calendar | 0.5 d |
| | **Write path complete** | **~7.5 d** |
| 9+ | Charts — one at a time, on your call | — |

---

## 8. Open questions for you

1. 🔴 **What happened to the L&L fee-exemption?** See §10 — 689 members lost fee-exempt status between Dec-25 and Jun-26, and ~40% of them went Suspended, Terminated or Refunded. If this was a deliberate commercial decision, fine — but the reporting system should track it. If it wasn't, it's a leak. **This is the most important question in this document.**
2. **Is `Reactivating From Suspended` a paying status?** It affects the active-member count and MRR. I've assumed **yes** (they hold a mean balance of RM162), but confirm.
3. **Can the export format be frozen?** `Suspended Start/End Date` changed format between runs; `Created At` carries two date formats at once. If we can get a stable contract from whoever generates the export, ingestion gets much safer. If not, we stay defensive — which we already are.
4. **Is the RM50/member/month sharing deduction reflected anywhere?** I see `Wallet Balance` but no deduction history — is there a second export with Needs Cases / sharing transactions?

---

## 9. The lost months (Jan–May 2026) — permanent

**Confirmed unrecoverable.** The manual download window was missed and the old system does not log historical snapshots. That data is gone; we build with what we have.

Because it is gone *permanently*, absence must be recorded as a **fact**, not left as a gap:

```sql
insert into core.snapshot_period (period_month, label, state, note) values
  ('2026-01-01','Jan-26','unavailable','Manual download window missed; ...'),
  ...  -- through May-26
```

### Why this matters more than it looks

If a missing month is simply *not in the table*, then every trend chart quietly closes the line over it and draws a **confident straight line through five months of nothing**. Dec-25 → Jun-26 would render as smooth growth. It wasn't smooth — the L&L exemption collapsed somewhere in that window, and the chart would hide exactly the event you most need to see.

So:

- `mart.v_timeline` generates a **gap-free month spine** and exposes `is_gap`.
- **Every trend chart drives off that view and breaks its series where `is_gap` is true.** No interpolation across a hole. Ever.
- The five lost months render as a labelled gap, so nobody in a board meeting mistakes an artefact for a trend.

### Never again

`mart.v_import_overdue` lists any month that should have been imported and wasn't. **It should always be empty.** If a row appears, the current month's snapshot is at risk of being lost forever — the source retains no history, so the window really is one-shot.

Wire it to an alert on the 1st of each month, and surface it as a red banner on the dashboard. This costs almost nothing and is the difference between a five-month hole and a permanent one.

---

## 10. 🔴 The L&L fee-exemption collapse

This fell out of decoding the fee-exempt sentinel. It is the single most consequential thing in the data, and it is invisible unless you model the snapshots properly — which is the whole argument for this architecture.

**The fee-exempt population went from 627 → 701 → 12.**

| Snapshot | Fee-exempt | Referred by **L&L** | Referred by **WeKongsi HQ** |
|---|---|---|---|
| Nov-25 | 627 | 615 | 12 |
| Dec-25 | 701 | 689 | 12 |
| **Jun-26** | **12** | **0** | 12 |

The 12 WeKongsi HQ accounts are stable across all three snapshots — those are internal/staff comps, and they behave exactly as expected.

**The entire L&L cohort — 689 members — lost fee-exempt status** somewhere between Dec-25 and Jun-26. L&L is also your single largest referrer (1,352 members in Jun-26). This looks like a corporate or group arrangement that ended.

### What happened to those 689 members

Of the 711 formerly-exempt members still present in Jun-26:

| Jun-26 status | Count | |
|---|---|---|
| Active | 376 | 53% |
| **Suspended** | **144** | 20% ⚠️ |
| **Terminated** | **137** | 19% ⚠️ |
| **Refunded** | **24** | 3% ⚠️ |
| Reactivating From Suspended | 19 | 3% |

**~40% of that cohort went Suspended, Terminated or Refunded** once they had to start paying — and `Suspended` in this program means *overdue payment*. Note this cohort was 100% **deluxe** and 99% **annual** billing, so these were, on paper, your best-quality members.

This is not a data-quality note. It is a churn event with a clear cause, and it is precisely the kind of thing the reporting system exists to catch **while it is happening**, not six months later. The dashboard should carry a fee-exemption cohort tracker from day one.

---

## Appendix: what this data already says

Not part of the plan — but it fell out of profiling, and you should see it.

- **Only 6,159 of the 18,071 rows in Jun-26 are `Active`.** The real paying base is ~6.2k, not 18k.
- **6-month retention of Active members is 65%.** 1,043 Active members went Terminated between Dec-25 and Jun-26.
- **Sharing Account pool: RM1,110,196**, of which RM898,660 is held by Active members.
- **8.0% of Active members have a RM0 Sharing Account balance** — active, but nothing to share with.
- **Deluxe adoption among Active is 48.4%** — far higher than among Terminated (31.9%).
- **Referrer concentration: the top 10 referrers brought in 33.8%** of the entire base.
- Derived from NRIC: **31.8% of members are dependents (0–17)**, and only **6.3% are over 45** (the 1.4 sharing-ratio band).
