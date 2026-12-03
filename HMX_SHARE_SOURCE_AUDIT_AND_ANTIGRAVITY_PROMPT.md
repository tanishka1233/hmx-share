# HMX Share — Source Code Audit (Static Review)

**Archive:** `hmx-share-main.zip.bak`  
**Extraction:** `/mnt/data/hmx-share-main`  
**Review date:** 2026-12-02  
**Project:** HMX Share  
**Stack identified:** TanStack Start, React 19, TypeScript, Vite 8, Supabase JS, PostgreSQL, Supabase Storage, Tailwind CSS 4, JSZip.

## 1. Scope and verification status

The archive passed ZIP integrity testing and was extracted successfully. Inventory found 125 archive entries and 97 TypeScript/TSX/SQL/CSS/JSON/TOML source/config files, approximately 9,396 lines across those files.

The review examined the application routes, upload and download workflows, authentication, Supabase clients, server routes, database migrations, generated database types, and project configuration. The `src/components/ui/` directory contains mostly generated Radix/shadcn-style UI primitives; these were inventoried but not individually audited line-by-line as business logic.

**Important limitation:** Dependency installation timed out. There is no installed `node_modules` directory, and no successful Vite build, TypeScript project check, ESLint run, browser test, Supabase integration test, or production deployment test was completed. This is therefore a source-based static audit, not proof of exploitability against the live Supabase project. The live project's actual RLS policies, bucket settings, API exposure, and deployed environment variables must be checked separately.

## 2. Executive summary

The most serious problems are in the Supabase authorization model:

1. The anonymous SELECT policy appears to expose every active transfer row, not just transfers whose code the visitor knows.
2. The Storage SELECT policy permits anonymous reads across the entire `transfers` bucket.
3. The anonymous UPDATE policy is not column-restricted and can permit modification of sensitive transfer metadata.
4. The expiry-cleanup HTTP endpoint invokes a service-role client without authenticating the caller.

These findings undermine the intended transfer-code privacy model and require priority attention before public production use.

The upload/download implementation also has reliability and mobile-memory risks, particularly around 2 GB files, browser-side ZIP generation, cancellation races, and cleanup after partial failures.

## 3. Findings

### P0 — Anonymous users can potentially enumerate active transfer records

**Evidence:** `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql`, policy `Anyone can read active transfers`.

The policy predicate is:

```sql
USING (status = 'active' AND expires_at > now());
```

It does not require the caller to know or supply a transfer code. Since the table grants SELECT to `anon`, an anonymous client may query all rows allowed by this policy, including transfer codes, filenames, sizes, storage paths, and metadata.

**Impact:** The comment says the code is needed to find a transfer, but the RLS policy does not enforce that. The code may be discoverable by querying the table.

**Recommended direction:** Do not expose the full `transfers` table to anonymous SELECT. Replace direct table reads with a narrowly scoped server-side lookup/RPC that accepts a code and returns only the minimum metadata needed for that transfer. Validate code format, expiry, status, and response fields server-side. Do not trust a client-side `.eq("transfer_code", code)` filter as an authorization boundary.

### P0 — Anonymous Storage SELECT is bucket-wide

**Evidence:** `supabase/migrations/20260723032946_028de627-ebbf-4809-b2a7-3cf7c2b04f59.sql`.

```sql
CREATE POLICY "Anyone can read transfers bucket"
ON storage.objects FOR SELECT TO anon, authenticated
USING (bucket_id = 'transfers');
```

This authorizes SELECT on every object row in the bucket for anonymous and authenticated roles. Depending on the Storage API operations enabled by this policy, anonymous users may list or retrieve objects without first proving possession of a transfer code.

**Impact:** Even if transfer-table lookup is restricted, a bucket-wide read policy can independently defeat the code-based privacy model.

**Recommended direction:** Remove broad anonymous bucket SELECT. Use private storage and server-issued short-lived signed download URLs only after the server verifies the transfer code, active status, expiry, and object path. Ensure the server does not sign arbitrary caller-supplied paths.

### P0 — Anonymous UPDATE policy can modify transfer metadata

**Evidence:** First migration, policy `Anyone can update active transfers`; table grants UPDATE to `anon, authenticated`.

```sql
USING (status = 'active' AND expires_at > now())
WITH CHECK (status = 'active');
```

The policy does not limit which columns may be updated. The client currently updates `download_count`, but the database policy is not restricted to that field. A caller may be able to modify fields such as `storage_path`, `transfer_code`, `file_name`, `expires_at`, `user_id`, `file_size`, or other metadata while satisfying the policy checks.

The later owner UPDATE policy is permissive too; PostgreSQL permissive policies are combined with OR semantics, so the broad earlier policy is not narrowed merely by adding an owner policy.

**Impact:** Transfer records can potentially be hijacked, reassigned, prolonged, hidden, or pointed at different storage objects. Authenticated users may also be able to insert arbitrary `user_id` values because the original INSERT policy uses `WITH CHECK (true)`.

**Recommended direction:** Remove anonymous UPDATE on the table. Do not implement download counting by allowing clients to update a whole row. Increment the count in a server-side RPC that only increments one counter for one valid active transfer. Restrict all owner mutations to explicit safe operations and validate ownership in SQL. Review INSERT so an authenticated caller cannot claim another user's `user_id`; derive ownership from `auth.uid()` server-side or enforce it in `WITH CHECK`.

### P1 — Public expiry endpoint has no caller authentication

**Evidence:** `src/routes/api/public/hooks/expire-transfers.ts`, lines 3–45.

The POST handler dynamically imports `supabaseAdmin`, which uses `SUPABASE_SERVICE_ROLE_KEY` and bypasses RLS. The handler performs cleanup without checking an authorization header, cron secret, signature, or trusted scheduler identity.

**Impact:** Anyone who can reach the route can trigger privileged database/storage cleanup work. It can be spammed to consume resources and cause unexpected cleanup execution.

**Recommended direction:** Require a strong server-only cron secret or authenticated scheduler signature. Compare secrets in constant time where practical. Return 401/403 for unauthorized requests. Never expose the service-role key to client code or logs.

### P1 — Cleanup marks rows deleted even when storage deletion fails

**Evidence:** `src/routes/api/public/hooks/expire-transfers.ts`, lines 18–30.

The code increments `deletedFiles` only when Storage removal succeeds, but it updates all selected transfer rows to `status = 'deleted'` regardless of whether removal failed. The update result is also not checked.

**Impact:** A failed Storage deletion can leave an orphaned object while the database marks the transfer deleted. The cleanup query then excludes rows with `status = 'deleted'`, so that object may never be retried.

**Recommended direction:** Only mark an object/transfer deleted after confirmed Storage deletion. Preserve a retryable state on failure, record the failure, check database update errors, and make cleanup idempotent. Consider per-object results rather than treating a batch as all-or-nothing.

### P1 — Upload can leave orphaned objects when database insert fails

**Evidence:** `src/routes/upload.tsx`, lines 279–320 and 325–390.

Both upload paths upload to Storage first and insert the `transfers` row afterward. If the upload succeeds but the database insert fails, the object remains without a corresponding transfer record.

**Impact:** Storage leakage and confusing upload failures.

**Recommended direction:** Add a server-controlled upload lifecycle: create a pending transfer record, issue a constrained upload authorization, finalize only after verified upload, and run a reconciliation job for abandoned pending uploads. On known failure, attempt cleanup and preserve enough state for retries.

### P1 — Large file download buffers the entire file in browser memory

**Evidence:** `src/routes/download.tsx`, `fetchVerifiedBlob()` lines 86–127 and `startDownload()` lines 230–268.

The download uses `response.blob()` and then creates an object URL for the complete file. The UI advertises a 2 GB upload limit.

**Impact:** A 2 GB file can exhaust browser memory, especially on Android phones and lower-memory devices. The upload side also creates a complete ZIP Blob in memory using JSZip, in addition to holding the original selected files.

**Recommended direction:** Prefer a direct browser navigation/download to a verified signed URL for normal files, where supported, rather than buffering the entire file in JS memory. For folder archives, use streaming/server-side archive generation or a chunked approach. Add practical per-device/browser limits and test on Android Chrome.

### P1 — Upload cancellation has asynchronous race windows

**Evidence:** `src/routes/upload.tsx`, lines 242–247 and 263–399.

`cancelUpload()` sets `cancelledRef` and aborts the current XHR. However, if cancellation occurs while awaiting `createSignedUploadUrl()` (or before the XHR is registered), the code can continue and start the upload after the user has cancelled. ZIP generation also cannot be stopped by simply returning from its progress callback; it continues until generation completes and is checked afterward.

**Impact:** A cancelled operation may continue consuming CPU/memory or may upload after the UI has returned to the picked state.

**Recommended direction:** Check the cancellation flag after every awaited stage and immediately before creating/starting an XHR. Use an AbortController or a shared cancellation token where the API supports it. Ensure cancellation cleanup and UI state transitions are deterministic.

### P1 — Legacy manifest download trusts unvalidated manifest paths and entries

**Evidence:** `src/routes/download.tsx`, `readManifest()` lines 141–153 and `buildLegacyManifestZip()` lines 155–175; `src/lib/folder-transfer.ts`, `fileStoragePath()` lines 15–30.

The manifest is parsed and only `version` and `files` array are checked. Individual entries are not validated for path type, safe path, file count, size bounds, duplicate paths, or aggregate size. `fileStoragePath()` normalizes the path for Storage lookup, but `zip.file(entry.path, fileBlob)` later uses the raw manifest path.

**Impact:** Malformed or malicious metadata can cause invalid archive paths, duplicate overwrites, excessive downloads/memory use, or unsafe archive contents for downstream extractors.

**Recommended direction:** Validate every entry with a strict schema. Reject absolute paths, drive prefixes, `..`, empty paths, control characters, duplicate normalized paths, non-finite/negative sizes, excessive file counts, and excessive aggregate size. Use the same normalized validated path for Storage lookup and ZIP entry creation.

### P1 — Transfer code generation lacks rate limiting and uses non-cryptographic randomness

**Evidence:** First migration, `generate_transfer_code()`.

The function uses PostgreSQL `random()` to choose six characters. There is no rate-limiting implementation visible in the repository for code generation, upload creation, or download lookup.

**Impact:** Public abuse can generate large numbers of transfers or attempt code discovery. The code space is finite; the broader table/bucket exposure is a more immediate issue, but brute-force resistance still needs attention.

**Recommended direction:** Generate codes using a cryptographically secure random source on the server/database, increase entropy if appropriate, enforce per-IP/account rate limits, and monitor failed lookups. Avoid trusting client-side throttling.

### P1 — Repository does not define the Storage bucket's security/size configuration

**Evidence:** `supabase/config.toml` contains only `project_id`; migrations define Storage object policies but do not show bucket creation or bucket-level file-size/MIME configuration.

**Impact:** The actual bucket may be configured manually in the Supabase dashboard, making the security and size behavior difficult to reproduce from source control.

**Recommended direction:** Document and version-control the bucket configuration where supported. Verify whether the bucket is private, its maximum file size, allowed MIME types, and whether public access is disabled.

### P2 — Download count updates are race-prone and errors are ignored

**Evidence:** `src/routes/download.tsx`, lines 244–249.

The browser writes `transfer.download_count + 1` based on the value it previously fetched. Concurrent downloads can overwrite each other's increments. The Promise result is ignored.

**Impact:** Counts become inaccurate and callers can potentially write arbitrary counter values due to the broad UPDATE policy.

**Recommended direction:** Replace with a server-side atomic increment operation that validates the transfer and changes only the counter.

### P2 — Auth/profile initialization does not handle failures robustly

**Evidence:** `src/hooks/use-auth.tsx`, lines 31–55 and 84–95.

`ensureProfile()` ignores errors from SELECT and INSERT and the effect calls it without a rejection handler. Network or permission failures can leave the profile null and may create unhandled promise rejections.

**Impact:** Profile display names/settings can silently fail to initialize.

**Recommended direction:** Handle Supabase errors explicitly, add a rejection handler and loading/error state, and make profile creation idempotent (including conflict handling).

### P2 — Auth form async state can remain busy on thrown network errors

**Evidence:** `src/routes/signup.tsx` submit handler (and review corresponding sign-in handler).

The signup handler sets `busy` true, awaits Supabase, and sets it false afterward without `try/finally`. If the call throws rather than returning an error object, the UI can remain stuck in a busy state. Inspect sign-in and other auth handlers for the same pattern.

**Recommended direction:** Wrap async operations in `try/catch/finally`, validate input, and show safe user-facing errors.

### P2 — `.env` is present in the archive but is not ignored by `.gitignore`

**Evidence:** Archive contains `.env`; `.gitignore` does not list `.env`, `.env.*`, or a safe `.env.example` exception.

The included file's variable names indicate Supabase URL/project ID/publishable key values. A publishable key is designed for client use, but the repository should not normalize committing environment files, because future private secrets (especially service-role keys) could be exposed accidentally.

**Recommended direction:** Add `.env`, `.env.*`, and exceptions for `.env.example` to `.gitignore`; rotate any private credentials if they were ever committed or shared. Never put `SUPABASE_SERVICE_ROLE_KEY` in a VITE-prefixed variable or browser bundle.

### P2 — `deleteTransfer()` ignores Storage removal failure

**Evidence:** `src/lib/transfers.ts`, lines 32–36.

The function awaits `storage.remove()` but ignores its returned `error`, then deletes the database row. This can orphan storage objects.

**Recommended direction:** Check and handle Storage errors; preferably perform deletion through a server operation with an auditable retry state.

### P2 — Expiry cleanup scheduling is not defined in the repository

**Evidence:** The repository contains the cleanup route and a SQL `expire_transfers()` function, but no visible cron/scheduler configuration or deployment workflow that calls the route.

**Impact:** Expired rows may become unavailable through RLS, but the actual files may remain in Storage indefinitely if the cleanup route is never scheduled.

**Recommended direction:** Define and document the scheduler, secure it, add observability, and test that expired files are physically deleted and failures are retried.

### P2 — Folder selection can consume substantial memory before enforcing the total-size limit

**Evidence:** `src/routes/upload.tsx`, `readEntries()` and `collectFromDataTransfer()` lines 68–109; total size check occurs later in `setPicked()`.

**Impact:** A very large folder tree is fully enumerated into an array before the 2 GB limit is checked. This can make mobile browsers unresponsive.

**Recommended direction:** Add incremental file-count/size checks during traversal, impose a maximum number of files and nesting depth, and stop enumeration as soon as a limit is exceeded.

### P3 — Download history and transfer count updates are fire-and-forget

**Evidence:** `src/routes/download.tsx`, lines 244–262.

Both download count and history insertion are intentionally non-blocking, but errors are silently discarded.

**Impact:** User-facing download may succeed while history/count silently fails.

**Recommended direction:** Keep download independent from history if desired, but log/report failures safely and make analytics non-authoritative.

### P3 — `formatBytes()` does not guard negative or out-of-range input

**Evidence:** `src/lib/format.ts`, `formatBytes()`.

The index into `sizes` is not clamped. Unexpected values (negative, non-finite, or larger than TB range) can produce invalid output.

**Recommended direction:** Validate input and clamp units or format large values robustly.

## 4. Additional review notes

- The authenticated route uses `ssr: false` and a client-side `beforeLoad` guard. This is acceptable as a navigation guard only; database security must continue to rely on correct RLS and server-side authorization.
- The profile table's RLS policies are owner-scoped and look more restrictive than the transfer-table policies.
- The download-history policies are owner-scoped, but inserts should continue to be performed only with `user_id = auth.uid()`.
- The client code creates signed URLs only after looking up transfer metadata, but because the anonymous metadata and Storage policies are too broad, this is not currently a sufficient authorization boundary.
- The server-only Supabase admin client is correctly located in `client.server.ts` and dynamically imported in the server route. Preserve that separation.
- The error-reporting and server wrapper code should be checked under the actual Nitro deployment target; no runtime build was completed.
- No test directory or `test` package script was found in `package.json`.
- No GitHub Actions workflow was present in the extracted archive.

## 5. Recommended repair order

### Phase 0 — Contain exposure first
1. Restrict anonymous transfer-table SELECT.
2. Remove anonymous bucket-wide Storage SELECT.
3. Remove broad anonymous UPDATE and restrict table column permissions.
4. Validate INSERT ownership and metadata server-side.
5. Authenticate the expiry cleanup endpoint.
6. Check the live Supabase project's effective policies and bucket settings.

### Phase 1 — Data integrity
1. Make upload creation/finalization recoverable.
2. Make cleanup retry-safe and never mark failed deletions complete.
3. Make owner deletion report/repair Storage failures.
4. Move download counting to an atomic server-side operation.
5. Validate transfer state and expiry on every server operation.

### Phase 2 — Upload/download reliability
1. Fix cancellation races.
2. Avoid buffering very large downloads into a Blob.
3. Avoid full-memory ZIP creation for large folders.
4. Validate manifest entries strictly.
5. Enforce incremental file count, size, and nesting limits.

### Phase 3 — Auth and configuration
1. Harden profile initialization and async form error handling.
2. Ignore environment files and document required variables.
3. Version-control Storage configuration and scheduler configuration.
4. Add rate limiting and abuse monitoring.

### Phase 4 — Verification
1. Install dependencies using the lockfile's intended package manager (Bun).
2. Run type-check, lint, and production build.
3. Add unit tests for path normalization, manifest validation, expiry, and transfer state.
4. Add Supabase integration tests for anon/authenticated/owner/other-user/service-role access.
5. Test Android Chrome with small, medium, and near-limit files.
6. Verify production deployment and scheduled cleanup.

---

# 6. Master prompt for Antigravity

Use this prompt with the extracted `hmx-share-main` project. Give Antigravity access to the complete repository, including all Supabase migrations and configuration.

```text
You are acting as a principal full-stack engineer, application security auditor,
Supabase/PostgreSQL specialist, TypeScript reviewer, and QA engineer.

PROJECT: HMX Share
STACK: TanStack Start, React 19, TypeScript, Vite 8, Supabase Auth,
PostgreSQL, Supabase Storage, Tailwind CSS 4, JSZip.

MISSION:
Perform a complete, deep, evidence-based audit of the ENTIRE repository.
Find every reproducible bug, security vulnerability, broken feature,
incorrect assumption, race condition, data-integrity issue, performance issue,
accessibility issue, configuration problem, and deployment/build failure.

IMPORTANT RULES:
1. Inspect the entire repository, not only the files mentioned below.
2. Read every application-owned .ts, .tsx, .sql, .json, .toml, .css,
   configuration, migration, and deployment file.
3. Do not waste time treating generated Radix/shadcn UI primitives as
   application business logic, but check how the application uses them.
4. Do not change the app's visual design or UX unless a specific bug requires it.
5. Do not remove existing features.
6. Do not invent APIs, environment variables, database columns, or policies.
7. Never expose, print, commit, or copy secret values.
8. Never put a service-role key in client-side code or VITE_ variables.
9. Never claim a build or test passed unless you actually ran it and observed
   the successful exit status.
10. Do not use production data or destructive production tests.
11. Do not rewrite published Git history, force-push, or delete branches.
12. Preserve current branding and product behavior unless a change is required
    for correctness or security.
13. Every finding must include exact file path, line number, root cause,
    impact, reproduction steps, and recommended fix.
14. Separate confirmed defects from potential risks and assumptions.
15. If live Supabase settings cannot be inspected, explicitly say so.

STAGE A — COMPLETE INVENTORY
- Map every route, component, hook, library, integration, server handler,
  database table, SQL function, trigger, RLS policy, and Storage policy.
- Build a dependency map and explain the upload/download data flow.
- Identify generated files and files that must not be manually edited.
- Check whether package.json scripts match actual available tooling.
- Identify missing tests, CI workflows, deployment configuration, and docs.

STAGE B — SECURITY AUDIT (HIGHEST PRIORITY)
Audit every Supabase migration and effective policy.

Specifically investigate:
- Anonymous SELECT access to public.transfers.
- Anonymous UPDATE access and whether it can change transfer_code,
  storage_path, file_name, expires_at, user_id, file_size, status,
  download_count, or other columns.
- Whether permissive PostgreSQL RLS policies combine using OR semantics.
- Whether authenticated users can insert records with another user's user_id.
- Anonymous SELECT/INSERT/UPDATE/DELETE access to storage.objects.
- Whether the transfers bucket is public or private.
- Whether a user can list or download files without a valid transfer code.
- Whether signed URLs can be generated for arbitrary storage paths.
- Whether expired/deleted transfers remain downloadable.
- Whether the cleanup endpoint can be called by unauthenticated users.
- Whether service-role credentials can enter client bundles.
- Whether the SECURITY DEFINER functions have safe search_path,
  appropriate EXECUTE privileges, and safe input validation.
- Whether transfer codes can be brute-forced or abused.
- Whether upload size/type limits are enforced by the server and Storage,
  not only by frontend code.
- Whether profile and download-history policies are properly owner-scoped.
- Whether error responses leak secrets or internal data.

Treat these as known audit leads that MUST be independently verified:
1. Migration 20260722160124... creates an anonymous SELECT policy that only
   checks active status and expiry, not possession of a transfer code.
2. Migration 20260723032946... creates bucket-wide anonymous Storage SELECT.
3. The initial transfer UPDATE policy is broad and not column-restricted.
4. The public expiry POST route uses the service-role client without an
   apparent caller-authentication check.
5. Cleanup currently appears to mark records deleted even if Storage removal
   fails.
Do not merely repeat these leads. Prove, refine, or reject each one.

STAGE C — UPLOAD WORKFLOW
Trace the entire flow from file picker/drop to final transfer record:
- Single file upload.
- Multi-file upload.
- Folder traversal and nested paths.
- ZIP creation and compression.
- Transfer-code generation.
- Signed upload URL creation.
- Storage upload.
- Database insertion.
- Upload progress and speed calculations.
- Cancellation and retry.
- Duplicate selection handling.
- Expiry selection.
- Error cleanup.

Look for:
- Race conditions during cancellation.
- Orphaned Storage objects.
- Duplicate/overwritten ZIP paths.
- Unsafe or invalid filenames.
- Folder traversal/path normalization problems.
- Very large folder enumeration.
- Mobile RAM and CPU exhaustion.
- Browser-specific folder picker behavior.
- Uploads that succeed in Storage but fail in the database.
- Concurrent upload collisions.
- Missing timeout/retry behavior.
- UI state getting stuck after failures.

STAGE D — DOWNLOAD WORKFLOW
Trace:
- Transfer-code normalization and lookup.
- Expiry validation.
- Signed URL generation.
- Preview for image/video/PDF.
- Single file download.
- Legacy manifest download.
- ZIP reconstruction.
- Download count update.
- Download history insertion.

Look for:
- Unauthorized file access.
- Invalid/expired status handling.
- Full-file memory buffering.
- 2 GB browser/mobile limitations.
- Content-type spoofing.
- Manifest schema validation.
- ZIP path traversal and duplicate paths.
- Partial/corrupt downloads.
- Incorrect file-size checks.
- Race conditions and silent failures.
- Object URL/resource cleanup.
- Signed URL expiration and retry behavior.

STAGE E — AUTHENTICATION AND ACCOUNT FEATURES
Review signup, signin, signout, forgot password, reset password,
profile creation, profile update, password update, authenticated routes,
session restoration, and download history.

Look for:
- Unhandled promise rejections.
- Loading states stuck forever.
- Profile creation races.
- Invalid redirects.
- Session leakage across users.
- Missing RLS enforcement.
- Account ownership mistakes.
- Email/password validation problems.
- Sensitive data in logs or browser storage.

STAGE F — FULL STATIC AND BUILD VALIDATION
Use the package manager consistent with the repository lockfile.
Do not delete the lockfile or replace dependency versions without a reason.

Run, where available:
- Dependency installation.
- TypeScript type checking.
- ESLint.
- Production build.
- Unit tests.
- Route generation checks.
- Any repository-provided tests.

Fix real errors and rerun the relevant checks.
Do not hide TypeScript errors with `any`, @ts-ignore, or disabling rules.
Do not update major dependencies just to silence errors.
If installation fails due to network/environment, report the exact failure
and continue with static analysis.

STAGE G — TEST PLAN
Create tests for:
- Transfer-code format and collision behavior.
- Expiry boundaries.
- RLS access matrix: anon, owner, another authenticated user, service role.
- Storage access matrix.
- Upload success/failure/cancellation.
- Database insert failure after successful upload.
- Storage deletion failure and cleanup retry.
- Manifest invalid paths and oversized metadata.
- Duplicate file paths.
- Download count atomicity.
- Profile initialization errors.
- Mobile/browser memory constraints.

STAGE H — REPORT BEFORE FIXES
Before changing code, create:
- docs/FULL_SOURCE_AUDIT.md
- docs/SECURITY_AUDIT.md
- docs/BUGS_AND_FAILURES.md
- docs/TEST_PLAN.md

Use severity:
P0 = immediate data exposure or critical authorization bypass
P1 = serious security, data loss, or core feature failure
P2 = significant functional/performance issue
P3 = minor issue or maintainability improvement

For each issue include:
- ID
- Severity
- Exact file and line
- Evidence
- Root cause
- Impact
- Reproduction/test
- Proposed fix
- Regression test

STAGE I — FIX IN SAFE PHASES
After the reports are complete, fix in this order:
1. P0 security and authorization.
2. P1 security and data integrity.
3. Upload/download correctness and cancellation.
4. Authentication and account issues.
5. Performance and mobile compatibility.
6. P2/P3 cleanup.

For each phase:
- Make the smallest safe changes.
- Preserve existing UI and features.
- Add regression tests.
- Run type-check, lint, tests, and production build.
- Review the diff for accidental design/feature changes.
- Update the audit documents with fixed/unfixed status.

DATABASE MIGRATION RULES:
- Never silently edit an already-applied migration.
- Create a new forward-only migration for policy/function changes.
- Explicitly drop or replace obsolete broad policies.
- Ensure the final effective policy set is secure; adding a restrictive policy
  does not narrow a permissive policy if the permissive policy remains.
- Test the actual effective RLS behavior with anon and authenticated roles.
- Never assume client-side filtering is authorization.
- Never expose the service-role key.

FINAL DELIVERABLE:
Return:
1. Full repository inventory.
2. Complete issue list sorted by severity.
3. Security findings with exact SQL policy evidence.
4. Files changed and why.
5. New migrations created.
6. Tests added and test results.
7. Type-check/lint/build results with actual exit statuses.
8. Remaining known risks and anything requiring live Supabase dashboard access.
9. A concise release-readiness verdict.

Do not claim HMX Share is production-ready while any P0 or P1 issue remains
unfixed or unverified.
```

## 7. Final release recommendation

Do not deploy the current source as a public file-sharing service until the anonymous table and Storage permissions have been corrected and tested.

The first target should be **Phase 0: security containment**, not UI changes or feature additions.
