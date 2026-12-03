# HMX Share — Phase 2 Development Roadmap

**Document Status:** Official Plan (Planning Only — Implementation Not Yet Started)  
**Date:** 2026-12-02  
**Project Root:** `/storage/emulated/0/AIProjects/hmx-share-main/`  
**Prerequisite Baseline:** Completion of Phase 0 (live migrations, secrets, Storage lock-down) and Phase 1 (broken route/auth/UX/a11y fixes, Linux CI, automated cleanup cron, live Supabase staging verification)

---

## 1. Phase 2 Objectives & Scope

Phase 2 builds on a stable, verified Phase 1 production baseline to deliver **performance, mobile responsiveness under larger ZIPs, database/query efficiency, distributed abuse hardening, operational observability, bundle/asset hygiene, and SEO/maintainability** without overengineering or changing the core single-ZIP temporary transfer model.

Preserved product constraints:
- Single ZIP archive per transfer (`<= 50 MiB` Free-plan ceiling unless explicitly upgraded later).
- Anonymous and authenticated uploads supported seamlessly.
- Multiple recipients can download any active transfer without download-count restrictions (`download_count` remains purely informational).
- Existing clean glassmorphic UI/UX retained.

*(No Phase 0 or Phase 1 tasks are duplicated here.)*

---

## 2. Priority Rubric, Governance & Entry Prerequisites

### Priority Scale (Independent of Task IDs)
- **`P0` (Critical Blocker):** None assigned in Phase 2 (P0 blockers belong to Phase 0 and Phase 1).
- **`P1` (High):** Key runtime responsiveness, non-blocking compression, and distributed abuse protection (`P2-01`, `P2-05`, `P2-07`).
- **`P2` (Medium):** Query pagination/schema hygiene, large-tree optimization, asset/dependency pruning, SSR diagnostics, and repo-wide lint enforcement (`P2-02`, `P2-03`, `P2-04`, `P2-06`, `P2-08`, `P2-09`).
- **`P3` (Low):** Discoverability polish and live concurrent load validation (`P2-10`).

### Strict Migration & Deployment Governance
- **No automatic migrations or production deployments:** Never apply Phase 2 SQL migrations, deploy to Vercel production, modify production secrets, or alter live cron schedules without explicit user approval.
- **Prefer local & separate staging validation first:** Verify all migrations (including rollback SQL, `SET search_path = ''`, restricted `EXECUTE`, and non-destructive dependency checks) against a local/separate staging database before production rollout.

### Entry Prerequisites (Before Phase 2 Execution Starts)
Code-only Phase 2 improvements (`P2-01`, `P2-03`, `P2-04`, `P2-05`, `P2-06`, `P2-09`) may be developed on local feature branches after Phase 1 code merges, **while all staging/database/deployment-dependent Phase 2 work (`P2-02` DB/E2E, `P2-07`, `P2-08` deploy, `P2-10`) remains blocked until**:

1. **Phase 1 Signed Off:** All Phase 1 tasks (`P1-01`–`P1-12`) completed, Linux CI Gates `12A`–`12C` green, and real Supabase Gate `12D` passed.
2. **Scheduled Expiry Cleanup Operational:** Automated cron calling `POST /api/public/hooks/expire-transfers` explicitly approved and verified running on staging/target.
3. **Production Deployment Target Confirmed:** Hosting platform (e.g., Vercel or Cloudflare) finalized for Nitro preset verification (`P2-08`) and distributed rate-limiting decisions (`P2-07`).

---

## 3. Implementation Milestones & Tasks

### Milestone 2A — Frontend Rendering, Query & Asset Performance

#### `P2-01` — Isolate Adaptive `<Countdown>` Component to Eliminate 1 Hz Page Re-renders (`AUD-018`)
- **Priority:** `P1`
- **Current Implementation Status:** Unfixed in codebase. Parent components in `src/routes/_authenticated/dashboard.tsx` (lines 28–33), `src/routes/_authenticated/transfers.tsx` (lines 29–34), `src/routes/download.tsx` (lines 113, 121–124), and `src/routes/upload.tsx` (`ResultView`) all run `setInterval(() => setNow(Date.now()), 1000)`, forcing full page, grid, and card reconciliations every second even when transfers expire days away.
- **Problem or Requirement:** Continuous 1 Hz whole-tree re-renders drain mobile battery, burn CPU on low-end Android devices, and interfere with UI interactions/animations.
- **Proposed Solution:** Extract a small leaf `<Countdown expiresAt={...} />` component that schedules adaptive intervals (`60s` when `>= 1h` remains, `1s` only in the final hour) and emits a lightweight expiry callback when crossing `0`, removing `now` state from parent page components.
- **Exact Files / Modules Likely Affected:** New `src/components/Countdown.tsx`, `src/components/TransferCard.tsx`, `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`, `src/routes/download.tsx`, `src/routes/upload.tsx`.
- **Dependencies:** Phase 1 cache invalidation (`P1-02`) complete (zero live Supabase migration needed).
- **Acceptance Criteria:** Parent dashboard/transfers/download trees no longer re-render every second; countdown accuracy remains within `1s` under 1 hour remaining and transitions cleanly to `"Expired"`.
- **Testing Requirements:** React unit/timer tests (fake timers verifying adaptive tick intervals & expiry state transition); React DevTools Profiler / mobile CPU observation.
- **Completion Definition:** Parent interval timers removed across all 4 routes and timer unit tests passing.

#### `P2-02` — Paginate `/transfers` (Preserving Complete History), Bound Dashboard Summary & Clean Up Schema Hygiene (`AUD-019`, `AUD-030`)
- **Priority:** `P2`
- **Current Implementation Status:** `src/lib/transfers.ts` (`fetchMyTransfers`) fetches **every** `active` and `expired` transfer row for a user without pagination/limit, while `DashboardPage` only renders 4 recent cards (`transfers.slice(0, 4)`). Baseline migration `20260722160124` still leaves a redundant `transfers_code_idx` index alongside the `UNIQUE` index on `transfer_code`, dead `uploader_ip` column on `public.transfers`, and redundant `created_at` alongside `downloaded_at` on `public.download_history`.
- **Problem or Requirement:** Growing personal transfer history increases Dashboard payload size, **and** pagination must preserve access to the user's **complete** `active` and `expired` transfer history without silently truncating older records. Redundant indexes add write overhead.
- **Proposed Solution:**
  1. Introduce cursor/range pagination (e.g., page size `20` with Next/Previous or `"Load more"` fetching remaining pages cleanly) in `fetchMyTransfers` / `TransfersPage` so the user's **entire** accessible history (`active` and `expired`) remains browsable, paired with a lightweight owner-scoped SQL RPC (`public.get_my_transfer_summary()`, `SECURITY DEFINER SET search_path = ''`, `REVOKE ALL ... FROM PUBLIC, anon; GRANT EXECUTE ... TO authenticated;` filtering strictly on `user_id = (SELECT auth.uid())`) + `.limit(4)` query for Dashboard metrics and recent cards.
  2. In a Phase 2 SQL migration (with documented rollback SQL: `CREATE INDEX IF NOT EXISTS transfers_code_idx ...` and `DROP FUNCTION IF EXISTS public.get_my_transfer_summary()`), run repository/DB dependency checks verifying zero direct callers/constraints depend on `transfers_code_idx` before dropping it; perform **zero destructive column drops** (`uploader_ip`, `created_at`) unless explicitly audited and approved later.
- **Exact Files / Modules Likely Affected:** `src/lib/transfers.ts`, `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`, `src/integrations/supabase/types.ts`, new Phase 2 SQL migration.
- **Dependencies:** SQL cleanup migration & summary RPC **require explicit approval + staging validation before production application**. UI pagination can be prototyped locally with mocked queries first.
- **Acceptance Criteria:** Dashboard fetches only aggregate summary stats + 4 recent items; `/transfers` paginates cleanly while keeping **all** historical `active` & `expired` transfers reachable across pages; SQL migration includes rollback instructions, safe `SECURITY DEFINER SET search_path = ''`, restricted `EXECUTE`, and non-destructive index check.
- **Testing Requirements:** Automated pagination unit tests (verifying all items across multi-page datasets remain reachable); real staging SQL query/explain check + cross-user isolation check on `get_my_transfer_summary()`.
- **Completion Definition:** Bounded queries & full-history pagination staged, validated, and approved.

#### `P2-03` — Optimize `buildTree` (`Map`) & Protect `FileTree` Against Large Folder DOM Bloat (`AUD-033`)
- **Priority:** `P2`
- **Current Implementation Status:** Unfixed in codebase. `src/lib/folder-transfer.ts` (lines 64–88) searches sibling children via `node.children.find(...)` inside the inner segment loop and emits a blank node on empty paths. `src/components/FileTree.tsx` expands top-level directories and renders every `<li>` eagerly without truncation or warning on thousands of tiny files.
- **Problem or Requirement:** Selecting folders with several thousand tiny files degrades `buildTree` construction quadratically and creates heavy mobile DOM mounts.
- **Proposed Solution:** Index children using `Map<string, TreeNode>` during tree assembly and ignore empty `e.path` strings in `buildTree`; in `FileTree.tsx`, cap initially rendered children per folder (e.g., 100 items with an inline `"Show X more files"` button).
- **Exact Files / Modules Likely Affected:** `src/lib/folder-transfer.ts`, `src/components/FileTree.tsx`.
- **Dependencies:** None (no live migrations required).
- **Acceptance Criteria:** `buildTree` handles 5,000+ entries in milliseconds without empty nodes; `FileTree` stays snappy on mobile for large nested folders while still counting all files accurately in `totalSize` and ZIP creation.
- **Testing Requirements:** Automated unit & micro-benchmark test on 5,000-entry tree in `tests/`; mobile manual test.
- **Completion Definition:** Unit tests + mobile rendering check passing cleanly.

#### `P2-04` — Compress Duplicate 748 KB PNG Assets & Prune Dead Template Code/Packages (`AUD-025`, `AUD-028`)
- **Priority:** `P2`
- **Current Implementation Status:** Unoptimized in codebase. `public/hmx-logo.png` and `public/favicon.png` are byte-for-byte identical `748 KB` PNGs (`~1.5 MB` combined page weight just for navbar logo & favicon). `src/components/ui/` contains 46 unused files (4,360 lines) with ~30 unused dependencies in `package.json` (`@radix-ui/*` x27, `recharts`, `zod` advisory, etc.), and lockfile ambiguity exists between `bun.lock` and `README.md` (`npm i`).
- **Problem or Requirement:** Unnecessary 1.5 MB asset download on every mobile cold visit, slow dependency installs/lints, and EOL/vulnerable transitive packages that the app does not even import.
- **Proposed Solution:** Optimize & resize `public/hmx-logo.png` (and WebP/appropriate resolution for `h-9` + Retina) and `public/favicon.png` (`32x32` / `64x64` < 25 KB each). Before deleting **any** `src/components/ui/*` file or `package.json` dependency, run an exhaustive reference check covering static ES imports, dynamic `import()` expressions, generated router files (`src/routeTree.gen.ts`), Tailwind CSS / Vite config plugins, and npm scripts; remove only verified unreferenced modules/packages, and standardize package-manager lockfile & `README.md` instructions.
- **Exact Files / Modules Likely Affected:** `public/hmx-logo.png`, `public/favicon.png`, verified-unused `src/components/ui/*`, `package.json`, `bun.lock` / `package-lock.json`, `README.md`.
- **Dependencies:** Linux CI production build (`P1-12` Gate `12C`) active so bundle & tree-shaking delta can be verified cleanly.
- **Acceptance Criteria:** Logo + favicon combined transfer size drops from ~1.5 MB to `< 50 KB`; zero components or packages removed without exhaustive static/dynamic/generated/config reference verification; `tsc --noEmit`, `eslint`, tests, and Linux `vite build` pass cleanly; lockfile audit reports zero unused high-severity advisories.
- **Testing Requirements:** Static import verification; Linux `vite build` bundle comparison; browser favicon & navbar crispness check on high-DPI mobile & desktop screens.
- **Completion Definition:** Assets optimized, dead dependencies removed, clean CI build green.

---

### Milestone 2B — Non-Blocking ZIP Compression & Searchable Transfers UX

#### `P2-05` — Offload Single-ZIP Packaging to a Web Worker for Non-Blocking Mobile UI
- **Priority:** `P1`
- **Current Implementation Status:** In `src/routes/upload.tsx`, `JSZip.generateAsync` executes compression on the browser main UI thread, and clicking Cancel sets `uploadRunIdRef` without terminating an active compression computation (`JSZip` runs until completion in the background).
- **Problem or Requirement:** Compressing multi-file/folder inputs up to `50 MiB` on mid-range Android devices freezes UI animations/cancel taps during the 0–20% phase and wastes CPU if cancelled early. **Note:** Moving compression into a Web Worker prevents main-thread UI blocking, **not** browser Blob/array RAM allocation—Worker usage must not be assumed to eliminate mobile memory pressure.
- **Proposed Solution:** Move client-side single-ZIP packaging into a dedicated Web Worker (using `JSZip` or lightweight streaming `fflate` inside the Worker while honoring `shouldCompressZipEntry` `STORE`/`DEFLATE` rules, keeping input/output strictly within `50 MiB`, and releasing intermediate buffers immediately once packaged), streaming progress back to the main thread and calling `worker.terminate()` immediately when cancelled.
- **Exact Files / Modules Likely Affected:** New `src/lib/zip-worker.ts` (or `src/workers/zip.worker.ts`), `src/routes/upload.tsx`, `src/lib/transfer-security.ts`.
- **Dependencies:** Phase 1 upload UX improvements (`P1-08`) complete; zero live DB changes required.
- **Acceptance Criteria:** UI stays responsive (smooth progress updates and instant Cancel button) while zipping up to `50 MiB` archives on mobile Chrome; `worker.terminate()` halts compression immediately on cancel cleanly invoking `cancelTransferUploadFn`; **real Android device memory profiling confirms no OOM crashes across 10–50 MiB ZIP creation, cancellation, and XHR upload**; resulting ZIP passes all Phase 0 deduplication and integrity checks.
- **Testing Requirements:** Unit test verifying deduplicated paths & archive integrity; real Linux Vite production build check for Worker bundling; **mandatory real Android Chrome memory/stability testing during ZIP creation, mid-compression cancellation, and upload completion**.
- **Completion Definition:** Worker bundles cleanly in Linux `vite build` and passes real Android Chrome memory & cancel verification.

#### `P2-06` — Add Search Filter on `/transfers` & Consolidate Shared Clipboard/Share Utilities (`AUD-024`, `AUD-031`)
- **Priority:** `P2`
- **Current Implementation Status:** `src/routes/_authenticated/transfers.tsx` only filters by `active` / `expired` / `all` tabs (no search by filename or `HMX-XXXXXX` code). Clipboard copy and Web Share API helpers are duplicated in `src/components/TransferCard.tsx` and `src/routes/upload.tsx`; `isNewSupabaseApiKey` + `createSupabaseFetch` sit in 3 integration files (leave generated integration files untouched unless regenerating).
- **Problem or Requirement:** Finding a specific transfer in growing history requires scrolling; duplicated clipboard/share toast logic drifts over time.
- **Proposed Solution:** Add a clean client-side search box (filtering by `file_name` and `transfer_code`) matching the existing glassmorphic style on `/transfers`; extract shared `copyToClipboard` and `shareTransferLink` utilities into `src/lib/share.ts` used by both `TransferCard.tsx` and `upload.tsx`.
- **Exact Files / Modules Likely Affected:** `src/routes/_authenticated/transfers.tsx`, `src/components/TransferCard.tsx`, `src/routes/upload.tsx`, new `src/lib/share.ts`.
- **Dependencies:** Phase 1 `P1-02` & `P1-07` complete (zero live migrations required).
- **Acceptance Criteria:** Searching by partial code (`8D4`) or filename filters the active/expired/all transfer list instantly; share & copy behavior remains identical across `/upload` ResultView and `TransferCard`.
- **Testing Requirements:** Unit tests for search predicate; manual desktop & mobile keyboard/touch check.
- **Completion Definition:** Clean code review, tests, and browser walkthrough.

---

### Milestone 2C — Distributed Rate Limiting, Monitoring, Code Hygiene & Load Validation

#### `P2-07` — Distributed Rate Limiting Preserving Concurrent Multi-Recipient Downloads
- **Priority:** `P1`
- **Current Implementation Status:** `SlidingWindowRateLimiter` in `src/lib/transfer-security.ts` / `src/lib/transfers.server.ts` stores hit timestamps in an isolate-local JavaScript `Map`. On Vercel Serverless / Edge isolates, cold starts or horizontal scaling create separate memory maps per isolate.
- **Problem or Requirement:** Determined automated brute-force probes against 6-character transfer codes (`lookupTransferByCodeServer`, `prepareTransferDownloadServer`, `initTransferUploadServer`) can spread across serverless instances and bypass per-isolate counters — **while legitimate concurrent downloads by multiple recipients sharing the same valid transfer code (including shared NAT/office/household IPs) must NEVER be blocked or rate-limited out**.
- **Proposed Solution:**
  1. Add a Phase 2 SQL migration provisioning a lightweight rate-limit table & `public.check_rate_limit(...)` function (`SECURITY DEFINER SET search_path = ''`, `REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`, explicit rollback SQL dropping the function & table cleanly) with zero external paid services, gracefully falling back to in-memory `SlidingWindowRateLimiter` on transient RPC failure.
  2. Partition rate-limit buckets cleanly: strictly throttle **unknown/invalid code brute-force attempts** and upload initializations per IP, while allowing generous/separate concurrency on **valid active transfer codes** so multiple recipients downloading the same valid code simultaneously never trip IP throttling.
- **Exact Files / Modules Likely Affected:** New Phase 2 SQL migration (`security_rate_limits` table + `public.check_rate_limit`), `src/lib/transfers.server.ts`.
- **Dependencies:** **Requires explicit approval + staging Postgres 17 validation & latency benchmarking before production deployment**.
- **Acceptance Criteria:** Rate limits persist across isolates for unknown-code guessing and upload spam; **multiple concurrent recipients using the same valid transfer code (including from shared IPs) download simultaneously with zero false lockouts and atomic `download_count` tracking**; SQL follows all safety requirements (`SET search_path = ''`, restricted `EXECUTE`, rollback documented, staging verified).
- **Testing Requirements:** Server unit tests; **real staging Supabase** multi-recipient concurrent download + invalid-code brute-force tests.
- **Completion Definition:** Distributed limit & concurrent multi-recipient preservation verified in staging.

#### `P2-08` — Request-Scoped SSR Diagnostics, Redacted Health Check & Nitro Preset Alignment (`AUD-026`, `AUD-041`)
- **Priority:** `P2`
- **Current Implementation Status:** `src/lib/error-capture.ts` stores `lastCapturedError` in a module-global singleton shared across concurrent SSR requests; `vite.config.ts` uses `@lovable.dev/vite-tanstack-config` (`nitro` defaulting to `cloudflare` preset) without explicit Vercel/host preset verification (`vercel.json` absent); `/api/public/hooks/expire-transfers` logs raw errors via `console.error` only with no structured run summary or health endpoint.
- **Problem or Requirement:** Module-global error capture can mix stack traces under concurrent SSR 500s; deploying outside Cloudflare (e.g., Vercel) requires explicit Nitro preset verification; cron failures can go unnoticed; any public health endpoint must never leak internal DB/infrastructure details.
- **Proposed Solution:** Scope captured SSR errors per request/AsyncLocalStorage in `src/server.ts` + `src/lib/error-capture.ts`; verify and explicitly document/configure the exact Nitro deployment preset in `vite.config.ts`; add structured JSON logs (counts, duration, redacted error code — never secrets) on `/api/public/hooks/expire-transfers`; optionally add `GET /api/public/health` returning **strictly minimal opaque status (`{ ok: true }` `200` or `{ ok: false }` `503` with `Cache-Control: no-store`) — exposing zero database table/schema details, zero Postgres error strings, zero stack traces, zero env/project IDs, and zero secrets**.
- **Exact Files / Modules Likely Affected:** `src/lib/error-capture.ts`, `src/server.ts`, `src/routes/api/public/hooks/expire-transfers.ts`, `vite.config.ts`, optional `/api/public/health.ts`.
- **Dependencies:** Production hosting target (`P1-12` / Vercel) confirmed; staging deployment tested before production approval.
- **Acceptance Criteria:** No cross-request error leakage under concurrent errors; target Nitro build deploys cleanly on staging/Linux; cleanup hook emits structured metrics without secrets; `/api/public/health` (if added) leaks zero internal DB details or secrets even in failure mode.
- **Testing Requirements:** Concurrent error unit test; Linux `vite build` & deployed smoke test (`GET /api/public/health`, `POST /api/public/hooks/expire-transfers`).
- **Completion Definition:** Clean deployment build & verified observability output in staging logs.

#### `P2-09` — Repository-Wide ESLint, Prettier & Unused-Symbol Cleanup (`AUD-017`, `AUD-026`)
- **Priority:** `P2`
- **Current Implementation Status:** Phase 0/1 files are clean, **but** pre-existing template/route files (`src/integrations/supabase/previewAuthStorage.ts:38` `prefer-const`, `client.ts`, `client.server.ts`, `dashboard.tsx`, `transfers.tsx`, `src/hooks/use-auth.tsx` `react-refresh` warning, and unused UI files if not yet removed) still fail `npm run lint` (`eslint .`), while `eslint.config.js:36` disables `@typescript-eslint/no-unused-vars` and `tsconfig.json` sets `noUnusedLocals: false`.
- **Problem or Requirement:** `npm run lint` cannot serve as a strict repository-wide CI blocker until remaining Prettier/lint errors are resolved and unused-variable rules are enabled cleanly.
- **Proposed Solution:** Fix `previewAuthStorage.ts:38` (`prefer-const` -> `const timer`), fix/scope `react-refresh/only-export-components` on `use-auth.tsx`, format remaining `src/` files via `npm run format`, enable `@typescript-eslint/no-unused-vars` (`argsIgnorePattern: "^_"`) in `eslint.config.js`, and wire `"lint"` into Linux CI as a required pass.
- **Exact Files / Modules Likely Affected:** `eslint.config.js`, `tsconfig.json`, `src/integrations/supabase/previewAuthStorage.ts`, remaining unformatted `src/` files, `.github/workflows/ci.yml`.
- **Dependencies:** `P2-04` UI/package pruning completed first to avoid formatting deleted files (no live migrations required).
- **Acceptance Criteria:** `npm run lint` (`eslint .`), `npx prettier --check .`, and `tsc --noEmit` all exit `0` across the **entire** repository with `0` errors.
- **Testing Requirements:** Repo-wide static & CI verification.
- **Completion Definition:** Zero lint/format/typecheck exclusions anywhere in repository CI.

#### `P2-10` — SEO Polish & Live Concurrent Multi-Recipient Load Validation
- **Priority:** `P3`
- **Current Implementation Status:** Routes have basic `<title>` and `<meta>` tags (authenticated routes correctly include `noindex`), **but** public routes (`/`, `/upload`, `/download`) lack canonical tags / OpenGraph image metadata (using optimized logo), `public/robots.txt` does not exist, and **real concurrent download load (e.g., 20–40+ concurrent recipients fetching a single code against live Supabase Postgres + Storage) has ONLY been simulated locally via in-memory mocks—not yet validated against real Supabase**.
- **Problem or Requirement:** Search discoverability on public landing/upload/download pages is incomplete, and real-world Supabase rate-limit/connection/signed-URL behavior under concurrent downloads needs empirical proof.
- **Proposed Solution:** Add `public/robots.txt` (allowing public pages, disallowing `/api/` and `/_authenticated/` dashboard paths via meta `noindex`), configure clean OG image/canonical metadata on `/`, `/upload`, and `/download`, and run a controlled staging load test hitting live `lookupTransferByCodeFn` + `prepareTransferDownloadFn` + signed Storage download across multiple concurrent recipients to prove zero regression under real Supabase Free-plan limits (confirming `download_count` increments atomically without blocking any recipient).
- **Exact Files / Modules Likely Affected:** `public/robots.txt`, `src/routes/__root.tsx`, `src/routes/index.tsx`, `src/routes/upload.tsx`, `src/routes/download.tsx`, staging load-test script in `tests/`.
- **Dependencies:** **Requires deployed staging app + live Supabase (`lcqlvichipozynepubnn` or staging clone)** and `P2-07` rate-limit tuning completed.
- **Acceptance Criteria:** Clean SEO meta audit (no `noindex` on public pages, `noindex` preserved on private routes, valid `robots.txt`); live concurrent load test confirms multiple concurrent recipients download one code simultaneously with accurate atomic `download_count` and zero rate-limit lockouts on known codes.
- **Testing Requirements:** Live Supabase concurrent load test + Lighthouse/SEO metadata inspection in desktop & mobile browsers.
- **Completion Definition:** Empirical staging concurrent-download report appended to validation records with zero regressions.

---

## 4. Phase 2 Task Matrix & Staging Dependency Summary

| Task ID | Priority | Short Title | Requires Live Supabase Staging / Migration? |
| --- | --- | --- | --- |
| `P2-01` | `P1` | Isolate adaptive `<Countdown>` leaf component (`AUD-018`) | No |
| `P2-02` | `P2` | Paginate `/transfers` (full history), summary query & index hygiene (`AUD-019`, `AUD-030`) | **Yes (blocked until Phase 1 + approval & staging validation)** |
| `P2-03` | `P2` | Optimize `buildTree` (`Map`) & cap large `FileTree` DOM (`AUD-033`) | No |
| `P2-04` | `P2` | Compress PNG assets & reference-checked dead UI/dep removal (`AUD-025`, `AUD-028`) | No (needs Linux CI `vite build` verification) |
| `P2-05` | `P1` | Offload single-ZIP packaging to Web Worker + Android RAM verification | No (needs Linux CI Worker build + real Android RAM test) |
| `P2-06` | `P2` | Add `/transfers` search filter & shared clipboard/share utils (`AUD-024`, `AUD-031`) | No |
| `P2-07` | `P1` | Distributed rate limiting preserving concurrent valid-code downloads | **Yes (blocked until approval & staging validation)** |
| `P2-08` | `P2` | Request-scoped SSR diagnostics, secret-free healthcheck & Nitro preset (`AUD-026`, `AUD-041`) | Partial (needs staging deploy verification) |
| `P2-09` | `P2` | Repo-wide `eslint .`, Prettier & unused-vars cleanup (`AUD-017`) | No |
| `P2-10` | `P3` | SEO polish (`robots.txt`, OG) & live concurrent download verification | **Yes (live staging Supabase + deployed staging URL)** |

---

## 5. Phase 2 Multi-Layer Testing Strategy

| Testing Layer | What Is Verified in Phase 2 | Distinction / Truthfulness Rule |
| --- | --- | --- |
| **1. Static & Source Checks** | Repo-wide `npm run lint` (`eslint .` with `no-unused-vars` enabled), `prettier --check .`, `tsc --noEmit` (`noUnusedLocals`), exhaustive static/dynamic/generated/config audit before deleting unused UI files or deps (`P2-04`). | Guarantees full-repo code hygiene; does not validate runtime performance or Worker behavior. |
| **2. Automated Unit Tests** | `<Countdown>` fake-timer adaptive ticks, `buildTree` 5,000-entry `Map` benchmark, full-history `/transfers` search & multi-page pagination logic, `share.ts` helpers, Worker ZIP deduplication. | Runs in isolated Node/mock environment; Worker memory usage & UI responsiveness must still be verified on real Android hardware. |
| **3. Server Integration Tests** | Request-scoped SSR error capture under concurrent errors, secret-free `/api/public/health` (`{ ok: boolean }`) & `/api/public/hooks/expire-transfers` structured logs, distributed rate-limiter fallback behavior. | Uses mocked/staging env without replacing real cloud cold-start testing. |
| **4. Real Supabase Tests** | Verified on a **separate staging environment** before production approval: `P2-02` summary/pagination RPCs & non-destructive index check, `P2-07` Postgres rate-limit atomicity, and **`P2-10` real multi-recipient concurrent download validation** (verifying atomic `download_count` and zero lockouts across shared valid codes). | Only layer allowed to validate real multi-user concurrency and Postgres query plans. |
| **5. Browser-Based Manual Tests** | Desktop Chrome/Firefox: large-folder `FileTree` toggle, `/transfers` full-history pagination & search, `40–50 MiB` Worker ZIP compression + instant cancel, SEO `<head>`/OG tags, light/dark UI parity. | Verifies visual layout preservation and real Web Worker + File API behavior. |
| **6. Linux Production Build** | Full `vite build` on Linux CI verifying Worker chunk output, Nitro preset target bundle, and reduced bundle/asset sizes after `P2-04`. | Essential gate before production deployment; **never implies live backend correctness**. |
| **7. Mobile Device Testing** | Real Android Chrome & mobile viewport checks: **real memory profiling during 10–50 MiB ZIP creation, cancellation, and XHR upload** (`P2-05`), reduced mobile payload (`< 50 KB` logo/favicon), adaptive countdown battery impact, and scroll performance. | Mandatory for `P2-05` because Web Workers do not remove OS heap/Blob memory constraints. |

---

## 6. Phase 2 Completion Criteria

Phase 2 is **COMPLETE** only when **all** of the following hold:
1. Full-repository CI (`tsc --noEmit`, `eslint .`, `prettier --check .`, all unit tests, and Linux `vite build`) exits `0` with zero skipped checks.
2. Phase 2 SQL migrations (`P2-02`, `P2-07`) — each with rollback SQL, `SET search_path = ''`, restricted `EXECUTE`, and dependency checks — are staged, tested, and explicitly approved before any production application.
3. Optimized logo/favicon assets (`< 50 KB`) and Web Worker ZIP compression pass desktop and **real Android Chrome memory/cancel/upload verification**.
4. Live staging concurrent multi-recipient download testing (`P2-10`) confirms reusable unlimited downloads of valid codes until expiry with accurate atomic counters under distributed rate limiting.
5. Secret-free staging healthcheck, request-scoped SSR diagnostics, and cleanup telemetry are verified cleanly before explicit approval for any production release.
