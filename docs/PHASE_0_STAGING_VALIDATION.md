# HMX Share — Phase 0 Staging Validation & Test Report

**Date:** 2026-12-02  
**Target Supabase Project:** `HMX SHARE` (`lcqlvichipozynepubnn`, Free Plan)  
**Scope:** Pre-deployment SQL migration review fixes and automated verification

---

## 1. Staging Environment Honesty Statement

- **Live Supabase project (`lcqlvichipozynepubnn`):** **NOT migrated or modified** (no separate remote staging Supabase project exists under the connected account, and live Supabase migrations/DDL execution are prohibited until explicit owner approval).
- **Local native PostgreSQL attempt:** Installing and bootstrapping `postgresql 18.7` (`initdb`) inside the Android `com.agy` sandbox stalled at `selecting default "max_connections"` due to Android kernel/sandbox IPC restrictions; native Postgres was cleanly removed without creating a cluster.
- **What WAS executed:** Complete application-level, server-function, trigger-logic simulator, crypto/JWT, and SQL static/privilege-clause automated test suites (`node --import ./tests/test-harness.mjs --test tests/phase0.test.ts`), full TypeScript typechecking (`tsc --noEmit`), and ESLint checks.
- **Live PostgreSQL / Supabase integration:** **Pending owner approval to migrate a clean staging/target Supabase project** using the 5 migrations in order and execute the live SQL verification queries in Section 4.

---

## 2. Tests Executed & Results (Latest Run After All Edits)

| Check | Command | Result | Scope & Mocking Boundary |
| --- | --- | --- | --- |
| **Phase 0 Automated Suite** | `node --import ./tests/test-harness.mjs --test tests/phase0.test.ts` | **PASS (`15/15` passed, `0` failed, `0` skipped)** | Real `JSZip`, `transfer-security.ts`, `transfers.server.ts`, `transfers.functions.ts`, ES256 JWT + JWKS verification, `expire-transfers.ts`, and SQL/`.gitignore`/`.env`/`.env.example` assertions against the in-memory Supabase/TanStack simulator (`tests/test-harness.mjs`). |
| **TypeScript Typecheck** | `node ./node_modules/typescript/bin/tsc --noEmit` | **PASS (exit `0`, `0` errors)** | Full repository TypeScript check after all final code and test edits. |
| **ESLint (Modified & Phase 0 Files)** | `node ./node_modules/eslint/bin/eslint.js` on all 12 Phase 0/test files | **PASS (exit `0`, `0` errors, `0` warnings)** | All 12 Phase 0 & test files clean. *(Note: unedited `dashboard.tsx` & `transfers.tsx` have 5 pre-existing `prettier/prettier` notices; `client.ts` & `client.server.ts` have 26 pre-existing `prettier/prettier` notices.)* |
| **Linux Production Build (`vite build`)** | *Not runnable in Android container* | **FAIL / Blocked on Android** | Android linker namespace blocks `dlopen` of `@rolldown/binding-android-arm64` from `/storage/emulated/0`. **Must be run on Linux CI / Vercel** before production promotion. |
| **Live SQL Execution (5 Migrations on Clean Postgres/Supabase)** | *Blocked locally on Android; prohibited on live `lcqlvichipozynepubnn`* | **PENDING STAGING / LIVE EXECUTION** | Covered statically in `tests/phase0.test.ts` and ready for execution against a clean Postgres 17 / Supabase project upon approval. |

---

## 3. Matrix of All 12 Required Security & Functional Tests

| # | Required Scenario | Covered In `tests/phase0.test.ts` | Verification Type & Status |
| --- | --- | --- | --- |
| 1 | Owner deletes an active transfer | Yes (`deleteTransferServer` removes Storage first, then marks `status = 'deleted'`; lookup returns `null`) | **PASS (Mocked Supabase Storage/DB backend)**; **Pending live Postgres/Storage test** |
| 2 | Storage deletion fails: DB record remains | Yes (`failNextStorageRemove = true` rejects retryably; row stays `active` & Storage object preserved) | **PASS (Mocked Supabase Storage/DB backend)**; **Pending live Storage failure injection** |
| 3 | Owner retries deletion after Storage recovers | Yes (subsequent `deleteTransferServer` deletes object, marks `deleted`, and repeat delete returns `{ ok: true, alreadyDeleted: true }`) | **PASS (Mocked Supabase Storage/DB backend)**; **Pending live retry test** |
| 4 | Owner attempts to delete another user's transfer | Yes (`deleteTransferServer(transferId, ownerB)` throws `"Transfer not found."`; `ownerA` row & Storage untouched) | **PASS (Mocked Supabase backend + SQL RLS review)**; **Pending live RLS test** |
| 5 | Owner deletes a pending transfer | Yes (`deleteTransferServer` on `pending` row cleans Storage and marks `status = 'deleted'`) | **PASS (Mocked Supabase Storage/DB backend)**; **Pending live pending-delete test** |
| 6 | Anonymous user cannot enumerate transfers | Yes (`REVOKE ALL ON public.transfers FROM PUBLIC, anon, authenticated;` & dropped public policies verified) | **PASS (Static SQL assertion & server lookup tests)**; **Pending live PostgREST `anon` check** |
| 7 | Anonymous user cannot read Storage objects directly | Yes (`storage.buckets` private `public = false` + zero `anon`/`authenticated` `storage.objects` policies verified) | **PASS (Static SQL assertion)**; **Pending live Storage API `anon` check** |
| 8 | Anonymous and authenticated uploads work via server workflow | Yes (anonymous guest `user_id = null` + real ES256 JWT authenticated `user_id = ownerA` `initTransferUploadServer -> completeTransferUploadServer`) | **PASS (Real ES256 JWKS + mocked Supabase DB/Storage)**; **Pending live E2E upload test** |
| 9 | Valid transfer remains downloadable by multiple recipients | Yes (`40` concurrent + `1` sequential `prepareTransferDownloadServer` calls on one `HMX-XXXXXX` code) | **PASS (Mocked Supabase DB/Storage)**; **Pending live concurrent download test** |
| 10 | Download count increments without limiting downloads | Yes (`download_count` reaches `41` via atomic increments while transfer stays `active` and downloadable) | **PASS (Mocked Supabase DB/Storage)**; **Pending live RPC test** |
| 11 | Expired transfer cannot be downloaded | Yes (`lookupTransferByCodeServer`, `prepareTransferDownloadServer`, and `getTransferPreviewUrlServer` reject at/past `expires_at`; bounded `TTL <= min(180, remaining)` verified) | **PASS (Mocked Supabase DB/Storage)**; **Pending live expiry test** |
| 12 | Cleanup retries cleanly after partial Storage deletion failure | Yes (`expireTransfersCleanupServer` keeps failed row out of `deleted`, succeeds on retry, and no-ops on 3rd run) | **PASS (Mocked Supabase Storage/DB backend)**; **Pending live cron cleanup test** |

---

## 4. Remaining Risks & Pre-Production Blockers

1. **Live Migration Execution Still Pending:** None of the 5 migrations have been executed against a live Postgres 17 / Supabase instance yet (`lcqlvichipozynepubnn` remains empty).
2. **Column-Level `SELECT` & Trigger Runtime Verification in Live Postgres 17:** Must confirm on live Supabase right after applying all 5 migrations:
   - Authenticated `SELECT id, transfer_code, ... FROM public.transfers` succeeds via PostgREST while `SELECT storage_path` / `SELECT uploader_ip` / `DELETE` fail with `permission denied`.
   - `UPDATE public.profiles` as `authenticated` fires `update_updated_at_column()` without error.
3. **Production Build Unverified on Linux CI:** `vite build` must pass on Linux / Vercel before deploying.
4. **In-Memory Rate Limiter Scope:** `SlidingWindowRateLimiter` in `src/lib/transfers.server.ts` operates per server instance rather than globally across serverless isolates.
5. **Cleanup Cron Not Yet Configured:** Expired cleanup requires scheduling authenticated `POST /api/public/hooks/expire-transfers` calls (`Authorization: Bearer <EXPIRE_HOOK_SECRET>`).
6. **Pre-existing Deferred Audit Items (Non-Phase 0):** Broken `/profile` nav link (`AUD-005`), `ensureProfile` DB trigger & `/reset-password` recovery guard (`AUD-013`, `AUD-014`), full-repo Prettier formatting cleanup (`AUD-017` including `dashboard.tsx`, `transfers.tsx`, `client.ts`, `client.server.ts`), and 1s parent timer re-renders (`AUD-018`).
