# HMX Share — Phase 1 Final Verification & CI Readiness Audit

**Audit Date:** 2026-12-03  
**Mode:** Verification-Only Pass (No source edits, no new features, no Phase 2 work, no live deployments/migrations/secrets/cron modifications)  
**Verification Session Host:** `Linux localhost 6.17.0-PRoot-Distro #1 SMP PREEMPT_DYNAMIC ... aarch64 GNU/Linux`, Node `v22.23.5`, npm `10.9.9`  
**Audit Verdict:** **NO-GO FOR PHASE 1 SIGN-OFF / CONDITIONAL READINESS — CODE READY; BUN-BASED CI NOT YET RUN; GATE 12C, GATE 12D, LIVE MIGRATIONS AND CRON/SECRETS STILL PENDING**

---

## 1. Exact Verification Commands & Observed Exit Codes

| Check | Exact Command Run | Exit Code | Exact Result |
| --- | --- | --- | --- |
| **TypeScript Check** | `node ./node_modules/typescript/bin/tsc --noEmit` | `0` | Zero errors |
| **Gate 12A ESLint (Phase 0/1 Scoped)** | `node ./node_modules/eslint/bin/eslint.js src/lib src/routes src/hooks src/integrations/supabase/client.ts src/components/AppShell.tsx src/components/AuthShell.tsx src/components/FileTree.tsx src/components/Nav.tsx src/components/ThemeToggle.tsx src/components/TransferCard.tsx tests` | `0` | `0` errors, `1` warning (`src/hooks/use-auth.tsx:130:17` `react-refresh/only-export-components`) |
| **Repo-Wide ESLint Audit** | `node ./node_modules/eslint/bin/eslint.js --format json .` | `1` | `230` errors, `7` warnings across `12` files (see Section 3 breakdown) |
| **HMAC Ticket Test (100 iterations)** | `node --import ./tests/test-harness.mjs --test --test-name-pattern='validates HMAC upload tickets' tests/phase0.test.ts` × `100` | `0` (all `100`) | **`100/100` iterations passed** (`1` pass / `0` fail per iteration); tampering now flips an actual decoded signature byte (`tamperedBytes[0] ^= 0xff`), not an unused base64url trailing bit (see Section 4) |
| **Gate 12B Automated Suite** | `npm test` (`node --import ./tests/test-harness.mjs --test tests/phase0.test.ts tests/milestone1a.test.ts tests/milestone1bc.test.ts`) | **`0`** | **`36` passed, `0` failed (`0` skipped) across `11` suites** — former HMAC flake resolved (see Section 4) |
| **Bun Frozen Install (local)** | `bun install --frozen-lockfile` | **NOT RUN** | Bun binary unavailable on this `aarch64` Android host (`bun: command not found`). `bun.lock` v1 text format parsed and validated statically: `73/73` declared dependencies match exactly, `612` locked package entries; **no `package-lock.json` was created** |
| **Gate 12C Production Build (`bun run build`)** | Not runnable on this host (`aarch64` PRoot/Android FUSE) | **PENDING** | No genuine Linux `ubuntu-latest` runner available locally; native `@rolldown/binding-android-arm64` `.node` load fails with `ERR_DLOPEN_FAILED: failed to map segment from shared object` |
| **GitHub Actions Execution** | `.github/workflows/ci.yml` on `ubuntu-latest` | **NOT RUN** | Bun-based workflow has been prepared but has not yet executed on GitHub; Gate 12C remains pending until a real Ubuntu workflow succeeds |
| **Live Supabase Migration Check** | MCP `list_migrations` (`project_id: "lcqlvichipozynepubnn"`) | `0` | `{"migrations":[]}` — confirms zero migrations applied live |

---

## 2. CI Workflow Inspection (`.github/workflows/ci.yml`)

Inspected [.github/workflows/ci.yml](file:///storage/emulated/0/AIProjects/hmx-share-main/.github/workflows/ci.yml) (`68` lines):
- **Error Suppression Check:** Zero occurrences of `continue-on-error`, `|| true`, `set +e`, or suppressed failures across all jobs.
- **Gate `12A` (`typecheck-and-lint` on `ubuntu-latest`):** Executes `node ./node_modules/typescript/bin/tsc --noEmit` followed by `node ./node_modules/eslint/bin/eslint.js` on Phase 0/1 code and tests (`src/lib`, `src/routes`, `src/hooks`, `src/integrations/supabase/client.ts`, `src/components/{AppShell,AuthShell,FileTree,Nav,ThemeToggle,TransferCard}.tsx`, `tests`). Both steps fail CI on any non-zero exit code. *(Note: untouched Lovable scaffold files under `src/integrations/supabase/` and `src/components/ui/` are intentionally excluded until Phase 2 scaffold cleanup `P2-04`, preventing false-fail noise without hiding Phase 0/1 errors.)*
- **Gate `12B` (`automated-tests` on `ubuntu-latest`):** Executes the existing `test` script via `bun run test` and fails CI whenever any test fails. The suite now exits `0` with `36/36` passing, and the HMAC ticket test was separately confirmed `100/100` across repeated iterations.
- **Gate `12C` (`production-build` on `ubuntu-latest`, `needs: [typecheck-and-lint, automated-tests]`):** Executes the existing `build` script via `bun run build` with CI placeholder `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`, failing cleanly on bundler errors while remaining strictly independent of live Supabase.
- **CI Pre-Flight Finding — RESOLVED:** The former missing-`package-lock.json` blocker is fixed by using Bun consistently: all three jobs now install Bun with `oven-sh/setup-bun@v2` and run `bun install --frozen-lockfile` against the existing `bun.lock` (v1 text format, `saveTextLockfile = true`). Node `22` is still installed for the `node --test` harness; the obsolete `cache: npm` setting was removed. Checks use local package binaries (`node ./node_modules/typescript/bin/tsc`, `node ./node_modules/eslint/bin/eslint.js`) and existing scripts (`bun run test`, `bun run build`). No `package-lock.json` was generated. **GitHub Actions has not yet been run** with this workflow.
- **Gate Invariant Test Update:** `tests/milestone1bc.test.ts:235` was updated to assert the Bun-based commands (`bun install --frozen-lockfile`, `bun run test`, `bun run build`, local ESLint entry point) and to reject `npm ci`; all other assertions (Gate `12A`/`12B`/`12C` presence, `tsc --noEmit`, no live DB changes) remain unchanged.

---

## 3. Repo-Wide ESLint Findings Breakdown (`230` Errors, `7` Warnings)

Verified via ESLint JSON output that **zero** errors were introduced by Phase 1 changes (`1` pre-existing warning remains in [use-auth.tsx](file:///storage/emulated/0/AIProjects/hmx-share-main/src/hooks/use-auth.tsx#L130)):

| File | Errors | Warnings | Rule Breakdown | Attribution |
| --- | ---: | ---: | --- | --- |
| `src/integrations/supabase/types.ts` | 148 | 0 | `prettier/prettier`: 148 | Pre-existing untouched Lovable scaffold |
| `src/integrations/supabase/auth-middleware.ts` | 39 | 0 | `prettier/prettier`: 39 | Pre-existing untouched Lovable scaffold |
| `src/integrations/supabase/previewAuthStorage.ts` | 25 | 0 | `prettier/prettier`: 24, `prefer-const`: 1 | Pre-existing untouched Lovable scaffold |
| `src/integrations/supabase/client.server.ts` | 11 | 0 | `prettier/prettier`: 11 | Pre-existing untouched Lovable scaffold |
| `src/integrations/supabase/auth-attacher.ts` | 7 | 0 | `prettier/prettier`: 7 | Pre-existing untouched Lovable scaffold |
| `src/components/ui/{badge,button,form,navigation-menu,sidebar,toggle}.tsx` | 0 | 6 | `react-refresh/only-export-components`: 6 | Pre-existing untouched template UI primitives |
| `src/hooks/use-auth.tsx` | 0 | 1 | `react-refresh/only-export-components`: 1 | Pre-existing `useAuth` hook export in `AuthProvider` file (touched in Phase 1; warning unchanged) |
| **Totals** | **230** | **7** | — | **0 errors caused by Phase 1** |

---

## 4. Resolved: HMAC Test Flake (Historical Root Cause & Fix Status)

- **Status:** **RESOLVED.** The former trailing-`base64url`-bit tamper in `tests/phase0.test.ts` was replaced at lines `474–482`; only the test was corrected, and no production code was changed.
- **Former Failing Test:** `tests/phase0.test.ts:461` (`validates HMAC upload tickets and rejects tampering or expiry`), previously asserting on line `477`:
  `const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;`
- **Historical Root Cause:** An HMAC-SHA256 digest is `32` bytes (`256` bits). In unpadded `base64url` (`43` characters = `258` bits), the 43rd character carries `4` data bits plus `2` trailing unused padding bits (`[0 0]`). Characters `"A"` (`000000`) and `"B"` (`000001`) differ only in bit `0` (an unused padding bit ignored by `Buffer.from(sig, "base64url")`). When timestamp entropy caused a valid digest's `base64url` string to end with `"A"` (~1 in 64 probability), replacing `"A"` with `"B"` yielded the identical `32`-byte decoded buffer.
- **Current Tamper Logic (verified in code):** decode the signature with `Buffer.from(sig, "base64url")`, assert `sigBytes.length === 32`, flip a real decoded byte with `tamperedBytes[0] ^= 0xff`, assert the decoded buffers differ, re-encode, then expect `/signature/i` from `verifyUploadTicket`. Confirmed by demonstration that flipping the trailing character's unused padding bit still decodes identically, while flipping decoded byte `0` does not.
- **Production Impact:** `verifyUploadTicket` in [transfers.server.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/lib/transfers.server.ts#L126-L149) verifies all `32` decoded bytes (`256` bits) using `crypto.timingSafeEqual` and remains cryptographically sound and unchanged.
- **Verification Result:** `npm test` exits `0` (`36/36`), and the isolated HMAC ticket test passed `100/100` repeated iterations with exit code `0` on every iteration.

---

## 5. Task-by-Task Verification (`P1-01` – `P1-12`)

| Task ID | Summary | Verified Status | Evidence & Remaining Prerequisite |
| --- | --- | --- | --- |
| `P1-01` | Remove `/profile` link & enforce typed router links | **PASS** *(code)* | Zero `"/profile"` links in `src/`; `tsc --noEmit` exits `0`; browser click-through pending |
| `P1-02` | Dashboard delete confirmation, busy state & query invalidation | **PASS** *(code/unit)* | `TransferCard.tsx`, `dashboard.tsx`, `transfer-actions.ts` verified; `3/3` Milestone 1A tests pass; live DB E2E blocked on `Gate 12D` |
| `P1-03` | `/download` stale state, invalid feedback, legacy PDF safety & Error `<Link>` | **PASS** *(code/unit)* | `lookupRunIdRef` & `rel="noopener noreferrer"` verified; `4/4` Milestone 1A tests pass; live Storage PDF test blocked on `Gate 12D` |
| `P1-04` | Guard `formatBytes` & browser `process.env` access | **PASS** | `Number.isFinite` & `typeof process !== "undefined"` verified; `2/2` Milestone 1A tests pass |
| `P1-05` | `on_auth_user_created` DB trigger + conflict-safe `ensureProfileConflictSafe` | **BLOCKED** | Migration `20261203011500_phase1_auth_profile_trigger.sql` & client helper pass locally, but live Supabase has `migrations: []` (`lcqlvichipozynepubnn`) |
| `P1-06` | `/reset-password` recovery session & error verification | **BLOCKED** | Callback error & recovery session states verified in code/tests; live recovery link flow requires live Supabase Auth |
| `P1-07` | Unified sign-out, `_authenticated` offline resilience & validators | **PASS** *(code/unit)* | Shared validators and unified `AuthProvider.signOut()` verified; Gate 12A scoped ESLint exits `0` (`0` errors, `1` pre-existing `use-auth.tsx` warning). **Correction to earlier claim:** one `// eslint-disable-next-line react-hooks/exhaustive-deps` does exist at `src/routes/download.tsx:167` (a Phase 1-touched file) for the `[initialCode]`-only effect; it does not mask any Gate 12A error. Live Auth walkthrough pending |
| `P1-08` | Upload `413`/retry UX, empty-folder warning & per-file removal | **PASS** *(code/unit)* | `upload-helpers.ts`, `FileTree.tsx`, `upload.tsx` verified; `3/3` Milestone 1C tests pass; live `413` Storage test pending `Gate 12D` |
| `P1-09` | Mobile `"Sign In"` visibility, `Toaster` theme sync & mobile scroll CSS | **PASS** *(code)* | `Nav.tsx`, `theme.ts`, `__root.tsx`, `styles.css` verified; visual device check at `360px` pending |
| `P1-10` | Auth `htmlFor`/`id`, dropdown ARIA + `Escape` & keyboard dropzone | **PASS** *(code)* | Verified in auth routes, `Nav.tsx`, and `upload.tsx`; manual keyboard/screen-reader walkthrough pending |
| `P1-11` | Automated cleanup schedule & footer copy accuracy | **BLOCKED** | Footer copy in `index.tsx` updated (`"HMX Share · Anonymous ZIP transfers · Expiring codes"`), but **no cron exists** (`No vercel.json`, no cron workflow, no live secrets) |
| `P1-12` | Separated Linux CI (`12A`–`12C`) & Real Supabase Integration (`12D`) | **BLOCKED** | `Gate 12A` passes locally (`0` errors, `1` warning); `Gate 12B` passes `36/36` with the HMAC ticket test repeated `100/100`; Bun-based workflow prepared but **GitHub Actions not yet run**; **`Gate 12C` PENDING** (no Linux `ubuntu-latest` runner locally; native binding load blocked); **`Gate 12D` PENDING** (live DB & secrets) |

---

## 6. SQL Migrations, Phase 0 Guarantees & Boundary Verification

1. **SQL Migrations & Rollback Verification (Without Applying):**
   - [20261202171500_phase0_security_hardening.sql](file:///storage/emulated/0/AIProjects/hmx-share-main/supabase/migrations/20261202171500_phase0_security_hardening.sql) (`375` lines): Provisions private `'transfers'` bucket (`public = false`, `file_size_limit = 52428800`), revokes public/anon privileges, sets column-level `SELECT` on `public.transfers` for `authenticated`, removes direct `storage.objects` client policies, creates `SET search_path = ''` `SECURITY DEFINER` RPCs (`generate_transfer_code`, `expire_transfers`, `get_transfer_by_code`, `increment_download_count`), restricts `EXECUTE` solely to `service_role`, and protects state transitions via `enforce_transfer_update_rules`. **Audit Note:** Inline `-- ROLLBACK` SQL comments are *not* embedded in `20261202171500_phase0_security_hardening.sql` itself (pre-migration backups/snapshot recovery must be used if reverting Phase 0).
   - [20261203011500_phase1_auth_profile_trigger.sql](file:///storage/emulated/0/AIProjects/hmx-share-main/supabase/migrations/20261203011500_phase1_auth_profile_trigger.sql) (`56` lines): Uses `SECURITY DEFINER`, `SET search_path = ''`, schema-qualified `pg_catalog.*`, `REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`, `ON CONFLICT (id) DO NOTHING` on trigger & backfill, and includes explicit inline `-- ROLLBACK / RECOVERY INSTRUCTIONS:` SQL (`DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;` and `DROP FUNCTION IF EXISTS public.handle_new_user();`).
2. **Core Phase 0 Product & Security Guarantees Intact:**
   - **50 MiB ZIP limit:** `MAX_UPLOAD_BYTES = 50 * 1024 * 1024` (`52,428,800` bytes) enforced in [transfer-security.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/lib/transfer-security.ts#L3), checked on init & completion in [transfers.server.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/lib/transfers.server.ts#L258-L376), and mirrored in SQL bucket & table `CHECK` constraints.
   - **Repeatable Unlimited Downloads:** `increment_download_count` tracks statistics only with no download-count cutoff ([transfers.server.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/lib/transfers.server.ts#L543)).
   - **Private Storage & Short-Lived Signed URLs:** Storage bucket set private with zero direct client policies; uploads and downloads use server-minted `createSignedUploadUrl` / `createSignedUrl` (`ttlSeconds` capped to remaining expiry).
   - **Server-Side Expiry Cleanup Auth:** [expire-transfers.ts](file:///storage/emulated/0/AIProjects/hmx-share-main/src/routes/api/public/hooks/expire-transfers.ts#L18-L20) requires `EXPIRE_HOOK_SECRET` Bearer authentication before running cleanup.
3. **Zero Phase 2 Implementation Confirmed:**
   - All `46` untouched UI scaffold files remain in `src/components/ui/`; `public/hmx-logo.png` and `public/favicon.png` remain `748 KB` each (`P2-04` untouched).
   - Zero Phase 2 files exist (`Countdown.tsx`, `zip-worker.ts`, `workers/zip.worker.ts`, `share.ts` all verified absent).
4. **Live Environment & Secrets Untouched:**
   - Supabase `lcqlvichipozynepubnn` has `{"migrations":[]}`; `.env` & `.env.example` untouched; no `.vercel` project link directory; no `vercel.json` or live cron schedule present.

---

## 7. Outstanding Blockers Before Closing Phase 1

**Resolved since the previous audit:** the `tests/phase0.test.ts` HMAC trailing-`base64url`-bit flake (Section 4). `npm test` now exits `0` with `36/36`, and the isolated HMAC ticket test passed `100/100` repeated iterations. No source code was changed for this resolution.

1. **Linux CI Execution (`Gate 12C` — PENDING):** Execute the Bun-based `.github/workflows/ci.yml` on an `ubuntu-latest` Linux runner so `Gate 12A`, `Gate 12B`, and `Gate 12C` (`bun run build`) pass together cleanly. The missing npm lockfile blocker is resolved (Section 2); **GitHub Actions has not yet been run**, so Gate 12C stays pending until a real Ubuntu workflow succeeds.
2. **Owner Approval & Migration Execution (`P1-05` + Phase 0 — PENDING):** Explicitly approve and apply the Phase 0 migrations (adding documented Phase 0 rollback steps if needed) plus `20261203011500_phase1_auth_profile_trigger.sql` on Supabase `lcqlvichipozynepubnn`.
3. **Runtime Secrets & Cron Activation (`P1-11` — PENDING):** Configure `EXPIRE_HOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, and `UPLOAD_TICKET_SECRET`, deploy, and schedule `POST /api/public/hooks/expire-transfers`.
4. **Live Backend & Device Verification (`Gate 12D` — PENDING + Desktop/Mobile QA):** Validate live uploads, reusable downloads, `on_auth_user_created`, `/reset-password` emails, expired-transfer cron deletion, keyboard/Escape accessibility, and `360px` mobile rendering before closing Phase 1 and starting Phase 2.
