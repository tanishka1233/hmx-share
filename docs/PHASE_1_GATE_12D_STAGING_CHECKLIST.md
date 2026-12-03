# HMX Share — Phase 1 Gate 12D Staging Integration Checklist

**Date:** 2026-12-03  
**Mode:** Preparation only. This checklist does **not** apply migrations, configure secrets, activate cron, deploy, merge PR #1, or start Phase 2.  
**Target:** A dedicated **staging** Supabase project and staging deployment — never the production project.  
**Gate status:** **PENDING** until every P0/P1 item below passes with recorded evidence and the owner signs off.

**Update — execution against the existing connected project:** The owner authorized using the existing project `lcqlvichipozynepubnn` rather than creating a staging project, so the "staging-only" framing below is historical. P-01 (project confirmation), P-02 (clean state: zero users/objects), P-03 (baseline prerequisite), P-04 (`pgcrypto` present), P-05 (private bucket/RLS) and P-07 (migration order) were verified and the seven migrations were applied to the existing project. P-06 remains partially blocked: public config and generated application secrets are in a local gitignored file, but `SUPABASE_SERVICE_ROLE_KEY` must be supplied by the owner. The functional matrix below remains valid as the live verification plan; live E2E items are recorded as BLOCKED where a server secret, deployment, browser runner or recovered email rate limit is required.

---

## 0. Preconditions (owner action, before any test)

| ID | Priority | Precondition | Evidence to record |
|---|---|---|---|
| P-01 | **P0** | Confirm staging project ref and that it is **not** `lcqlvichipozynepubnn`. Owner explicitly approves applying the two migrations to staging. | Approval note + staging project ref (ref only, no keys). |
| P-02 | **P0** | Staging snapshot / branch point created (Phase 0 has no inline rollback; Phase 1 rollback SQL is in the migration header). | Snapshot ID / timestamp. |
| P-03 | **P0** | Baseline migrations `20260722160124`, `20260722160158`, `20260723032946`, `20260812155458` already applied. | Migration list from staging. |
| P-04 | **P1** | `extensions.gen_random_bytes` exists; if not, owner approves a separate `pgcrypto` pre-step. | `to_regprocedure('extensions.gen_random_bytes(integer)')` result. |
| P-05 | **P1** | `storage.objects` RLS is enabled; bucket `transfers` is private with `file_size_limit = 52428800`. | RLS/bucket query output. |
| P-06 | **P0** | Staging runtime variables configured out-of-band: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `UPLOAD_TICKET_SECRET`, `EXPIRE_HOOK_SECRET`. | Configuration confirmation only. **Never record values.** |
| P-07 | **P1** | New migrations applied in timestamp order: Phase 0 (`20261202171500`) then Phase 1 (`20261203011500`). | Applied-migration list after apply. |

Severity key: **P0** = must pass before any further staging work; **P1** = functional/security gate; **P2** = UX/robustness verification; **P3** = informational/cosmetic.

---

## 1. Functional staging matrix

| ID | Priority | Scenario | Steps | Expected result | Evidence |
|---|---|---|---|---|---|
| S-01 | **P0** | Anonymous upload | Sign out; create a 1-file ZIP via `/upload`; complete upload. | Row created `pending → active`, `user_id = null`; short-lived signed upload URL used; no direct `storage.objects` client policy needed. | Transfer code, row status, object path. |
| S-02 | **P0** | Authenticated upload | Sign in; repeat S-01. | `user_id` populated; owner can see the transfer in dashboard; other authenticated users cannot (`SELECT` policy). | Dashboard screenshot, RLS check. |
| S-03 | **P1** | Single file / multiple files / nested folder | Upload (a) one file, (b) several files, (c) a folder with nested paths. | Exactly **one** ZIP per transfer; filenames deduplicated; path traversal sanitised; `file_count` ≥ 1. | Generated ZIP listing, `file_count`. |
| S-04 | **P0** | 50 MiB limit + HTTP 413 | Upload a ZIP of exactly 52,428,800 bytes, then 52,428,801 bytes. Simulate Storage 413. | Exact limit accepted; over-limit rejected at init/completion with the 50 MB message; 413 shows actionable retry copy from `classifyUploadError`. | HTTP status, UI message, no orphan rows. |
| S-05 | **P0** | Multiple recipients, same ZIP | Send one code to 40+ recipients (or loop `prepareTransferDownloadServer`). | Every recipient downloads the same ZIP; object is **not** consumed or deleted; `download_count` increments per authorization; no download-count cutoff. | Count before/after, object still present. |
| S-06 | **P1** | Download statistics | Inspect `download_count` in dashboard and `public.transfers` after S-05. | Monotonic increments only; trigger blocks decreases and increments on inactive/expired rows. | Before/after values, trigger rejection attempt log. |
| S-07 | **P0** | Expiry + secure deletion | Create transfer with short expiry; wait; call owner-authorized cleanup via `POST /api/public/hooks/expire-transfers` with the staging bearer secret. | `active → expired → deleted` only after Storage object removal; object gone; deleted row cannot be resurrected or updated. | Cleanup JSON (`processed`, `deletedFiles`, `deletedTransfers`, `failedTransfers`), object check. |
| S-08 | **P1** | Storage deletion failure + retry | Force Storage removal to fail for one transfer, run cleanup, then retry after restoring Storage. | Failed transfer is **not** marked `deleted`; `failedTransfers > 0`; retry removes object then marks deleted; idempotent on repeat. | Two cleanup responses, row status after each. |
| S-09 | **P0** | Unauthorized cleanup | POST with no header, wrong secret, malformed bearer, and GET. | `401` for bad/missing auth, `405` for GET, `200/207` only for valid bearer; no rows changed on 401/405. | Status codes + row counts. |
| S-10 | **P0** | Auth signup + profile creation | Sign up a new staging user with `full_name` metadata; sign up a second racing session. | `auth.users` trigger creates exactly one `public.profiles` row; `ensureProfileConflictSafe` tolerates the race (`ON CONFLICT (id) DO NOTHING`); display name falls back correctly. | Profile row count and contents. |
| S-11 | **P1** | Password recovery | Run `/forgot-password` and `/reset-password` on staging with a valid staging auth configuration. | Recovery session established; expired/denied callback errors render the dedicated error state; no crash on malformed hash/search params. | Screenshots, error strings. |
| S-12 | **P1** | 360px mobile UI + accessibility | At 360px viewport: sign-in visibility, mobile scroll, keyboard dropzone, dropdown `Escape`, `htmlFor`/`id`, ARIA labels, `rel="noopener noreferrer"` on external error link. | No horizontal overflow; all controls reachable/legible; Escape closes dropdown; labels announced. | Screenshots + keyboard walkthrough notes. |
| S-13 | **P1** | HMAC ticket integrity at runtime | Tamper a ticket body and signature; replay an expired ticket; use a valid ticket. | Valid ticket accepted; signature/body tamper rejected with signature error; expired rejected; all 32 decoded bytes checked with `timingSafeEqual`. | Request/response log (no secrets). |
| S-14 | **P2** | RLS direct-client attempts | As `anon`, try direct `INSERT`/`UPDATE`/`DELETE` on `public.transfers` and direct `storage.objects` access for `transfers`. | All denied; only server-minted signed URLs work; `pending`/`deleted` rows invisible to owners. | Error messages from Supabase. |
| S-15 | **P2** | Cancellation / abandoned pending | Cancel a pending upload; let another pending row expire without upload. | Storage object removed; row transitions to `expired`/`deleted`; no orphan objects. | Row/object state. |
| S-16 | **P3** | Sign-out consistency | Sign out from multiple tabs/screens. | Unified `AuthProvider.signOut()` clears session and `_authenticated` routes redirect offline-resiliently. | Notes only. |

---

## 2. Recording and stop rules

- Record **status, exact error strings, counts, and timestamps** — never secret values, tokens, or keys.
- Any **P0** failure, any unexpected data deletion, any secret exposure, or any change to the production project: **STOP immediately** and report; do not work around it.
- Any **P1** failure requires a root-cause note and owner decision before retry; do not disable a policy, weaken a test, suppress a failure, or change production configuration to make a check pass.
- Keep the cleanup endpoint **unscheduled** (no cron) during tests; invoke it manually with the staging bearer secret only.
- Do not merge PR #1 until Gate 12D is signed off; do not start Phase 2.

---

## 3. Gate 12D sign-off block

- [ ] P-01 … P-07 preconditions satisfied
- [ ] All P0 scenarios pass
- [ ] All P1 scenarios pass
- [ ] P2/P3 results reviewed
- [ ] Owner approval recorded
- [ ] PR #1 still open; no merge, deploy, cron, or production change

**Gate 12D status:** PENDING — no staging project or approval has been supplied in this preparation pass.
