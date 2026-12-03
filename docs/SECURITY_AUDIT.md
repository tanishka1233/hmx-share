# HMX Share — Security Audit

**Audit Date:** 2026-12-02  
**Context:** Personal & limited trusted-user file sharing (evaluated for realistic risks in a web-accessible Supabase-backed app; no secrets exposed).

---

## 1. Security Posture Overview

Although HMX Share is intended for personal and limited-user sharing, it is deployed as a web application backed by a public Supabase project URL and publishable API key (`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`). Because **anyone on the internet** who discovers the app URL or Supabase project endpoint can invoke the PostgREST, Storage, and Nitro API endpoints directly, relying on "obscurity" or "trusted users" is unsafe.

Three **P0 Critical** security flaws completely bypass transfer-code secrecy, access control, and cleanup authorization.

---

## 2. Detailed Security Findings

### AUD-001 — Permissive `SELECT` and `UPDATE` RLS Policies on `public.transfers` Allow Global Transfer Enumeration and Arbitrary Row Tampering

1. **Issue ID:** `AUD-001`
2. **Severity:** `P0` — Critical
3. **Feature affected:** Transfer code lookup, transfer integrity, download counting, expiry enforcement
4. **Exact file path:** `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql`
5. **Line number / section:** Lines `31-42` (and client callers in `src/routes/download.tsx:211-215, 245-249`)
6. **Actual evidence:**
   ```sql
   -- Anyone can read active, non-expired transfers (they need the code to find them)
   CREATE POLICY "Anyone can read active transfers"
     ON public.transfers FOR SELECT
     TO anon, authenticated
     USING (status = 'active' AND expires_at > now());

   -- Allow incrementing download_count on active transfers
   CREATE POLICY "Anyone can update active transfers"
     ON public.transfers FOR UPDATE
     TO anon, authenticated
     USING (status = 'active' AND expires_at > now())
     WITH CHECK (status = 'active');
   ```
7. **Root cause:** PostgreSQL RLS restricts *which rows* are visible/modifiable, not *which columns* or *query filters* a client must provide. The comment assumes callers will query `.eq("transfer_code", c)`, and grants blanket `UPDATE` to `anon` solely so `download.tsx:247` can increment `download_count`.
8. **Expected behavior:** Anonymous recipients should only retrieve metadata for a *specific* transfer code they already possess, and should never be able to list all active transfers or mutate `storage_path`, `file_name`, `expires_at`, `user_id`, or `status`.
9. **Actual behavior:**
   - Any anonymous user can call `supabase.from("transfers").select("*")` with no `transfer_code` filter and dump **every active transfer** in the database (codes, filenames, sizes, `storage_path`, `user_id`, `expires_at`).
   - Any anonymous user can `UPDATE` **any column** of **any active transfer** — e.g., replace `storage_path` with a malicious file path, rename `file_name`, push `expires_at` to year 2099, set `expires_at` to the past (killing someone else's share), or assign `user_id` to steal/inject transfers.
10. **User impact:** Complete loss of transfer-link privacy and integrity; any shared file can be silently swapped or enumerated by anyone with the public anon key.
11. **Reproduction steps:**
    1. Extract `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` from the public client JS bundle.
    2. Query `GET /rest/v1/transfers?select=*` with `apikey` header -> returns all active transfers.
    3. Send `PATCH /rest/v1/transfers?id=eq.<id>` with `{"file_name":"payload.pdf","storage_path":"..."}` -> succeeds with `200/204`.
12. **Recommended solution:**
    - Drop `"Anyone can read active transfers"` and `"Anyone can update active transfers"`.
    - Keep owner-only `SELECT`/`UPDATE`/`DELETE` policies (`user_id = auth.uid()`).
    - Expose two `SECURITY DEFINER` RPCs with `SET search_path = public`:
      1. `get_transfer_by_code(p_code TEXT)` returning only public transfer fields (excluding `user_id` and `uploader_ip`) for `status = 'active' AND expires_at > now()`.
      2. `increment_download_count(p_code TEXT)` that atomically runs `UPDATE public.transfers SET download_count = download_count + 1 WHERE transfer_code = p_code AND status = 'active' AND expires_at > now()`.

---

### AUD-002 — Wide-Open `storage.objects` Policies Allow Bucket Listing, Reading Expired Files, and Arbitrary Uploads

1. **Issue ID:** `AUD-002`
2. **Severity:** `P0` — Critical
3. **Feature affected:** File Storage (`transfers` bucket), Upload, Download, Expiry Privacy
4. **Exact file path:**
   - `supabase/migrations/20260722160158_af3d6411-12ff-4247-bc83-5bd7a6d154f6.sql`
   - `supabase/migrations/20260723032946_028de627-ebbf-4809-b2a7-3cf7c2b04f59.sql`
5. **Line number / section:** Lines `2-5` of `20260722160158...sql` and Line `1` of `20260723032946...sql`
6. **Actual evidence:**
   ```sql
   CREATE POLICY "Anyone can upload to transfers bucket"
     ON storage.objects FOR INSERT
     TO anon, authenticated
     WITH CHECK (bucket_id = 'transfers');
   ```
   ```sql
   CREATE POLICY "Anyone can read transfers bucket"
     ON storage.objects FOR SELECT TO anon, authenticated
     USING (bucket_id = 'transfers');
   ```
7. **Root cause:** Broad `SELECT` and `INSERT` policies were added to `storage.objects` without path constraints, active-transfer checks, or server-issued signed URL enforcement.
8. **Expected behavior:** Objects in a private `transfers` bucket should only be uploaded/downloaded via short-lived signed URLs or strictly validated server/RPC workflows, and anonymous users should never be able to list the bucket or read expired transfers.
9. **Actual behavior:**
   - Because Supabase Storage `list()` uses the `SELECT` policy on `storage.objects`, any anonymous user can call `supabase.storage.from("transfers").list("")` and `list("<code_folder>")` to **enumerate all transfer codes and filenames** in storage.
   - Expired transfers remain directly downloadable by any user who knows or lists their path until `expire-transfers` physically deletes them.
   - Any anonymous user can upload arbitrary objects directly to `transfers` at arbitrary paths (even colliding with or planting files under existing `${code}/` prefixes) without creating a transfer record or respecting size limits.
10. **User impact:** Complete bypass of transfer code secrecy and expiry enforcement; risk of storage quota abuse even on a personal Supabase project.
11. **Reproduction steps:**
    1. Using the public `supabase` client (`anon`), run `await supabase.storage.from("transfers").list("", { limit: 100 })`.
    2. Observe all `${code}` prefixes returned, then `list(code)` and `createSignedUrl(...)` / `download(...)` for any file, including expired ones.
12. **Recommended solution:**
    - Ensure the `transfers` bucket is **private** (`public = false`) with an explicit `file_size_limit` in Supabase Storage config.
    - Remove the `anon`/`authenticated` `SELECT` policy `"Anyone can read transfers bucket"` (or restrict it strictly to owners via `EXISTS (SELECT 1 FROM public.transfers t WHERE t.user_id = auth.uid() AND t.storage_path = storage.objects.name)`), and issue download signed URLs through a lightweight server endpoint / Edge Function using `supabaseAdmin` after verifying `status = 'active' AND expires_at > now()`.
    - Remove `"Anyone can upload to transfers bucket"` for direct client `INSERT` and instead issue upload signed URLs from a server endpoint/Edge Function after generating the transfer code (or enforce upload path rules + `bucket_id` restrictions).

---

### AUD-003 — Unauthenticated Public Endpoint Runs Service-Role (`supabaseAdmin`) Operations

1. **Issue ID:** `AUD-003`
2. **Severity:** `P0` — Critical
3. **Feature affected:** Scheduled/hook transfer expiration & storage deletion
4. **Exact file path:** `src/routes/api/public/hooks/expire-transfers.ts`
5. **Line number / section:** Lines `3-47`
6. **Actual evidence:**
   ```ts
   export const Route = createFileRoute("/api/public/hooks/expire-transfers")({
     server: {
       handlers: {
         POST: async () => {
           const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
           const { data: due, error: dueErr } = await supabaseAdmin
             .from("transfers")
             .select("id, storage_path")
             .lte("expires_at", new Date().toISOString())
             .neq("status", "deleted");
   ```
7. **Root cause:** Placed under `/api/public/hooks/` with no `Authorization` / shared-secret / HMAC signature check before importing and invoking `supabaseAdmin`.
8. **Expected behavior:** Administrative cleanup routes using `service_role` must require a verified secret header (e.g., `CRON_SECRET` bearer token or verified webhook HMAC signature).
9. **Actual behavior:** Any unauthenticated client on the internet can send `POST /api/public/hooks/expire-transfers` at any rate to trigger privileged DB scans and Storage deletions (plus trigger 500s if `SUPABASE_SERVICE_ROLE_KEY` is missing, and corrupt DB state via partial failure — see `BUGS_AND_ERRORS.md`).
10. **User impact:** Unauthenticated abuse / DoS amplification against Supabase DB and Storage APIs, plus potential premature or corrupted cleanup state.
11. **Reproduction steps:** `curl -X POST https://<host>/api/public/hooks/expire-transfers` (no auth headers required).
12. **Recommended solution:** Require a constant-time check against `process.env.EXPIRE_HOOK_SECRET` (e.g., `Authorization: Bearer <secret>`) and return `401 Unauthorized` when missing or mismatched; alternatively move cleanup into a Supabase scheduled `pg_cron` + Edge Function or authenticated admin task.

---

### AUD-008 — Unconstrained `INSERT` Policy on `public.transfers` Permits `user_id` Spoofing

1. **Issue ID:** `AUD-008`
2. **Severity:** `P1` — High
3. **Feature affected:** Transfer record creation & dashboard ownership
4. **Exact file path:** `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql`
5. **Line number / section:** Lines `26-29`
6. **Actual evidence:**
   ```sql
   CREATE POLICY "Anyone can create transfers"
     ON public.transfers FOR INSERT
     TO anon, authenticated
     WITH CHECK (true);
   ```
7. **Root cause:** `WITH CHECK (true)` performs zero ownership or sanity validation on inserted columns.
8. **Expected behavior:** Anonymous inserts must require `user_id IS NULL`; authenticated inserts must require `user_id IS NULL OR user_id = auth.uid()`. `status` must be `'active'`, `download_count = 0`, and `expires_at` within allowed bounds.
9. **Actual behavior:** An attacker can insert rows with `user_id` set to any victim's UUID (injecting fake transfers into their Dashboard/My Transfers), `status = 'deleted'`, negative `file_size`, or `expires_at` set centuries in the future.
10. **User impact:** Ownership spoofing and data integrity corruption in user dashboards.
11. **Reproduction steps:** Execute `supabase.from("transfers").insert({ ..., user_id: "<target-uuid>" })` as an anonymous or different user.
12. **Recommended solution:** Replace the policy with:
    `WITH CHECK ((user_id IS NULL OR user_id = auth.uid()) AND status = 'active' AND download_count = 0 AND file_size >= 0 AND file_count >= 1 AND expires_at > now() AND expires_at <= now() + interval '8 days')` (and add matching table `CHECK` constraints).

---

### AUD-014 — `/reset-password` Does Not Verify Recovery Session or Handle Reset Link Errors

1. **Issue ID:** `AUD-014`
2. **Severity:** `P1` — High
3. **Feature affected:** Password reset flow
4. **Exact file path:** `src/routes/reset-password.tsx`
5. **Line number / section:** Lines `23-42`
6. **Actual evidence:** `ResetPasswordPage` immediately renders the password reset form without checking `supabase.auth.getSession()`, `onAuthStateChange` `PASSWORD_RECOVERY` event, or URL `error`/`error_description` parameters.
7. **Root cause:** Missing recovery-state guard on mount.
8. **Expected behavior:** Verify a valid session (ideally `PASSWORD_RECOVERY` or active session after code exchange) and surface expired/invalid reset link errors immediately with a link back to `/forgot-password`.
9. **Actual behavior:** Users clicking an expired/invalid email link are shown the password form and only receive `"Auth session missing!"` after typing and submitting a new password.
10. **User impact:** Confusing broken password recovery UX; also allows an already-signed-in user who navigates to `/reset-password` to change password without entering current password or recovery context.
11. **Recommended solution:** Check `supabase.auth.getSession()` / `PASSWORD_RECOVERY` auth event and URL query/hash error parameters on mount; show a clear invalid/expired link state with a CTA to `/forgot-password`.

---

### AUD-015 (Security Aspect) — Untrusted File Preview in `<iframe>` & Client-Supplied MIME Type

1. **Issue ID:** `AUD-015` (Security subset; see `BUGS_AND_ERRORS.md` for full details)
2. **Severity:** `P1` — High
3. **Feature affected:** File preview in `/download`
4. **Exact file path:** `src/routes/download.tsx` and `src/routes/upload.tsx`
5. **Line number / section:** `download.tsx:62-72, 272-286, 393-395`; `upload.tsx:282, 292`
6. **Actual evidence:**
   ```tsx
   {previewKind === "pdf" && (
     <iframe src={previewUrl} title={transfer.file_name} className="h-[70vh] w-full" />
   )}
   ```
7. **Root cause:** `upload.tsx` accepts any browser-reported `f.type` (`Content-Type`) and `f.name` (`.pdf`), and `download.tsx` renders `<iframe src={previewUrl}>` directly against the Supabase Storage signed URL without `sandbox` or verifying the stored response MIME type. (Even though Supabase Storage serves from `*.supabase.co`, an uploaded HTML payload disguised with `.pdf` or `application/pdf` in DB metadata could execute in the storage origin context if Storage serves `text/html`).
8. **Expected behavior:** Preview rendering should restrict active content (`sandbox` or safe content-type verification) or open PDFs safely via blob/object URL / external safe download.
9. **Actual behavior:** Directly embeds the remote signed URL in an unsandboxed `<iframe>`.
10. **User impact:** Potential active-content rendering from untrusted uploads on the storage domain and broken inline PDF rendering on mobile browsers.
11. **Recommended solution:** For PDF preview, prefer a clean "Open / Download PDF" action or fetch as `application/pdf` Blob (or `sandbox="allow-scripts allow-same-origin"` avoided — actually PDF viewers need browser native viewer or direct link with `rel="noopener noreferrer"`). Never trust DB `file_type` alone.

---

### AUD-016 — Misleading Security & Retention Claims on Landing Page

1. **Issue ID:** `AUD-016`
2. **Severity:** `P1` — High
3. **Feature affected:** Landing page security & privacy disclosures
4. **Exact file path:** `src/routes/index.tsx` and `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql`
5. **Line number / section:** `src/routes/index.tsx:41, 74, 80`; `20260722160124...sql:76-91`
6. **Actual evidence:**
   - Line 41: `"End-to-end encrypted transfers"`
   - Line 74: `"Signed URLs, no leaks"`
   - Line 80: `"HMX Share · Anonymous transfers · No files stored beyond expiry"`
7. **Root cause:** UI copy claims end-to-end encryption and automatic deletion beyond expiry, while:
   - Neither `upload.tsx` nor `download.tsx` performs any client-side encryption (files are stored in plaintext or unencrypted ZIPs in Supabase Storage).
   - No `pg_cron` job or scheduled task exists in migrations or deployment config to invoke `expire_transfers()` or `POST /api/public/hooks/expire-transfers` automatically.
8. **Expected behavior:** Claims must match actual technical guarantees (TLS in transit + server-side storage encryption at rest, or actual client-side encryption; and automated scheduled expiry cleanup).
9. **Actual behavior:** Files sit unencrypted in Storage and remain stored past expiry indefinitely if no external scheduler triggers the hook.
10. **User impact:** Users trusting "End-to-end encrypted" may upload sensitive personal files assuming the server/host cannot read them.
11. **Recommended solution:** Update UI copy to accurately describe transport/storage security ("Encrypted in transit · Expiring links") unless client-side encryption (e.g. Web Crypto AES-GCM) is intentionally added, and wire an authenticated scheduled cron job (`pg_cron` or host cron) to actually delete expired files.

---

### AUD-026 (Security Aspect) — `.env` Not Ignored in `.gitignore` & Module-Global SSR Error State

1. **Issue ID:** `AUD-026` (Security subset)
2. **Severity:** `P2` — Medium
3. **Feature affected:** Secret hygiene & SSR error handling
4. **Exact file path:** `.gitignore`, `src/lib/error-capture.ts`, `src/server.ts`
5. **Line number / section:** `.gitignore:17` (`*.local` only; `.env` omitted); `src/lib/error-capture.ts:4-16`
6. **Actual evidence:** `.gitignore` ignores `*.local` and `.dev.vars`, not `.env`. Currently `.env` holds only public Supabase URL/publishable keys, **but** adding `SUPABASE_SERVICE_ROLE_KEY` or `EXPIRE_HOOK_SECRET` to `.env` for local SSR testing risks accidental git commit. Separately, `lastCapturedError` in `error-capture.ts` is a module-level singleton shared across concurrent requests in a worker isolate.
7. **Recommended solution:** Add `.env` and `.env.*` (with `!.env.example` if desired) to `.gitignore`; keep `SUPABASE_SERVICE_ROLE_KEY` strictly in `.env.local` / host secrets; avoid cross-request global error state in `server.ts`.

---

### AUD-027 — Unused `requireSupabaseAuth` Server Middleware & Global `attachSupabaseAuth`

1. **Issue ID:** `AUD-027`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Server-side RPC authentication surface
4. **Exact file path:** `src/integrations/supabase/auth-middleware.ts`, `src/start.ts`
5. **Line number / section:** `auth-middleware.ts:33-109`, `start.ts:22`
6. **Actual evidence:** `attachSupabaseAuth` attaches the user's Supabase JWT to every TanStack Start `serverFn` call globally (`start.ts:22`), while `requireSupabaseAuth` (`auth-middleware.ts:33`) is never imported or used anywhere. Meanwhile, the only server route (`expire-transfers.ts`) is a raw file-route handler that bypasses middleware entirely.
7. **Recommended solution:** Either use `createServerFn` + `requireSupabaseAuth` for privileged user/transfer endpoints, or document that `auth-middleware.ts` is generated boilerplate kept for future server functions.

---

### AUD-039 — Transfer Code Entropy & Brute-Force / Rate-Limit Considerations (INFO)

1. **Issue ID:** `AUD-039`
2. **Severity:** `INFO`
3. **Feature affected:** Transfer code generation & lookup
4. **Exact file path:** `supabase/migrations/20260722160124_e77057e2-70d8-4c05-8896-ee6757ae5ea4.sql:45-71`
5. **Observation:** `generate_transfer_code()` picks 6 characters from a 32-character alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`), yielding $32^6 \approx 1.07 \times 10^9$ codes (~30 bits). For personal/limited-user sharing, 30 bits is reasonable against casual guessing **provided** `AUD-001` and `AUD-002` (which currently allow dumping all codes in 1 query!) are fixed. Because `random()` in PostgreSQL is non-cryptographic (though `pgcrypto` / `gen_random_bytes` is safer) and there is no rate limit on `/download` lookups, switching `generate_transfer_code()` to `gen_random_bytes` (or increasing to 8 chars if public links are shared widely) is a low-cost hardening improvement.

---

## 3. Summary of Realistic Risk for Limited-User Use

Even for personal use with a small group of trusted users:
- **Must fix before real use (`P0`):** `AUD-001`, `AUD-002`, `AUD-003` — because the Supabase URL/anon key and `/api/public/hooks/expire-transfers` are exposed on the public web app, allowing any automated scanner or third party to list/download/tamper with your private transfers or trigger admin cleanup.
- **Should fix (`P1`):** `AUD-008`, `AUD-014`, `AUD-015`, `AUD-016` — prevent spoofing, fix password recovery verification, harden previews, and align UI claims with actual encryption/expiry behavior.
