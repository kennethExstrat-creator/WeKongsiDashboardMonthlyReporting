# WeKongsi Reporting — Setup

Everything is built and waiting on one thing only you can do: **create the Supabase project.**
It takes about five minutes. Then two commands and you have the whole system running.

---

## 1. Create the Supabase project

1. Go to **https://supabase.com/dashboard** → **New project**
2. Name: `wekongsi-reporting`
3. **Region: `Southeast Asia (Singapore)`** — lowest latency from Malaysia
4. Set a strong database password and **save it in your password manager**. You cannot recover it, only reset it.
5. Plan: **Free is fine for now.** See the note at the bottom about when to upgrade — the answer is *before real member data becomes load-bearing*, and there is a specific reason.

## 2. Fill in `.env.local`

```bash
cp .env.example .env.local
```

From **Project Settings → API**, copy in:

| Variable | Where |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `anon` / `public` key |
| `SUPABASE_SERVICE_ROLE_KEY` | `service_role` key — **secret** |

> ⚠️ The `service_role` key bypasses every security rule in the database. It is server-only and never prefixed with `NEXT_PUBLIC_`. `.env.local` is git-ignored. If it ever leaks, rotate it immediately in the dashboard.

## 3. Push the schema

```bash
npx supabase login
npx supabase link --project-ref <your-project-ref>   # the ref is in your project URL
npm run db:push
```

This applies six migrations:

| | |
|---|---|
| `0001_core_schema` | Tables. `raw` → `core` → `mart`. Records Jan–May 26 as permanently lost. |
| `0002_transform` | Parsers + the idempotent `transform_batch()`. |
| `0003_timeline_guard` | Gap-free month spine + the overdue-import alarm. |
| `0004_rls_roles` | Roles, row-level security, NRIC masking. |
| `0005_preview` | Dry-run — see an import's full effect before committing it. |
| `0006_storage` | Private bucket for archived source files. |

## 4. Load the three snapshots

```bash
npm run backfill
```

Your CSV holds **three months stacked in one file** (Nov-25, Dec-25, Jun-26). The script splits it by month and loads each as its own batch, through the exact same SQL path the app's Import screen uses — so the backfill isn't a special case that could drift from production behaviour.

It reconciles at the end. You should see:

```
people           17,545
memberships      18,081      (536 rejoiners)
snapshot rows    45,415
months loaded         3
months lost           5      (Jan–May 26)
✅ Backfill reconciles exactly against the local profile of the CSV.
```

If those numbers don't match, **stop** — something is wrong and no report built on it can be trusted.

## 5. Make yourself an admin

Sign up through the app first (new users default to `viewer`), then in the Supabase **SQL Editor**:

```sql
update core.profile set role = 'admin' where email = 'kenneth.fuzztrack@gmail.com';
```

| Role | Sees |
|---|---|
| `admin` | Everything. Imports, rolls back, reveals full NRICs, reads medical remarks. |
| `analyst` | All member rows — but **NRIC masked** and medical remarks hidden. |
| `viewer` | Aggregates only. Never sees a row about an individual. |

The masking is enforced **in the database**, not in the UI. A frontend bug cannot leak an NRIC.

## 6. Run it

```bash
npm run dev
```

---

## When to leave the free tier

**Storage is not the constraint.** The normalised model means you're at ~12 MB today and ~95 MB in three years, against a 500 MB cap. You have years of headroom.

The reason to upgrade is this: **the free tier has no backups.** Supabase's own docs tell free users to export manually. You're holding 17,545 Malaysians' names, NRICs, phone numbers and medical remarks — PDPA-regulated personal and health data. Zero automated backup on that isn't a cost optimisation, it's an exposure.

Two smaller things also bite: free projects **pause after 7 days idle** (a month-end reporting tool is exactly that usage profile), and hitting the 500 MB cap doesn't slow the database down — it **stops all writes**, so your next monthly import would simply fail.

**Pro is $25/month (~RM118).** The membership fees in this data run to roughly **RM208,000/month**. Upgrade before this becomes the system anyone relies on.

---

## The one operational rule

**Import the snapshot every month, without fail.**

Jan–May 2026 are gone permanently because a download window was missed and the source system keeps no history. It cannot be recovered.

The app now defends against a repeat: if a month goes unimported, a red banner appears on **every screen** and won't go away until you load it. Don't dismiss it — there is nothing to dismiss it *to*. A missed month is a permanent hole in your history.
