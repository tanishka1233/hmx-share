import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

describe("Anonymous-first product rules", () => {
  it("homepage opens publicly and exposes a prominent upload action", () => {
    const home = read("src/routes/index.tsx");
    assert.match(home, /createFileRoute\("\/"\)/);
    assert.match(home, /to="\/upload"/);
    assert.match(home, /Upload Files/);
    assert.doesNotMatch(home, /beforeLoad|redirect\(|signin/);
  });

  it("upload route has no authentication gate", () => {
    const upload = read("src/routes/upload.tsx");
    assert.match(upload, /createFileRoute\("\/upload"\)/);
    assert.doesNotMatch(upload, /beforeLoad|redirect\(|requireSupabaseAuth/);
    assert.match(upload, /initTransferUploadFn/);
    assert.match(upload, /completeTransferUploadFn/);
  });

  it("download route has no authentication gate and works for anonymous recipients", () => {
    const download = read("src/routes/download.tsx");
    assert.match(download, /createFileRoute\("\/download"\)/);
    assert.doesNotMatch(download, /beforeLoad|redirect\(|requireSupabaseAuth/);
    assert.match(download, /prepareTransferDownloadFn/);
  });

  it("public server functions do not require auth while account functions do", () => {
    const fns = read("src/lib/transfers.functions.ts");
    const blockFor = (name: string) => {
      const start = fns.indexOf(`export const ${name}`);
      assert.notEqual(start, -1, `${name} must exist`);
      const next = fns.indexOf("export const", start + 1);
      return fns.slice(start, next === -1 ? fns.length : next);
    };

    for (const name of [
      "initTransferUploadFn",
      "completeTransferUploadFn",
      "cancelTransferUploadFn",
      "lookupTransferByCodeFn",
      "prepareTransferDownloadFn",
      "getTransferPreviewUrlFn",
    ]) {
      assert.doesNotMatch(blockFor(name), /requireSupabaseAuth/, `${name} must stay public`);
    }
    for (const name of ["deleteTransferFn", "extendTransferExpiryFn"]) {
      assert.match(blockFor(name), /requireSupabaseAuth/, `${name} must stay authenticated`);
    }
  });

  it("navigation keeps optional Sign In and Sign Up and logout returns home", () => {
    const nav = read("src/components/Nav.tsx");
    assert.match(nav, /to="\/signin"/);
    assert.match(nav, /to="\/signup"/);
    assert.match(nav, /navigate\(\{ to: "\/", replace: true \}\)/);
    assert.doesNotMatch(nav, /navigate\(\{ to: "\/signin", replace: true \}\)/);
  });

  it("preserves account-only routes behind the authenticated layout", () => {
    const guard = read("src/routes/_authenticated/route.tsx");
    assert.match(guard, /supabase\.auth\.getUser\(\)/);
    assert.match(guard, /redirect\(\{ to: "\/signin" \}\)/);
    for (const page of ["dashboard", "transfers", "downloads", "settings"]) {
      assert.match(
        read(`src/routes/_authenticated/${page}.tsx`),
        /createFileRoute\("\/_authenticated\//,
      );
    }
  });

  it("keeps security guarantees intact for anonymous access", () => {
    const client = read("src/integrations/supabase/client.ts");
    const upload = read("src/routes/upload.tsx");
    const server = read("src/integrations/supabase/client.server.ts");
    const security = read("src/lib/transfer-security.ts");
    const phase0 = read("supabase/migrations/20261202171500_phase0_security_hardening.sql");
    const hook = read("src/routes/api/public/hooks/expire-transfers.ts");

    assert.doesNotMatch(client, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.doesNotMatch(upload, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(client, /VITE_SUPABASE_ANON_KEY/);
    assert.match(upload, /VITE_SUPABASE_ANON_KEY/);
    assert.match(server, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(security, /MAX_UPLOAD_BYTES = 50 \* 1024 \* 1024/);
    assert.match(security, /SlidingWindowRateLimiter/);
    assert.match(phase0, /'transfers', 'transfers', false, 52428800/);
    assert.match(phase0, /REVOKE ALL ON public\.transfers FROM PUBLIC, anon, authenticated;/);
    assert.match(
      phase0,
      /REVOKE ALL ON FUNCTION public\.get_transfer_by_code\(TEXT\) FROM PUBLIC, anon, authenticated;/,
    );
    assert.match(phase0, /download_count = download_count \+ 1/);
    assert.doesNotMatch(phase0, /download_count\s*<\s*=?\s*\d+/i);
    assert.match(hook, /timingSafeBearerMatch/);
  });
});
