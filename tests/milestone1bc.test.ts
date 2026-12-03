import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  deriveFallbackDisplayName,
  ensureProfileConflictSafe,
  isNetworkAuthError,
  MAX_DISPLAY_NAME_LENGTH,
  MIN_DISPLAY_NAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  parseAuthCallbackError,
  validateDisplayName,
  validateEmail,
  validatePasswordPair,
  type AuthProfile,
} from "../src/lib/auth-helpers.ts";
import { MAX_UPLOAD_BYTES } from "../src/lib/transfer-security.ts";
import {
  applyRemovePickedFile,
  classifyUploadError,
  emptyDropMessage,
} from "../src/lib/upload-helpers.ts";

describe("Milestone 1B auth validation & recovery helpers", () => {
  it("validates email formatting and rejects malformed addresses", () => {
    assert.equal(validateEmail("user@example.com"), null);
    assert.equal(validateEmail("  alice.smith+tag@hmx.dev  "), null);
    assert.match(validateEmail("invalid-email") ?? "", /valid email/i);
    assert.match(validateEmail("alice@") ?? "", /valid email/i);
    assert.match(validateEmail("@example.com") ?? "", /valid email/i);
  });

  it("enforces display name length bounds and trims surrounding spaces", () => {
    assert.deepEqual(validateDisplayName("  Alex Rivera  "), {
      valid: true,
      value: "Alex Rivera",
    });

    const tooShort = validateDisplayName(" A ");
    assert.equal(tooShort.valid, false);
    if (!tooShort.valid) {
      assert.ok(tooShort.error.includes(String(MIN_DISPLAY_NAME_LENGTH)));
    }

    const tooLong = validateDisplayName("x".repeat(MAX_DISPLAY_NAME_LENGTH + 1));
    assert.equal(tooLong.valid, false);
    if (!tooLong.valid) {
      assert.ok(tooLong.error.includes(String(MAX_DISPLAY_NAME_LENGTH)));
    }
  });

  it("validates password length and confirmation match consistently", () => {
    assert.match(validatePasswordPair("short") ?? "", new RegExp(String(MIN_PASSWORD_LENGTH)));
    assert.equal(validatePasswordPair("strongpass1"), null);
    assert.match(validatePasswordPair("strongpass1", "differentpass") ?? "", /do not match/i);
    assert.equal(validatePasswordPair("strongpass1", "strongpass1"), null);
  });

  it("extracts expired/denied recovery callback errors from search params and URL hash", () => {
    assert.equal(parseAuthCallbackError("", ""), null);

    const hashExpired = parseAuthCallbackError(
      "",
      "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired",
    );
    assert.match(hashExpired ?? "", /invalid or has expired/i);

    const searchError = parseAuthCallbackError(
      "?error=server_error&error_description=Temporary+failure",
      "",
    );
    assert.equal(searchError, "Temporary failure");
  });

  it("distinguishes network/transient errors from invalid session errors", () => {
    assert.equal(
      isNetworkAuthError({ name: "AuthRetryableFetchError", message: "fetch failed" }),
      true,
    );
    assert.equal(isNetworkAuthError({ status: 0, message: "Network request failed" }), true);
    assert.equal(isNetworkAuthError({ status: 503, message: "Service unavailable" }), true);
    assert.equal(isNetworkAuthError(new Error("Failed to fetch")), true);

    assert.equal(isNetworkAuthError({ status: 401, message: "Invalid Refresh Token" }), false);
    assert.equal(isNetworkAuthError({ status: 403, message: "Forbidden" }), false);
    assert.equal(isNetworkAuthError(null), false);
  });

  it("derives fallback display names from metadata full_name, name, then email", () => {
    assert.equal(
      deriveFallbackDisplayName({
        email: "alice@example.com",
        user_metadata: { full_name: "  Alice B  ", name: "Ignored" },
      }),
      "Alice B",
    );
    assert.equal(
      deriveFallbackDisplayName({
        email: "alice@example.com",
        user_metadata: { name: "Alice Short" },
      }),
      "Alice Short",
    );
    assert.equal(
      deriveFallbackDisplayName({
        email: "alice@example.com",
        user_metadata: {},
      }),
      "alice",
    );
    assert.equal(deriveFallbackDisplayName({ user_metadata: {} }), null);
  });

  it("handles conflict-safe profile resolution across existing, created, and racing paths", async () => {
    const existingRow: AuthProfile = {
      id: "user-1",
      display_name: "Trigger User",
      avatar_url: null,
      created_at: "2026-12-03T00:00:00Z",
    };

    // Case 1: Existing profile created by DB trigger is returned immediately without upsert.
    let upsertCalled = 0;
    const resExisting = await ensureProfileConflictSafe(
      { id: "user-1", email: "user@example.com", user_metadata: {} },
      {
        selectById: async () => ({ data: existingRow, error: null }),
        upsertIgnore: async () => {
          upsertCalled += 1;
          return { data: null, error: null };
        },
      },
    );
    assert.deepEqual(resExisting, existingRow);
    assert.equal(upsertCalled, 0);

    // Case 2: Concurrent trigger inserts row while client calls upsert(ignoreDuplicates), falling back to re-select.
    let selects = 0;
    const resConcurrent = await ensureProfileConflictSafe(
      { id: "user-1", email: "user@example.com", user_metadata: { full_name: "Trigger User" } },
      {
        selectById: async () => {
          selects += 1;
          return { data: selects === 1 ? null : existingRow, error: null };
        },
        upsertIgnore: async () => {
          upsertCalled += 1;
          return { data: null, error: null };
        },
      },
    );
    assert.equal(selects, 2);
    assert.equal(upsertCalled, 1);
    assert.deepEqual(resConcurrent, existingRow);
  });
});

describe("Milestone 1C upload error classification, empty drops, and file removal", () => {
  it("classifies HTTP 413, HTTP 429, network, and cancellation upload errors", () => {
    const msg413 = classifyUploadError(
      { statusCode: "413", message: "Payload too large" },
      MAX_UPLOAD_BYTES,
    );
    assert.match(msg413, /413/);
    assert.match(msg413, /50 MB/);

    const msg429 = classifyUploadError(
      { status: 429, message: "Too many requests" },
      MAX_UPLOAD_BYTES,
    );
    assert.match(msg429, /429/);

    const msgNet = classifyUploadError(
      new Error("Network request failed (Failed to fetch)"),
      MAX_UPLOAD_BYTES,
    );
    assert.match(msgNet, /files are still selected/i);

    assert.equal(
      classifyUploadError(new Error("Upload cancelled"), MAX_UPLOAD_BYTES),
      "Upload cancelled.",
    );
  });

  it("distinguishes empty folder drops from unrecognized non-directory drops", () => {
    assert.match(emptyDropMessage(true), /folder is empty/i);
    assert.match(emptyDropMessage(false), /No readable files/i);
  });

  it("removes individual picked files by normalized path and allows clearing to empty", () => {
    const fakeFile = (name: string) => ({ name, size: 128 }) as File;
    const items = [
      { file: fakeFile("a.txt"), relPath: "folder/a.txt" },
      { file: fakeFile("large.bin"), relPath: "folder/large.bin" },
      { file: fakeFile("b.txt"), relPath: "folder/sub/b.txt" },
    ];
    const paths = ["folder/a.txt", "folder/large.bin", "folder/sub/b.txt"];

    const remaining = applyRemovePickedFile(items, paths, "folder/large.bin");
    assert.equal(remaining.length, 2);
    assert.deepEqual(
      remaining.map((it) => it.relPath),
      ["folder/a.txt", "folder/sub/b.txt"],
    );

    const empty = applyRemovePickedFile([items[0]], ["folder/a.txt"], "folder/a.txt");
    assert.deepEqual(empty, []);
  });
});

describe("Milestone 1B/1D SQL migration safety and CI workflow separation", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");

  it("enforces SECURITY DEFINER hardening, privilege revocations, and rollback in Phase 1 migration", () => {
    const sqlPath = path.join(
      repoRoot,
      "supabase/migrations/20261203011500_phase1_auth_profile_trigger.sql",
    );
    const sql = fs.readFileSync(sqlPath, "utf8");

    assert.match(sql, /SECURITY DEFINER/);
    assert.match(sql, /SET search_path = ''/);
    assert.match(sql, /COALESCE\(/);
    assert.doesNotMatch(sql, /pg_catalog\.coalesce/i);
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.handle_new_user\(\) FROM PUBLIC, anon, authenticated;/,
    );
    assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
    assert.match(sql, /DROP TRIGGER IF EXISTS on_auth_user_created ON auth\.users;/);
    assert.match(sql, /DROP FUNCTION IF EXISTS public\.handle_new_user\(\);/);
  });

  it("defines separated CI gates (12A lint/tsc, 12B tests, 12C Linux build) without applying live DB changes", () => {
    const ciPath = path.join(repoRoot, ".github/workflows/ci.yml");
    const yaml = fs.readFileSync(ciPath, "utf8");

    assert.match(yaml, /Gate 12A/);
    assert.match(yaml, /tsc --noEmit/);
    assert.match(yaml, /node \.\/node_modules\/eslint\/bin\/eslint\.js/);
    assert.match(yaml, /Gate 12B/);
    assert.match(yaml, /bun run test/);
    assert.match(yaml, /Gate 12C/);
    assert.match(yaml, /bun run build/);
    assert.match(yaml, /bun install --frozen-lockfile/);
    assert.doesNotMatch(yaml, /npm ci/);
    assert.doesNotMatch(yaml, /db push|supabase migrations|psql/i);
  });
});
