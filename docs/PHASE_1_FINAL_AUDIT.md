# HMX Share — Phase 1 Final Verification & CI Readiness Audit

**Audit Date:** 2026-12-03  
**Verification Session Host:** `Linux ... aarch64`, Node `v22.23.5`, npm `10.9.9`; Bun unavailable locally (CI uses `oven-sh/setup-bun@v2`).  
**Supabase:** existing connected project `lcqlvichipozynepubnn` (`ap-northeast-2`, `ACTIVE_HEALTHY`, Postgres 17.12). No new project created.  
**Audit Verdict:** **CONDITIONAL — NO-GO FOR FULL PHASE 1 SIGN-OFF.** Code, CI gates and database migrations are verified; several live end-to-end gates remain BLOCKED (service-role secret unavailable to this session, no public deployment, Supabase email rate limit, no browser/device runner). PR #1 must NOT be merged until those are satisfied.

---

## 1. Verification commands & exact results

| Check | Command / method | Exit / status | Exact result |
|---|---|---|---|
| Full automated suite | `npm test` | `0` | `36` passed, `0` failed, `0` skipped, `11` suites (after coalesce fix) |
| HMAC ticket repetition | isolated `--test-name-pattern='validates HMAC upload tickets'` × `100` | `0` × `100` | `100/100` passed; tamper flips decoded byte `0`, not a base64url padding bit |
| TypeScript | `node ./node_modules/typescript/bin/tsc --noEmit` | `0` | Zero errors |
| Gate 12A ESLint (scoped) | `node ./node_modules/eslint/bin/eslint.js … tests` | `0` | `0` errors, `1` warning (`use-auth.tsx:130:17`) |
| Repo-wide ESLint | `node ./node_modules/eslint/bin/eslint.js --format json .` | `1` | `230` errors / `7` warnings across `12` files (pre-existing Lovable scaffold only) |
| GitHub Actions | PR #1 run `47060219790` (latest) | **success** | Gate 12A PASS (tsc + ESLint), Gate 12B PASS (`36/36`), Gate 12C PASS (`bun run build` on `ubuntu-latest`) |
| Local production build | `npm run build` | **BLOCKED** | Android/aarch64 `@rolldown/binding-android-arm64` fails with `ERR_DLOPEN_FAILED`; Linux CI build passed instead |

All three GitHub gates are green and no test was weakened or suppressed. `bun install --frozen-lockfile` runs in CI; Bun is not installed on this Android host, so local frozen install was not executed.

---

## 2. Supabase inspection & migrations applied

Initial inspection (read-only): `bun.lock`, `bunfig.toml`, 108 tracked files; project `lcqlvichipozynepubnn` was `ACTIVE_HEALTHY` with **zero public application tables, zero buckets, zero policies, zero users and zero Storage objects**. `pgcrypto` was already installed in the `extensions` schema; `extensions.gen_random_bytes(integer)` resolved. `rls_auto_enable()` was the only pre-existing public function (an event-trigger helper — the lint warnings for it are false positives).

Applied in order via Supabase MCP `apply_migration`; all recorded:

| Order | Migration | Recorded version | Result |
|---|---|---|---|
| 1 | `20260722160124_e77057e2-…` (transfers) | `20261203073636` | PASS |
| 2 | `20260722160158_af3d6411-…` (storage insert policy) | `20261203073638` | PASS |
| 3 | `20260723032946_028de627-…` (storage read policy) | `20261203073639` | PASS |
| 4 | `20260812155458_1c9af517-…` (profiles, downloads, owner policies) | `20261203073641` | PASS |
| 5 | `20261202171500_phase0_security_hardening.sql` | `20261203073643` | PASS |
| 6 | `20261203011500_phase1_auth_profile_trigger.sql` | `20261203074310` | PASS after fixing `pg_catalog.coalesce` → `COALESCE` |
| 7 | `20261203080000_phase0_coalesce_fix.sql` (idempotent replay of corrected Phase 0) | `20261203074312` | PASS |

The first Phase 1 attempt failed cleanly with `42883: function pg_catalog.coalesce(...) does not exist`; it was fully rolled back and was not recorded. The invalid pattern also existed in Phase 0's plpgsql bodies; both migrations were corrected, static tests strengthened, and the corrected SQL committed to the PR branch before re-application. No existing table, user, object or unrelated database object was dropped or reset.

**Post-apply verification (SQL, read-only):** `public.transfers`, `public.profiles`, `public.download_history` exist with RLS enabled; all five Phase 0 CHECK constraints, unique code, FKs and cleanup/dashboard indexes present; storage bucket `transfers` is `public=false`, `file_size_limit=52428800`; only the intended seven RLS policies remain; four `SECURITY DEFINER` RPCs and `handle_new_user()` have `search_path=""` and service-role-only EXECUTE; triggers `enforce_transfer_update_rules_trigger` and `on_auth_user_created` exist; no function body contains `pg_catalog.coalesce`; column-level `SELECT` grant on 11 safe `transfers` columns for `authenticated`. Function smoke: `generate_transfer_code()` returned a valid `HMX-XXXXXX` code, `get_transfer_by_code()` returned 0 rows for an unused code, `increment_download_count('bad')` returned `NULL`.

---

## 3. Configuration / secrets

- Public URL and publishable key were read from the existing project via Supabase MCP; `.env.local` (gitignored, mode restricted as far as the Android FUSE permits) was created with public config plus newly generated random `UPLOAD_TICKET_SECRET` and `EXPIRE_HOOK_SECRET`. No value is printed in this document or committed to Git.
- **BLOCKED:** `SUPABASE_SERVICE_ROLE_KEY` cannot be retrieved with the available tools and is not present in any local file. It must be supplied by the owner from the Supabase dashboard into the server-side environment. Without it, live server-side upload/download and signed-URL minting cannot run.
- No Vercel, hosting, cron or production secret was modified by this session.

---

## 4. Auth verification (live existing project)

| Item | Status | Evidence |
|---|---|---|
| Signup | **PASS (one successful attempt)** | Supabase Auth `/signup` returned 200 and created an `auth.users` row. |
| Profile trigger | **PASS** | `handle_new_user()` created exactly one `public.profiles` row with `full_name` → `display_name`; `ON CONFLICT (id) DO NOTHING` and client `ensureProfileConflictSafe()` unchanged. |
| Password recovery endpoint | **PASS (HTTP 200)** | `/auth/v1/recover` accepted the request. Delivery of the actual email was not verifiable here. |
| Invalid credentials | **PASS** | `/auth/v1/token?grant_type=password` with a wrong password returned `400 invalid_credentials`. |
| Login / session restore / logout | **BLOCKED** | Further signup/login attempts returned `429 over_email_send_rate_limit`; no session token was available to exercise `/user` or `/logout`. This is an external rate limit, not a code defect. |
| Network failure handling | **PASS (code/unit)** | `isNetworkAuthError()` and Phase 1 unit tests cover transient errors. |

All test users and test transfer rows created during verification were deleted; final counts were `users=0`, `profiles=0`, `transfers=0`, `storage objects=0`.

---

## 5. Transfer, expiry and security checks

- **PASS (DB/RPC):** one test transfer was inserted anonymously; `get_transfer_by_code()` returned it; 40 consecutive `increment_download_count()` calls produced `download_count = 40` with no cutoff; immutability update of `transfer_code` was rejected and the code remained unchanged; an already-expired active row was moved to `expired` by `expire_transfers()` (1 row).
- **PASS (RLS):** `anon` cannot use schema `public`; `authenticated` sees 0 anonymous-owned rows (owner policy). Terminal `deleted` state and Storage-first deletion logic remain enforced by the trigger and `expireTransfersCleanupServer()` (unit tests).
- **PASS (unit):** HMAC tamper/expiry, 50 MiB boundary, ZIP packaging, rate limiter, cleanup authorization, Storage-failure retry and idempotency tests all pass.
- **BLOCKED (live E2E):** actual browser uploads/downloads, signed URLs, HTTP 413/429 from Storage, multi-recipient downloads, and the authorized cleanup HTTP endpoint require a running server with `SUPABASE_SERVICE_ROLE_KEY` and a deployment; neither is available here. Unit-level equivalents pass.

---

## 6. Anonymous-first verification (latest pass)

- **Homepage / navigation:** PASS — `/` has no auth guard or login redirect and links prominently to `/upload`; Nav now offers optional **Sign In** and **Sign Up** links and logout returns to `/` instead of `/signin`, so public download links stay reachable after sign-out.
- **Upload:** PASS (code/unit) — `/upload` and `initTransferUploadFn` / `completeTransferUploadFn` / `cancelTransferUploadFn` have no `requireSupabaseAuth` middleware; anonymous pending → active lifecycle, ZIP packaging and 50 MiB checks pass in tests.
- **Download:** PASS (code/DB) — `/download` and `lookupTransferByCodeFn` / `prepareTransferDownloadFn` / `getTransferPreviewUrlFn` are public; DB/RPC verification showed `get_transfer_by_code()` works for an anonymous code and 40 repeated `increment_download_count()` calls reached 40 with no cutoff. `user` is used only to optionally record download history.
- **Optional account features:** PASS — only `/_authenticated/*` routes use the redirect guard; Dashboard, My Transfers, Downloads and Settings remain available to signed-in users.
- **Regression tests:** PASS — added `tests/anonymous-first.test.ts` (7 assertions covering the rules above) and wired it into `npm test`: **43 passed / 12 suites / 0 failed**. TypeScript `0`; scoped ESLint `0` errors / 1 pre-existing warning.
- **Public key alias:** PASS — browser and server clients now accept `VITE_SUPABASE_PUBLISHABLE_KEY` / `SUPABASE_PUBLISHABLE_KEY` and the legacy `VITE_SUPABASE_ANON_KEY` / `SUPABASE_ANON_KEY` aliases; `.env.example` documents both. Service-role key is never referenced in browser code.

**Exact live blocker still open:** anonymous-first *live* upload/download cannot run because `SUPABASE_SERVICE_ROLE_KEY` is not present in the runtime. It must be set as a **server-only** environment variable (Vercel project environment variables for the deployed runtime, and `.env.local` for local runs) using the existing project's `service_role` secret key from Supabase Dashboard → Project Settings → API. It must never be prefixed with `VITE_` or committed. After it is set, restart the app and rerun the live upload/download matrix; no value was printed or written to Git here.

## 7. Exact status matrix (PASS / BLOCKED / NOT TESTED)

Detailed procedure and configuration steps: `docs/PHASE_1_LIVE_TEST_PROCEDURE.md`.

| Item | Status | Exact basis |
|---|---|---|
| Existing Supabase integration (schema, bucket, policies, functions) | **PASS** | MCP inspection + post-migration SQL verification on `lcqlvichipozynepubnn` |
| Migrations applied and recorded | **PASS** | 8 migrations including `20261203120000_allow_user_cascade_detach` |
| Server secrets in Vercel Preview | **PASS** | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_ANON_KEY`, plus Secret `SUPABASE_SERVICE_ROLE_KEY`, `UPLOAD_TICKET_SECRET`, `EXPIRE_HOOK_SECRET` — Preview only |
| Local private `.env.local` usable without committing secrets | **PASS** | Gitignored; never committed or printed |
| Anonymous upload (live) | **PASS** | Playwright on Preview: single file → `HMX-F4DNZ8`, multiple files → `HMX-JAPWUT`, nested folder tree → `HMX-GWW564`; one ZIP each |
| Anonymous download (live) | **PASS** | ZIP downloaded from `/download?code=…` by anonymous and separate recipient contexts |
| Repeated downloads (live) | **PASS** | Same ZIP downloaded 3× with identical 136-byte PK archive; no cutoff |
| 50 MiB limit + 413 | **PASS (unit/DB)** | Exact CHECK constraint + unit classification; live 413 **NOT TESTED** |
| Auth signup + profile trigger | **PASS** | Live signup created one profile; temporary users cleaned up |
| Auth login / session / logout (live) | **PASS** | Confirmed test user signed in, saw dashboard, uploaded, signed out, public download still worked |
| Password recovery HTTP endpoint | **PASS (HTTP 200)** | Email delivery **NOT TESTED**; built-in SMTP hourly limit identified as 429 cause |
| Expiry cleanup auth logic | **PASS (unit)** | 401/405/500/200 paths covered; live endpoint **NOT TESTED** |
| Expiry cron scheduling | **BLOCKED** | `pg_cron` available but not installed; no production cron activated |
| UI / 360px / keyboard / drag-and-drop | **PASS (partial live)** | Playwright at 390px: nav, upload, download, dashboard worked; full keyboard audit not automated |
| Automated tests | **PASS** | 43/43, 12 suites |
| TypeScript / scoped ESLint | **PASS** | 0 errors / 1 pre-existing warning |
| Linux Vite production build | **PASS (CI)** | Gate 12C on `ubuntu-latest` |
| GitHub Gates 12A / 12B / 12C + Vercel Preview | **PASS** | Run `47094679287` |
| PR merge / production deployment | **PENDING** | Awaiting merge after this review |

## 8. Vercel Preview configuration correction (latest)

**RESOLVED and retested.** Live Preview testing exposed two configuration defects: (1) missing server-side `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` required by `client.server.ts`, `auth-middleware.ts` and `transfers.server.ts`; (2) the tracked `.env` contains a stale public publishable key from another project ref, and the browser client prefers `VITE_SUPABASE_PUBLISHABLE_KEY` over `VITE_SUPABASE_ANON_KEY`, so the preview bundle baked the wrong key and sign-in returned `Invalid API key`. All missing/incorrect Preview variables were added from `.env.local` via stdin with values never printed. After a GitHub-triggered rebuild, anonymous upload/download and authenticated sign-in/dashboard/logout were verified live in the Preview. Private credentials remain Preview-only Secrets; no Production environment variable was changed.

## 9. Outstanding blockers

1. Production deployment after merge (automatic through GitHub→Vercel) and live website smoke test.
2. Live expiry cleanup HTTP run and cron scheduling after production deployment; `pg_cron` is available but not installed and no cron was activated.
3. Password-reset email delivery verification after the built-in SMTP hourly limit resets.
4. Full keyboard/screen-reader accessibility audit; 390px mobile UI was exercised live via Playwright.
5. PR #1 remains open and unmerged pending owner review; do not start Phase 2.

**Bottom line:** migrations applied and verified, CI fully green, core DB/security/unit checks pass; full Phase 1 sign-off remains withheld until the live E2E blockers above are cleared.
