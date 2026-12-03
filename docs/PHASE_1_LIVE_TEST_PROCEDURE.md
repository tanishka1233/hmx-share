# HMX Share — Phase 1 Live Test Procedure & Runtime Configuration

**Date:** 2026-12-03  
**Mode:** Preparation only. No deployment, no PR merge, no production secret changes, no cron activation, no Phase 2.  
**Supabase:** existing `lcqlvichipozynepubnn` (`ap-northeast-2`).  
**Rule:** No secret value appears in this document, in Git, or in browser code. Live upload/download is **NOT TESTED** until a real signed upload and download succeed.

---

## 1. Server runtime and exact `SUPABASE_SERVICE_ROLE_KEY` configuration

### How the runtime reads it
- `src/server.ts` is the TanStack Start server entry. Server functions call `src/integrations/supabase/client.server.ts`, which reads `process.env.SUPABASE_URL` and `process.env.SUPABASE_SERVICE_ROLE_KEY` to construct the service-role admin client.
- `src/lib/transfers.server.ts:112–116` also uses the service-role key as the HMAC signing-key fallback when `UPLOAD_TICKET_SECRET` is unset.
- `vite.config.ts` delegates to `@lovable.dev/vite-tanstack-config`, which injects **VITE_*** variables for the browser. Non-`VITE_` server secrets must exist in the **process environment** of the server runtime; do not rely on browser injection.

### Required value
`SUPABASE_SERVICE_ROLE_KEY` is the existing project's `service_role` secret key from **Supabase Dashboard → Project Settings → API → Project API keys**. Do not print, paste, or commit it.

### Hosting runtime (when you are ready to deploy — not done here)
1. Open the hosting project settings → **Environment Variables**.
2. Add `SUPABASE_SERVICE_ROLE_KEY` with the existing project's service-role key. Mark it server-only; **never** prefix with `VITE_`.
3. Also add server-only `UPLOAD_TICKET_SECRET`, `EXPIRE_HOOK_SECRET`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`; add public `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (or legacy `VITE_SUPABASE_ANON_KEY`).
4. Redeploy/restart so the server process receives the new variables.
5. Verify indirectly: an anonymous upload initializes and completes; never by printing the key.

### Local private runtime (safe for live testing without committing secrets)
- `.env.local` is gitignored (`.gitignore: .env`, `.env.*`, `!.env.example`; also `*.local`). Only `.env` and `.env.example` are tracked, both containing public config/placeholders only.
- `.env.local` currently holds public URL/publishable key, 256-bit random `UPLOAD_TICKET_SECRET` and `EXPIRE_HOOK_SECRET`, **but no `SUPABASE_SERVICE_ROLE_KEY`**.
- Owner adds `SUPABASE_SERVICE_ROLE_KEY="…"` to `.env.local` (value never displayed). For local dev/preview, export it into the shell so server functions see it:
  ```bash
  set -a
  . ./.env.local
  set +a
  npm run dev          # or npm run preview after a build
  ```
- Do not add the key to `package.json`, source files, tests, docs, or any `VITE_` variable.

**Status:** configuration path **DOCUMENTED**; actual server runtime value **BLOCKED** (owner-supplied key not present in this session).

---

## 2. Secret configuration verification (values not printed)

| Secret | Local `.env.local` | Code usage | In browser code? | Committed? |
|---|---|---|---|---|
| `UPLOAD_TICKET_SECRET` | configured, 64 hex chars | `transfers.server.ts:108–110` → SHA-256 key for HMAC-SHA256 upload tickets | No | No |
| `EXPIRE_HOOK_SECRET` | configured, 64 hex chars | `expire-transfers.ts:18–28` → timing-safe Bearer check | No | No |
| `SUPABASE_SERVICE_ROLE_KEY` | **MISSING** | `client.server.ts:34,46,48`; HMAC fallback in `transfers.server.ts:112` | No | No |
| `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` | configured | server admin + server auth verification | Public equivalents only | Public values only |
| `VITE_SUPABASE_*` | configured | browser client + XHR upload progress | Yes (public by design) | Public placeholders only |

Checks performed: `grep -rn SUPABASE_SERVICE_ROLE_KEY src` found only `client.server.ts` and `transfers.server.ts`; `git ls-files` showed only `.env` and `.env.example`; the generated secrets are 256-bit random values.

**Status:** local app secrets **PASS**; hosting secret store **NOT TESTED**; service-role key **BLOCKED**.

---

## 3. Live anonymous upload / download procedure (run only after step 1 is complete)

Preconditions: server running with `SUPABASE_SERVICE_ROLE_KEY`; `transfers` bucket private with 50 MiB limit; `npm test` green.

1. **Anonymous single-file upload**
   - Open `/` signed out; confirm no login redirect and the Upload card is visible.
   - Open `/upload`; select one small file; choose expiry; submit.
   - Record: HTTP 2xx for init/complete, generated `HMX-XXXXXX` code, row `status=active`, `user_id=null`, object present in private bucket.
   - **PASS condition:** signed upload URL used, one ZIP created, code/link shown.
2. **Anonymous multiple-file upload**
   - Select ≥3 files; submit; confirm one ZIP, `file_count` equals selected count, no duplicate paths.
3. **Anonymous folder upload**
   - Drop/choose a folder with nested files; confirm one ZIP with preserved relative paths, deduplicated, sanitized.
4. **Anonymous recipient download**
   - In a signed-out/private window, open `/download?code=<code>`; retrieve and save the ZIP.
   - **PASS condition:** 2xx signed download URL, ZIP contents match the uploaded files.
5. **Repeated downloads**
   - Download the same code at least 40 times from different sessions; confirm each succeeds until expiry, `download_count` increases each time, and the object is never consumed.
6. **Invalid / expired codes**
   - Try malformed, unknown and expired codes; confirm clear error UI and no signed URL issued.
7. **413 / 429**
   - Upload 52,428,801 bytes → rejected at init with the 50 MB message.
   - Trigger Storage/app rate limit → 429 handled with retry guidance.
8. **Authenticated upload + dashboard**
   - Sign up/login, upload a ZIP, verify dashboard/history entries, then sign out and confirm the public code from step 1 still downloads.

**Current status:** all live steps above **NOT TESTED** — no actual signed upload/download has succeeded in this session. Unit/DB equivalents pass (43/43 tests; DB/RPC verification).

---

## 4. Password recovery HTTP 429 investigation

Observed: `/auth/v1/recover` returned 200 initially; repeated signup/login attempts returned `429 over_email_send_rate_limit`.

Root cause per Supabase docs: hosted projects using the built-in email service have a **project-wide hourly email limit while Confirm email is on**; reaching it returns `429 over_email_send_rate_limit`. The built-in service also sends only to organization team-member addresses; other addresses can fail with `email_address_not_authorized`.

Resolution options (owner decision; none applied here):
- Wait for the hourly window to reset, then retry with a team-member email.
- Configure **custom SMTP** or a **Send Email hook**, then raise the limit in **Authentication → Rate Limits**.
- Temporarily disable **Confirm email** for local testing only; re-enable before launch (disabling allows unverified signups and removes the hourly limit).
- Use a local Supabase stack + Mailpit for unlimited email-flow testing (no hosted limit).

**Status:** cause **IDENTIFIED**; live login/session/logout/recovery delivery **BLOCKED**; no Auth configuration was changed.

---

## 5. Expiry cleanup endpoint and scheduling requirements

- Endpoint: `POST /api/public/hooks/expire-transfers`.
- Code verification: missing `EXPIRE_HOOK_SECRET` → 500 (fail closed); bad/missing Bearer → 401; non-POST → 405; valid Bearer → 200/207 with `processed`, `deletedFiles`, `deletedTransfers`, `failedTransfers`. `expireTransfersCleanupServer()` removes Storage objects first and marks rows `deleted` only after success; failures are retried safely. Covered by passing unit tests.
- Live endpoint **NOT TESTED** — the app is not deployed in this session.
- Database prerequisite: `pg_cron` is **available but not installed** (`pg_extension` contains `pgcrypto` and `supabase_vault` only). To schedule inside Supabase, the owner would need to enable `pg_cron` and create a job that calls the deployed endpoint with the Bearer secret, or use an existing external scheduler. No cron was activated here.
- Required before scheduling: deployed HTTPS endpoint, `EXPIRE_HOOK_SECRET` configured in the runtime, owner approval for the schedule, and a verified authorized manual cleanup run.

**Status:** code/auth logic **PASS (unit)**; live HTTP **NOT TESTED**; scheduling **BLOCKED** (no deployment, no cron, no approval).

---

## 6. Boundaries preserved
No migration changes in this pass, no RLS weakening, no secret values exposed, no service-role key in frontend code, no deployment, no PR merge, no cron activation, and no Phase 2 work.
