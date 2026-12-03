# HMX Share — Bugs & Errors Audit

**Audit Date:** 2026-12-02  
**Scope:** Confirmed bugs, TypeScript & ESLint errors, broken navigation, race conditions, runtime exceptions, error-handling gaps, and logic defects across `src/`.

*(Note: Security/DB/Storage policy defects `AUD-001`, `AUD-002`, `AUD-008`, `AUD-016` and deleted-transfer/deletion data-integrity bugs `AUD-006`, `AUD-007` are documented in full in [SECURITY_AUDIT.md](./SECURITY_AUDIT.md) and [DATABASE_AND_SUPABASE_AUDIT.md](./DATABASE_AND_SUPABASE_AUDIT.md). `AUD-003`'s functional/data-loss defect is included below alongside all application bugs.)*

---

## 1. Critical & High Bugs (P0 / P1)

### AUD-003 (Functional / Data Integrity Aspect) — `expire-transfers` Marks Rows Deleted Even on Storage Error & Orphans Legacy Manifest Files

1. **Issue ID:** `AUD-003`
2. **Severity:** `P0` — Critical
3. **Feature affected:** Transfer expiration & storage cleanup
4. **Exact file path:** `src/routes/api/public/hooks/expire-transfers.ts`
5. **Line number / section:** Lines `11-31`
6. **Actual evidence:**
   ```ts
   const paths = due.map((r) => r.storage_path);
   const { error: rmErr } = await supabaseAdmin.storage
     .from("transfers")
     .remove(paths);
   if (!rmErr) deletedFiles = paths.length;

   const ids = due.map((r) => r.id);
   await supabaseAdmin
     .from("transfers")
     .update({ status: "deleted" })
     .in("id", ids);
   ```
7. **Root cause:** `update({ status: "deleted" })` executes unconditionally even when `rmErr` is truthy, ignores the DB update's returned `{ error }`, and assumes one file per transfer (`storage_path` only), missing `${code}/files/*` for legacy manifest transfers.
8. **Expected behavior:** Only mark transfers `'deleted'` after verifying their storage objects (including legacy manifest child objects) were successfully removed, and fail loudly if DB update fails.
9. **Actual behavior:** Storage deletion errors leave `deletedFiles = 0` while still marking every row `'deleted'`, permanently orphaning objects in Supabase Storage with no further cleanup attempts.
10. **User impact:** Silent storage bloat / quota exhaustion and misleading `{ ok: true }` responses.
11. **Recommended solution:** List/remove all objects under `${code}/` prefixes (or verify per-path removal), check `rmErr` and DB `update` error before marking `'deleted'`, and batch large arrays.

---

### AUD-004 — TypeScript Compilation Fails (`tsc --noEmit` Exits With Code 2)

1. **Issue ID:** `AUD-004`
2. **Severity:** `P1` — High
3. **Feature affected:** Root error boundary & folder upload input
4. **Exact file path:** `src/routes/__root.tsx`, `src/routes/upload.tsx`
5. **Line number / section:** `__root.tsx:39, 98`; `upload.tsx:448-451`
6. **Actual evidence:** Running `node ./node_modules/typescript/bin/tsc --noEmit` produced:
   - `src/routes/__root.tsx:98:3 - error TS2322`: `errorComponent: ErrorComponent` fails because `ErrorComponent` types `{ error: Error; reset: () => void }`, whereas `@tanstack/react-router`'s `ErrorComponentProps` types `error: unknown`.
   - `src/routes/upload.tsx:448:19 - error TS2578`: `Unused '@ts-expect-error' directive` (React 19 `@types/react` now includes `webkitdirectory`).
   - `src/routes/upload.tsx:450:19 - error TS2322`: `Property 'directory' does not exist on type 'DetailedHTMLProps<InputHTMLAttributes<HTMLInputElement>, HTMLInputElement>'` (`mozdirectory=""` on line 451 is also non-standard).
7. **Root cause:** Router/React type upgrades (`@tanstack/react-router` v1.170+, `@types/react` v19.2.0) drifted out of sync with component annotations and `@ts-expect-error` placement.
8. **Expected behavior:** `tsc --noEmit` exits `0` with zero errors.
9. **Actual behavior:** TypeScript check fails with 3 errors across 2 files (`TSC_EXIT:2`).
10. **User impact:** CI/typecheck gates fail; `ErrorComponent` also falsely assumes `error` is always an `Error` instance at runtime.
11. **Reproduction steps:** Run `npx tsc --noEmit` (or `node ./node_modules/typescript/bin/tsc --noEmit`).
12. **Recommended solution:** Import `type { ErrorComponentProps }` from `@tanstack/react-router` in `__root.tsx`; pass `{...({ directory: "", mozdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}` or remove redundant non-standard attributes in `upload.tsx` and drop the unused `@ts-expect-error`.

---

### AUD-005 — Broken `/profile` Navigation Link Causes 404 Page Not Found

1. **Issue ID:** `AUD-005`
2. **Severity:** `P1` — High
3. **Feature affected:** Authenticated account menu navigation
4. **Exact file path:** `src/components/Nav.tsx`
5. **Line number / section:** Lines `88-90` and `111-131`
6. **Actual evidence:**
   ```tsx
   <MenuLink to="/profile" onClick={() => setOpen(false)}>
     Profile
   </MenuLink>
   ```
   And `src/routeTree.gen.ts:92-105` defines only `/`, `/download`, `/forgot-password`, `/reset-password`, `/signin`, `/signup`, `/upload`, `/dashboard`, `/downloads`, `/settings`, `/transfers`, `/api/public/hooks/expire-transfers`.
7. **Root cause:** `MenuLink` accepts `to: string` (instead of TanStack Router's strongly typed `LinkProps["to"]`), hiding the invalid `/profile` route from TypeScript while profile editing actually lives at `/settings`.
8. **Expected behavior:** Every link in the account dropdown navigates to a valid route (e.g., `/settings` or a dedicated `/profile` route).
9. **Actual behavior:** Clicking "Profile" in the top-right account menu navigates to `/profile`, which renders the 404 `NotFoundComponent`.
10. **User impact:** Dead-end 404 screen for every signed-in user clicking "Profile".
11. **Reproduction steps:** Sign in -> click account menu in navbar -> click `Profile`.
12. **Recommended solution:** Remove the broken `/profile` `MenuLink` (since `/settings` already holds Profile + Password) or point it to `/settings`, and type `to` in `MenuLink` (as well as `AppShell`, `ActionCard`, `QuickAction`) using TanStack Router's typed `LinkProps["to"]`.

---

### AUD-009 — Cancelling Upload Does Not Abort `JSZip` or Pre-XHR Async Steps (Concurrency Race Condition)

1. **Issue ID:** `AUD-009`
2. **Severity:** `P1` — High
3. **Feature affected:** File & folder upload cancellation
4. **Exact file path:** `src/routes/upload.tsx`
5. **Line number / section:** Lines `242-248`, `263-399`
6. **Actual evidence:**
   ```ts
   const cancelUpload = () => {
     cancelledRef.current = true;
     xhrRef.current?.abort();
     xhrRef.current = null;
     setPhase("picked");
     setProgress(0);
   };
   ```
   - `startUpload()` sets `cancelledRef.current = false` on line `266`.
   - Between lines `273` (`generate_transfer_code` RPC), `327-349` (`zip.generateAsync`), and `354-357` (`createSignedUploadUrl`), `cancelledRef.current` is **not** checked before calling `createSignedUploadUrl` or `putBlob` (for single files, lines `273-290` have **zero** `cancelledRef.current` checks!).
7. **Root cause:** `JSZip.generateAsync` has no abort hook, `cancelUpload` immediately flips UI back to `"picked"`, and `startUpload` uses a mutable boolean `cancelledRef` rather than a per-attempt token/generation ID.
8. **Expected behavior:** Cancelling at any stage (RPC, ZIP compression, signing, or XHR PUT) permanently aborts that upload attempt without allowing it to finish or collide with a restarted upload.
9. **Actual behavior:**
   - Cancelling a single-file upload during `generate_transfer_code` or `createSignedUploadUrl` still executes `putBlob` and `transfers.insert` in the background, abruptly flipping the UI to `"done"`.
   - Cancelling a bundle upload during `JSZip.generateAsync` leaves compression running; if the user clicks "Upload" again, line `266` resets `cancelledRef.current = false`, so the *cancelled* `generateAsync` resumes at line `350` and uploads concurrently alongside the new upload!
10. **User impact:** Phantom uploads, wasted mobile bandwidth/CPU, and duplicate uploads.
11. **Reproduction steps:** Pick a medium/large folder -> click Upload -> click Cancel while ZIP progress `< 20%` -> immediately click Upload again -> two uploads proceed concurrently.
12. **Recommended solution:** Replace `cancelledRef` boolean with an incrementing `uploadRunIdRef` (and an `AbortController` passed to async checks), check `runId === uploadRunIdRef.current` after *every* `await`, and disable re-starting until the active run settles (or ignore stale runs completely).

---

### AUD-011 — Duplicate Filenames Collide in ZIPs & Unsanitized Names Break Storage Paths

1. **Issue ID:** `AUD-011`
2. **Severity:** `P1` — High
3. **Feature affected:** Multi-file / folder upload & storage path construction
4. **Exact file path:** `src/routes/upload.tsx`, `src/lib/folder-transfer.ts`
5. **Line number / section:** `upload.tsx:186-218, 283, 329-332, 353`; `folder-transfer.ts:23-31`
6. **Actual evidence:**
   - `setPicked` (lines `192-202`) checks `existing` (from `itemsRef.current`) using `topOf(it.relPath)` **only against previously picked items**, not against duplicates within the incoming `list`.
   - `upload.tsx:329-332`: `items.forEach((it, i) => { const rel = paths[i]; if (rel) zip.file(rel, it.file); });` — duplicate `rel` paths overwrite earlier files inside the ZIP while `items.length` and `totalSize` still count both.
   - `upload.tsx:283`: `const storagePath = `${code}/${f.name}`;` (single file) and `upload.tsx:353`: `const storagePath = `${code}/${bundleName}`;` (`bundleName = `${root || "hmx-bundle"}.zip``) do **not** sanitize `f.name` or `root`.
7. **Root cause:** Missing intra-batch deduplication and missing storage-key sanitization on upload (even though `download.tsx:48` implements `sanitizeFileName`).
8. **Expected behavior:** Duplicate filenames within one selection (common on mobile gallery pickers, e.g. `image.jpg` from different folders) should be disambiguated or warned consistently; storage object keys should be sanitized for Supabase Storage URL/S3 key safety.
9. **Actual behavior:** Second file silently overwrites first in the ZIP while UI reports wrong file count/size; filenames or folder names containing `#`, `?`, `%`, or non-URL-safe characters can fail signed upload/download or corrupt storage paths.
10. **User impact:** Silent data loss (missing file inside downloaded ZIP) or cryptic `Upload failed (400)` errors.
11. **Recommended solution:** Deduplicate `relPath`s across the entire merged batch (e.g. suffixing `(1)`, `(2)` or skipping with warning) and sanitize storage object keys using an ASCII/URL-safe sanitizer while preserving the display `file_name` in Postgres.

---

### AUD-012 — Unhandled Promise Rejection in `ResultView.copy` on Clipboard Failure

1. **Issue ID:** `AUD-012`
2. **Severity:** `P1` — High
3. **Feature affected:** Post-upload share screen (`/upload` `ResultView`)
4. **Exact file path:** `src/routes/upload.tsx`
5. **Line number / section:** Lines `668-671`
6. **Actual evidence:**
   ```ts
   const copy = async (text: string, label: string) => {
     await navigator.clipboard.writeText(text);
     toast.success(`${label} copied`);
   };
   ```
7. **Root cause:** Unlike `TransferCard.tsx:37-44`, `ResultView.copy` omits `try/catch` around `navigator.clipboard.writeText`.
8. **Expected behavior:** Failed clipboard writes show `toast.error("Copy failed")` (or fallback) cleanly.
9. **Actual behavior:** Throws an unhandled promise rejection when Clipboard API is blocked (non-HTTPS dev origins, restricted WebViews, or denied permission).
10. **User impact:** Silent button failure + unhandled rejection telemetry noise.
11. **Recommended solution:** Wrap `navigator.clipboard.writeText(text)` in `try/catch` with `toast.error("Copy failed")`, matching `TransferCard.tsx`.

---

### AUD-013 — `ensureProfile` Races on Concurrent Calls & Swallows/Misses Errors

1. **Issue ID:** `AUD-013`
2. **Severity:** `P1` — High
3. **Feature affected:** Authentication & user profile loading
4. **Exact file path:** `src/hooks/use-auth.tsx`
5. **Line number / section:** Lines `31-55`, `62-95`
6. **Actual evidence:**
   - `ensureProfile` checks `select(...).maybeSingle()` then `insert(...)` without checking `{ error }` or using `upsert(..., { onConflict: "id", ignoreDuplicates: true })`.
   - Line `88`: `ensureProfile(session.user).then(...)` has no `.catch(...)`.
   - Line `65-76`: Both `onAuthStateChange` and `getSession()` run on mount; `useEffect` disables `react-hooks/exhaustive-deps` at line `94` (`[userId]` instead of `session?.user`).
7. **Root cause:** Client-side lazy profile creation without a database `auth.users` trigger or conflict-safe upsert.
8. **Expected behavior:** Profiles should be created atomically on signup (DB trigger) and fetched/upserted safely with proper error handling.
9. **Actual behavior:** Concurrent calls can hit a primary-key duplicate error (`23505`), causing `created` to be `null` and setting `profile` to `null`; transient DB errors trigger unhandled rejections.
10. **User impact:** Missing display name / greeting fallback (`"Hi, there"`) and profile update confusion.
11. **Recommended solution:** Add an `ON CONFLICT (id) DO NOTHING` or `upsert` in `ensureProfile` (with `.catch()`), and add a PostgreSQL `AFTER INSERT ON auth.users` trigger to create `public.profiles` reliably server-side.

---

### AUD-015 (Functional & Integrity Aspects) — Download Verification False Positives, Dead Variable, and Non-Atomic Count State

1. **Issue ID:** `AUD-015`
2. **Severity:** `P1` — High
3. **Feature affected:** File download & preview (`/download`)
4. **Exact file path:** `src/routes/download.tsx`
5. **Line number / section:** Lines `74-76`, `86-127`, `244-262`
6. **Actual evidence:**
   - Line `99`: `const contentLength = Number(response.headers.get("content-type") ...)` — actually `response.headers.get("content-length")` is parsed and **never used**.
   - Lines `105-116`: If a non-`.json` file is served with `application/json` content-type, any JSON containing `error`/`message`/`code` **or invalid JSON** throws `"Download failed. The file could not be retrieved."`.
   - Lines `123-125`: `if (expectedHasContent && blob.size !== expectedSize) throw ...` — fails if an intermediary proxy/CDN transparently alters/re-encodes content or if DB `file_size` mismatches storage size.
   - Lines `245-249`: Uses `download_count: transfer.download_count + 1` client-side without updating local `transfer` state, so clicking Download twice sends the same count twice (and races across concurrent downloaders).
7. **Root cause:** Manual client-side verification & non-atomic counter increment.
8. **Expected behavior:** Reliable download delivery without buffering/corrupting valid files, plus atomic server-side download count increments.
9. **Actual behavior:** Legitimate text/config files can fail download verification; repeat or concurrent downloads lose count increments; `.then(() => {})` silently drops DB errors.
10. **Recommended solution:** Let the browser download single files directly via signed URL (`{ download: sanitizeFileName(...) }`), remove the error-prone JSON body heuristic when `response.ok` is true, and move `download_count` increment to an atomic Postgres RPC.

---

## 2. Medium & Low Bugs (P2 / P3)

### AUD-017 — ESLint Fails With 313 Problems (7 Non-Prettier Errors, 8 Warnings, 298 Formatting Errors)

1. **Issue ID:** `AUD-017`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Code quality & linting pipeline
4. **Exact file path:** `src/routes/download.tsx`, `src/routes/upload.tsx`, `src/integrations/supabase/previewAuthStorage.ts`, `src/hooks/use-auth.tsx`, `src/components/ui/*.tsx`
5. **Line number / section:**
   - `src/routes/download.tsx:50` (`no-control-regex`: `\u0000-\u001F` in regex literal)
   - `src/routes/upload.tsx:69, 80, 95, 98, 237` (`@typescript-eslint/no-explicit-any` x5)
   - `src/routes/upload.tsx:229` (unused `eslint-disable-next-line react-hooks/exhaustive-deps`)
   - `src/integrations/supabase/previewAuthStorage.ts:38` (`prefer-const` on `let timer`)
   - `src/hooks/use-auth.tsx:124` + 6 `src/components/ui/*.tsx` files (`react-refresh/only-export-components` warnings)
   - 298 `prettier/prettier` errors across 23 files
6. **Actual evidence:** `node ./node_modules/eslint/bin/eslint.js .` exited with code `1` (`✖ 313 problems (305 errors, 8 warnings)`).
7. **Root cause:** Unformatted files plus explicit `any`, control-character regex literal, and `let` instead of `const`.
8. **Expected behavior:** `npm run lint` passes cleanly with zero errors.
9. **Actual behavior:** `npm run lint` fails immediately.
10. **User impact:** Real lint bugs (like `no-explicit-any` and `no-control-regex`) get buried under Prettier noise.
11. **Recommended solution:** Fix the 7 non-Prettier lint errors (`upload.tsx` `FileSystemEntry` types, `download.tsx` control-char sanitization without regex literal, `previewAuthStorage.ts` `timer` ref/const) and run `npm run format` (excluding generated/markdown files if appropriate).

---

### AUD-020 — Upload Speed, ETA, and Byte Counter Are Inaccurate for Bundle Uploads

1. **Issue ID:** `AUD-020`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Folder / multi-file upload progress UI
4. **Exact file path:** `src/routes/upload.tsx`
5. **Line number / section:** Lines `242-248`, `277`, `341-371`
6. **Actual evidence:** `startTime` is captured at line `277` *before* `JSZip.generateAsync` runs; line `364` computes `elapsed = (Date.now() - startTime) / 1000` using that pre-ZIP timestamp, while `bps` divides compressed `loaded` by `elapsed`, and `uploadedBytes` (line `368`) reports scaled *uncompressed* `totalSize`. Also `cancelUpload()` (lines `242-248`) does not reset `speed`, `remaining`, `uploadedBytes`, `currentFile`, or `currentPct`.
7. **Root cause:** Reusing single-phase `startTime` and mixing compressed vs uncompressed sizes.
8. **Expected behavior:** Network upload speed/ETA should start timing when `putBlob` begins, and `cancelUpload` should reset all progress metrics.
9. **Actual behavior:** Displayed speed underreports true network throughput and displays stale speed/ETA from earlier runs during ZIP compression.
10. **Recommended solution:** Capture `uploadStartTime = Date.now()` right before `putBlob`, clear `speed`/`remaining` during ZIP phase, and reset all progress metrics in `cancelUpload()`.

---

### AUD-021 — Missing Pending/Disabled State on `TransferCard` Actions & Local `refetch()` Instead of Cache Invalidation

1. **Issue ID:** `AUD-021`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Dashboard & My Transfers mutations (`Delete`, `Extend expiry`)
4. **Exact file path:** `src/components/TransferCard.tsx`, `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`
5. **Line number / section:** `TransferCard.tsx:109-115, 145-152`; `dashboard.tsx:95-112`; `transfers.tsx:86-105`
6. **Actual evidence:** `onDelete` and `onExtend` buttons have no `disabled` / loading state while awaiting Supabase, and callers run `refetch()` instead of `queryClient.invalidateQueries({ queryKey: ["my-transfers"] })`.
7. **Recommended solution:** Track per-card busy state (or `useMutation`) to disable buttons during flight, and invalidate React Query caches consistently.

---

### AUD-022 — `_authenticated` Guard Disables SSR, Makes Live `getUser()` Calls, and Sign-Out Logic Is Fragmented

1. **Issue ID:** `AUD-022`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Protected routes & sign-out flow
4. **Exact file path:** `src/routes/_authenticated/route.tsx`, `src/routes/_authenticated/settings.tsx`, `src/components/Nav.tsx`, `src/hooks/use-auth.tsx`
5. **Line number / section:** `_authenticated/route.tsx:4-11`; `settings.tsx:64-69`; `Nav.tsx:18-24`; `use-auth.tsx:114-117`
6. **Actual evidence:** `_authenticated/route.tsx` sets `ssr: false` and calls `supabase.auth.getUser()` inside `beforeLoad` (fires a network request to GoTrue on route entry, redirecting to `/signin` even on transient network errors). Meanwhile `Nav.tsx`, `settings.tsx`, and `use-auth.tsx` each implement different sign-out sequences (`/` vs `/signin` redirect; clearing `queryClient` vs not clearing it).
7. **Recommended solution:** Centralize `signOut` (clearing `queryClient` + `supabase.auth.signOut()` + consistent redirect) inside `useAuth()` or a shared helper, and check `getSession()` or distinguish network error vs unauthenticated in `beforeLoad`.

---

### AUD-023 — UI/Theme/Mobile Defects: Dark-Only `Toaster`, Invalid `xs:inline` Class, Mobile Scroll Jank, Short Object-URL Revoke

1. **Issue ID:** `AUD-023`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Theme, mobile navbar, global background, file download trigger
4. **Exact file path:** `src/routes/__root.tsx`, `src/components/Nav.tsx`, `src/styles.css`, `src/routes/download.tsx`
5. **Line number / section:** `__root.tsx:128` (`<Toaster theme="dark" ... />`); `Nav.tsx:57` (`className="hidden xs:inline sm:inline"`); `styles.css:97` (`background-attachment: fixed`); `download.tsx:138` (`setTimeout(..., 1000)`).
6. **Actual evidence:**
   - `Toaster` is hardcoded `theme="dark"` even when `ThemeToggle` sets `.light` on `<html>`.
   - Tailwind v4 default theme has no `xs` breakpoint, so `hidden xs:inline sm:inline` hides `"Sign In"` text below `640px` (leaving an icon-only button on phones).
   - `background-attachment: fixed` on `body` causes severe repaint/scroll glitches on mobile Chrome & iOS Safari.
   - Revoking `URL.createObjectURL(blob)` after `1000ms` can cancel large file downloads on slower mobile devices before the OS download manager reads the blob.
7. **Recommended solution:** Sync `Toaster` theme with `"system"` or active theme state; replace `hidden xs:inline sm:inline` with `inline` (or `hidden sm:inline` deliberately with `aria-label`); remove `background-attachment: fixed` on mobile; increase `URL.revokeObjectURL` delay to `30_000`–`60_000` ms.

---

### AUD-024 — Missing Search/Filter in `TransfersPage` & Dropzone/Empty-Folder UX Gaps

1. **Issue ID:** `AUD-024`
2. **Severity:** `P2` — Medium
3. **Feature affected:** My Transfers management & Upload selection
4. **Exact file path:** `src/routes/_authenticated/transfers.tsx`, `src/routes/upload.tsx`
5. **Line number / section:** `transfers.tsx:24-63`; `upload.tsx:186-218, 220-230, 522-533`
6. **Actual evidence:** `TransfersPage` has only `active`/`expired`/`all` tabs (no search by filename or code); `UploadPage` only has `"Clear all"` (no way to remove a single accidentally added file from a multi-file bundle), and dropping an empty folder silently does nothing / shows `"That folder is empty"` without distinguishing partial empty folders.
7. **Recommended solution:** Add a simple client-side search input on `/transfers` and optional per-item removal (or clear warning) in `/upload`.

---

### AUD-029 — Accessibility Gaps (Dropdown ARIA, Unlinked Form Labels, Clickable `<div>`)

1. **Issue ID:** `AUD-029`
2. **Severity:** `P3` — Low
3. **Feature affected:** Keyboard & screen-reader accessibility
4. **Exact file path:** `src/components/Nav.tsx`, `src/routes/signin.tsx`, `src/routes/signup.tsx`, `src/routes/forgot-password.tsx`, `src/routes/reset-password.tsx`, `src/routes/upload.tsx`
5. **Line number / section:** `Nav.tsx:63-102` (missing `aria-expanded`, `aria-haspopup`, Escape handler); `signin.tsx:67-88` / `signup.tsx:103-155` / `forgot-password.tsx:64-72` / `reset-password.tsx:48-80` (`<label>` not linked via `htmlFor`/`id`); `upload.tsx:425-436` (clickable `<div>` without `role`/`tabIndex`/keyboard handler).
6. **Recommended solution:** Add `htmlFor`/`id` pairs on auth inputs, `aria-expanded` + Escape key handler on `Nav` menu, and rely on explicit `<button>` / accessible dropzone labeling.

---

### AUD-031 — Code Duplication Across Supabase Clients, Transfer Handlers, Clipboard/Share, and Auth Forms

1. **Issue ID:** `AUD-031`
2. **Severity:** `P3` — Low
3. **Feature affected:** Maintainability
4. **Exact file path:** `src/integrations/supabase/{client,client.server,auth-middleware}.ts`, `src/components/TransferCard.tsx`, `src/routes/upload.tsx`, `src/routes/_authenticated/{dashboard,transfers}.tsx`, `src/routes/{signin,signup,reset-password}.tsx`
5. **Actual evidence:** `isNewSupabaseApiKey` + `createSupabaseFetch` are duplicated verbatim in 3 Supabase files (auto-generated); `copy` + `share` helpers are duplicated between `TransferCard.tsx` and `upload.tsx`; `onDelete`/`onExtend` error-handling wrappers are duplicated in `dashboard.tsx` and `transfers.tsx`; password show/hide toggle is duplicated 3 times.
6. **Recommended solution:** Extract shared `copyText`/`shareTransfer` and mutation helpers into `src/lib/` (leave auto-generated Supabase files untouched unless regenerating).

---

### AUD-032 — `ErrorComponent` Uses Full-Reload `<a href="/">` & `/download` Keeps Stale Transfer State

1. **Issue ID:** `AUD-032`
2. **Severity:** `P3` — Low
3. **Feature affected:** Error boundary recovery & `/download` route navigation
4. **Exact file path:** `src/routes/__root.tsx`, `src/routes/download.tsx`
5. **Line number / section:** `__root.tsx:65-70`; `download.tsx:181, 199-202, 222`
6. **Actual evidence:** `ErrorComponent` renders `<a href="/">` instead of `<Link to="/">`; in `DownloadPage`, `useEffect` only runs `lookup(initialCode)` on initial mount (`[]`), so clicking the navbar `Download` link (`search={{ code: undefined }}`) while viewing a looked-up transfer leaves the previous `transfer` and `code` on screen.
7. **Recommended solution:** Sync `initialCode` changes in `DownloadPage` (clearing state when `initialCode` becomes `undefined`) and use `<Link to="/">` in `ErrorComponent` (fallback `<a>` only if router context fails).

---

### AUD-033 — `buildTree` Uses Linear `.find()` and Produces Blank Node for Empty Paths

1. **Issue ID:** `AUD-033`
2. **Severity:** `P3` — Low
3. **Feature affected:** Folder tree preview (`FileTree`)
4. **Exact file path:** `src/lib/folder-transfer.ts`
5. **Line number / section:** Lines `64-88`
6. **Actual evidence:** `node.children.find(...)` runs inside the inner path-segment loop (quadratic on flat folders with thousands of files), and empty `e.path` creates a blank-named file node.
7. **Recommended solution:** Skip empty `e.path` entries and index children with a `Map<string, TreeNode>` during construction.

---

### AUD-034 — `formatBytes` Breaks on Negative/Sub-1 Inputs & `normalizeCode` Misses Missing-Hyphen Codes

1. **Issue ID:** `AUD-034`
2. **Severity:** `P3` — Low
3. **Feature affected:** Byte formatting & transfer code normalization
4. **Exact file path:** `src/lib/format.ts`, `src/routes/download.tsx`
5. **Line number / section:** `format.ts:1-7`; `download.tsx:41-46`
6. **Actual evidence:** `formatBytes(-1)` computes `Math.log(-1)` -> `"NaN undefined"`; `formatBytes(0.5)` computes index `-1` -> `"0.50 undefined"`; `normalizeCode("HMX8D4KQ2")` (user omits hyphen) returns `"HMX8D4KQ2"` instead of `"HMX-8D4KQ2"`.
7. **Recommended solution:** Guard `if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";` and clamp `i >= 0` in `formatBytes`; in `normalizeCode`, handle `/^HMX([A-Z0-9]{6})$/` -> `HMX-$1`.

---

### AUD-035 — Dead State & Unused Variables (`failed` in `upload.tsx`, `contentLength` in `download.tsx`)

1. **Issue ID:** `AUD-035`
2. **Severity:** `P3` — Low
3. **Feature affected:** Upload & download pages
4. **Exact file path:** `src/routes/upload.tsx`, `src/routes/download.tsx`
5. **Line number / section:** `upload.tsx:157, 259, 598`; `download.tsx:99`
6. **Actual evidence:** `failed` is initialized to `0`, reset to `0`, and conditionally rendered on line `598`, but never incremented; `contentLength` on `download.tsx:99` is parsed and never read.
7. **Recommended solution:** Remove dead `failed` state and unused `contentLength` variable.

---

### AUD-036 — Inconsistent Name Validation & Duplicated Email Regex Across Auth Forms

1. **Issue ID:** `AUD-036`
2. **Severity:** `P3` — Low
3. **Feature affected:** Settings & Auth validation
4. **Exact file path:** `src/routes/_authenticated/settings.tsx`, `src/routes/signup.tsx`, `src/routes/signin.tsx`, `src/routes/forgot-password.tsx`
5. **Line number / section:** `settings.tsx:40` (allows 1-char name) vs `signup.tsx:42` (requires `>= 2` chars); email regex `/^\S+@\S+\.\S+$/` duplicated in `signin.tsx:39`, `signup.tsx:43`, `forgot-password.tsx:30`; `settings.tsx:42-45` doesn't sync `auth.users` `full_name` metadata.
6. **Recommended solution:** Extract shared validation helpers and enforce consistent `>= 2` character minimum for display names.
