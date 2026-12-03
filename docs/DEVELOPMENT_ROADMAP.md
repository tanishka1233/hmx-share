# HMX Share — Development Roadmap Overview

**Document Status:** Official Project Roadmap (Planning Only — Implementation Not Yet Started)  
**Date:** 2026-12-02  
**Project Location:** `/storage/emulated/0/AIProjects/hmx-share-main/`  
**Target Supabase Project:** `HMX SHARE` (`lcqlvichipozynepubnn`, `ap-northeast-2`, Free Plan: `50 MiB` max object, `1 GB` Storage quota)

---

## 1. Project Overview

HMX Share is a simple, maintainable, temporary **single-ZIP file-sharing web application** built with React 19, TanStack Start / Router, React Query, Tailwind CSS v4, JSZip, and Supabase (Auth, PostgreSQL 17, and private Storage). It is built primarily for personal and limited trusted-user sharing, prioritizing straightforward security, data integrity, and mobile/desktop usability without unnecessary enterprise infrastructure or paid services.

Companion Roadmap Documents:
- [PHASE_1_ROADMAP.md](./PHASE_1_ROADMAP.md) — Functional bug fixes, navigation/auth reliability, UI safety, accessibility, CI & live staging cleanup.
- [PHASE_2_ROADMAP.md](./PHASE_2_ROADMAP.md) — Performance optimization, mobile Web Worker ZIP compression, query/asset optimization, distributed rate limiting & operations.

Companion Phase 0 Security & Audit Records:
- [FULL_SOURCE_CODE_AUDIT.md](./FULL_SOURCE_CODE_AUDIT.md) (plus companion `SECURITY_AUDIT.md`, `BUGS_AND_ERRORS.md`, `DATABASE_AND_SUPABASE_AUDIT.md`, `PERFORMANCE_AUDIT.md`, `BUILD_AND_DEPENDENCY_AUDIT.md`)
- [PHASE_0_SECURITY_IMPLEMENTATION_REPORT.md](./PHASE_0_SECURITY_IMPLEMENTATION_REPORT.md)
- [PHASE_0_SQL_REVIEW_FIXES.md](./PHASE_0_SQL_REVIEW_FIXES.md)
- [PHASE_0_STAGING_VALIDATION.md](./PHASE_0_STAGING_VALIDATION.md)

---

## 2. Core Product Requirements (Preserved Across All Phases)

Every roadmap task preserves these non-negotiable product behaviors:
1. **One ZIP archive per transfer:** Single files, multiple files, and nested folders are always packaged into a single deduplicated ZIP archive.
2. **Anonymous & authenticated uploads:** Both guests (`user_id = null`) and signed-in users (`user_id = auth.uid()`) can upload seamlessly.
3. **Reusable multi-recipient downloads:** Any recipient with a valid active `HMX-XXXXXX` code can download the ZIP until expiry.
4. **No download-count limits:** `download_count` is tracked atomically for owner statistics only and never disables or deletes a transfer.
5. **50 MiB (`52,428,800` bytes) max ZIP/object limit:** Enforced consistently in browser, server upload initialization/completion, Postgres `CHECK` constraint, and private Storage bucket config.
6. **Private Storage & short-lived signed URLs:** No anonymous bucket listing or direct `storage.objects` reads/deletes; server RPCs mint bounded upload/download URLs (`<= 180s` download TTL, capped to remaining lifetime).
7. **Server-verified deletion & cleanup:** Deleting a transfer (`pending`, `active`, or `expired`) removes Storage objects first before marking `status = 'deleted'`; deleted transfers cannot be resurrected.
8. **Responsive desktop & mobile UX:** Preserve the existing dark/light glassmorphic aesthetic and intuitive workflow across mobile Chrome and desktop browsers.

---

## 3. Current Phase 0 Status & Unresolved Deployment Blockers

### What Is Completed Locally
- Phase 0 security architecture implemented across `supabase/migrations/20261202171500_phase0_security_hardening.sql`, `src/lib/transfer-security.ts`, `src/lib/transfers.server.ts`, `src/lib/transfers.functions.ts`, `src/lib/transfers.ts`, `src/routes/upload.tsx`, `src/routes/download.tsx`, `src/routes/api/public/hooks/expire-transfers.ts`, `src/components/TransferCard.tsx`, `src/routes/index.tsx`, `src/routes/__root.tsx`, `.gitignore`, `.env`, `.env.example`, and `supabase/config.toml`.
- TypeScript (`tsc --noEmit` exit `0`), targeted Phase 0/test ESLint (`exit 0`), and `15/15` automated Phase 0 tests (`tests/phase0.test.ts` with mocked Supabase DB/Storage + real `JSZip` & ES256 JWKS verification) passing locally.

### Remaining Phase 0 Deployment Blockers (Must Clear Before Phase 1 Completion)
1. **Live Supabase Migrations Not Applied:** `lcqlvichipozynepubnn` still has `0` tables/migrations/buckets/policies pending owner approval to execute the 4 baseline migrations + `20261202171500_phase0_security_hardening.sql`.
2. **Live Postgres 17 / Supabase Runtime Checks Pending:** Attempting to run `postgresql 18.7` (`initdb`) inside the Android sandbox stalled on kernel/IPC restrictions, so live SQL execution, column-level `SELECT`, trigger execution on `profiles`, and real Storage E2E flows remain pending staging/target Supabase access.
3. **Linux Production Build (`vite build`) Unverified:** Blocked on Android `/storage/emulated/0` due to Rolldown native `.node` dynamic linker restrictions; must run on Linux CI / Vercel.
4. **Hosting Secrets & Cron Not Yet Provisioned:** `SUPABASE_SERVICE_ROLE_KEY`, `EXPIRE_HOOK_SECRET`, optional `UPLOAD_TICKET_SECRET`, and a recurring cleanup cron caller have not yet been configured in deployment settings.

---

## 4. Phase Summaries

### Phase 1 — Core Functional Fixes, Auth Reliability & Live Staging Gate (`docs/PHASE_1_ROADMAP.md`)
**12 tasks (`P1-01`–`P1-12`) across 4 milestones (priorities assigned independently from task IDs: `P0` = `P1-01`, `P1-11`; `P1` = `P1-02`, `P1-03`, `P1-04`, `P1-05`, `P1-06`, `P1-08`, `P1-12`; `P2` = `P1-07`, `P1-09`, `P1-10`):**
- **Milestone 1A (Routing & Mutation UX):** Fix broken `/profile` navbar 404 & enforce typed routes (`P1-01`, `P0`); add Dashboard delete confirmation + card busy/disabled states + React Query cache invalidation (`P1-02`, `P1`); fix `/download` stale state on nav, invalid-code feedback, safe legacy PDF link instead of raw `<iframe>`, and `ErrorComponent` `<Link>` (`P1-03`, `P1`); guard `formatBytes` edge inputs & browser `process.env` access (`P1-04`, `P1`).
- **Milestone 1B (Auth & Account Experience):** Add Postgres `AFTER INSERT ON auth.users` profile trigger (`SECURITY DEFINER SET search_path = ''`, restricted `EXECUTE`, rollback SQL documented) + conflict-safe `ensureProfile` (`P1-05`, `P1`); verify recovery sessions/errors in `/reset-password` (`P1-06`, `P1`); centralize sign-out, harden `_authenticated` network handling, and unify Settings validation (`P1-07`, `P2`).
- **Milestone 1C (Upload Recovery, Mobile UI & Accessibility):** Add single-file removal before upload, empty-folder warnings & `413`/retry UX (`P1-08`, `P1`); fix mobile `"Sign In"` label visibility (`xs:inline` bug), light/dark `Toaster` theme sync, and mobile `background-attachment: fixed` scroll jank (`P1-09`, `P2`); add auth `htmlFor`/`id`, menu ARIA/Escape, and dropzone keyboard accessibility (`P1-10`, `P2`).
- **Milestone 1D (Live Cron & Separated CI/Backend Gates):** Only after explicit user approval, configure scheduled cleanup cron (`P1-11`, `P0`), and establish separate pass/fail gates (`P1-12`, `P1`): Gate `12A` (Linux TypeScript & ESLint), Gate `12B` (automated mocked unit tests), Gate `12C` (Linux `vite build` — never proof of live backend correctness), and Gate `12D` (real staging/approved Supabase integration tests).

### Phase 2 — Performance, Scalability, Polish & Operations (`docs/PHASE_2_ROADMAP.md`)
**10 tasks (`P2-01`–`P2-10`) across 3 milestones (`P1` = `P2-01`, `P2-05`, `P2-07`; `P2` = `P2-02`, `P2-03`, `P2-04`, `P2-06`, `P2-08`, `P2-09`; `P3` = `P2-10`):**
- **Milestone 2A (Performance & Assets):** Extract adaptive `<Countdown>` leaf component eliminating 1 Hz page re-renders (`P2-01`, `P1`); paginate `/transfers` while preserving the complete `active`/`expired` history, add owner summary RPC + `.limit(4)` Dashboard query, and run non-destructive index check (`P2-02`, `P2`); switch `buildTree` to `Map` & cap initial `FileTree` DOM nodes (`P2-03`, `P2`); compress duplicate 748 KB PNG logo/favicon assets (`< 50 KB`) and prune unused UI modules/deps only after exhaustive static/dynamic/generated/config reference checks (`P2-04`, `P2`).
- **Milestone 2B (Non-Blocking ZIP & Dashboard UX):** Offload client single-ZIP packaging to a Web Worker with `worker.terminate()` instant cancel preserving `<= 50 MiB` — testing real Android Chrome RAM during creation, cancellation, and upload rather than assuming Workers remove memory pressure (`P2-05`, `P1`); add `/transfers` search filter & extract shared clipboard/share helpers (`P2-06`, `P2`).
- **Milestone 2C (Scalability, Ops, Hygiene & Load Proof):** Add distributed Postgres rate limiting targeting brute-force misses/upload spam while preserving concurrent multi-recipient downloads on valid shared codes (`P2-07`, `P1`); fix SSR `lastCapturedError` concurrency scope, align Nitro preset, add structured cron logs, and keep `/api/public/health` strictly free of internal DB details or secrets (`P2-08`, `P2`); resolve remaining repo-wide ESLint/Prettier & unused-symbol enforcement (`P2-09`, `P2`); polish SEO (`robots.txt`, canonical/OG) & run real live concurrent multi-recipient download load tests (`P2-10`, `P3`).

---

## 5. Cross-Phase Dependencies, SQL Governance & Deployment Rules

### Strict Migration & Deployment Governance
- **Explicit Approval Required:** No live database migration, production Vercel deployment, cron activation (`P1-11`), or production secret modification may be executed automatically without explicit user approval.
- **Staging-First Workflow:** Prefer local verification plus a separate staging Supabase project before touching production.
- **SQL Migration Safety Rules (`P1-05`, `P2-02`, `P2-07`, and all future migrations):** Every migration must include (1) explicit rollback/recovery instructions, (2) `SECURITY DEFINER SET search_path = ''` with schema-qualified references, (3) `REVOKE ALL ... FROM PUBLIC, anon, authenticated` restricting `EXECUTE` to minimal authorized roles, (4) clean staging validation prior to production, and (5) zero destructive schema changes without exhaustive dependency checks.

```text
[Phase 0 Local Code & SQL] (DONE)
   │
   ├──> Explicit Approval: Apply 5 Migrations + Secrets + Linux Build (PHASE 0 EXIT GATE)
   │       │
   │       ▼
   ├──> [Phase 1 Code-Only Branch Work] (May start immediately without live migrations: P1-01, P1-03 code, P1-04, P1-07 code, P1-09, P1-10, UI of P1-02/P1-08)
   │       │
   │       └──> [Phase 1 DB/Cron/Backend Gates] (BLOCKED until Phase 0 approval & secrets: P1-05, P1-06, P1-11, P1-12 Gate 12D, E2E of P1-02/P1-03/P1-07/P1-08)
   │               │
   │               ▼  (Phase 1 Exit Gate Passed: 12A–12D green)
   └──> [Phase 2 Code-Only Perf/Worker/Search] (P2-01, P2-03, P2-04, P2-05, P2-06, P2-09)
           │
           └──> [Phase 2 DB/Staging/Real-Load Validation] (BLOCKED until Phase 1 + approval & staging: P2-02, P2-07, P2-08 deploy, P2-10)
```

| Milestone Gate | Strict Entry Requirement | Exit Verification |
| --- | --- | --- |
| **Start Phase 1** | Local Phase 0 checks (`15/15`, `tsc`, targeted ESLint) green; **code-only tasks may start on feature branches; DB tests, cron (`P1-11`), & real Supabase (`12D`) remain blocked until Phase 0 migrations & secrets are approved & set** | Code-only UI/route fixes verified locally; DB/auth/cron tasks held until explicit Phase 0 migration approval. |
| **Complete Phase 1** | User-approved Phase 0 + `P1-05` migrations live in staging/target + all `P0`/`P1`/`P2` tasks (`P1-01`–`P1-12`) complete | Independent pass of Gates `12A` (TS/ESLint), `12B` (unit tests), `12C` (Linux `vite build`), `12D` (real Supabase E2E), scheduled cron verified (`P1-11`), desktop & mobile checks passed. |
| **Start Phase 2** | Phase 1 signed off & live staging Supabase healthy | Confirmed Nitro target + all Phase 1 gates `12A`–`12D` passing cleanly. |
| **Complete Phase 2** | User-approved Phase 2 migrations & all `P1`/`P2`/`P3` tasks (`P2-01`–`P2-10`) complete | Full-repo `eslint .`, `prettier --check .`, `tsc --noEmit`, Linux `vite build`, real Android RAM/Worker tests (`P2-05`), and **live staging concurrent download verification (`P2-10`)** passing. |

---

## 6. Consolidated Testing & Release Strategy

Across Phase 1 and Phase 2, releases must clear **all 7 distinct verification tiers** (never treating mocked unit tests as substitutes for live backend or mobile checks):

1. **Static & Type Checks:** `tsc --noEmit`, `eslint`, Prettier check, client/server isolation checks.
2. **Automated Unit Tests:** Fast Node tests (`tests/`) covering pure utilities, validation, state machines, timers, and mocked server logic.
3. **Server Route & Function Integration Tests:** Verified request handlers, auth middleware (`requireSupabaseAuth`), Bearer secret timing checks, and payload validators.
4. **Real Supabase Staging Tests:** Executed directly against Postgres 17 + GoTrue + private Storage (trigger execution, RLS denial of `anon`/cross-user queries, live upload -> concurrent download -> expiry -> cron sweep).
5. **Desktop Browser Manual Tests:** Cross-route navigation, drag/drop folders, clipboard/QR sharing, theme switching, error states, and keyboard accessibility.
6. **Linux CI Production Build:** Ubuntu/Vercel `vite build` validating SSR/Nitro bundle + Worker asset output cleanly outside Android storage.
7. **Mobile Device Testing:** Real Android Chrome (and iOS Safari where available) testing 360px layout, folder picker fallback, ZIP compression stability, scroll responsiveness, and OS download manager saving.

---

## 7. Overall Completion Criteria

HMX Share is considered production-ready after:
1. **Security (Phase 0):** Private `transfers` bucket (`50 MiB`), server-only secret RPCs, `PUBLIC`/`anon`/`authenticated` least-privilege SQL grants, non-resurrectable transfer states, and Storage-first deletion live on Postgres 17.
2. **Core Reliability (Phase 1):** Zero broken links (`/profile` removed), confirmation-protected deletions, DB-backed user profile creation, validated password recovery, clean mobile UI/a11y, automated Linux CI, and active cron Storage expiration cleanup.
3. **Performance & Operational Readiness (Phase 2):** Non-blocking Web Worker ZIP packaging verified for Android Chrome memory/cancel stability, adaptive countdowns, full-history paginated `/transfers`, `< 50 KB` optimized logo/favicon assets, distributed rate limiting preserving shared-code concurrency, secret-free health checks, repo-wide clean lint/format gates, and verified live multi-recipient concurrent downloads.
