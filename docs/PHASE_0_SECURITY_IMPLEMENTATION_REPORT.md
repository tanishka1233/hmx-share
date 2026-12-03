# HMX Share — Phase 0 Security Implementation Report

**Date:** 2026-12-02  
**Target Supabase Project:** `HMX SHARE` (`lcqlvichipozynepubnn`, `ap-northeast-2`, Free Plan: `50 MB` max object, `1 GB` Storage quota)  
**Scope:** Phase 0 Security Hardening (`AUD-001`, `AUD-002`, `AUD-003`, `AUD-008`, single-ZIP workflow, 50 MB Free-plan enforcement, reusable multiple downloads)  
**Deployment Status:** Code & SQL migration implemented locally and verified statically/via tests; **NOT yet applied to live `lcqlvichipozynepubnn` or deployed to production** (per Section 13).

---

## 1. Exact Files Created and Modified

### Created Files
- `supabase/migrations/20261202171500_phase0_security_hardening.sql` — Phase 0 SQL migration (private 50 MB `transfers` bucket, locked-down RLS & table grants, `pending -> active -> expired -> deleted` trigger with `pending -> expired` cancellation support, CSPRNG `generate_transfer_code()`, server-only RPCs `get_transfer_by_code` & `increment_download_count`).
- `src/lib/transfer-security.ts` — Shared constants (`MAX_UPLOAD_BYTES = 52_428_800`, `PENDING_UPLOAD_TTL_MS`, `MAX_SIGNED_DOWNLOAD_TTL_SECONDS = 180`), code normalization/validation, filename & storage-key sanitization, ZIP duplicate-path deduplication, compression selector, bounded signed-URL TTL calculator, and `SlidingWindowRateLimiter`.
- `src/lib/transfers.server.ts` — Server-only (`*.server.ts`) handlers using `supabaseAdmin` and `node:crypto`: HMAC `uploadTicket` signing/verification, timing-safe Bearer comparison, `initTransferUploadServer`, `completeTransferUploadServer`, `cancelTransferUploadServer`, `lookupTransferByCodeServer`, `prepareTransferDownloadServer`, `getTransferPreviewUrlServer`, `extendTransferExpiryServer`, and batched `expireTransfersCleanupServer`.
- `src/lib/transfers.functions.ts` — TanStack Start `createServerFn({ method: "POST" })` RPC wrappers with runtime input type validators (`assertRecord`, `assertNonEmptyString`, `assertFiniteNumber`) calling `transfers.server.ts` dynamically (using `requireSupabaseAuth` for owner expiry extension and optional verified JWT binding for uploads).
- `.env.example` — Placeholder-only environment variable template covering public client keys and server-only secrets (`SUPABASE_SERVICE_ROLE_KEY`, `EXPIRE_HOOK_SECRET`, `UPLOAD_TICKET_SECRET`).
- `tests/test-harness.mjs` — Node 24 ESM/TypeScript test loader & module mock harness for `@/integrations/supabase/client.server`, `@tanstack/react-start`, `@tanstack/react-start/server`, `@tanstack/react-router`, and `@/integrations/supabase/auth-middleware`.
- `tests/phase0.test.ts` — 14 automated test cases across 5 suites covering single-ZIP packaging, 50 MB limits, HMAC upload tickets, `pending -> active` lifecycle, `pending -> expired` cancel + late-object sweep, 40+ concurrent download authorizations, bounded signed-URL TTLs, `401`/`405`/`200` expiration cleanup, runtime RPC validator rejection, storage failure retry safety, rate limiting, `.gitignore`/`.env`/`.env.example` checks, and SQL invariants.
- `docs/PHASE_0_SECURITY_IMPLEMENTATION_REPORT.md` — This report.

### Modified Files
- `src/routes/upload.tsx` — Enforces single-ZIP packaging for all new transfers (1+ files or folders), deduplicates paths, checks `zipBlob.size <= 50 MB` before upload, uses server-side `initTransferUploadFn` / `completeTransferUploadFn` / `cancelTransferUploadFn`, uploads via official `supabase.storage.from("transfers").uploadToSignedUrl(...)` with an XHR-backed `fetch` adapter preserving progress/speed/ETA/cancel, updates `uploadTargetBytes` when switching from ZIP compression to network upload, fixes cancellation race (`uploadRunIdRef`), wraps clipboard copy in `try/catch`, updates copy from `2 GB` to `50 MB`, and fixes `TS2578`/`TS2322` (`AUD-004`).
- `src/routes/download.tsx` — Replaces direct PostgREST `select`/`update` and client `createSignedUrl` with `lookupTransferByCodeFn`, `prepareTransferDownloadFn`, and `getTransferPreviewUrlFn`; triggers direct native browser download from the short-lived signed URL for ZIPs (no full-ZIP RAM buffering), updates local `download_count`, and preserves legacy manifest fallback.
- `src/routes/api/public/hooks/expire-transfers.ts` — Hardens `POST` handler with `EXPIRE_HOOK_SECRET` verification via SHA-256 + `crypto.timingSafeEqual`, `Cache-Control: no-store`, `401` on unauthorized requests, explicit `ANY` handler returning `405 Method Not Allowed` (`Allow: POST`) for non-POST requests, safe error responses, and delegates to `expireTransfersCleanupServer()`.
- `src/lib/transfers.ts` — Filters `fetchMyTransfers` to `status IN ('active', 'expired')` (excluding abandoned `pending` and `deleted` rows), checks `storage.remove` errors in `deleteTransfer`, and routes `extendExpiry` through `extendTransferExpiryFn`.
- `src/components/TransferCard.tsx` — Hides "Extend expiry" controls when `expired` is true so UI matches backend non-resurrection rules.
- `src/routes/index.tsx` — Replaces inaccurate `"End-to-end encrypted transfers"` badge with `"Private expiring ZIP transfers"`.
- `src/routes/__root.tsx` — Fixes `ErrorComponent` parameter typing to `ErrorComponentProps` (`AUD-004`).
- `supabase/config.toml` — Updates `project_id` from old Lovable ref to `"lcqlvichipozynepubnn"`.
- `.env` — Updates public URL, project ID, and publishable key to `lcqlvichipozynepubnn` (zero secrets added).
- `.gitignore` — Excludes `.env` and `.env.*` while allowing `!.env.example`.

*(All 7 baseline audit documents in `docs/` and all 4 baseline SQL migrations in `supabase/migrations/` were preserved unmodified.)*

---

## 2. Migration SQL & Deployment Instructions

### Controlled Migration Order (For Owner Execution / Approval)
Because `lcqlvichipozynepubnn` currently has `0` migrations and `0` tables, apply the 4 baseline migrations in exact chronological order **immediately followed in the same rollout** by `20261202171500_phase0_security_hardening.sql` (while no client traffic is routed to the database):

1. `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql`
2. `supabase/migrations/20260722160158_af3d6411-12ff-4247-bc83-5bd7a6d154f6.sql`
3. `supabase/migrations/20260723032946_028de627-ebbf-4809-b2a7-3cf7c2b04f59.sql`
4. `supabase/migrations/20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql`
5. `supabase/migrations/20261202171500_phase0_security_hardening.sql`

Can be pushed with `supabase db push` (after linking `lcqlvichipozynepubnn`) or applied sequentially via `supabase_mcp` `apply_migration` upon owner approval.

---

## 3. Database Security Changes

1. **Removed Unrestricted Anonymous Access (`AUD-001`, `AUD-008`):**
   - Dropped `"Anyone can create transfers"`, `"Anyone can read active transfers"`, `"Anyone can update active transfers"`, and `"Owners can update their transfers"`.
   - Executed `REVOKE ALL ON public.transfers FROM anon;` and `REVOKE INSERT, UPDATE ON public.transfers FROM authenticated;`.
   - Owners (`authenticated`) retain `SELECT` (scoped to `user_id = auth.uid() AND status IN ('active', 'expired')`) and `DELETE` (`user_id = auth.uid() AND status <> 'deleted'`).
2. **Database Integrity Constraints & Indexes:**
   - Added `CHECK` constraints: `file_size > 0 AND file_size <= 52428800`, `file_count >= 1`, `download_count >= 0`, `status IN ('pending', 'active', 'expired', 'deleted')`, and `transfer_code ~ '^HMX-[A-HJ-NP-Z2-9]{6}$'`.
   - Added partial indexes `transfers_cleanup_idx` (`expires_at WHERE status <> 'deleted'`) and `transfers_user_created_idx` (`user_id, created_at DESC WHERE user_id IS NOT NULL`).
3. **State-Machine Trigger (`public.enforce_transfer_update_rules`):**
   - `BEFORE UPDATE` trigger (`SECURITY INVOKER SET search_path = ''`) enforces:
     - `deleted` is strictly terminal (never resurrected).
     - `expired` can only transition to `deleted` (never back to `active` or `pending`).
     - `pending` can only transition to `active` (with future `expires_at`), `expired` (with `expires_at <= pg_catalog.now()`, used on upload cancel so any late-arriving object is swept), or `deleted`.
     - `active` can transition to `active` (valid future extension or atomic `download_count` increment while `OLD.expires_at > pg_catalog.now()`), `expired`, or `deleted`.
     - Core metadata (`id`, `transfer_code`, `storage_path`, `created_at`, `user_id`, `file_name`, `file_size`, `file_type`, `file_count`) is immutable after creation.
4. **Server-Only `SECURITY DEFINER` RPCs (`SET search_path = ''`, `service_role` only):**
   - `public.generate_transfer_code()` — Rewritten using `extensions.gen_random_bytes(6)` with unbiased 5-bit masking (`& 31`) across 32 unambiguous characters and collision retry.
   - `public.get_transfer_by_code(p_code TEXT)` — Validates `HMX-XXXXXX`, filters `status = 'active' AND expires_at > pg_catalog.now()`, escapes `_` in `LIKE '%/\_\_hmx\_manifest.json' ESCAPE '\'`, and returns only safe public metadata (**never** `storage_path`, `user_id`, or `uploader_ip`).
   - `public.increment_download_count(p_code TEXT)` — Atomically increments `download_count` on `status = 'active' AND expires_at > pg_catalog.now()`.
   - `public.expire_transfers()` — Schema-qualified `pg_catalog.now()`.
   - `REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;` on all four functions.
   - `public.rls_auto_enable()` was left **untouched**.

---

## 4. Storage Security Changes

- **Private Bucket:** `storage.buckets` `'transfers'` provisioned with `public = false` and `file_size_limit = 52428800` (50 MB Free-plan cap).
- **Removed Public Listing/Read/Upload Policies (`AUD-002`):**
  - Dropped `"Anyone can upload to transfers bucket"` and `"Anyone can read transfers bucket"`.
  - Anonymous users cannot list bucket contents (`storage.list()`), read objects, or upload to arbitrary paths.
- **Owner-Only Policies (`authenticated`):**
  - `"Owners can view their transfer objects"` (`SELECT`) and `"Owners can delete their transfer objects"` (`DELETE`) scoped strictly to `user_id = (SELECT auth.uid())` for non-deleted transfers (preserving dashboard delete functionality).

---

## 5. Upload & Download Implementation

### Upload (`src/routes/upload.tsx` + `initTransferUploadServer` / `completeTransferUploadServer` / `cancelTransferUploadServer`)
1. Every new upload (single file, multiple files, or folders) is combined client-side into **one ZIP archive** with `deduplicateRelPaths` preventing collisions and `normalizeRelPath` stripping path traversal.
2. Client validates `zipBlob.size <= 50 MB` (`52_428_800` bytes) **before** calling `initTransferUploadFn`.
3. `initTransferUploadServer` rate-limits by IP, validates optional user JWT via `getClaims(token)` (allowing anonymous guests with `user_id = null`), generates `HMX-XXXXXX`, inserts a `pending` transfer row (`expires_at = now() + 30m`), calls `supabaseAdmin.storage.from("transfers").createSignedUploadUrl(storagePath)` (without overwrite), and returns `{ code, path, token, uploadTicket }` (HMAC-SHA256 signed).
4. Client uploads `zipBlob` via official `supabase.storage.from("transfers").uploadToSignedUrl(path, token, zipBlob, { contentType: "application/zip" })` using `createXhrProgressFetch` to retain real-time progress, speed, ETA, and cancellation.
5. `completeTransferUploadServer` verifies the HMAC ticket, verifies Storage object existence and exact byte size (`<= 50 MB`) via `.info()`, and atomically transitions `pending -> active` with the chosen expiry. Supports idempotent retries and prevents conflicting completions.
6. Cancelling aborts XHR, invalidates `uploadRunIdRef`, and invokes `cancelTransferUploadFn` to clean up any pending Storage object and transition `pending -> expired` (`expires_at = now()`), immediately invalidating the ticket while ensuring any late-arriving object is swept on cleanup.

### Download (`src/routes/download.tsx` + `lookupTransferByCodeServer` / `prepareTransferDownloadServer`)
1. `lookupTransferByCodeFn` validates format, enforces per-IP rate limiting, calls `get_transfer_by_code`, and returns safe public metadata only.
2. `prepareTransferDownloadFn` verifies `status = 'active'` and `expires_at > now()`, verifies the ZIP object exists in Storage, atomically calls `increment_download_count`, computes `ttlSeconds = Math.min(180, Math.floor((expires_at - now) / 1000))` (rejecting if `< 1s` remains), and returns a short-lived signed download URL (`createSignedUrl(storage_path, ttlSeconds, { download })`) without exposing `storage_path`.
3. Browser downloads directly via `<a href={url} download={fileName}>` without buffering the full ZIP in server or client RAM (legacy manifest fallback preserved only when `mode === "manifest"`).
4. **Unavoidable Signed URL Boundary:** Because Supabase Storage validates `exp` in whole seconds and verifies signed tokens independently of Postgres, a signed URL issued right before expiry can remain valid for up to `ttlSeconds` (at most 180s, clamped to `floor(remainingMs / 1000)` so its `exp` never exceeds `expires_at`, with `< 1s` sub-second rounding).

---

## 6. Multiple-Download Verification

- Transfer availability depends **only** on `status = 'active'` and `expires_at > now()`.
- `download_count` is updated atomically via `increment_download_count` for statistics only and **never** disables, deletes, or limits transfers.
- Verified in `tests/phase0.test.ts`: **40 simulated concurrent download authorizations** (plus a 41st sequential download) on a single `HMX-XXXXXX` code all succeeded, returned signed URLs to the exact same ZIP object, kept `status = 'active'` and the ZIP intact in Storage, and incremented `download_count` accurately to `40` (`41`).

---

## 7. Expiry & Cleanup Behavior

- **Logical Expiration:** Immediately at `expires_at`, `get_transfer_by_code`, `increment_download_count`, `prepareTransferDownloadServer`, and `getTransferPreviewUrlServer` reject requests.
- **Physical Cleanup (`POST /api/public/hooks/expire-transfers`):**
  - Rejects non-POST methods (`GET`, `PUT`, `DELETE`, etc.) via `ANY` handler returning `405 Method Not Allowed` with `Allow: POST`.
  - Rejects missing/invalid `Authorization: Bearer <EXPIRE_HOOK_SECRET>` with `401` (`timingSafeBearerMatch`).
  - Sweeps `expires_at <= now() AND status <> 'deleted'` (covering **expired active transfers, cancelled pending uploads, and abandoned `pending` uploads**).
  - Removes Storage objects in batches of `100` (including recursive `${code}/files/*` for legacy manifests).
  - Marks `status = 'deleted'` in batches of `100` **only** for transfers whose Storage removal succeeded (`failedTransfers` tracked; partial failures return HTTP `207` and remain eligible for safe idempotent retry).
- **Important:** Automatic periodic cleanup is **NOT active** until you configure a scheduled caller (such as Supabase `pg_cron` + `pg_net` or an external cron/GitHub Actions/Vercel Cron job) sending `POST /api/public/hooks/expire-transfers` with `Authorization: Bearer <EXPIRE_HOOK_SECRET>`.

---

## 8. Tests Executed & Results

| Check | Command | Result | Scope / Conditions |
| --- | --- | --- | --- |
| **Phase 0 Automated Suite** | `node --import ./tests/test-harness.mjs --test tests/phase0.test.ts` | **PASS (`14/14` passed, `0` failed, `0` skipped)** | Real `JSZip` + real `transfer-security.ts` + real `transfers.server.ts` + real `transfers.functions.ts` + real `expire-transfers.ts` handler against an in-memory Supabase/TanStack simulator (`tests/test-harness.mjs`) + static SQL/`.gitignore`/`.env`/`.env.example` assertions. |
| **TypeScript Check** | `node ./node_modules/typescript/bin/tsc --noEmit` | **PASS (exit `0`, `0` errors)** | Full repository TypeScript check after all final edits. |
| **ESLint Check (Phase 0 files)** | `node ./node_modules/eslint/bin/eslint.js` (12 Phase 0 & test files) | **PASS (exit `0`, `0` errors, `0` warnings)** | Targeted to all Phase 0 JS/TS/TSX & test files (`src/lib/transfer-security.ts`, `transfers.server.ts`, `transfers.functions.ts`, `transfers.ts`, `routes/api/public/hooks/expire-transfers.ts`, `upload.tsx`, `download.tsx`, `index.tsx`, `__root.tsx`, `components/TransferCard.tsx`, `tests/phase0.test.ts`, `tests/test-harness.mjs`). *(Note: unedited `src/integrations/supabase/client.ts` and `client.server.ts` carry 26 pre-existing `prettier/prettier` formatting errors.)* |
| **Vite Production Build** | *Not re-run on Android* | **Blocked on Android** | Android linker namespace blocks `dlopen` of `@rolldown/binding-android-arm64` from `/storage/emulated/0`; must be verified on Linux / GitHub Actions / Vercel CI. |
| **Live Supabase Integration Tests** | *Not executed yet* | **Pending approval / deployment** | Live migrations (`lcqlvichipozynepubnn` currently has `0` tables/migrations/buckets/policies) and live Supabase tests are intentionally withheld awaiting owner review. |

---

## 9. Final Security Review Findings & Fixes Applied

An independent review prior to live migration uncovered and resolved the following additional hardening gaps:
1. **`.env` exclusion & `.env.example` template:** Added `.env` and `.env.*` (with `!.env.example`) to `.gitignore` and added placeholder-only `.env.example` documenting public vs. server-only variables.
2. **Runtime RPC input validation:** Replaced pass-through TanStack Start `.validator(...)` callbacks in `src/lib/transfers.functions.ts` with runtime type/length checks (`assertRecord`, `assertNonEmptyString`, `assertFiniteNumber`) so malformed payloads fail cleanly.
3. **Method handling on cleanup webhook:** Added `ANY` handler on `/api/public/hooks/expire-transfers` returning `405 Method Not Allowed` (`Allow: POST`) because `@tanstack/start-server-core` otherwise falls through when a route defines only `POST`.
4. **Pending cancel race & cleanup batching:** Allowed `pending -> expired` (`expires_at <= pg_catalog.now()`) in Postgres + `cancelTransferUploadServer` so late-arriving Storage uploads after client cancellation are still swept by `expireTransfersCleanupServer()`, which now also chunks Storage deletions and DB updates into batches of `100`.
5. **SQL `LIKE` wildcard escaping & UI progress denominator:** Escaped `_` in `get_transfer_by_code` (`ESCAPE '\'`) and tracked `uploadTargetBytes` in `src/routes/upload.tsx`.

---

## 10. Remaining Issues (Outside Phase 0 Scope)

- **Phase 1/2 items intentionally deferred** per audit plan: broken `/profile` link in `Nav.tsx` (`AUD-005`), `DashboardPage` missing delete confirm (`AUD-007`), `ensureProfile` DB trigger & `/reset-password` recovery guard (`AUD-013`, `AUD-014`), 1s parent `setInterval` re-renders (`AUD-018`), unused shadcn/ui files & 748 KB duplicate PNGs (`AUD-025`), and full-repo ESLint/Prettier cleanup (`AUD-017`, including `client.ts` / `client.server.ts`).
- **Rate limiter scope:** `SlidingWindowRateLimiter` in `src/lib/transfers.server.ts` is per-server-isolate in memory; in multi-instance serverless deployments it throttles per instance rather than globally.

---

## 11. Required Vercel & Hosting Environment Variables

Configure these in **Vercel Project Settings → Environment Variables** (never expose server secrets with `VITE_`):

| Variable | Visibility | Value / Purpose |
| --- | --- | --- |
| `VITE_SUPABASE_PROJECT_ID` | Public | `lcqlvichipozynepubnn` |
| `SUPABASE_PROJECT_ID` | Server / Build | `lcqlvichipozynepubnn` |
| `VITE_SUPABASE_URL` | Public | `https://lcqlvichipozynepubnn.supabase.co` |
| `SUPABASE_URL` | Server | `https://lcqlvichipozynepubnn.supabase.co` |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Public | `sb_publishable_fc9hAOEen-0qNx96MC_adg_Ez8Mzwu4` |
| `SUPABASE_PUBLISHABLE_KEY` | Server | `sb_publishable_fc9hAOEen-0qNx96MC_adg_Ez8Mzwu4` |
| `SUPABASE_SERVICE_ROLE_KEY` | **Server-only Secret** | Secret / `service_role` key for `lcqlvichipozynepubnn` (from Supabase Dashboard → Project Settings → API) |
| `EXPIRE_HOOK_SECRET` | **Server-only Secret** | Long random bearer token (`openssl rand -hex 32`) required by `POST /api/public/hooks/expire-transfers` |
| `UPLOAD_TICKET_SECRET` | **Server-only Secret** *(optional)* | Dedicated HMAC key (`openssl rand -hex 32`); falls back to HMAC-derived key from `SUPABASE_SERVICE_ROLE_KEY` if omitted |

---

## 12. Required Manual Supabase & Deployment Steps

1. **Approve & Apply Migrations to `lcqlvichipozynepubnn`:** Apply the 4 baseline migrations followed immediately by `supabase/migrations/20261202171500_phase0_security_hardening.sql`.
2. **Verify Supabase Storage Settings:** Confirm `transfers` bucket shows `Public: false` and `50 MB` (`52,428,800` bytes) limit in Supabase Dashboard → Storage.
3. **Configure Supabase Auth URLs:** In Dashboard → Authentication → URL Configuration, set **Site URL** and **Redirect URLs** to your Vercel/production domain (`https://<your-domain>/reset-password`, etc.).
4. **Configure Cleanup Scheduler:** Add a recurring cron job (e.g., every 10–15 minutes via Supabase `pg_cron` + `pg_net`, Vercel Cron, or GitHub Actions) sending `POST https://<your-domain>/api/public/hooks/expire-transfers` with header `Authorization: Bearer <EXPIRE_HOOK_SECRET>`.
5. **Run Linux/CI Production Build (`vite build`):** Verify the Nitro/Vite production bundle compiles cleanly on Vercel or GitHub Actions.

---

## 13. Readiness Verdict

**Phase 0 Code & SQL Status: READY FOR MIGRATION APPROVAL, CI BUILD VERIFICATION & STAGING TEST**

All Phase 0 security controls, single-ZIP packaging, 50 MB limits, reusable multiple-download handling, and expiration hardening are implemented and pass `tsc --noEmit`, targeted `eslint`, and all `14/14` Phase 0 automated tests locally. Production readiness requires (1) applying the migrations to `lcqlvichipozynepubnn`, (2) setting the server-only Vercel secrets, (3) verifying `vite build` on Linux/Vercel CI, and (4) running live end-to-end tests against `lcqlvichipozynepubnn`.
