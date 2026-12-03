# HMX Share — Phase 0 SQL Review & Security Fixes (Pre-Deployment)

**Date:** 2026-12-02  
**Target Supabase Project:** `HMX SHARE` (`lcqlvichipozynepubnn`, Free Plan: `50 MiB` / object, `1 GB` quota)  
**Deployment Status:** Applied locally to code and SQL migration files only; **NOT applied to live Supabase and NOT deployed to Vercel**.

---

## 1. Exact Files Changed

| File | Summary of Changes |
| --- | --- |
| `supabase/migrations/20261202171500_phase0_security_hardening.sql` | Removed direct client `DELETE` policy & privilege on `public.transfers`; narrowed `authenticated` `SELECT` on `public.transfers` to 11 safe columns (excluding `storage_path` and `uploader_ip`); dropped all direct `storage.objects` `SELECT`/`DELETE` policies for `anon` and `authenticated`; locked down `SCHEMA public`, `public.profiles`, `public.download_history`, default privileges, and all functions (`PUBLIC`, `anon`, `authenticated`, `service_role`); hardened `public.update_updated_at_column()` with `SET search_path = ''`. |
| `src/lib/transfers.server.ts` | Added `deleteTransferServer(transferId, authenticatedUserId)` enforcing ownership check, pre-DB Storage deletion (including legacy manifest child objects), retryable errors without DB mutation on Storage failure, and idempotent repeat deletion; extracted shared Storage removal helpers `collectTransferStoragePaths` and `removeTransferStorageObjects` and fixed incomplete-upload cleanup in `completeTransferUploadServer` so Storage failures transition `pending -> expired` for retry instead of `deleted`. |
| `src/lib/transfers.functions.ts` | Added authenticated RPC wrapper `deleteTransferFn` (`requireSupabaseAuth` + runtime `transferId` validation) delegating to `deleteTransferServer`. |
| `src/lib/transfers.ts` | Updated `deleteTransfer(t)` to invoke `deleteTransferFn` instead of direct client `supabase.storage.remove()` + `supabase.from("transfers").delete()`; narrowed `fetchMyTransfers` `.select(...)` to exclude `storage_path` and `uploader_ip`; made `TransferRow.storage_path` optional. |
| `tests/phase0.test.ts` | Added test suite coverage for server-side owner deletion order, Storage failure retry preservation, cross-user delete denial, pending-transfer owner deletion, idempotent repeat delete, `deleteTransferFn` input validation, ES256 authenticated upload workflow, and updated SQL privilege/policy assertions (`15/15` passing). |

*(No visual UI styles, UX flows, reusable multi-download support, 1-ZIP packaging, or `50 MiB` limits were altered.)*

---

## 2. P0 — Transfer Deletion & Storage Orphaning Fix

### Previous Risk
1. Client code ([src/lib/transfers.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/lib/transfers.ts)) called `supabase.storage.from("transfers").remove([t.storage_path])` and then `supabase.from("transfers").delete().eq("id", t.id)`.
2. Because `public.transfers` had `GRANT DELETE` + `"Owners can delete their transfers"` policy, any authenticated client could execute `DELETE` on `public.transfers` directly via PostgREST before removing Storage objects, permanently orphaning Storage blobs and destroying the non-resurrection tombstone row.
3. Legacy manifest transfers only passed `t.storage_path`, stranding `${transfer_code}/files/*` objects in Storage.
4. `completeTransferUploadServer` marked size-mismatch/oversized `pending` rows as `deleted` without checking whether `.remove()` succeeded.

### Implemented Server-Side Deletion Workflow (`deleteTransferServer` + `deleteTransferFn`)
1. **Authentication & Ownership:** `deleteTransferFn` enforces `requireSupabaseAuth` (server JWT claim verification), then `deleteTransferServer` fetches `{ id, user_id, transfer_code, storage_path, file_type, status }` via `supabaseAdmin` (`service_role`) and rejects missing rows or `row.user_id !== authenticatedUserId` with `"Transfer not found."`.
2. **Idempotency Fast-Path:** If `row.status === "deleted"`, returns `{ ok: true, alreadyDeleted: true }`.
3. **Storage Deletion First:** `collectTransferStoragePaths` collects `row.storage_path` plus all nested `${row.transfer_code}/files/*` objects for legacy manifests; `removeTransferStorageObjects` removes them in batches of `100`.
4. **Failure Retention:** If Storage listing or removal returns an error, `public.transfers` is **not modified** and a retryable error (`"Could not remove transfer file from storage. Please try again."`) is thrown.
5. **Terminal State Marking After Storage Success:** Only after Storage deletion succeeds does the server execute `.update({ status: "deleted" }).eq("id", row.id).eq("user_id", authenticatedUserId).neq("status", "deleted")`. If a concurrent request already transitioned the row to `deleted`, it returns `{ ok: true, alreadyDeleted: true }`.
6. **Direct Client `DELETE` Removed:** Dropped `"Owners can delete their transfers"` and revoked `DELETE` on `public.transfers` from `PUBLIC`, `anon`, and `authenticated`. Expired/abandoned server cleanup continues via `POST /api/public/hooks/expire-transfers` (`expireTransfersCleanupServer`).

---

## 3. P1 — Pending Transfer Storage Policy Fix

### Problem Identified
The previous Phase 0 `storage.objects` policies contained `"Owners can delete their transfer objects"`, whose `USING` subquery read `public.transfers` checking `t.status <> 'deleted'`. Because owner `SELECT` RLS on `public.transfers` exposes only `status IN ('active', 'expired')`, `pending` transfers were invisible to that RLS-constrained subquery—and direct client `DELETE` on `storage.objects` risked client-side Storage/DB inconsistency.

### Chosen Approach
**All Storage object deletions (`pending`, `active`, `expired`, and legacy manifest child files) must use the trusted server-side workflows (`service_role`), and all direct client `storage.objects` policies for `anon` and `authenticated` were removed:**
- Dropped `"Anyone can upload to transfers bucket"`
- Dropped `"Anyone can read transfers bucket"`
- Dropped `"Owners can view their transfer objects"` *(prevents authenticated owners from directly downloading `expired` Storage objects or bypassing `prepareTransferDownloadServer`)*
- Dropped `"Owners can delete their transfer objects"`

Authorized uploads continue using short-lived signed upload URLs (`createSignedUploadUrl` + `uploadToSignedUrl`), and authorized downloads continue using server-minted short-lived signed download URLs (`createSignedUrl`) bounded strictly to active transfer lifetime (capped at `180s`).

---

## 4. P1 — Exact SQL Policy & Privilege Changes

| Target Object | `PUBLIC` | `anon` | `authenticated` | `service_role` |
| --- | --- | --- | --- | --- |
| `SCHEMA public` | No `CREATE`, no `USAGE` | No `CREATE`, no `USAGE` | `USAGE` only (no `CREATE`) | `USAGE` (full admin privileges) |
| `public.transfers` | `NONE` (revoked all) | `NONE` (revoked all) | Column-level `SELECT` on 11 non-sensitive columns only (`id`, `transfer_code`, `file_name`, `file_size`, `file_type`, `created_at`, `expires_at`, `download_count`, `status`, `file_count`, `user_id`); `storage_path` & `uploader_ip` denied; RLS `user_id = (SELECT auth.uid()) AND status IN ('active', 'expired')` | `ALL` (RLS bypassed) |
| `public.profiles` | `NONE` (revoked all) | `NONE` (revoked all) | `SELECT`, `INSERT`, `UPDATE` (revoked extraneous `DELETE`); RLS `id = (SELECT auth.uid())` | `ALL` |
| `public.download_history` | `NONE` (revoked all) | `NONE` (revoked all) | `SELECT`, `INSERT`, `DELETE`; RLS `user_id = (SELECT auth.uid())` | `ALL` |
| `storage.objects` (`transfers`) | `NONE` | `NONE` (0 policies) | `NONE` (0 policies; signed URLs & server RPCs only) | `ALL` (Storage admin) |
| `public.generate_transfer_code()` | Revoked | Revoked | Revoked | `EXECUTE` (`SECURITY DEFINER SET search_path = ''`) |
| `public.expire_transfers()` | Revoked | Revoked | Revoked | `EXECUTE` (`SECURITY DEFINER SET search_path = ''`) |
| `public.get_transfer_by_code(TEXT)` | Revoked | Revoked | Revoked | `EXECUTE` (`SECURITY DEFINER SET search_path = ''`) |
| `public.increment_download_count(TEXT)` | Revoked | Revoked | Revoked | `EXECUTE` (`SECURITY DEFINER SET search_path = ''`) |
| `public.enforce_transfer_update_rules()` | Revoked | Revoked | Revoked (trigger still fires for row updates; `RETURNS TRIGGER` cannot be called directly) | `EXECUTE` (`SECURITY INVOKER SET search_path = ''`) |
| `public.update_updated_at_column()` | Revoked | Revoked | Revoked (recreated with `SET search_path = ''`; trigger still fires for `profiles` updates) | `EXECUTE` (`SECURITY INVOKER SET search_path = ''`) |
| `ALTER DEFAULT PRIVILEGES IN SCHEMA public` | Revoked `TABLES`, `SEQUENCES`, `FUNCTIONS` | Revoked `TABLES`, `SEQUENCES`, `FUNCTIONS` | Revoked `TABLES`, `SEQUENCES`, `FUNCTIONS` | Retained for migration role |

*(Note: Supabase internal event-trigger helper `public.rls_auto_enable()` remains untouched as documented previously.)*
