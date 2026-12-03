# HMX Share — Phase 1 Gate 12D Supabase Security Review (Preparation Only)

**Date:** 2026-12-03  
**Mode:** Read-only preparation. No migrations applied, no Supabase project modified, no secrets created, no cron activated, no deployment, no PR merge, no Phase 2 work.  
**Scope:** Static review of `supabase/migrations/20261202171500_phase0_security_hardening.sql`, `supabase/migrations/20261203011500_phase1_auth_profile_trigger.sql`, baseline migrations, and server-side environment-variable usage.  
**Gate verdict (original preparation):** **NOT READY TO APPLY** — no P0 code defect found, but P1 prerequisites had to be confirmed before any migration was applied.

**Update — execution against the existing connected project (owner-authorized, same day):** The owner directed Phase 1 completion on the existing Supabase project `lcqlvichipozynepubnn` instead of a separate staging project. Inspection confirmed P1 prerequisites: `pgcrypto` is installed in `extensions`, `extensions.gen_random_bytes(integer)` resolves, the target project ref was explicitly confirmed, and a clean pre-apply state had zero users/objects/tables. All seven migrations (four baselines, Phase 0, corrected Phase 1, corrective `20261203080000_phase0_coalesce_fix`) were applied and recorded; P1 items 1–3 are therefore resolved on the existing project. Static lint warnings for the pre-existing event-trigger helper `public.rls_auto_enable()` are false positives and were intentionally left untouched. Live E2E blockers (service-role secret, email rate limit, deployment/device QA) are listed in `PHASE_1_FINAL_AUDIT.md`; the Phase 1 verdict remains CONDITIONAL / NO-GO for full sign-off.

---

## 1. Findings by severity

| Severity | Finding | Impact | Required action before staging apply |
|---|---|---|---|
| **P0** | **None found.** No critical security defect (no public write path, no exposed service-role secret, no unsigned HMAC verification, no bypassable cleanup auth) was identified in the reviewed code. | — | — |
| **P1** | `public.generate_transfer_code()` depends on `extensions.gen_random_bytes(6)` (Phase 0 line 242). No reviewed baseline migration explicitly creates `pgcrypto` in the `extensions` schema. Supabase commonly provides it, but this is unverified for the staging project. | Code generation fails at upload init if the function/extension is absent. | Confirm `extensions.gen_random_bytes` exists on staging; if absent, add `CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;` as a separately approved staging pre-step. Do not improvise during the apply. |
| **P1** | Phase 0 contains no inline `-- ROLLBACK` block; it changes privileges, default privileges, policies, constraints, and a Storage bucket (375 lines). | Reversal requires a pre-migration snapshot / database branch; there is no self-contained rollback script. | Take a staging snapshot or use Supabase branching, and record the exact recovery procedure before apply. Only the Phase 1 migration has inline rollback SQL. |
| **P1** | Both new migration headers reference the production project ref `lcqlvichipozynepubnn` (Phase 0 line 2; Phase 1 header targets the same live project per the audit). | Risk of applying to the wrong project. | Confirm the staging project ref explicitly with the owner; never run these migrations against production. Header text is documentation only and was not changed in this preparation pass. |
| **P2** | Confirm `storage.objects` has RLS enabled on staging. Phase 0 drops all four direct client policies but does not itself issue `ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`. | If RLS were disabled, dropped policies would not restrict direct object access. | Verify RLS state on staging; Supabase normally enables it by default. |
| **P2** | Remote Git history still tracks `.env` (public client config only; no secret values reviewed here). Local `.gitignore` now ignores `.env` but does not untrack the already-committed file. | Future accidental secret additions could be committed. | Owner decision needed later (out of scope for Gate 12D). Keep all real secrets in the hosting platform, never in `.env` committed to Git. |
| **P2** | Phase 1 backfill inserts one row per existing `auth.users` row at migration time (`ON CONFLICT (id) DO NOTHING`). | Large user tables could make the migration slow/locky. | Run on a small staging dataset first; schedule a maintenance window if staging has many users. |
| **P3** | Non-blocking CI annotations: `actions/checkout@v4` / `actions/setup-node@v4` emit a Node 20 deprecation notice on `ubuntu-latest`; the pre-existing `react-refresh/only-export-components` warning remains in `src/hooks/use-auth.tsx:130`. | Cosmetic / informational only; all three gates pass. | Track in a later maintenance pass. Do not suppress or weaken checks. |

---

## 2. Migration review

### 2.1 Phase 0 — `20261202171500_phase0_security_hardening.sql`

**Ordering / dependencies.** Timestamped after all four baseline migrations (`20260722160124`, `20260722160158`, `20260723032946`, `20260812155458`) and before Phase 1. It assumes baseline `public.transfers`, `public.profiles`, `public.download_history`, `storage.buckets`, `storage.objects`, and RLS are already present (baseline confirms all three tables and RLS enablement). It also assumes `extensions.gen_random_bytes` (see P1).

**RLS and grants.**
- Drops six permissive `public.transfers` policies; creates one `SELECT` policy for `authenticated` limited to `user_id = auth.uid()` and `status IN ('active','expired')`. Pending and deleted rows, `storage_path`, and `uploader_ip` are not selectable. Direct client INSERT/UPDATE/DELETE remain intentionally disallowed.
- `REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated`; `REVOKE USAGE ... FROM PUBLIC, anon`; `GRANT USAGE ... TO authenticated, service_role`.
- Column-level `SELECT` grant on `public.transfers` for `authenticated` (11 safe columns only); `GRANT ALL` to `service_role`.
- Equivalent least-privilege policies/grants applied to `public.profiles` and `public.download_history`.
- `ALTER DEFAULT PRIVILEGES` revokes future table/sequence/function privileges from `PUBLIC, anon, authenticated`; new objects therefore fail closed.

**SECURITY DEFINER functions and `search_path`.** `generate_transfer_code()`, `expire_transfers()`, `get_transfer_by_code(TEXT)`, `increment_download_count(TEXT)` are `SECURITY DEFINER` with `SET search_path = ''` and fully schema-qualified object references (`public.*`, `pg_catalog.*`, `extensions.*`). EXECUTE is revoked from `PUBLIC, anon, authenticated` and granted only to `service_role`. Trigger helpers `enforce_transfer_update_rules()` and `update_updated_at_column()` are `SECURITY INVOKER` with empty `search_path` and likewise service-role-only EXECUTE.

**State machine.** `enforce_transfer_update_rules_trigger` blocks resurrection from `deleted`, immutability of id/code/path/timestamps/owner/file metadata, invalid transitions (`expired -> deleted` only), illegal expiry changes, and download-count changes on inactive/expired rows or decreases. This protects statistics and lifecycle integrity.

**Storage bucket privacy and policies.** Upserts bucket `transfers` with `public = false` and `file_size_limit = 52428800`; removes all four legacy direct-client `storage.objects` policies. Uploads/downloads use server-minted short-lived signed URLs only. No direct client object policy is recreated.

**Constraints/indexes.** Adds idempotent checks for file size (0 < size ≤ 52,428,800), file count ≥ 1, download count ≥ 0, status enum, and `^HMX-[A-HJ-NP-Z2-9]{6}$` code format; plus cleanup and dashboard indexes.

**Rollback.** No inline rollback SQL. Recovery must use a pre-migration snapshot/branch. Reverting manually would require restoring privileges, default privileges, policies, bucket flags, constraints, and trigger state individually — do not attempt ad hoc on staging.

### 2.2 Phase 1 — `20261203011500_phase1_auth_profile_trigger.sql`

**Profile creation / conflict handling.** `public.handle_new_user()` is `SECURITY DEFINER` with `SET search_path = ''`; derives display name from `full_name`, then `name`, then the email local-part, and avatar from metadata. Inserts into `public.profiles` with `ON CONFLICT (id) DO NOTHING`, so a profile created by another path is never overwritten. EXECUTE revoked from `PUBLIC, anon, authenticated`, granted to `service_role`. `AFTER INSERT ON auth.users` trigger is dropped and recreated (idempotent). Backfill for pre-existing users is `ON CONFLICT (id) DO NOTHING`. Client side, `ensureProfileConflictSafe()` selects first, then `upsert(..., { onConflict: "id", ignoreDuplicates: true })`, then refetches — covering the race between trigger creation and auth initialization.

**Rollback (inline, present).** `DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;` and `DROP FUNCTION IF EXISTS public.handle_new_user();`. The backfill rows are intentionally not deleted on rollback; document that explicitly.

**Dependencies.** Explicit comment requires baseline `20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql` for `public.profiles` (id is a primary key, so `ON CONFLICT (id)` is valid). It must be applied after Phase 0 in timestamp order.

### 2.3 Upload tickets, expiry cleanup, and secrets

- **HMAC tickets:** `getTicketSigningKey()` prefers `UPLOAD_TICKET_SECRET` (SHA-256 digest of the trimmed value) and otherwise derives a key from `SUPABASE_SERVICE_ROLE_KEY`. `signUploadTicket()` HMAC-SHA256 signs the base64url body; `verifyUploadTicket()` decodes the supplied signature, enforces 32-byte length, and compares all bytes with `crypto.timingSafeEqual`; expiry is checked separately. Production verification was unchanged during Phase 1; the test tamper flips a decoded byte, not an unused base64url trailing bit.
- **Expiry cleanup auth:** `POST /api/public/hooks/expire-transfers` reads `EXPIRE_HOOK_SECRET`, returns 500 if unconfigured, and 401 unless `timingSafeBearerMatch` accepts the `Authorization: Bearer ...` header. Non-POST returns 405. `expireTransfersCleanupServer()` collects due rows, removes Storage objects first, and marks rows `deleted` only after successful Storage removal; failures are counted in `failedTransfers` and never marked deleted. The DB trigger also makes `deleted` terminal.

---

## 3. Required environment variables (names only — no values)

| Variable | Where used | Scope / purpose |
|---|---|---|
| `SUPABASE_URL` | `src/integrations/supabase/client.server.ts:33`; `auth-middleware.ts:36`; `transfers.server.ts:227`; SSR fallback in `client.ts:48` | Server project URL for admin client, auth middleware, and server-side token verification. |
| `SUPABASE_PUBLISHABLE_KEY` | `auth-middleware.ts:37`; `transfers.server.ts:228`; SSR fallback in `client.ts:49` | Server-side anon/publishable key for verifying user sessions. |
| `VITE_SUPABASE_URL` | `client.ts:42`; `upload.tsx:219` | Browser build-time public URL, including XHR upload progress client. |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | `client.ts:46`; `upload.tsx:220` | Browser build-time publishable key; safe to expose. |
| `SUPABASE_SERVICE_ROLE_KEY` | `client.server.ts:34,46,48`; HMAC key fallback in `transfers.server.ts:112-116` | **Secret.** Service-role admin client and ticket-signing fallback. Must remain server-only. |
| `UPLOAD_TICKET_SECRET` | `transfers.server.ts:108-110` | **Secret.** Preferred dedicated HMAC signing secret for upload tickets. |
| `EXPIRE_HOOK_SECRET` | `expire-transfers.ts:18-28` | **Secret.** Bearer token required by the expiry cleanup endpoint. |
| `SUPABASE_PROJECT_ID`, `VITE_SUPABASE_PROJECT_ID` | Present in `.env` / `.env.example`; no `src/` reference found | Informational project ref only; not used by runtime code. |

Fail-closed behavior: missing `EXPIRE_HOOK_SECRET` → 500; missing admin URL/service key → thrown configuration error; missing public URL/key → thrown configuration error; missing `VITE_*` values → browser upload error. Configure all values for staging out-of-band; never print, commit, or paste them into documents or logs.

---

## 4. Preconditions before Gate 12D can start

1. Owner supplies a **separate staging Supabase project** and explicitly approves applying the Phase 0 and Phase 1 migrations there.
2. Staging backup/snapshot or branching point exists (Phase 0 has no inline rollback).
3. P1 items above are verified on staging (`extensions.gen_random_bytes`, correct project target, RLS on `storage.objects`).
4. Runtime variables in Section 3 are configured in the staging hosting environment by the owner; secrets are never committed.
5. No cron/deployment is activated and PR #1 is not merged until the staging checklist passes and owner sign-off is recorded.

**Boundary:** This document is preparation only. No migration was applied, no Supabase project touched, no secret created, no cron or deployment configured, no PR merged, and Phase 2 not started.
