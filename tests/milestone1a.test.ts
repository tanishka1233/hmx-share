import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  runDownloadLookup,
  syncDownloadInitialCode,
  type DownloadLookupContext,
  type DownloadLookupViewState,
} from "../src/lib/download-lookup.ts";
import { formatBytes } from "../src/lib/format.ts";
import {
  executeClearDownloadHistory,
  executeTransferDelete,
  executeTransferExtend,
  runWithSyncGuard,
} from "../src/lib/transfer-actions.ts";
import { parseLookupCode } from "../src/lib/transfer-security.ts";
import type { PublicTransferInfo } from "../src/lib/transfers.server.ts";
import type { TransferRow } from "../src/lib/transfers.ts";

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePublicTransfer(code: string): PublicTransferInfo {
  return {
    id: `id-${code}`,
    transfer_code: code,
    file_name: `${code}.zip`,
    file_size: 2048,
    file_type: "application/zip",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    download_count: 0,
    file_count: 1,
    is_manifest: false,
  };
}

function makeTransferRow(id = "tr-1", code = "HMX-8D4KQ2"): TransferRow {
  return {
    id,
    transfer_code: code,
    file_name: "bundle.zip",
    file_size: 1024,
    file_type: "application/zip",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    download_count: 2,
    status: "active",
    file_count: 1,
    user_id: "user-1",
  };
}

function createMockLookupHarness(
  lookupByCode: (code: string) => Promise<PublicTransferInfo | null>,
  initialUrlCode?: string,
) {
  let state: DownloadLookupViewState = {
    code: initialUrlCode ?? "",
    loading: false,
    transfer: null,
    error: null,
    errorTitle: null,
  };
  let previewClearedCount = 0;
  const navigatedCodes: Array<string | undefined> = [];

  const ctx: DownloadLookupContext = {
    lookupRunIdRef: { current: 0 },
    lastResolvedCodeRef: { current: null },
    preservingFormErrorRef: { current: false },
    currentUrlCodeRef: { current: initialUrlCode },
    lookupByCode,
    navigateCode: (nextCode) => {
      navigatedCodes.push(nextCode);
      // Mirror reactive TanStack Router search-param update -> useEffect([initialCode])
      void syncDownloadInitialCode(ctx, nextCode);
    },
    setState: (patch) => {
      state = { ...state, ...patch };
    },
    clearPreviewUrl: () => {
      previewClearedCount++;
    },
  };

  return {
    ctx,
    getState: () => state,
    getNavigatedCodes: () => navigatedCodes,
    getPreviewClearedCount: () => previewClearedCount,
  };
}

describe("Milestone 1A — P1-03: Runtime lookup race & state synchronization", () => {
  it("validates submitted lookup codes via parseLookupCode()", () => {
    assert.deepEqual(parseLookupCode(""), {
      valid: false,
      error: "Enter the transfer code from your sender.",
    });
    assert.deepEqual(parseLookupCode("   "), {
      valid: false,
      error: "Enter the transfer code from your sender.",
    });
    assert.deepEqual(parseLookupCode("abc"), {
      valid: false,
      error: "Enter the 6-character transfer code (it starts with HMX-).",
    });
    assert.deepEqual(parseLookupCode("HMX-0O1IL2"), {
      valid: false,
      error: "Enter the 6-character transfer code (it starts with HMX-).",
    });
    assert.deepEqual(parseLookupCode(" hmx8d4kq2 "), {
      valid: true,
      code: "HMX-8D4KQ2",
    });
    assert.deepEqual(parseLookupCode("HMX-8D4KQ2"), {
      valid: true,
      code: "HMX-8D4KQ2",
    });
  });

  it("ignores older out-of-order response when second lookup finishes before the first", async () => {
    const first = deferred<PublicTransferInfo | null>();
    const second = deferred<PublicTransferInfo | null>();
    const called: string[] = [];

    const harness = createMockLookupHarness((code) => {
      called.push(code);
      return code === "HMX-222222" ? first.promise : second.promise;
    });

    const p1 = runDownloadLookup(harness.ctx, "HMX-222222", "form");
    assert.equal(harness.getState().loading, true);
    assert.equal(harness.ctx.lookupRunIdRef.current, 1);

    const p2 = runDownloadLookup(harness.ctx, "HMX-333333", "form");
    assert.equal(harness.ctx.lookupRunIdRef.current, 2);

    // Second finishes first
    const transfer2 = makePublicTransfer("HMX-333333");
    second.resolve(transfer2);
    await p2;

    assert.equal(harness.getState().loading, false);
    assert.equal(harness.getState().transfer?.transfer_code, "HMX-333333");
    assert.equal(harness.getState().error, null);
    // Navigating to HMX-333333 must NOT re-trigger a 3rd lookup
    assert.deepEqual(called, ["HMX-222222", "HMX-333333"]);
    assert.deepEqual(harness.getNavigatedCodes(), ["HMX-333333"]);

    // First finishes afterward (stale!) — must NOT overwrite state or navigate
    first.resolve(makePublicTransfer("HMX-222222"));
    await p1;

    assert.equal(harness.getState().transfer?.transfer_code, "HMX-333333");
    assert.equal(harness.getState().loading, false);
    assert.deepEqual(harness.getNavigatedCodes(), ["HMX-333333"]);
  });

  it("prevents pending lookup from restoring transfer after user navigates/resets to bare /download", async () => {
    const pending = deferred<PublicTransferInfo | null>();
    const harness = createMockLookupHarness(() => pending.promise, "HMX-222222");

    const inflight = runDownloadLookup(harness.ctx, "HMX-222222", "form");
    assert.equal(harness.getState().loading, true);

    // User clicks bare Download link -> initialCode becomes undefined
    await syncDownloadInitialCode(harness.ctx, undefined);
    assert.equal(harness.getState().loading, false);
    assert.equal(harness.getState().transfer, null);
    assert.equal(harness.getState().code, "");
    assert.equal(harness.getState().error, null);

    // Earlier lookup resolves later -> completely ignored
    pending.resolve(makePublicTransfer("HMX-222222"));
    await inflight;

    assert.equal(harness.getState().loading, false);
    assert.equal(harness.getState().transfer, null);
    assert.equal(harness.getState().code, "");
    assert.deepEqual(harness.getNavigatedCodes(), []);
  });

  it("clears stale ?code= query parameter after failed form submissions while showing distinct error titles", async () => {
    const harness = createMockLookupHarness(async (code) => {
      if (code === "HMX-ZZZZZZ") return null;
      if (code === "HMX-ERRERR") throw new Error("Service unavailable");
      return makePublicTransfer(code);
    }, "HMX-OLD234");

    // 1) Invalid format submitted while URL holds ?code=HMX-OLD234
    await runDownloadLookup(harness.ctx, "abc", "form");
    assert.equal(harness.ctx.currentUrlCodeRef.current, undefined);
    assert.deepEqual(harness.getNavigatedCodes(), [undefined]);
    assert.equal(harness.getState().errorTitle, "Invalid code");
    assert.equal(
      harness.getState().error,
      "Enter the 6-character transfer code (it starts with HMX-).",
    );
    assert.equal(harness.getState().transfer, null);

    // 2) Valid-format missing transfer submitted while old URL query exists
    harness.ctx.currentUrlCodeRef.current = "HMX-OLD234";
    await runDownloadLookup(harness.ctx, "HMX-ZZZZZZ", "form");
    assert.equal(harness.ctx.currentUrlCodeRef.current, undefined);
    assert.equal(harness.getState().errorTitle, "Not found");
    assert.equal(harness.getState().error, "Invalid or expired transfer code.");

    // 3) Network/server failure while old URL query exists
    harness.ctx.currentUrlCodeRef.current = "HMX-OLD234";
    await runDownloadLookup(harness.ctx, "HMX-ERRERR", "form");
    assert.equal(harness.ctx.currentUrlCodeRef.current, undefined);
    assert.equal(harness.getState().errorTitle, "Lookup failed");
    assert.equal(harness.getState().error, "Service unavailable");
  });
});

describe("Milestone 1A — P1-02: Mutation handlers, confirm cancel & synchronous locking", () => {
  it("prevents same-tick duplicate execution with runWithSyncGuard and unlocks on error", async () => {
    const busyRef = { current: false };
    const busyStates: boolean[] = [];
    const pending = deferred<void>();
    let runs = 0;

    const firstCall = runWithSyncGuard(
      busyRef,
      (b) => busyStates.push(b),
      () => {
        runs++;
        return pending.promise;
      },
    );
    assert.equal(busyRef.current, true);
    assert.deepEqual(busyStates, [true]);

    const duplicateRan = await runWithSyncGuard(
      busyRef,
      (b) => busyStates.push(b),
      () => {
        runs++;
      },
    );
    assert.equal(duplicateRan, false);
    assert.equal(runs, 1);

    pending.reject(new Error("transient failure"));
    await assert.rejects(() => firstCall, /transient failure/);
    assert.equal(busyRef.current, false);
    assert.deepEqual(busyStates, [true, false]);

    // Subsequent retry after failure runs cleanly and toggles state back cleanly
    const retryRan = await runWithSyncGuard(
      busyRef,
      (b) => busyStates.push(b),
      async () => {
        runs++;
      },
    );
    assert.equal(retryRan, true);
    assert.equal(runs, 2);
    assert.equal(busyRef.current, false);
    assert.deepEqual(busyStates, [true, false, true, false]);
  });

  it("handles executeTransferDelete confirmation cancel, success invalidation, and error isolation", async () => {
    const row = makeTransferRow();
    let removed = 0;
    let invalidated = 0;
    const successes: string[] = [];
    const errors: string[] = [];

    // 1) Confirm cancelled -> nothing mutates or invalidates
    const cancelRes = await executeTransferDelete({
      transfer: row,
      confirm: () => false,
      removeTransfer: async () => {
        removed++;
      },
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(cancelRes, { cancelled: true, ok: false });
    assert.equal(removed, 0);
    assert.equal(invalidated, 0);
    assert.deepEqual(successes, []);
    assert.deepEqual(errors, []);

    // 2) Delete fails -> error surfaced, cache NOT invalidated
    const failRes = await executeTransferDelete({
      transfer: row,
      confirm: () => true,
      removeTransfer: async () => {
        throw new Error("Storage unavailable");
      },
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(failRes, { cancelled: false, ok: false });
    assert.equal(invalidated, 0);
    assert.deepEqual(errors, ["Storage unavailable"]);

    // 3) Retry succeeds -> removes, toasts, and invalidates
    const okRes = await executeTransferDelete({
      transfer: row,
      confirm: () => true,
      removeTransfer: async () => {
        removed++;
      },
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(okRes, { cancelled: false, ok: true });
    assert.equal(removed, 1);
    assert.equal(invalidated, 1);
    assert.deepEqual(successes, ["Transfer deleted"]);
  });

  it("handles executeTransferExtend and executeClearDownloadHistory success & failure paths", async () => {
    const row = makeTransferRow();
    let invalidated = 0;
    const successes: string[] = [];
    const errors: string[] = [];

    const badExtend = await executeTransferExtend({
      transfer: row,
      addMs: 600_000,
      extendTransfer: async () => {
        throw new Error("Cannot extend expired transfer");
      },
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(badExtend, { ok: false });
    assert.equal(invalidated, 0);
    assert.deepEqual(errors, ["Cannot extend expired transfer"]);

    const okExtend = await executeTransferExtend({
      transfer: row,
      addMs: 600_000,
      extendTransfer: async () => "2026-12-03T02:00:00Z",
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(okExtend, { ok: true });
    assert.equal(invalidated, 1);
    assert.deepEqual(successes, ["Expiry extended"]);

    const cancelClear = await executeClearDownloadHistory({
      confirm: () => false,
      clearHistory: async () => ({ error: null }),
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(cancelClear, { cancelled: true, ok: false });

    const errClear = await executeClearDownloadHistory({
      confirm: () => true,
      clearHistory: async () => ({ error: { message: "RLS rejected" } }),
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(errClear, { cancelled: false, ok: false });
    assert.equal(errors.at(-1), "RLS rejected");

    const okClear = await executeClearDownloadHistory({
      confirm: () => true,
      clearHistory: async () => ({ error: null }),
      invalidate: async () => {
        invalidated++;
      },
      notifySuccess: (m) => successes.push(m),
      notifyError: (m) => errors.push(m),
    });
    assert.deepEqual(okClear, { cancelled: false, ok: true });
    assert.equal(invalidated, 2);
    assert.equal(successes.at(-1), "History cleared");
  });
});

describe("Milestone 1A — P1-04: formatBytes & browser client with process undefined", () => {
  it("formats zero, negative, fractional, NaN, Infinity, and extremely large values safely", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(-0), "0 B");
    assert.equal(formatBytes(-1), "0 B");
    assert.equal(formatBytes(-1024), "0 B");
    assert.equal(formatBytes(Number.NaN), "0 B");
    assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
    assert.equal(formatBytes(Number.NEGATIVE_INFINITY), "0 B");
    assert.equal(formatBytes(0.2), "0 B");
    assert.equal(formatBytes(0.5), "1 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1024), "1.00 KB");
    assert.equal(formatBytes(50 * 1024 * 1024), "50.00 MB");
    assert.equal(formatBytes(1024 ** 6), "1048576.00 TB");
    const maxFormatted = formatBytes(Number.MAX_VALUE);
    assert.equal(maxFormatted.endsWith(" TB"), true);
    assert.equal(maxFormatted.includes("NaN"), false);
    assert.equal(maxFormatted.includes("undefined"), false);
  });

  it("initializes cleanly when globalThis.process is undefined without throwing ReferenceError", async () => {
    const { supabase } = await import("../src/integrations/supabase/client.ts");
    const origProcessDesc = Object.getOwnPropertyDescriptor(globalThis, "process");

    try {
      Object.defineProperty(globalThis, "process", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      assert.equal(typeof process, "undefined");

      // Should throw explicit missing-env message instead of ReferenceError / TypeError
      assert.throws(() => {
        void supabase.auth;
      }, /Missing Supabase environment variable\(s\)/);
    } finally {
      if (origProcessDesc) {
        Object.defineProperty(globalThis, "process", origProcessDesc);
      }
    }

    // With process.env populated (SSR fallback), client initializes cleanly
    const origUrl = process.env.SUPABASE_URL;
    const origKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    try {
      process.env.SUPABASE_URL = "https://mock.supabase.local";
      process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test_key";
      assert.ok(supabase.auth);
    } finally {
      if (origUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = origKey;
    }
  });
});
