# HMX Share — Phase 1 Development Roadmap

**Document Status:** Official Plan (Planning Only — Implementation Not Yet Started)  
**Date:** 2026-12-02  
**Project Root:** `/storage/emulated/0/AIProjects/hmx-share-main/`  
**Baseline:** Post-Phase 0 local hardening (`15/15` mocked unit/static tests passing, `tsc --noEmit` exit `0`; live Supabase migrations and Linux `vite build` still pending Phase 0 approval/execution)

---

## 1. Phase 1 Objectives & Scope

Phase 1 addresses the highest-priority functional bugs, broken navigation, authentication lifecycle gaps, UI mutation hazards, accessibility defects, and **live Supabase staging / CI validation** needed immediately after Phase 0 security hardening.

All Phase 1 work preserves HMX Share's core product contract:
- **One ZIP archive per transfer** (single files, multiple files, or folders packaged client-side), capped at **50 MiB (`52,428,800` bytes)** for Supabase Free Plan compatibility.
- **Anonymous and authenticated uploads** via server-issued upload tickets and signed upload URLs.
- **Multiple recipients and unlimited downloads** per `HMX-XXXXXX` code until expiry (`download_count` is telemetry only).
- **Private Storage bucket** with short-lived signed download URLs and reliable server cleanup.
- Existing glassmorphic dark/light UI/UX preserved unless a targeted defect fix requires adjustment.

---

## 2. Priority Rubric, Governance & Entry Prerequisites

### Priority Scale (Independent of Task IDs)
- **`P0` (Critical Blocker):** Broken user-facing core path (`404`) or unconfigured mandatory data-retention enforcement blocking safe use.
- **`P1` (High):** Functional reliability, data-integrity UX, auth lifecycle, error recovery, CI build gate, or live backend integration verification.
- **`P2` (Medium):** Validation hygiene, responsive styling fixes, and keyboard/screen-reader accessibility polish.
- **`P3` (Low):** Non-blocking future polish (none assigned in Phase 1).

### Strict Migration & Deployment Governance
- **No automatic migrations or production changes:** Never apply live Supabase migrations, activate production crons, modify production secrets, or deploy to Vercel without explicit user approval.
- **Prefer staging first:** Verify SQL migrations and integration flows in local testing and a separate staging Supabase environment before applying to production.

### Entry Prerequisites (Before Phase 1 Execution Starts)
Code-only frontend Phase 1 tasks (`P1-01`, `P1-03` code fixes, `P1-04`, `P1-07` code fixes, `P1-09`, `P1-10`, plus UI-only parts of `P1-02` and `P1-08`) **may start on a feature branch without applying live migrations**.

However, **all database-dependent testing, cron activation (`P1-11`), new SQL migrations (`P1-05`), and real Supabase verification (`P1-12` Gate 12D) remain strictly blocked until these Phase 0 exit gates are explicitly approved and configured**:

1. **Owner Approval & Migration of Target/Staging Supabase Project (`lcqlvichipozynepubnn`):** Explicit approval and execution of the 4 baseline migrations followed immediately by `supabase/migrations/20261202171500_phase0_security_hardening.sql`.
2. **Runtime Secrets Configuration:** Set `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `EXPIRE_HOOK_SECRET`, and optional `UPLOAD_TICKET_SECRET` on the staging/hosting runtime (never in `VITE_*` variables or `.env` commits).
3. **Linux Production Build Gate:** Verify `npm run build` (`vite build`) succeeds on Linux CI / Vercel (blocked locally on Android `/storage/emulated/0` due to Rolldown native `.node` dynamic loader restrictions).
4. **Live Phase 0 Backend Verification:** Confirm `transfers` bucket (`public = false`, `52,428,800` byte limit), privilege revocations (`PUBLIC`, `anon`, `authenticated`), trigger enforcement, and the 12 core scenarios in `docs/PHASE_0_STAGING_VALIDATION.md` pass on real PostgreSQL 17 / Supabase.

---

## 3. Implementation Milestones & Tasks

### Milestone 1A — Critical Navigation, Routing & Data Integrity UX

#### `P1-01` — Remove Broken `/profile` Navigation Link & Enforce Typed Router Links (`AUD-005`)
- **Priority:** `P0`
- **Current Implementation Status:** Unfixed in codebase. `src/components/Nav.tsx` (lines 88–90) still links `<MenuLink to="/profile">`, which renders the 404 screen because no `/profile` route exists in `src/routeTree.gen.ts` (profile management lives at `/settings`). `MenuLink` (`Nav.tsx:116`) and `ActionCard` (`src/routes/index.tsx:94`) accept `to: string`, hiding invalid route paths from TypeScript.
- **Problem or Requirement:** Signed-in users clicking "Profile" in the account dropdown hit a dead-end 404 page, and untyped string links bypass TanStack Router's static route safety.
- **Proposed Solution:** Remove the `/profile` menu item (or point to `/settings` if a direct label is desired; `/settings` already hosts Profile + Password), and change `MenuLink` (`Nav.tsx`) and `ActionCard` (`index.tsx`) `to` prop types to TanStack Router's `LinkProps["to"]`.
- **Exact Files / Modules Likely Affected:** `src/components/Nav.tsx`, `src/routes/index.tsx`.
- **Dependencies:** None (can be completed without live migrations).
- **Acceptance Criteria:** Account dropdown contains only valid routes; clicking every nav/card link resolves without 404; invalid `to` values fail `tsc --noEmit`.
- **Testing Requirements:** `tsc --noEmit`; automated route-link static test; browser manual click-through on desktop & mobile.
- **Completion Definition:** PR merged with passing TypeScript check and manual desktop/mobile navigation verification.

#### `P1-02` — Add Dashboard Delete Confirmation & Per-Card Mutation Pending States (`AUD-007` UI, `AUD-021`)
- **Priority:** `P1`
- **Current Implementation Status:** Server-side Storage-first deletion (`deleteTransferFn` / `deleteTransferServer`) is implemented in Phase 0, **but** `src/routes/_authenticated/dashboard.tsx` (lines 95–103) still invokes `await deleteTransfer(tr)` on one click with no confirmation dialog (unlike `transfers.tsx:87–88`), and `src/components/TransferCard.tsx` (lines 110–153) + `src/routes/_authenticated/downloads.tsx` (lines 33–53) have no disabled/loading state during in-flight deletes/extensions and call `refetch()` instead of React Query invalidation.
- **Problem or Requirement:** One accidental tap on Dashboard immediately deletes a live transfer; rapid double-clicks can dispatch duplicate network calls; Dashboard & My Transfers caches can fall out of sync.
- **Proposed Solution:** Add a consistent confirmation step before deleting from Dashboard (matching `/transfers` or using a small confirmation modal/state); track in-flight busy state in `TransferCard` and `DownloadsPage` to disable mutation buttons and show loading indicators; replace raw `refetch()` with `queryClient.invalidateQueries({ queryKey: ["my-transfers"] })` / `["my-downloads"]`.
- **Exact Files / Modules Likely Affected:** `src/components/TransferCard.tsx`, `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`, `src/routes/_authenticated/downloads.tsx`.
- **Dependencies:** Depends on Phase 0 `deleteTransferFn` & `extendTransferExpiryFn` on live backend for E2E verification; UI logic can be written without live migrations.
- **Acceptance Criteria:** Deleting from Dashboard prompts for confirmation; double-clicking Delete / Extend / Clear History cannot trigger duplicate concurrent requests; Dashboard stats and Transfers list stay synchronized automatically.
- **Testing Requirements:** `tsc --noEmit`, targeted ESLint, unit/component test verifying disabled state during promise resolution, real Supabase E2E test of delete confirmation + extension cache sync.
- **Completion Definition:** Zero unconfirmed deletes, clean busy states verified in browser, automated checks passing.

#### `P1-03` — Fix `/download` Stale State, Missing-Input Feedback, Legacy PDF `<iframe>` Safety & `ErrorComponent` Link (`AUD-015`, `AUD-032`)
- **Priority:** `P1`
- **Current Implementation Status:** Unfixed in codebase. In `src/routes/download.tsx`:
  - Lines 126–129 (`useEffect(..., [])`) only run on initial mount, leaving a previously inspected transfer visible when navigating via the navbar to bare `/download`.
  - Lines 131–133 silently return when `normalizeTransferCode(raw)` returns empty/unchanged or fails user expectations without setting feedback on invalid format.
  - Lines 312–318 still render an unsandboxed `<iframe src={previewUrl} />` for legacy single-file PDF transfers.
  - `src/routes/__root.tsx` line 66 renders `<a href="/">` (full page reload) inside `ErrorComponent`.
- **Problem or Requirement:** Navigating back to Download shows stale previous results; incomplete codes give zero feedback; legacy PDFs can render active Storage URLs inline inside an unsandboxed frame; error recovery triggers unnecessary hard reloads.
- **Proposed Solution:** React to `initialCode` changes in `download.tsx` (resetting `transfer`, `error`, and `code` when `initialCode` becomes `undefined`); validate submitted format and display a helpful inline message when invalid (`"Enter a 6-character code like HMX-8D4KQ2."`); replace the legacy `<iframe src={previewUrl}>` for PDFs with a safe `"Open PDF in new tab"` (`rel="noopener noreferrer"`) + download button; switch `<a href="/">` in `__root.tsx` `ErrorComponent` to `<Link to="/">`.
- **Exact Files / Modules Likely Affected:** `src/routes/download.tsx`, `src/routes/__root.tsx`.
- **Dependencies:** None for implementation; real Supabase needed to smoke-test legacy PDF preview/download path.
- **Acceptance Criteria:** Clicking `Download` in navbar clears any previous transfer card; invalid submitted strings display validation guidance; no unsandboxed `<iframe src={...}>` renders external Storage URLs; error boundary navigates smoothly.
- **Testing Requirements:** Unit test for code submission feedback rules; browser manual tests across desktop and mobile viewports.
- **Completion Definition:** All 4 defects resolved and verified across desktop/mobile browsers.

#### `P1-04` — Guard `formatBytes` Edge Inputs & Browser `process.env` Access (`AUD-034`, `AUD-026`)
- **Priority:** `P1`
- **Current Implementation Status:** Unfixed in codebase. `src/lib/format.ts` (lines 1–7) computes `Math.floor(Math.log(bytes) / Math.log(1024))` without checking `< 0`, `NaN`, `Infinity`, or `0 < bytes < 1` (producing `"NaN undefined"` or `"0.50 undefined"`). `src/integrations/supabase/client.ts` (lines 34–35) accesses `process.env.SUPABASE_URL` directly without checking `typeof process !== "undefined"`.
- **Problem or Requirement:** Corrupted or sub-byte metrics render broken `"undefined"` strings in UI; strict browser runtimes without a `process` polyfill throw `ReferenceError` if `VITE_*` vars are missing.
- **Proposed Solution:** Guard `!Number.isFinite(bytes) || bytes <= 0` -> `"0 B"` and clamp index `Math.max(0, Math.min(i, sizes.length - 1))` in `formatBytes`; check `typeof process !== "undefined"` before reading `process.env` in `client.ts` (note `client.ts` carries a generated header—keep change minimal or ensure build-time replacement).
- **Exact Files / Modules Likely Affected:** `src/lib/format.ts`, `src/integrations/supabase/client.ts`.
- **Dependencies:** None (can be completed without live migrations).
- **Acceptance Criteria:** `formatBytes` returns valid formatted strings for `0`, `-1`, `0.5`, `NaN`, `Infinity`, and MiB/GiB values; browser initialization never throws `ReferenceError: process is not defined`.
- **Testing Requirements:** Automated unit tests for `formatBytes` edge cases; static & TypeScript checks.
- **Completion Definition:** Unit tests passing cleanly with zero regressions.

---

### Milestone 1B — Authentication & Account Experience Reliability

#### `P1-05` — Add Server-Side `on_auth_user_created` Profile Trigger & Harden `ensureProfile` (`AUD-013`)
- **Priority:** `P1`
- **Current Implementation Status:** Unfixed in codebase. `supabase/migrations/*` contain no trigger on `auth.users` to auto-create rows in `public.profiles`. Client-side `ensureProfile` in `src/hooks/use-auth.tsx` (lines 31–55, 88) executes check-then-insert without `upsert` / conflict handling, swallows errors cleanly only by omitting `.catch()` (line 88), and disables `react-hooks/exhaustive-deps` (line 94).
- **Problem or Requirement:** Concurrent `onAuthStateChange` + `getSession()` calls on signup/sign-in race on `INSERT INTO public.profiles`, hitting primary key `23505` errors, returning `null`, and causing transient profile loss or unhandled promise rejections.
- **Proposed Solution:**
  1. Add a new Phase 1 SQL migration creating `public.handle_new_user()` (`SECURITY DEFINER SET search_path = ''`, owned by the migration role, `REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;`, granted `EXECUTE` strictly to `postgres` / `supabase_auth_admin` or internal trigger role as required) and trigger `AFTER INSERT ON auth.users` inserting into `public.profiles (id, display_name, avatar_url) ON CONFLICT (id) DO NOTHING` with explicit schema qualification (`public.profiles`).
  2. Document explicit rollback/recovery SQL alongside the migration (`DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users; DROP FUNCTION IF EXISTS public.handle_new_user();`) and confirm zero destructive schema changes to `public.profiles` or existing rows.
  3. Update `ensureProfile` in `src/hooks/use-auth.tsx` to use conflict-safe `upsert(..., { onConflict: "id", ignoreDuplicates: true })`, wrap the `useEffect` call in `try/catch` / `.catch()`, and fix hook dependency correctness.
- **Exact Files / Modules Likely Affected:** New SQL migration in `supabase/migrations/`, `src/hooks/use-auth.tsx`.
- **Dependencies:** **Requires explicit approval + Phase 0 migrations applied first; must be validated in staging before any production application** (never applied automatically).
- **Acceptance Criteria:** Migration follows all SQL safety requirements (rollback SQL documented, `SECURITY DEFINER SET search_path = ''`, restricted `EXECUTE`, staging-tested, non-destructive); every newly confirmed or immediately signed-in user gets a `public.profiles` row automatically in Postgres; concurrent `getSession` + `onAuthStateChange` calls never produce `23505` errors or unhandled rejections.
- **Testing Requirements:** Live Supabase test (signup new user -> verify `public.profiles` row created automatically before `/dashboard` loads); unit/ESLint verification on `use-auth.tsx`.
- **Completion Definition:** Migration applied cleanly on staging/target Supabase and signup-to-dashboard flow passes E2E test.

#### `P1-06` — Harden `/reset-password` Recovery Session Verification & Error Handling (`AUD-014`)
- **Priority:** `P1`
- **Current Implementation Status:** Unfixed in codebase. `src/routes/reset-password.tsx` immediately renders the new-password form on mount without verifying whether a valid `PASSWORD_RECOVERY` or authenticated recovery session exists or whether Supabase appended error query/hash parameters (`error`, `error_description`) for expired/invalid reset links.
- **Problem or Requirement:** Recipients clicking expired or reused recovery links fill out the entire form before failing with `"Auth session missing!"`, and navigating directly to `/reset-password` while already signed in allows password modification outside a recovery link flow (Settings already provides password change).
- **Proposed Solution:** Inspect URL search/hash error parameters on mount, subscribe to `onAuthStateChange` for `PASSWORD_RECOVERY` alongside `getSession()`, display a clear loading check followed by an explicit `"Invalid or expired reset link"` state with a link back to `/forgot-password` if recovery verification is absent.
- **Exact Files / Modules Likely Affected:** `src/routes/reset-password.tsx`.
- **Dependencies:** Live Supabase Auth email/recovery redirect URL testing (`Redirect URLs` configured in Supabase Auth settings).
- **Acceptance Criteria:** Invalid/expired reset URLs immediately show an actionable recovery error without submitting a form; valid recovery links establish session and allow password update cleanly.
- **Testing Requirements:** Unit test for URL hash/query error parser; browser manual & real Supabase Auth email reset test.
- **Completion Definition:** End-to-end forgot-password -> recovery link -> password update -> sign-in verified against real Supabase.

#### `P1-07` — Unify Sign-Out, Improve `_authenticated` Offline Resilience & Standardize Profile/Validation Rules (`AUD-022`, `AUD-036`)
- **Priority:** `P2`
- **Current Implementation Status:** Unfixed in codebase:
  - Sign-out logic differs across `Nav.tsx` (`to: "/"`), `settings.tsx` (`to: "/signin"`), and `use-auth.tsx` (doesn't clear `queryClient`).
  - `src/routes/_authenticated/route.tsx` calls `supabase.auth.getUser()` on every route transition with no distinction between transient offline/network error vs missing session.
  - `settings.tsx` (line 40) permits 1-char display names whereas `signup.tsx` (line 42) requires `>= 2` chars, and updating `display_name` in `profiles` doesn't refresh `auth.users` metadata (`full_name`); email regex `/^\S+@\S+\.\S+$/` is duplicated in `signin.tsx`, `signup.tsx`, and `forgot-password.tsx`.
- **Problem or Requirement:** Inconsistent sign-out cache/navigation state, flaky redirects on spotty mobile connections, and mismatched validation messages across account forms.
- **Proposed Solution:** Extract shared `useSignOut` or centralize cache clearing (`queryClient.cancelQueries()` + `queryClient.clear()`) + navigation; improve `_authenticated/route.tsx` session check/error handling; extract tiny shared validation helpers (`validateEmail`, `validateDisplayName` enforcing `>= 2` chars, trimmed `<= 80` chars) and optionally sync `supabase.auth.updateUser({ data: { full_name } })` when updating display name in Settings.
- **Exact Files / Modules Likely Affected:** `src/hooks/use-auth.tsx`, `src/routes/_authenticated/route.tsx`, `src/routes/_authenticated/settings.tsx`, `src/components/Nav.tsx`, `src/routes/signin.tsx`, `src/routes/signup.tsx`, `src/routes/forgot-password.tsx`, new small validator helper or `src/lib/format.ts` / `src/lib/validation.ts`.
- **Dependencies:** None for coding; real Supabase Auth required for full Settings + sign-out verification.
- **Acceptance Criteria:** Signing out from Navbar or Settings performs the identical cleanup & predictable redirect; Settings rejects `< 2` character names cleanly; validation logic is DRY.
- **Testing Requirements:** Unit tests for shared validators; real Supabase manual browser testing for sign-in, Settings update, and sign-out across `/dashboard` & `/settings`.
- **Completion Definition:** Clean TypeScript/ESLint and verified auth transitions on desktop & mobile.

---

### Milestone 1C — Upload Error Recovery, Mobile UI & Accessibility

#### `P1-08` — Improve Upload Error Mapping (`413`/Network), Empty Folder Feedback & Per-File Removal (`AUD-024`)
- **Priority:** `P1`
- **Current Implementation Status:** `src/routes/upload.tsx` packages all picked files/folders into one ZIP `<= 50 MiB` cleanly, **but**:
  - Multi-file/folder selections only offer `"Clear all"` (no way to remove one accidentally included large file so the rest fit under 50 MiB).
  - Dropping an empty folder returns `[]` cleanly, showing a generic `"No files found"` toast or silently doing nothing in some cases.
  - Network/Storage failures (e.g., HTTP `413 Payload Too Large`, `429` rate limit, or timeout) bubble raw SDK strings rather than clear actionable recovery hints without losing the selected file list.
- **Problem or Requirement:** Users building a ZIP just over `50 MiB` must clear everything and re-pick files instead of removing one oversized item; dropped empty folders confuse users; error messages on transient failures don't explain how to retry cleanly.
- **Proposed Solution:** Add a lightweight per-file remove button in the picked list (updating `totalSize` and `FileTree` cleanly); show explicit feedback when an empty directory is dropped; map HTTP `413` / `429` / network timeouts to crisp retryable error messages while keeping selected `items` intact in `"picked"` phase so the user can retry immediately.
- **Exact Files / Modules Likely Affected:** `src/routes/upload.tsx` (and optionally remove-item action in `FileTree.tsx` or a flat picked-file chip list when multi-file).
- **Dependencies:** None for UI logic; real Supabase Storage testing for `413` and retry behavior.
- **Acceptance Criteria:** Individual files can be removed from selection before upload; empty-folder drops show clear feedback; failed upload retains picked files for immediate retry while keeping cancelled/abandoned pending transfers cleaned up via `cancelTransferUploadFn`.
- **Testing Requirements:** Unit tests for deduplication after single-item removal; browser manual drag/drop + large-file rejection testing on desktop and mobile Chrome.
- **Completion Definition:** Verified in desktop & mobile Chrome with zero regression to 1-ZIP / 50 MiB rules.

#### `P1-09` — Fix Mobile "Sign In" Button, Sync `Toaster` Theme & Fix Mobile Background Scroll (`AUD-023`)
- **Priority:** `P2`
- **Current Implementation Status:** Unfixed in codebase:
  - `src/components/Nav.tsx` line 57 uses `className="hidden xs:inline sm:inline"` (`xs` does not exist in Tailwind v4 defaults), hiding `"Sign In"` text on mobile screens `< 640px`.
  - `src/routes/__root.tsx` line 129 hardcodes `<Toaster theme="dark" />`, ignoring `ThemeToggle` light mode.
  - `src/styles.css` line 97 applies `background-attachment: fixed` unconditionally, causing scroll repaint jitter on mobile Chrome/Safari.
- **Problem or Requirement:** Mobile visitors see an unlabeled icon-only sign-in button, light-mode users get dark-themed toasts, and mobile scrolling suffers background jitter.
- **Proposed Solution:** Show `"Sign In"` cleanly on mobile (`<span className="inline">Sign In</span>` or concise responsive padding); read active theme from root/observer so `<Toaster theme={...} />` matches light/dark mode; scope `background-attachment: fixed` to `@media (min-width: 768px)` (or remove on mobile).
- **Exact Files / Modules Likely Affected:** `src/components/Nav.tsx`, `src/routes/__root.tsx`, `src/components/ThemeToggle.tsx`, `src/styles.css`.
- **Dependencies:** None (can be completed without live migrations).
- **Acceptance Criteria:** `"Sign In"` button is clearly readable at `360px` width without navbar wrapping/overflow; toasts adapt to light & dark themes; mobile scrolling has zero background detachment/flicker.
- **Testing Requirements:** Visual/DOM check at `360x800` and `1280x800` viewports; light/dark theme toggle test.
- **Completion Definition:** Verified on real mobile device or mobile Chromium viewport.

#### `P1-10` — Keyboard & Screen-Reader Accessibility Fixes (`AUD-029`)
- **Priority:** `P2`
- **Current Implementation Status:** Unfixed in codebase: `Nav.tsx` account menu button lacks `aria-expanded` / `aria-haspopup` and `Escape` dismissal; auth forms (`signin.tsx`, `signup.tsx`, `forgot-password.tsx`, `reset-password.tsx`) omit `htmlFor`/`id` association on `<label>` elements; `upload.tsx` dropzone relies on a clickable `<div>` without keyboard semantics.
- **Problem or Requirement:** Keyboard-only and screen-reader users cannot identify form input labels reliably or operate/dismiss the account menu or upload trigger via keyboard.
- **Proposed Solution:** Add `useId()`/`htmlFor`+`id` pairs on all auth inputs; add `aria-expanded={open}`, `aria-haspopup="menu"`, and `Escape` keydown listener on the `Nav` account menu; add `role="button"`, `tabIndex={0}`, `aria-label`, and `Enter`/`Space` handling on the empty dropzone container (while keeping nested buttons stopped via `e.stopPropagation()`).
- **Exact Files / Modules Likely Affected:** `src/components/Nav.tsx`, `src/routes/signin.tsx`, `src/routes/signup.tsx`, `src/routes/forgot-password.tsx`, `src/routes/reset-password.tsx`, `src/routes/upload.tsx`.
- **Dependencies:** None (can be completed without live migrations).
- **Acceptance Criteria:** Tab navigation reaches every interactive control cleanly; screen readers announce input labels and menu expanded state; `Escape` closes the account dropdown.
- **Testing Requirements:** Manual keyboard-only walkthrough + ESLint/TypeScript pass.
- **Completion Definition:** Complete keyboard navigation verified across public & authenticated routes.

---

### Milestone 1D — Live Cleanup Automation & CI Verification Gate

#### `P1-11` — Configure Automated Expiration Cleanup Schedule & Verify Retention Copy (`AUD-016`)
- **Priority:** `P0`
- **Current Implementation Status:** `POST /api/public/hooks/expire-transfers` is secured and implemented (`expireTransfersCleanupServer()`), **but** no automated scheduler (`pg_cron`, Vercel Cron, or GitHub Actions cron) exists in the repo or connected Supabase project yet, while `src/routes/index.tsx:80` claims `"No files stored beyond expiry"`.
- **Problem or Requirement:** Without a scheduled trigger calling `/api/public/hooks/expire-transfers` with `Authorization: Bearer <EXPIRE_HOOK_SECRET>`, expired ZIP objects stay in Storage indefinitely (eventually exhausting the 1 GB Free-plan quota) despite logical expiry blocking downloads.
- **Proposed Solution:** Only after **explicit owner approval**, provision an automated cron caller (e.g., Supabase `pg_cron` + `pg_net` calling the deployed hook, Vercel Cron configuration in `vercel.json`, or GitHub Actions schedule hitting `POST https://<domain>/api/public/hooks/expire-transfers` every 10–15 minutes — tested in staging first) and confirm log output shows `deletedTransfers` and `ok: true`. Keep `index.tsx` footer copy accurate until cron is active.
- **Exact Files / Modules Likely Affected:** Deployment/cron configuration (`vercel.json` / `.github/workflows/` / optional `pg_cron` setup SQL doc), `src/routes/index.tsx` (verify accuracy).
- **Dependencies:** **Strict blocker — requires explicit owner approval, Phase 0 deployment, & `EXPIRE_HOOK_SECRET` environment configuration** (never activated automatically).
- **Acceptance Criteria:** Expired test transfers created in staging are logically blocked immediately at `expires_at` and physically removed from Storage + marked `status = 'deleted'` within the cron cadence without manual intervention.
- **Testing Requirements:** Live integration observation of cron execution + Supabase Storage object absence check (`404`/empty after sweep).
- **Completion Definition:** Verified scheduled run cleaning real expired test transfers on live staging/production URL.

#### `P1-12` — Separate Linux CI Pipeline Gates & Real Supabase Backend Integration Tests
- **Priority:** `P1`
- **Current Implementation Status:** No `.github/workflows/` exists; `vite build` has not yet run on Linux CI because native `@rolldown/binding-android-arm64` cannot `dlopen` from Android shared storage (`/storage/emulated/0`). Live Supabase staging integration tests have not yet executed.
- **Problem or Requirement:** Local Android verification cannot verify Vite/Nitro production bundling or live Postgres 17 / Storage / GoTrue behavior, and CI build success must never be conflated with live backend correctness.
- **Proposed Solution:** Establish `.github/workflows/ci.yml` on Ubuntu Linux plus a dedicated staging verification run with **four strictly independent pass/fail gates**:
  1. **Gate 12A — Linux TypeScript & ESLint:** `tsc --noEmit` and Phase-scoped/project ESLint pass cleanly with exit `0`.
  2. **Gate 12B — Automated Unit & Harness Tests:** `node --import ./tests/test-harness.mjs --test ...` passes using in-memory mocked Supabase DB/Storage harnesses (explicitly reported as simulated/unit-level only).
  3. **Gate 12C — Linux Production Build:** `npm run build` (`vite build` + Nitro bundle) compiles cleanly outside Android storage. **Explicit rule:** *Passing Gate 12C verifies static compilation and bundling only — it must NEVER be reported as proof of live Postgres, RLS, Auth, cron, or Storage behavior.*
  4. **Gate 12D — Real Supabase Integration Tests:** Executed against a **separate staging Supabase project** (when available) or user-approved target environment after Phase 0 & `P1-05` migrations are applied — verifying anonymous + authenticated uploads, multiple downloads, expiry blocking, server-side deletion, cross-user denial, `on_auth_user_created` profile creation, password recovery, and scheduled cron cleanup (`P1-11`).
- **Exact Files / Modules Likely Affected:** `.github/workflows/ci.yml`, `package.json` (`test` script pointing cleanly to Node test runner), `tests/`.
- **Dependencies:** Gates `12A`–`12C` require Linux CI only (no live DB migrations needed); Gate `12D` **remains blocked until explicit owner approval to apply Phase 0 migrations & secrets in staging/target Supabase**.
- **Acceptance Criteria:** Each of Gates `12A`, `12B`, `12C`, and `12D` passes independently and is reported distinctly without extrapolating CI build success to live backend claims.
- **Testing Requirements:** All 7 testing layers defined in Section 5 mapped cleanly across Gates `12A`–`12D`.
- **Completion Definition:** All four gates (`12A`–`12D`) verified green independently.

---

## 4. Phase 1 Task Matrix & Staging Dependency Summary

| Task ID | Priority | Short Title | Requires Live Supabase Staging / Migration? |
| --- | --- | --- | --- |
| `P1-01` | `P0` | Fix `/profile` broken link & typed routes (`AUD-005`) | No (code/TS/manual browser only) |
| `P1-02` | `P1` | Dashboard delete confirm, busy states & cache invalidation (`AUD-007` UI, `AUD-021`) | Partial (UI code local; E2E mutation test needs live DB) |
| `P1-03` | `P1` | Fix `/download` stale state, invalid feedback, legacy PDF safety & Error link (`AUD-015`, `AUD-032`) | Partial (code local; legacy PDF test needs live Storage) |
| `P1-04` | `P1` | Fix `formatBytes` edge cases & browser `process.env` guard (`AUD-034`, `AUD-026`) | No |
| `P1-05` | `P1` | `on_auth_user_created` profile DB trigger + conflict-safe `ensureProfile` (`AUD-013`) | **Yes (SQL migration + Supabase Auth signup)** |
| `P1-06` | `P1` | `/reset-password` recovery session verification (`AUD-014`) | **Yes (live Supabase recovery email link)** |
| `P1-07` | `P2` | Unified sign-out, `_authenticated` guard resilience & Settings validation (`AUD-022`, `AUD-036`) | Partial (code local; live Auth flows need Supabase) |
| `P1-08` | `P1` | Upload `413`/retry error UX, empty folder warning & single-file remove (`AUD-024`) | Partial (UI local; `413` test needs live Storage) |
| `P1-09` | `P2` | Mobile `"Sign In"` visibility, light/dark `Toaster`, mobile scroll fix (`AUD-023`) | No |
| `P1-10` | `P2` | Form `htmlFor`/`id`, dropdown ARIA/Escape & dropzone keyboard a11y (`AUD-029`) | No |
| `P1-11` | `P0` | Scheduled cleanup cron setup & footer accuracy verification (`AUD-016`) | **Yes (blocked until Phase 0 approval, secrets & staging/target deploy)** |
| `P1-12` | `P1` | Separate Linux CI gates (`12A`–`12C`) & real Supabase tests (`12D`) | **Partial** (`12A`–`12C` Linux CI only; **`12D` blocked until live migrations & secrets**) |

---

## 5. Phase 1 Multi-Layer Testing Strategy

| Testing Layer | What Is Verified in Phase 1 | Distinction / Truthfulness Rule |
| --- | --- | --- |
| **1. Static & Source Checks (`Gate 12A`)** | `tsc --noEmit` (typed routes, React props), ESLint on all Phase 0/1 files, zero client imports of `*.server.ts` or `SUPABASE_SERVICE_ROLE_KEY`. | Verifies syntax/types only; does not prove runtime Supabase RLS or Storage behavior. |
| **2. Automated Unit Tests (`Gate 12B`)** | `node --import ./tests/test-harness.mjs --test ...`: `formatBytes`, shared auth validators, deduplication after single-item removal, error mapping, plus existing `15` Phase 0 tests (`JSZip`, HMAC tickets, server functions). | Uses **in-memory mocked Supabase DB/Storage**; never cite mocked unit tests as proof of real Postgres RLS or network Storage behavior. |
| **3. Server Integration Tests (`Gate 12B`)** | TanStack Start `createServerFn` + `requireSupabaseAuth` + `/api/public/hooks/expire-transfers` HTTP route testing against test environment config. | Verifies server route serialization and middleware chain locally without proving live Postgres execution. |
| **4. Real Supabase Staging Tests (`Gate 12D`)** | Executed against a **separate staging Supabase project** or approved migrated target: signup `profiles` trigger (`P1-05`), recovery link reset (`P1-06`), column-level `SELECT`, anonymous `storage.objects` denial, anonymous & signed-in 1-ZIP upload/download/delete, pending/active delete + retry, multi-download count increment, and cron cleanup sweep (`P1-11`). | **Strictly blocked on Phase 0 migration approval & secrets.** Multi-recipient concurrent downloads must be tested against real Supabase rather than extrapolated from local mocks. |
| **5. Browser-Based Manual Tests** | Desktop Chrome/Firefox walkthrough: anonymous & signed-in upload, folder drop + empty-folder warning + single-file removal, copy/QR share, `/download` navigation reset, light/dark `Toaster`, confirmation dialog on Dashboard delete, keyboard-only navigation & Escape dismissal. | Verifies DOM interactions, Clipboard API, real drag/drop DataTransfer, and file-save behavior. |
| **6. Linux Production Build (`Gate 12C`)** | Full `vite build` (Nitro + Vite 8 + Rolldown) in GitHub Actions Ubuntu runner or Vercel build environment. | Required because Android shared storage blocks native `.node` loading. **Never report build success as proof of live backend correctness.** |
| **7. Mobile Device Testing** | Real Android Chrome (and/or iOS Safari) verification: `360px` header `"Sign In"` button visibility, mobile folder/multi-file picker (`folderSupported` fallback), `10–45 MB` ZIP creation stability, scroll smoothness without fixed-background jank, and native download manager handoff. | Catches mobile WebView/browser memory and viewport issues missed on desktop. |

---

## 6. Phase 1 Completion Criteria

Phase 1 is **COMPLETE** only when **all** of the following hold:
1. User explicitly approves and applies Phase 0 migrations (`lcqlvichipozynepubnn` / staging) and Phase 1's `P1-05` `on_auth_user_created` migration (validated on staging first with rollback SQL verified).
2. All `P0`, `P1`, and `P2` Phase 1 tasks (`P1-01` through `P1-12`) are completed and pass code review.
3. Linux CI Gates `12A` (`tsc` & ESLint), `12B` (automated unit tests), and `12C` (Linux `vite build`) pass independently.
4. Automated scheduled expiration cleanup (`P1-11`) is active (following explicit approval) and observed deleting expired real Storage objects.
5. Real Supabase integration Gate `12D` and desktop/mobile browser verification pass against live staging/approved backend, confirming anonymous + authenticated workflows, multi-recipient downloads without download limits, server-side deletion safety, and zero 404/auth regressions.
