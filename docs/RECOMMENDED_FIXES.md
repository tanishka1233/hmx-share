# HMX Share — Recommended Fixes (Prioritized Implementation Plan)

**Audit Date:** 2026-12-02  
**Design Principle:** Keep HMX Share simple, reliable, and maintainable for personal and limited trusted-user use. Avoid enterprise overengineering or paid third-party services.

---

## Phase 0 — Immediate Blockers (P0 Security & Data Integrity)

Fix these **before** hosting the app on any reachable URL or sharing real files:

1. **Lock down `public.transfers` RLS (`AUD-001`, `AUD-008`)**
   - Create a new SQL migration that drops `"Anyone can read active transfers"` and `"Anyone can update active transfers"`.
   - Replace `"Anyone can create transfers"` with `WITH CHECK ((user_id IS NULL OR user_id = auth.uid()) AND status = 'active' AND download_count = 0 AND file_size >= 0 AND file_count >= 1 AND expires_at > now() AND expires_at <= now() + interval '8 days')`.
   - Add table `CHECK` constraints (`file_size >= 0`, `file_count >= 1`, `download_count >= 0`, `status IN ('active', 'expired', 'deleted')`).
   - Add two `SECURITY DEFINER` Postgres RPCs (`SET search_path = public`):
     - `get_transfer_by_code(p_code TEXT)` returning only non-sensitive transfer columns where `transfer_code = p_code AND status = 'active' AND expires_at > now()`.
     - `increment_download_count(p_code TEXT)` atomically incrementing `download_count = download_count + 1` where active & unexpired.
   - Update `src/routes/download.tsx` to call those two RPCs instead of `.from("transfers").select("*")` and `.update({ download_count })`.

2. **Lock down `storage.objects` `transfers` Bucket Policies (`AUD-002`)**
   - Confirm in Supabase Storage that `transfers` is a **private** bucket (`public = false`) with an explicit `file_size_limit`, and add an idempotent bucket migration (`AUD-026`).
   - Drop `"Anyone can read transfers bucket"` (`20260723032946...sql`) so anonymous users cannot call `storage.list()` to enumerate all transfer codes and filenames or download expired files.
   - Issue download signed URLs (and upload signed URLs if desired) from a small TanStack Start server endpoint / Supabase Edge Function using `supabaseAdmin` **only after** validating `status = 'active' AND expires_at > now()` (for download) or generating a fresh transfer code (for upload).
   - If keeping direct client signed uploads (`createSignedUploadUrl`), remove broad `anon` `SELECT` completely and restrict `INSERT` appropriately.

3. **Secure & Fix `/api/public/hooks/expire-transfers` (`AUD-003`)**
   - Require `Authorization: Bearer <EXPIRE_HOOK_SECRET>` (constant-time comparison against `process.env.EXPIRE_HOOK_SECRET`), returning `401` if missing/invalid.
   - For each expired transfer, delete `t.storage_path` **and**, if it is a legacy manifest transfer (`__hmx_manifest.json`), list and remove all objects under `${code}/`.
   - Only update `status = 'deleted'` for rows whose storage removal actually succeeded, and check the DB update error.
   - Configure a free scheduled trigger (e.g., Supabase `pg_cron` + `pg_net` or external cron hitting the authenticated hook) so expired files are actually purged (`AUD-016`).

---

## Phase 1 — High-Priority Fixes (P1 Build, Navigation, Data Consistency & Reliability)

4. **Fix TypeScript Compilation Errors (`AUD-004`)**
   - Update `ErrorComponent` in `src/routes/__root.tsx` to accept `ErrorComponentProps` (`error: unknown`).
   - Remove the unused `@ts-expect-error` in `src/routes/upload.tsx:448` and type/spread `directory=""` / `mozdirectory=""` cleanly (or rely on standard `webkitdirectory`).
   - Verify `tsc --noEmit` exits `0`.

5. **Fix Broken `/profile` Link & Enforce Typed Router Links (`AUD-005`)**
   - Remove `<MenuLink to="/profile">` in `src/components/Nav.tsx:88` (or point to `/settings`), and type `to` props in `MenuLink`, `AppShell`, `ActionCard`, and `QuickAction` with `LinkProps["to"]` so invalid routes fail `tsc` immediately.

6. **Prevent Resurrecting Deleted Transfers & Fix `deleteTransfer` (`AUD-006`, `AUD-007`)**
   - Filter `.neq("status", "deleted")` in `fetchMyTransfers` (or exclude deleted rows from `isExpired` / `active` / `extendExpiry`).
   - Tighten `"Owners can update their transfers"` RLS policy with `USING (user_id = auth.uid() AND status <> 'deleted')`.
   - Check `{ error: storageError }` in `deleteTransfer()` before deleting the DB row; handle legacy `${code}/files/*` cleanup; add confirmation prompt on `DashboardPage` delete (matching `TransfersPage`).

7. **Fix Upload Cancellation Race, Duplicate Filenames & Clipboard Error Handling (`AUD-009`, `AUD-011`, `AUD-012`)**
   - Replace `cancelledRef` boolean with an incrementing `uploadRunIdRef` and check it after every `await` in `startUpload`.
   - Deduplicate `relPath`s across the entire incoming/merged selection in `setPicked()` (preventing silent ZIP overwrites) and sanitize storage object keys (`f.name`, `root`) before calling `createSignedUploadUrl`.
   - Wrap `navigator.clipboard.writeText` in `ResultView.copy` with `try/catch` + `toast.error("Copy failed")`.

8. **Improve Mobile Memory Safety & Streaming Downloads (`AUD-010`, `AUD-015`)**
   - In `src/routes/download.tsx`, remove `fetchVerifiedBlob` full-RAM buffering for single files / ZIP bundles and let the browser stream directly from the signed URL (`<a href={signedUrl} download={safeFileName}>`).
   - Remove the fragile JSON-body heuristic for non-JSON files and dead `contentLength` variable; keep `buildLegacyManifestZip` only for `isManifestTransfer(transfer)`.
   - Align `MAX_SIZE` in `upload.tsx` with actual Supabase bucket limits and realistic mobile RAM (e.g., 100–250 MB for client-side `JSZip`, or disable DEFLATE on already-compressed media files), and surface friendly `413` messages.
   - Avoid rendering untrusted uploads in an unsandboxed `<iframe src={previewUrl}>` for PDFs (prefer safe download/open-in-new-tab).

9. **Harden Auth Profile Creation, Password Reset & Copy Accuracy (`AUD-013`, `AUD-014`, `AUD-016`)**
   - Add an `AFTER INSERT ON auth.users` Postgres trigger to create `public.profiles` rows automatically, plus conflict-safe `upsert` and `.catch()` in `use-auth.tsx`.
   - Verify active/recovery session and parse URL error parameters on mount in `src/routes/reset-password.tsx`.
   - Update landing page copy (`src/routes/index.tsx:41`) from `"End-to-end encrypted transfers"` to an accurate claim (`"Encrypted in transit · Expiring codes"`).

---

## Phase 2 — Medium-Priority Improvements (P2 Lint, Performance, Mobile UX & Cleanup)

10. **Resolve ESLint & Formatting Failures (`AUD-017`)**
    - Fix `no-control-regex` in `download.tsx:50`, replace 5 `any` types in `upload.tsx` with proper `FileSystemEntry` / `HTMLInputElement` types, change `let timer` to `const`/scoped variable in `previewAuthStorage.ts:38`, remove unused disable comment in `upload.tsx:229`, and run Prettier (`npm run format`).

11. **Optimize React Rendering & DB Queries (`AUD-018`, `AUD-019`, `AUD-020`, `AUD-021`)**
    - Move the 1s countdown timer out of `DashboardPage`/`TransfersPage`/`DownloadPage` into a small `<Countdown>` component with adaptive intervals (1s under 1h, 60s above 1h).
    - Add `(user_id, created_at DESC)` and partial `(expires_at) WHERE status <> 'deleted'` indexes; drop duplicate `transfers_code_idx`; paginate or limit Dashboard query.
    - Fix bundle upload speed timing (`uploadStartTime` after ZIP generation) and reset all metrics in `cancelUpload()`.
    - Add pending/disabled state on `TransferCard` delete/extend buttons and use `queryClient.invalidateQueries()`.

12. **Fix Mobile UI, Theme & Sign-Out Consistency (`AUD-022`, `AUD-023`, `AUD-024`)**
    - Sync Sonner `<Toaster>` theme with the active light/dark theme (`__root.tsx:128`).
    - Fix `hidden xs:inline sm:inline` in `Nav.tsx:57` so "Sign In" is visible or properly labeled on small screens.
    - Remove `background-attachment: fixed` on mobile in `styles.css:97` and extend `URL.revokeObjectURL` timeout to 30–60s.
    - Centralize `signOut` in `useAuth()` and handle offline/error states gracefully in `_authenticated/route.tsx`.
    - Add simple search filtering on `/transfers` and per-file removal on `/upload`.

13. **Prune Dead Code, Unused Dependencies & Optimize Assets (`AUD-025`, `AUD-026`, `AUD-027`, `AUD-028`)**
    - Remove the 46 unused `src/components/ui/*` files and ~30 unused packages from `package.json` (keeping installs fast and avoiding deprecated/vulnerable unused packages).
    - Compress/resize `public/hmx-logo.png` and `public/favicon.png` from 748 KB each to < 25 KB.
    - Add `.env` / `.env.*` to `.gitignore` and guard `typeof process !== "undefined"` in `client.ts`.

---

## Phase 3 — Low-Priority Polish & Automated Testing (P3 / INFO)

14. **Accessibility & Edge-Case Polish (`AUD-029`–`AUD-036`)**
    - Link `<label htmlFor>` to `<input id>` on auth forms; add `aria-expanded` & Escape handler to `Nav` menu.
    - Guard `formatBytes` for `<= 0` / non-finite inputs; handle `HMX8D4KQ2` without hyphen in `normalizeCode`; use `Map` in `buildTree`; remove dead `failed` state (`upload.tsx`) and unused `contentLength` (`download.tsx`); share clipboard/share helpers.
15. **Add Lightweight Automated Tests (`AUD-037`)**
    - Add `vitest` to test `src/lib/folder-transfer.ts`, `src/lib/format.ts`, `normalizeCode`, and `isExpired`, plus CI checks running `tsc --noEmit`, `eslint .`, and `vite build`.
