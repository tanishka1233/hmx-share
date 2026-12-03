# HMX Share — Phase 1 Implementation Report (Milestones 1A–1D)

**Date:** 2026-12-03  
**Project Root:** `/storage/emulated/0/AIProjects/hmx-share-main/`  
**Scope Executed:** Phase 1 Roadmap (`P1-01` through `P1-12`, Milestones `1A`, `1B`, `1C`, `1D` code/CI/docs)  
**Target Environment Boundaries Respected:** Local workspace edits only. Zero live Supabase migrations applied (`lcqlvichipozynepubnn`), zero production secrets modified, zero Vercel deployments or cron jobs activated, zero Phase 2 (`P2-*`) items started, and existing Lovable UI/UX & Phase 0 product contracts preserved.

---

## 1. Executive Summary

All local code, accessibility, styling, migration authoring, CI workflow definition, and automated test deliverables for **Phase 1 (Milestones 1A, 1B, 1C, and 1D preparation)** have been completed and verified against local TypeScript, Phase-scoped ESLint, and Node test suites (`36/36` passing).

Because Android shared storage (`/storage/emulated/0`) cannot `dlopen` native Rollup/Rolldown `.node` binaries and live database/secret changes remain gated on explicit owner approval:
- **Gates `12A` & `12B`** are verified locally via TypeScript, ESLint, and Node harness tests.
- **Gate `12C` (Linux Production Build)** is defined cleanly in `.github/workflows/ci.yml` (`ubuntu-latest`) and remains pending execution on a Linux runner.
- **`P1-11` (Live Expiration Cron Activation)** and **Gate `12D` (Real Supabase Integration)** remain **BLOCKED** awaiting explicit owner approval to apply migrations, configure environment secrets (`EXPIRE_HOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`), and schedule cleanup.

---

## 2. Backups & Repository Protection

No `.git` directory or `git` CLI exists in the workspace; no repository initialization was performed. Backups on disk were verified intact before changes:
- Pre-Milestone-1A Fixes Backup: `/storage/emulated/0/Download/hmx-share-main-pre-m1a-fixes-20261203.tar.gz` (`1,744,327` bytes)
- Pre-Milestone-1B/1C/1D Backup: `/storage/emulated/0/Download/hmx-share-main-pre-m1bcd-20261203.tar.gz` (`1,748,054` bytes, `151` entries verified via `tar -tzf`, excluding `node_modules`, build output, and `.env*`)
- `.env` and `.env.example` remain untouched; zero secrets added or exposed.

---

## 3. Task-by-Task Implementation Summary (`P1-01` – `P1-12`)

### Milestone 1A — Critical Bug Fixes & Runtime Safety (Previously Approved + Re-Verified)
- **`P1-01` Broken `/profile` Navigation & Type-Safe Links:** Updated `src/routes/signin.tsx` / authenticated navigation references to use valid TanStack Router routes (`/settings`) and typed links without broken route targets.
- **`P1-02` Dashboard Delete Confirm, Mutation Busy States & Cache Invalidation:** Extracted pure guarded handlers (`runWithSyncGuard`, `executeTransferDelete`, `executeTransferExtend`, `executeClearDownloadHistory`) in `src/lib/transfer-actions.ts`, wired `use-transfer-actions.ts`, `TransferCard.tsx`, `dashboard.tsx`, `transfers.tsx`, and `downloads.tsx` with confirmation prompts, synchronous busy locking, error isolation, and React Query cache invalidation (`["transfers"]`, `["download_history"]`).
- **`P1-03` Download State Sync, Race Prevention, Legacy PDF Safety & Error Link:** Implemented `lookupRunIdRef` cancellation guards and `syncDownloadInitialCode` / `runDownloadLookup` in `src/lib/download-lookup.ts` and `src/routes/download.tsx`; added distinct empty/invalid/expired/not-found titles, stale `?code=` query cleanup on failed manual lookup, safe legacy-PDF `rel="noopener noreferrer"` handling, and TanStack `<Link>` inside route error components.
- **`P1-04` `formatBytes` Edge Cases & Browser `process.env` Guard:** Hardened `formatBytes` in `src/lib/format.ts` for `<= 0`, non-finite (`NaN`, `Infinity`), fractional, and very large values; guarded `src/integrations/supabase/client.ts` against `ReferenceError` when `globalThis.process` is undefined in browser runtimes.

### Milestone 1B — Authentication & Profile Lifecycle Hardening
- **`P1-05` Database Profile Trigger & Conflict-Safe Resolution:**
  - Created `supabase/migrations/20261203011500_phase1_auth_profile_trigger.sql` with `public.handle_new_user()` (`SECURITY DEFINER`, `SET search_path = ''`, schema-qualified `pg_catalog.*` helpers), `REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;`, `GRANT EXECUTE ... TO service_role;`, `AFTER INSERT ON auth.users` trigger `on_auth_user_created`, idempotent backfill `INSERT ... ON CONFLICT (id) DO NOTHING`, and explicit rollback SQL comments.
  - Added `deriveFallbackDisplayName` and `ensureProfileConflictSafe` (`upsert(..., { onConflict: "id", ignoreDuplicates: true })` + re-select fallback) in `src/lib/auth-helpers.ts`, wired into `src/hooks/use-auth.tsx`.
- **`P1-06` Password Recovery Session Verification:**
  - Updated `src/routes/reset-password.tsx` to inspect URL search/hash errors (`parseAuthCallbackError`), verify recovery session via `onAuthStateChange` (`PASSWORD_RECOVERY`) + `getSession()`, render explicit `"checking"`, `"invalid"` (with TanStack `<Link to="/forgot-password">`), and `"ready"` states, and validate passwords cleanly.
- **`P1-07` Unified Sign-Out, Offline Auth Guard Resilience & Form Validation:**
  - Added `validateEmail`, `validateDisplayName` (`2–80` chars), `validatePasswordPair` (`MIN_PASSWORD_LENGTH = 8`), and `isNetworkAuthError` in `src/lib/auth-helpers.ts`.
  - Consolidated React Query cache clearing (`queryClient.cancelQueries()` + `queryClient.clear()`) into `AuthProvider.signOut()` in `src/hooks/use-auth.tsx`, removed duplicate cache clearing in `src/components/Nav.tsx` and `src/routes/_authenticated/settings.tsx`, removed `eslint-disable-next-line react-hooks/exhaustive-deps`, and added error catch handling.
  - Hardened `src/routes/_authenticated/route.tsx` `beforeLoad` so transient/network auth errors (`isNetworkAuthError`) fall back to cached `getSession()` or throw an actionable connection error instead of silently signing out offline users.
  - Synced display-name metadata in `settings.tsx` via `supabase.auth.updateUser({ data: { full_name } })`.

### Milestone 1C — Upload Hardening, Mobile Polish & Accessibility
- **`P1-08` Upload Error Recovery (`413`/`429`/Network), Empty Folder Drops & Single-File Removal:**
  - Created `src/lib/upload-helpers.ts` with `classifyUploadError`, `emptyDropMessage`, and `applyRemovePickedFile`.
  - Updated `src/routes/upload.tsx` (`collectFromDataTransfer` returns `{ items, hadDirectory }`) so empty folder drops distinguish `"That folder is empty — drop a folder containing at least one file."` from unrecognized non-directory drops; surfaced actionable 413/429/network error messages while preserving picked items for one-click retry; wired per-file removal inside multi-file/folder trees (`removeFileByPath`) via `src/components/FileTree.tsx` leaf `"Remove <name>"` buttons.
- **`P1-09` Mobile Navigation, Dynamic Toast Theme & Mobile Scroll Fix:**
  - Fixed `src/components/Nav.tsx` mobile `<span className="inline">Sign In</span>` visibility (removed `hidden xs:inline`).
  - Added `src/lib/theme.ts` (`useResolvedTheme` with `MutationObserver` on `document.documentElement`) and updated `src/routes/__root.tsx` so `<Toaster theme={resolvedTheme} ... />` tracks light/dark toggle changes dynamically (eliminating `react-refresh/only-export-components` warning in `src/components/ThemeToggle.tsx`).
  - Scoped `background-attachment: fixed;` inside `@media (min-width: 768px)` in `src/styles.css` to avoid mobile GPU repaint/scroll jank.
- **`P1-10` Accessibility Across Auth Forms, Navbar & Dropzone:**
  - Connected `<label htmlFor>` to `<input id>` using React `useId()` across `signin.tsx`, `signup.tsx`, `forgot-password.tsx`, `reset-password.tsx`, and `settings.tsx`.
  - Added `type="button"`, `aria-expanded={open}`, `aria-haspopup="menu"`, `aria-controls={menuId}`, `role="menu"`, `role="menuitem"`, and `Escape` dismissal returning focus to `menuButtonRef` in `src/components/Nav.tsx`.
  - Added `role="button"`, `tabIndex={0}`, `aria-label`, and `Enter`/`Space` keyboard activation on the empty dropzone container in `src/routes/upload.tsx`, and replaced semantic misuse of `<label>` before expiry buttons with `<p>`.

### Milestone 1D — Cleanup Copy, CI Gates & Blocked Activation Documentation
- **`P1-11` Footer Accuracy & Blocked Automated Cleanup Documentation:**
  - Updated `src/routes/index.tsx` footer to `"HMX Share · Anonymous ZIP transfers · Expiring codes"` so UI copy stays factual until automated cron deletion is live.
  - **Live Cron Activation Status:** **BLOCKED** pending explicit owner approval, Phase 0 migration execution, deployment URL, and `EXPIRE_HOOK_SECRET` configuration.
- **`P1-12` CI Pipeline Gates & Automated Test Script:**
  - Added `"test": "node --import ./tests/test-harness.mjs --test tests/phase0.test.ts tests/milestone1a.test.ts tests/milestone1bc.test.ts"` to `package.json`.
  - Created `.github/workflows/ci.yml` separating **Gate 12A** (TypeScript + Phase 0/1 ESLint), **Gate 12B** (`npm test`), and **Gate 12C** (`npm run build` on `ubuntu-latest`), leaving **Gate 12D** out of CI until live staging/target approval & secrets exist.
  - Created `tests/milestone1bc.test.ts` (`12` new behavioral tests covering Milestones 1B–1D).

---

## 4. Documented Activation Reference (Not Executed Live)

> [!IMPORTANT]
> Nothing below has been executed against Supabase or Vercel. Apply **only** after explicit owner review and approval:

1. **Migrations to Apply in Order (Phase 0 -> Phase 1):**
   - Apply the five reviewed Phase 0 SQL migrations (ending with `supabase/migrations/20261202171500_phase0_security_hardening.sql`).
   - Apply `supabase/migrations/20261203011500_phase1_auth_profile_trigger.sql` (`P1-05`).
   - Rollback snippet if `P1-05` ever needs reverting:
     ```sql
     DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
     DROP FUNCTION IF EXISTS public.handle_new_user();
     ```
2. **Scheduled Expiration Cleanup (`P1-11` — Option A: Vercel Cron or Option B: External/GitHub Cron):**
   - Configure `EXPIRE_HOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, and `UPLOAD_TICKET_SECRET` in hosting environment secrets.
   - Schedule every 10–15 minutes:
     ```bash
     curl -fsS -X POST "https://<your-domain>/api/public/hooks/expire-transfers" \
       -H "Authorization: Bearer $EXPIRE_HOOK_SECRET"
     ```
   - Verify HTTP `200`, `{ ok: true, deletedTransfers: <n> }`, and Storage object removal before updating footer retention copy back to `"No files stored beyond expiry"`.

---

## 5. Exact Verification Ledger (Observed Locally)

| Check / Gate | Command | Result | Scope / Limitations |
| --- | --- | --- | --- |
| **Gate 12A (TypeScript)** | `node ./node_modules/typescript/bin/tsc --noEmit` | **PASS** (exit `0`) | Full project static typecheck |
| **Gate 12A (Phase 0/1 ESLint)** | `node ./node_modules/eslint/bin/eslint.js src/lib src/routes src/hooks src/integrations/supabase/client.ts src/components/{AppShell,AuthShell,FileTree,Nav,ThemeToggle,TransferCard}.tsx tests` | **PASS** (exit `0`, `0` errors, `1` warning) | Pre-existing `react-refresh/only-export-components` warning on `src/hooks/use-auth.tsx:130:17` |
| **Repo-Wide ESLint Scan** | `node ./node_modules/eslint/bin/eslint.js .` | **FAIL** (exit `1`: `230` errors, `7` warnings) | `229` Prettier errors + `1` error in 5 untouched Lovable scaffold files under `src/integrations/supabase/` + `6` Fast Refresh warnings in untouched `src/components/ui/*` + `1` warning in `use-auth.tsx`; `npm run lint` in Android fails with `sh: 1: eslint: not found` due to `.bin` symlink restriction |
| **Gate 12B (Automated Tests)** | `npm test` (`tests/phase0.test.ts`, `tests/milestone1a.test.ts`, `tests/milestone1bc.test.ts`) | **PASS** (`36/36` tests, `11` suites, `0` failed, `0` skipped) | Uses mocked Supabase DB/Storage harness & filesystem reads — **NOT** live Postgres/Storage proof |
| **Gate 12C (Linux Build)** | `npm run build` | **NOT RUN** | Blocked on Android (`/storage/emulated/0` rejects `@rolldown/binding-android-arm64` `.node`); configured for Ubuntu CI in `.github/workflows/ci.yml` |
| **Gate 12D (Live Supabase)** | Live integration suite & `P1-11` cron | **BLOCKED** | Awaiting explicit owner approval for migrations, secrets, and staging/deployment setup |
