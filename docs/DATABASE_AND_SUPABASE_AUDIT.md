# HMX Share — Database & Supabase Integration Audit

**Audit Date:** 2026-12-02  
**Project ID (`supabase/config.toml`):** `afgfldczcbozhvooghzd`  
**Scope:** SQL migrations (`supabase/migrations/*`), generated types (`src/integrations/supabase/types.ts`), Supabase clients/middleware (`src/integrations/supabase/*`), and all database/storage queries in `src/`.

> **Verification Boundary:** This audit inspected all SQL migrations, generated TypeScript types, and client/server calls in source control. Live remote Supabase dashboard settings (bucket `public` flag, bucket `file_size_limit`, Auth email confirmation settings, and whether any `pg_cron` jobs were created manually outside migrations) could not be verified from the repository alone.

---

## 1. Schema Inventory (Derived from SQL Migrations)

### 1.1 `public.transfers`
Defined in `20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql:3-15` and altered in `20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql:23-25`:

| Column | Type | Nullable | Default | Constraints / Notes |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | NOT NULL | `gen_random_uuid()` | `PRIMARY KEY` |
| `transfer_code` | `TEXT` | NOT NULL | — | `UNIQUE` |
| `file_name` | `TEXT` | NOT NULL | — | No length check |
| `file_size` | `BIGINT` | NOT NULL | — | Missing `CHECK (file_size >= 0)` |
| `file_type` | `TEXT` | NULL | — | Stores browser MIME or `application/zip` |
| `storage_path` | `TEXT` | NOT NULL | — | Format: `${code}/${name}` or legacy `${code}/__hmx_manifest.json` |
| `created_at` | `TIMESTAMPTZ` | NOT NULL | `now()` | — |
| `expires_at` | `TIMESTAMPTZ` | NOT NULL | — | Missing `CHECK (expires_at > created_at)` |
| `download_count` | `INTEGER` | NOT NULL | `0` | Missing `CHECK (download_count >= 0)` |
| `uploader_ip` | `TEXT` | NULL | — | **Unused dead column** |
| `status` | `TEXT` | NOT NULL | `'active'` | Missing `CHECK (status IN ('active','expired','deleted'))` |
| `user_id` | `UUID` | NULL | — | `REFERENCES auth.users(id) ON DELETE SET NULL` |
| `file_count` | `INTEGER` | NOT NULL | `1` | Missing `CHECK (file_count >= 1)` |

**Indexes on `public.transfers`:**
- `transfers_pkey` (`id`)
- `transfers_transfer_code_key` (`transfer_code` UNIQUE)
- `transfers_code_idx` (`transfer_code`) — **redundant duplicate** of the `UNIQUE` index!
- `transfers_expires_idx` (`expires_at`)
- `transfers_user_id_idx` (`user_id`)
- **Missing:** Composite `(user_id, created_at DESC)` for `fetchMyTransfers`, and partial index `(expires_at) WHERE status <> 'deleted'` for `expire_transfers`.

### 1.2 `public.profiles`
Defined in `20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql:2-8`:

| Column | Type | Nullable | Default | Constraints / Notes |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | NOT NULL | — | `PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE` |
| `display_name` | `TEXT` | NULL | — | — |
| `avatar_url` | `TEXT` | NULL | — | Not editable in UI (`settings.tsx` only edits `display_name`) |
| `created_at` | `TIMESTAMPTZ` | NOT NULL | `now()` | — |
| `updated_at` | `TIMESTAMPTZ` | NOT NULL | `now()` | Updated by trigger `update_profiles_updated_at` |

### 1.3 `public.download_history`
Defined in `20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql:32-41`:

| Column | Type | Nullable | Default | Constraints / Notes |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | NOT NULL | `gen_random_uuid()` | `PRIMARY KEY` |
| `user_id` | `UUID` | NOT NULL | — | `REFERENCES auth.users(id) ON DELETE CASCADE` |
| `transfer_code` | `TEXT` | NOT NULL | — | Snapshot text (not FK, survives transfer deletion) |
| `file_name` | `TEXT` | NOT NULL | — | Snapshot text |
| `file_size` | `BIGINT` | NOT NULL | `0` | — |
| `file_count` | `INTEGER` | NOT NULL | `1` | — |
| `downloaded_at` | `TIMESTAMPTZ` | NOT NULL | `now()` | — |
| `created_at` | `TIMESTAMPTZ` | NOT NULL | `now()` | Redundant alongside `downloaded_at` |

**Indexes:** `download_history_user_idx` on `(user_id, downloaded_at DESC)` — well-matched to `fetchMyDownloads`.

### 1.4 Database Functions & Triggers
1. `public.generate_transfer_code()` (`SECURITY DEFINER`, `SET search_path = public`, granted to `anon, authenticated`): Generates `HMX-XXXXXX` from 32-char alphabet, checks uniqueness in `public.transfers` up to 20 attempts.
2. `public.expire_transfers()` (`SECURITY DEFINER`, `SET search_path = public`): Marks `status = 'expired'` where `status = 'active' AND expires_at <= now()`. **Never called anywhere in the codebase or migrations** (`expire-transfers.ts` API route does its own query and sets `'deleted'` instead!).
3. `public.update_updated_at_column()` + trigger `update_profiles_updated_at`: Auto-updates `profiles.updated_at` on `UPDATE`.
4. **Missing trigger:** No `on_auth_user_created` trigger on `auth.users` to auto-insert into `public.profiles`.

---

## 2. RLS & Storage Policy Matrix

| Target | Operation | Role | Policy Expression | Assessment |
| --- | --- | --- | --- | --- |
| `public.transfers` | `INSERT` | `anon, authenticated` | `WITH CHECK (true)` | **P1 (`AUD-008`)** — Allows `user_id` spoofing & invalid rows |
| `public.transfers` | `SELECT` | `anon, authenticated` | `USING (status = 'active' AND expires_at > now())` | **P0 (`AUD-001`)** — Allows global enumeration of all active transfers |
| `public.transfers` | `SELECT` | `authenticated` | `USING (user_id = auth.uid())` | Safe for owners, though client fails to filter `status <> 'deleted'` (`AUD-006`) |
| `public.transfers` | `UPDATE` | `anon, authenticated` | `USING (status = 'active' AND expires_at > now()) WITH CHECK (status = 'active')` | **P0 (`AUD-001`)** — Any anon user can overwrite any active transfer column |
| `public.transfers` | `UPDATE` | `authenticated` | `USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid())` | Safe for owners, except allows resurrecting `'deleted'` rows (`AUD-006`) |
| `public.transfers` | `DELETE` | `authenticated` | `USING (user_id = auth.uid())` | Safe |
| `public.profiles` | `SELECT/INSERT/UPDATE` | `authenticated` | `auth.uid() = id` | Safe (note: `GRANT DELETE` exists on table, no DELETE policy) |
| `public.download_history` | `SELECT/INSERT/DELETE` | `authenticated` | `auth.uid() = user_id` | Safe |
| `storage.objects` (`transfers`) | `INSERT` | `anon, authenticated` | `bucket_id = 'transfers'` | **P0 (`AUD-002`)** — Unconstrained path/size uploads |
| `storage.objects` (`transfers`) | `SELECT` | `anon, authenticated` | `bucket_id = 'transfers'` | **P0 (`AUD-002`)** — Allows listing & downloading all objects incl. expired |
| `storage.objects` (`transfers`) | `DELETE` | `authenticated` | `bucket_id = 'transfers' AND EXISTS (SELECT 1 FROM public.transfers t WHERE t.user_id = auth.uid() AND t.storage_path = storage.objects.name)` | **P1 (`AUD-007`)** — Misses `${code}/files/*` for legacy manifest transfers |

---

## 3. Detailed Database & Supabase Findings

*(For full 12-part writeups of `AUD-001`, `AUD-002`, `AUD-003`, `AUD-008`, see [SECURITY_AUDIT.md](./SECURITY_AUDIT.md).)*

### AUD-006 — `fetchMyTransfers`, `isExpired`, and `extendExpiry` Ignore `status = 'deleted'` (Resurrecting Purged Transfers)

1. **Issue ID:** `AUD-006`
2. **Severity:** `P1` — High
3. **Feature affected:** Dashboard, My Transfers, Extend Expiry
4. **Exact file path:** `src/lib/transfers.ts` (and `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`)
5. **Line number / section:** `src/lib/transfers.ts:18-47`; `dashboard.tsx:41-43`; `transfers.tsx:42-45`
6. **Actual evidence:**
   ```ts
   export function isExpired(t: TransferRow, now = Date.now()) {
     return new Date(t.expires_at).getTime() <= now;
   }

   export async function fetchMyTransfers(userId: string): Promise<TransferRow[]> {
     const { data, error } = await supabase
       .from("transfers")
       .select("*")
       .eq("user_id", userId)
       .order("created_at", { ascending: false });
     ...
   }

   export async function extendExpiry(t: TransferRow, addMs: number) {
     const base = Math.max(Date.now(), new Date(t.expires_at).getTime());
     const next = new Date(base + addMs).toISOString();
     const { error } = await supabase
       .from("transfers")
       .update({ expires_at: next, status: "active" })
       .eq("id", t.id);
   ```
7. **Root cause:** When `POST /api/public/hooks/expire-transfers` runs, it deletes the file from Supabase Storage and updates the row's `status` to `'deleted'` (it does not `DELETE` the DB row). However, frontend queries and helpers never check `t.status === 'deleted'`.
8. **Expected behavior:** Once a transfer's storage objects have been deleted (`status = 'deleted'`), it must be excluded from active/extendable transfers (either filtered out or clearly marked "Purged / Deleted" with no "Extend expiry" option).
9. **Actual behavior:** Deleted transfers continue to appear in Dashboard and My Transfers ("Expired" tab). Clicking `+10 minutes` sets `status = 'active'` and a future `expires_at` on a transfer whose file no longer exists in Storage, creating a broken "Active" share link/QR code.
10. **User impact:** Users believe they reactivated an expired transfer and share a link/QR code that fails with `"Download failed. The file could not be retrieved."` for recipients.
11. **Reproduction steps:**
    1. Create an expired transfer while signed in.
    2. Invoke `POST /api/public/hooks/expire-transfers` (deletes storage file, sets `status = 'deleted'`).
    3. Open `/transfers` -> `Expired` -> click `Manage` -> `+10 minutes`.
    4. Transfer flips to `Active`, but `/download?code=...` fails when downloading.
12. **Recommended solution:** Filter `.neq("status", "deleted")` in `fetchMyTransfers` (or render deleted rows in a distinct non-extendable "Purged" state), and block `extendExpiry` on `status = 'deleted'` both in `extendExpiry()` and in the RLS `"Owners can update their transfers"` `USING (user_id = auth.uid() AND status <> 'deleted')` clause.

---

### AUD-007 — `deleteTransfer` Ignores Storage Removal Errors, Orphans Legacy Child Files, and Races With DB Deletion

1. **Issue ID:** `AUD-007`
2. **Severity:** `P1` — High
3. **Feature affected:** Transfer deletion (`Dashboard` and `My Transfers`)
4. **Exact file path:** `src/lib/transfers.ts`, `src/routes/_authenticated/dashboard.tsx`, `supabase/migrations/20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql`
5. **Line number / section:** `transfers.ts:32-36`; `dashboard.tsx:95-103`; `20260812155458...sql:50-54`
6. **Actual evidence:**
   ```ts
   export async function deleteTransfer(t: TransferRow) {
     await supabase.storage.from("transfers").remove([t.storage_path]);
     const { error } = await supabase.from("transfers").delete().eq("id", t.id);
     if (error) throw new Error(error.message);
   }
   ```
7. **Root cause:** Return value `{ error }` from `storage.remove` is discarded; only `t.storage_path` is passed (for legacy manifest transfers, child objects under `${code}/files/*` are not listed or deleted, and the storage `DELETE` RLS policy only permits deleting `storage.objects.name = t.storage_path`); and `dashboard.tsx` calls `deleteTransfer(tr)` immediately without a confirmation dialog (unlike `transfers.tsx:87`).
8. **Expected behavior:** Deletion should confirm intent, remove all associated storage objects (checking errors), and only delete or mark the DB row once storage cleanup succeeds.
9. **Actual behavior:** Storage deletion failures are silently ignored while the DB row is deleted, permanently orphaning files in Storage; conversely, if storage deletion succeeds and DB `delete()` fails, a broken transfer remains in the DB.
10. **User impact:** Accidental one-tap deletion on Dashboard; silent storage leaks and orphaned objects.
11. **Recommended solution:** Check `const { error: storageErr } = await supabase.storage.from("transfers").remove(...)` (and for legacy manifest transfers, clean `${code}/files/*` via an owner-authorized server endpoint/RPC); add a confirmation prompt on `DashboardPage` or move confirmation inside a shared helper/UI dialog.

---

### AUD-019 — Unpaginated `fetchMyTransfers` & Missing Composite/Partial Database Indexes

1. **Issue ID:** `AUD-019`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Dashboard, My Transfers, Expiry Hook
4. **Exact file path:** `src/lib/transfers.ts`, `src/routes/_authenticated/dashboard.tsx`, `supabase/migrations/20260722160124_*.sql`, `supabase/migrations/20260812155458_*.sql`
5. **Line number / section:** `transfers.ts:22-30`; `dashboard.tsx:35-39, 90`; `20260722160124...sql:17-18`; `20260812155458...sql:25`
6. **Actual evidence:**
   - `fetchMyTransfers` queries `.select("*")` without column projection or `.limit(...)`, even though `DashboardPage` only renders `transfers.slice(0, 4)`.
   - `transfers_code_idx` duplicates the implicit unique index on `transfer_code`.
   - `transfers` only has single-column indexes `(user_id)` and `(expires_at)`, not `(user_id, created_at DESC)` or partial `(expires_at) WHERE status <> 'deleted'`.
7. **Root cause:** Initial schema indexed columns individually without matching actual query patterns.
8. **Expected behavior:** Explicit column selection, bounded/paginated transfer queries, and composite/partial indexes matching query predicates.
9. **Actual behavior:** Full history is fetched and serialized on every Dashboard/Transfers load, and Postgres must sort user rows or scan deleted rows during expiry sweeps.
10. **User impact:** Gradual latency and bandwidth degradation as transfer history grows.
11. **Recommended solution:** Add `CREATE INDEX transfers_user_created_idx ON public.transfers (user_id, created_at DESC);`, `CREATE INDEX transfers_due_expire_idx ON public.transfers (expires_at) WHERE status <> 'deleted';`, drop redundant `transfers_code_idx`, and select explicit columns (omitting `uploader_ip`).

---

### AUD-026 (Supabase Aspect) — Storage Bucket Creation Omitted From Migrations & Browser `process.env` Fallback

1. **Issue ID:** `AUD-026`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Environment reproducibility & Supabase client initialization
4. **Exact file path:** `supabase/migrations/`, `src/integrations/supabase/client.ts`
5. **Line number / section:** `client.ts:34-35`; `supabase/migrations/*`
6. **Actual evidence:**
   - No migration creates the `transfers` bucket in `storage.buckets` (`INSERT INTO storage.buckets ...`).
   - `client.ts:34-35`: `const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;`
7. **Root cause:** Bucket was provisioned outside SQL migrations (via Lovable Cloud/Supabase UI); `client.ts` is auto-generated boilerplate supporting both Vite browser and Node SSR.
8. **Expected behavior:** Migrations should idempotently define required storage buckets (`ON CONFLICT (id) DO NOTHING`), and browser bundles should guard `typeof process !== "undefined"` before reading `process.env`.
9. **Actual behavior:** Fresh `supabase db reset` / local Supabase spin-up lacks the `transfers` bucket; missing `VITE_*` env vars in browser trigger `ReferenceError: process is not defined` before reaching the friendly missing-env message.
10. **User impact:** Hard-to-debug setup failure in fresh environments.
11. **Recommended solution:** Add an idempotent `INSERT INTO storage.buckets (id, name, public)` migration (with `public = false` and `file_size_limit`) and guard `typeof process !== "undefined"` in `client.ts` (or ensure `VITE_*` env vars are always present at build time).

---

### AUD-030 — Schema Hygiene: Unused `uploader_ip`, Redundant `created_at` on `download_history`, Missing `updated_at` on `transfers`

1. **Issue ID:** `AUD-030`
2. **Severity:** `P3` — Low
3. **Feature affected:** Database schema maintainability
4. **Exact file path:** `supabase/migrations/20260722160124_*.sql`, `supabase/migrations/20260812155458_*.sql`
5. **Line number / section:** `20260722160124...sql:13`; `20260812155458...sql:39-40`; `20260723032946...sql:1`
6. **Actual evidence:** `transfers.uploader_ip` is never inserted or read anywhere in the codebase; `download_history` stores both `downloaded_at` and `created_at` with identical `DEFAULT now()`; `transfers` lacks `updated_at`; `20260723032946_028de627-ebbf-4809-b2a7-3cf7c2b04f59.sql` lacks a trailing newline.
7. **Root cause:** Schema evolved iteratively without pruning unused columns.
8. **Expected behavior:** Schema columns match application usage cleanly.
9. **Actual behavior:** Dead columns returned by `select("*")` and inconsistent timestamps.
10. **User impact:** Minor maintainability and privacy clutter (`uploader_ip` would be exposed if ever populated under current `SELECT *`).
11. **Recommended solution:** Exclude `uploader_ip` from all `SELECT` queries (or drop it in a future cleanup migration) and add `updated_at` to `transfers` if needed for audit trails.

---

## 4. Supabase Client & Auth Helper Notes (`AUD-040`)

- **Browser Client (`src/integrations/supabase/client.ts`):** Lazy `Proxy` singleton with `brokeredPreviewStorage()` (`previewAuthStorage.ts`) to share sessions across Lovable preview iframes, falling back to `localStorage`. Supports both legacy JWT keys and opaque `sb_publishable_*` keys via `createSupabaseFetch`.
- **Admin Client (`src/integrations/supabase/client.server.ts`):** Lazy `Proxy` singleton using `SUPABASE_SERVICE_ROLE_KEY`. Correctly warns against top-level imports in route files; `expire-transfers.ts` dynamically imports it inside the `POST` handler. Note `.env` currently does **not** define `SUPABASE_SERVICE_ROLE_KEY`, so `expire-transfers` will return 500 unless provided by the hosting runtime.
- **Server Auth Middleware (`src/integrations/supabase/auth-middleware.ts` & `auth-attacher.ts`):** `auth-attacher.ts` is registered globally in `src/start.ts:22` and forwards the browser session's bearer token on TanStack Start RPCs; `requireSupabaseAuth` verifies JWT claims via `supabase.auth.getClaims(token)` (`@supabase/supabase-js` v2.110+) but is not yet attached to any server function.
