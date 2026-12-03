# HMX Share — Full Source Code Audit

**Audit Date:** 2026-12-02  
**Repository:** `hmx-share-main`  
**Audit Mode:** Strictly read-only source, configuration, migration, and static-verification audit  
**Target Context:** Personal & limited trusted-user file/folder sharing application (not a large-scale public SaaS)

---

## 1. Executive Summary & Overall Verdict

**Verdict: NOT READY FOR USE** (for untrusted/internet exposure) / **NEEDS FIXES BEFORE PERSONAL USE** (even for trusted users, due to broken build checks, broken `/profile` link, deleted-transfer resurrection bug, and wide-open database/storage policies).

Even for a small group of trusted users, HMX Share currently has **3 P0 Critical** issues and **13 P1 High** issues that break core guarantees and create realistic risks of data exposure, transfer tampering, orphaned storage files, failed builds, and mobile browser crashes:

1. **Wide-open Supabase RLS & Storage (`AUD-001`, `AUD-002`)**: Any anonymous caller can list *all* active transfers (`SELECT`), overwrite *any* active transfer's `storage_path`/`expires_at`/`user_id` (`UPDATE`), and list/download *every* object in the `transfers` Storage bucket (including expired files).
2. **Unauthenticated Admin Cleanup Endpoint (`AUD-003`)**: `POST /api/public/hooks/expire-transfers` runs `supabaseAdmin` (`service_role`) with zero authentication, unconditionally marks transfers `status = 'deleted'` even when storage deletion fails, and orphans child files of legacy manifest transfers.
3. **Broken TypeScript Compilation & ESLint (`AUD-004`, `AUD-017`)**: `tsc --noEmit` fails with 3 errors (`src/routes/__root.tsx:98`, `src/routes/upload.tsx:448,450`) and `eslint .` fails with 313 problems (305 errors, 8 warnings).
4. **Broken Navigation & Data Consistency (`AUD-005`, `AUD-006`, `AUD-007`)**: Account menu "Profile" links to `/profile` (404); deleted transfers still appear in Dashboard/Transfers and can be "extended" back to Active without underlying storage files; `deleteTransfer` ignores storage errors and omits confirmation on Dashboard.
5. **Upload/Download Reliability & Android Chrome RAM Risks (`AUD-009`, `AUD-010`, `AUD-011`, `AUD-012`, `AUD-015`)**: Cancelling during ZIP creation can race with a subsequent upload; `JSZip` + `response.blob()` buffer up to 2 GB entirely in browser memory; duplicate filenames within one selection silently collide in ZIPs; clipboard failures throw unhandled rejections.

---

## 2. Repository Inventory & Metrics

| Category | Count | Lines | Notes |
| --- | --- | --- | --- |
| App-owned files in `src/` (excl. `ui/`, `routeTree.gen.ts`, `routes/README.md`) | 39 | 4,387 | Includes 6 auto-generated Lovable/Supabase integration files (639 lines) |
| Unused shadcn/ui component files (`src/components/ui/*`) | 46 | 4,360 | Zero imports from app routes/components |
| Generated / doc files inside `src/` (`routeTree.gen.ts`, `routes/README.md`) | 2 | 351 | `routeTree.gen.ts` (330), `routes/README.md` (21) |
| Total `src/` files | 87 | 9,051 | 9,030 code/CSS lines + 21 doc lines |
| Supabase files (`supabase/config.toml` + 4 SQL migrations) | 5 | 150 | 149 SQL lines + 1 TOML line |
| Public static assets (`public/*`) | 2 | — | `favicon.png` (748 KB), `hmx-logo.png` (748 KB, identical SHA-256) |
| Root config & metadata files inspected | 12 | — | `package.json`, `tsconfig.json`, `vite.config.ts`, `eslint.config.js`, `components.json`, `bunfig.toml`, `.gitignore`, `.prettierrc`, `.prettierignore`, `README.md`, `.lovable/project.json`, `.env` (keys only) |

---

## 3. Architecture Map & Data Flow

### 3.1 Tech Stack & Entry Points

- **Framework:** TanStack Start (`@tanstack/react-start` `^1.168.26`, `@tanstack/react-router` `^1.170.16`) on React 19 (`^19.2.0`) and Vite 8 (`^8.0.16`) via `@lovable.dev/vite-tanstack-config` (`2.23.1`), targeting Nitro (`3.0.260603-beta`, default Cloudflare target).
- **Server Entry:** `src/server.ts` wraps `@tanstack/react-start/server-entry` to recover h3-swallowed 500 errors (`src/lib/error-capture.ts`) and render `src/lib/error-page.ts`.
- **Start Instance:** `src/start.ts` registers global `functionMiddleware: [attachSupabaseAuth]` and `requestMiddleware: [errorMiddleware]`.
- **Router & Root Shell:** `src/router.tsx` creates the TanStack Router + `QueryClient`; `src/routes/__root.tsx` wraps routes with `QueryClientProvider`, `AuthProvider`, `<Outlet />`, and Sonner `<Toaster />`.
- **Backend / Persistence:** Direct browser-to-Supabase architecture (`@supabase/supabase-js` `^2.110.8`) for Auth, Postgres (`transfers`, `profiles`, `download_history`), RPCs (`generate_transfer_code`), and Storage (`transfers` bucket). Only one server API route exists: `src/routes/api/public/hooks/expire-transfers.ts`.

### 3.2 Route Map (`src/routeTree.gen.ts`)

| Route File | URL Path | Auth / SSR | Purpose |
| --- | --- | --- | --- |
| `src/routes/__root.tsx` | Root shell | SSR enabled | HTML shell, theme bootstrap script, providers, 404 & error boundary |
| `src/routes/index.tsx` | `/` | Public, SSR | Marketing landing page & Upload/Download entry cards |
| `src/routes/upload.tsx` | `/upload` | Public (optional user), SSR | Single file & folder/multi-file ZIP upload + share code/QR result |
| `src/routes/download.tsx` | `/download?code=...` | Public (optional user), SSR | Code lookup, preview (image/video/pdf), download & legacy manifest ZIP |
| `src/routes/signin.tsx` | `/signin` | Public, SSR | Email/password sign-in |
| `src/routes/signup.tsx` | `/signup` | Public, SSR | Account registration (`display_name` metadata + email confirmation flow) |
| `src/routes/forgot-password.tsx` | `/forgot-password` | Public, SSR | Password reset email trigger |
| `src/routes/reset-password.tsx` | `/reset-password` | Public, SSR | New password submission |
| `src/routes/_authenticated/route.tsx` | Layout | `ssr: false`, client `getUser()` guard | Redirects unauthenticated visitors to `/signin` |
| `src/routes/_authenticated/dashboard.tsx` | `/dashboard` | Protected (`ssr: false`) | Summary metrics, quick actions, 4 most recent transfers |
| `src/routes/_authenticated/transfers.tsx` | `/transfers` | Protected (`ssr: false`) | Tabbed (`active`/`expired`/`all`) transfer list with manage/extend/delete |
| `src/routes/_authenticated/downloads.tsx` | `/downloads` | Protected (`ssr: false`) | Signed-in download history + clear all |
| `src/routes/_authenticated/settings.tsx` | `/settings` | Protected (`ssr: false`) | Update `profiles.display_name`, change password, sign out |
| `src/routes/api/public/hooks/expire-transfers.ts` | `/api/public/hooks/expire-transfers` | **None** (`POST`) | Admin cleanup of expired transfers & storage objects |

> Note: `src/components/Nav.tsx:88` also links to `/profile`, which does not exist in `src/routes/`.

### 3.3 End-to-End Data Flow

```text
[Browser UI (React 19 + TanStack Router)]
   │
   ├── Auth (use-auth.tsx, signin/signup/forgot/reset/settings)
   │     └──> Supabase Auth (GoTrue)
   │           └──> client-side ensureProfile() ──> public.profiles (RLS: auth.uid() = id)
   │
   ├── Upload (/upload)
   │     ├── 1. rpc("generate_transfer_code") ──> Postgres SECURITY DEFINER -> "HMX-XXXXXX"
   │     ├── 2. If >1 file or folder: JSZip.generateAsync({ type: "blob", DEFLATE level 6 }) in RAM
   │     ├── 3. storage.from("transfers").createSignedUploadUrl(path)
   │     ├── 4. XMLHttpRequest PUT -> Supabase Storage signed URL (progress events)
   │     └── 5. insert into public.transfers (user_id nullable, expires_at, storage_path, ...)
   │
   ├── Download (/download?code=...)
   │     ├── 1. select * from public.transfers where transfer_code = code
   │     ├── 2. (Optional Preview) storage.from("transfers").createSignedUrl(path, 600) -> img/video/iframe
   │     ├── 3. storage.from("transfers").createSignedUrl(path, 300, { download })
   │     ├── 4. fetch(signedUrl) -> full response.blob() in RAM -> size/JSON checks -> <a download>
   │     │      (or for legacy __hmx_manifest.json: fetch manifest + each file -> JSZip STORE -> <a download>)
   │     └── 5. Best-effort client update(download_count + 1) & insert into download_history (if signed in)
   │
   ├── Dashboard / Transfers / Downloads / Settings (/_authenticated/*)
   │     ├── beforeLoad: supabase.auth.getUser()
   │     └── React Query -> fetchMyTransfers / fetchMyDownloads / deleteTransfer / extendExpiry
   │
   └── Expiry Hook (POST /api/public/hooks/expire-transfers)
         └── Nitro server route -> supabaseAdmin (service_role) -> select expired -> storage.remove -> status='deleted'
```

---

## 4. Feature-by-Feature Audit Matrix

| Feature Area | Status | Key Confirmed Issues | Notes |
| --- | --- | --- | --- |
| **A. Authentication** | **Needs Fixes** | `AUD-013`, `AUD-014`, `AUD-022`, `AUD-036` | Sign-in/sign-up/forgot-password work structurally, but `ensureProfile` has race/error gaps, `/reset-password` lacks recovery session check, `_authenticated` disables SSR & pings `getUser()` per entry, and sign-out logic is duplicated across 3 files. |
| **B. File Upload** | **Needs Fixes** | `AUD-004`, `AUD-009`, `AUD-010`, `AUD-011`, `AUD-012`, `AUD-020`, `AUD-035` | Single-file and drag/drop work for small files, but TS fails on `directory=""`, cancellation races during `JSZip`, 2 GB limit OOMs mobile RAM, duplicate filenames in one batch overwrite in ZIP, and clipboard copy lacks `try/catch`. |
| **C. Folder & ZIP Management** | **Needs Fixes** | `AUD-010`, `AUD-011`, `AUD-024`, `AUD-033` | `normalizeRelPath` strips `..`, `FileTree` displays hierarchy cleanly, but duplicate paths in one pick collide, folder root name isn't sanitized for storage path, empty folders dropped via DnD are silently skipped, and main-thread DEFLATE freezes UI. |
| **D. File Download** | **Needs Fixes** | `AUD-001`, `AUD-010`, `AUD-015`, `AUD-023`, `AUD-027`, `AUD-032`, `AUD-034`, `AUD-038` | Lookup, countdown, QR/link sharing, and legacy manifest fallback exist, but `fetchVerifiedBlob` buffers full files in RAM, JSON heuristic has false positives, `download_count` update is racy/insecure, PDF iframe can render untrusted content, and `HMX8D4KQ2` without hyphen isn't normalized. |
| **E. Dashboard & History** | **Needs Fixes** | `AUD-005`, `AUD-006`, `AUD-007`, `AUD-018`, `AUD-019`, `AUD-021`, `AUD-024` | Stats and cards render cleanly, but deleted transfers remain listed and can be "extended" to active, Dashboard delete has no confirmation, no search/filter in Transfers, 1s timers re-render whole pages, and `/profile` menu link 404s. |
| **F. Database (Postgres)** | **Critical Gaps** | `AUD-001`, `AUD-006`, `AUD-008`, `AUD-019`, `AUD-030` | `transfers` RLS allows anonymous listing of all active rows and arbitrary `UPDATE` of any column, `INSERT` allows `user_id` spoofing, missing `CHECK` constraints, unused `uploader_ip`, and missing composite indexes. |
| **G. Supabase Integration** | **Critical Gaps** | `AUD-002`, `AUD-003`, `AUD-026`, `AUD-027`, `AUD-040` | Storage bucket allows anyone to read/list all objects and upload unconstrained paths/sizes; bucket DDL is missing from migrations; `expire-transfers` is unauthenticated; `requireSupabaseAuth` is dead code. |
| **H. UI/UX & Mobile** | **Needs Fixes** | `AUD-005`, `AUD-023`, `AUD-029`, `AUD-032` | Clean dark/light glassmorphic styling, but `Toaster` ignores light mode, `xs:inline` hides "Sign In" text on mobile, `background-attachment: fixed` hurts mobile scroll, PDF iframe fails on mobile browsers, and form labels lack `htmlFor`. |
| **I. Build & Dependencies** | **Failing** | `AUD-004`, `AUD-017`, `AUD-025`, `AUD-028`, `AUD-037` | `tsc --noEmit` fails (3 errors), `eslint .` fails (313 problems), zero automated tests, 46 unused UI files + ~30 unused packages, duplicate 748 KB PNGs, and Vite 8/Rolldown cannot load `.node` from `/storage/emulated/0` on Android. |

---

## 5. Master Finding Summary (All 41 Items)

| ID | Severity | Area | Short Title | Primary File(s) |
| --- | --- | --- | --- | --- |
| `AUD-001` | **P0** | Security / DB | Open `transfers` SELECT & UPDATE RLS lets anyone list & tamper with active transfers | `supabase/migrations/20260722160124_*.sql` |
| `AUD-002` | **P0** | Security / Storage | Wide-open `transfers` Storage policies allow bucket listing, expired reads & arbitrary uploads | `supabase/migrations/20260722160158_*.sql`, `20260723032946_*.sql` |
| `AUD-003` | **P0** | Security / API | Unauthenticated `/api/public/hooks/expire-transfers` + marks deleted on failed/partial cleanup | `src/routes/api/public/hooks/expire-transfers.ts` |
| `AUD-004` | **P1** | Build / TS | `tsc --noEmit` fails with 3 TypeScript errors | `src/routes/__root.tsx`, `src/routes/upload.tsx` |
| `AUD-005` | **P1** | Routing / UI | Account menu links to non-existent `/profile` (404); `MenuLink` bypasses typed routes | `src/components/Nav.tsx` |
| `AUD-006` | **P1** | Data Consistency | Deleted transfers (`status = 'deleted'`) appear in UI and can be "extended" to active | `src/lib/transfers.ts`, `dashboard.tsx`, `transfers.tsx` |
| `AUD-007` | **P1** | Data Integrity | `deleteTransfer` ignores storage removal errors, orphans legacy files, no Dashboard confirm | `src/lib/transfers.ts`, `dashboard.tsx`, `20260812155458_*.sql` |
| `AUD-008` | **P1** | Security / DB | `transfers` INSERT `WITH CHECK (true)` allows `user_id` spoofing & missing `CHECK` constraints | `supabase/migrations/20260722160124_*.sql` |
| `AUD-009` | **P1** | Upload / Race | `cancelUpload` does not abort `JSZip` or pre-XHR async steps; new upload races with old | `src/routes/upload.tsx` |
| `AUD-010` | **P1** | Perf / Mobile | Full-blob RAM buffering (`JSZip` + `response.blob()`) up to 2 GB crashes mobile browsers | `src/routes/upload.tsx`, `src/routes/download.tsx` |
| `AUD-011` | **P1** | Upload / Files | Intra-batch duplicate filenames overwrite in ZIP; un-sanitized names/roots in storage path | `src/routes/upload.tsx`, `src/lib/folder-transfer.ts` |
| `AUD-012` | **P1** | Upload / Errors | `ResultView.copy` lacks `try/catch` around `navigator.clipboard.writeText` | `src/routes/upload.tsx` |
| `AUD-013` | **P1** | Auth / Profile | `ensureProfile` lacks error handling, races on insert, no `auth.users` signup trigger | `src/hooks/use-auth.tsx`, `supabase/migrations/` |
| `AUD-014` | **P1** | Auth / Security | `/reset-password` does not verify recovery session or parse link error params | `src/routes/reset-password.tsx` |
| `AUD-015` | **P1** | Download / Safety | Download JSON heuristic false positives, strict size check, racy count, untrusted PDF iframe | `src/routes/download.tsx` |
| `AUD-016` | **P1** | Security / Claims | Landing page falsely claims "End-to-end encrypted" & no cron exists for auto-expiry | `src/routes/index.tsx`, `supabase/migrations/` |
| `AUD-017` | **P2** | Build / Lint | `eslint .` fails with 313 problems (7 non-Prettier errors, 8 warnings, 298 formatting) | `download.tsx`, `upload.tsx`, `previewAuthStorage.ts`, `eslint.config.js` |
| `AUD-018` | **P2** | Perf / React | 1-second `setInterval` on parent pages forces full-tree re-renders every second | `dashboard.tsx`, `transfers.tsx`, `download.tsx` |
| `AUD-019` | **P2** | Perf / DB | Unpaginated `select("*")` in `fetchMyTransfers` + missing composite/partial DB indexes | `src/lib/transfers.ts`, `dashboard.tsx`, `supabase/migrations/` |
| `AUD-020` | **P2** | Upload / Metrics | Bundle upload speed/ETA mixes compression time with upload & compressed vs raw size | `src/routes/upload.tsx` |
| `AUD-021` | **P2** | UI / Mutations | No in-flight disable state on `TransferCard` delete/extend; `refetch()` vs `invalidateQueries` | `src/components/TransferCard.tsx`, `dashboard.tsx`, `transfers.tsx` |
| `AUD-022` | **P2** | Auth / Routing | `_authenticated` disables SSR & calls `getUser()` on entry; sign-out duplicated 3 ways | `src/routes/_authenticated/route.tsx`, `settings.tsx`, `Nav.tsx`, `use-auth.tsx` |
| `AUD-023` | **P2** | UI / Mobile | Hardcoded dark `Toaster`, invalid `xs:inline` class, `background-attachment: fixed`, 1s revoke | `__root.tsx`, `Nav.tsx`, `styles.css`, `download.tsx` |
| `AUD-024` | **P2** | UI / UX Gaps | Transfers page lacks search/filter; upload lacks per-file removal & empty-dir feedback | `src/routes/_authenticated/transfers.tsx`, `src/routes/upload.tsx` |
| `AUD-025` | **P2** | Deps / Assets | 46 unused UI files + ~30 unused npm packages; duplicate 748 KB PNG logo/favicon | `package.json`, `src/components/ui/*`, `public/*` |
| `AUD-026` | **P2** | Config / Deploy | `.env` not in `.gitignore`; browser `process.env` fallback; missing bucket DDL; SSR global error var | `.gitignore`, `client.ts`, `error-capture.ts`, `supabase/migrations/` |
| `AUD-027` | **P2** | Security / Dead Code | `requireSupabaseAuth` middleware unused while `attachSupabaseAuth` runs globally | `src/integrations/supabase/auth-middleware.ts`, `src/start.ts` |
| `AUD-028` | **P2** | Build / Env | `npm audit` fails (`ENOLOCK` vs `bun.lock`); Vite 8 Rolldown blocked on Android `/storage/emulated/0` | `package.json`, `bun.lock`, `bunfig.toml` |
| `AUD-029` | **P3** | Accessibility | Dropdown lacks `aria-expanded`/Escape; auth inputs lack `htmlFor`/`id`; div dropzone | `Nav.tsx`, `signin.tsx`, `signup.tsx`, `forgot-password.tsx`, `reset-password.tsx`, `upload.tsx` |
| `AUD-030` | **P3** | DB Hygiene | Unused `uploader_ip` column; `download_history` lacks `transfer_code` index; missing `updated_at` | `supabase/migrations/*.sql` |
| `AUD-031` | **P3** | Duplication | `createSupabaseFetch` x3, clipboard/share x2, transfer handlers x2, password eye toggle x3 | `src/integrations/supabase/*`, `TransferCard.tsx`, `upload.tsx`, etc. |
| `AUD-032` | **P3** | UX / Routing | `ErrorComponent` uses `<a href="/">`; `/download` keeps stale state when navigating to bare `/download` | `src/routes/__root.tsx`, `src/routes/download.tsx` |
| `AUD-033` | **P3** | Code Quality | `buildTree` uses linear `.find()` and creates empty node on `""` path | `src/lib/folder-transfer.ts` |
| `AUD-034` | **P3** | Utilities | `formatBytes` returns `"NaN undefined"` for `<0` or `0<x<1`; `normalizeCode` misses `HMX8D4KQ2` | `src/lib/format.ts`, `src/routes/download.tsx` |
| `AUD-035` | **P3** | Dead Code | Unused `failed` state in `upload.tsx`; unused `contentLength` in `download.tsx` | `src/routes/upload.tsx`, `src/routes/download.tsx` |
| `AUD-036` | **P3** | Auth Consistency | Name min length mismatch (`settings` vs `signup`); email regex duplicated 3 times | `settings.tsx`, `signup.tsx`, `signin.tsx`, `forgot-password.tsx` |
| `AUD-037` | **INFO** | QA / Testing | Zero automated unit, integration, or E2E tests | `package.json` |
| `AUD-038` | **INFO** | Legacy Support | Legacy `__hmx_manifest.json` download path kept only for historical transfers | `src/routes/download.tsx`, `src/lib/folder-transfer.ts` |
| `AUD-039` | **INFO** | Security | 6-char code ($32^6 \approx 1.07\times 10^9$) is adequate for personal use only once enumeration is fixed | `supabase/migrations/20260722160124_*.sql` |
| `AUD-040` | **INFO** | Supabase | `.env` holds publishable client vars; `SUPABASE_SERVICE_ROLE_KEY` must come from host env | `.env`, `src/integrations/supabase/client.server.ts` |
| `AUD-041` | **INFO** | Deployment | Nitro defaults to `cloudflare` target via `@lovable.dev/vite-tanstack-config` | `vite.config.ts` |

---

## 6. Cross-Reference to Companion Audit Reports

- Security vulnerabilities & remediations: [SECURITY_AUDIT.md](./SECURITY_AUDIT.md)
- Bugs, TS/lint failures & runtime errors: [BUGS_AND_ERRORS.md](./BUGS_AND_ERRORS.md)
- Database schema, migrations, RLS & Supabase integration: [DATABASE_AND_SUPABASE_AUDIT.md](./DATABASE_AND_SUPABASE_AUDIT.md)
- Performance, memory & mobile Chrome compatibility: [PERFORMANCE_AUDIT.md](./PERFORMANCE_AUDIT.md)
- Build toolchain, dependencies & config audit: [BUILD_AND_DEPENDENCY_AUDIT.md](./BUILD_AND_DEPENDENCY_AUDIT.md)
- Prioritized implementation roadmap: [RECOMMENDED_FIXES.md](./RECOMMENDED_FIXES.md)
