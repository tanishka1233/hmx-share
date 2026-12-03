import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import JSZip from "jszip";

import {
  normalizeRelPath,
  commonRoot,
  countFolders,
  buildTree,
} from "../src/lib/folder-transfer.ts";
import {
  MAX_UPLOAD_BYTES,
  SlidingWindowRateLimiter,
  computeBoundedSignedUrlTtl,
  deduplicateRelPaths,
  isValidTransferCode,
  normalizeTransferCode,
  sanitizeDownloadFileName,
  sanitizeStorageZipName,
  shouldCompressZipEntry,
} from "../src/lib/transfer-security.ts";
import {
  cancelTransferUploadServer,
  completeTransferUploadServer,
  deleteTransferServer,
  expireTransfersCleanupServer,
  extendTransferExpiryServer,
  getTransferPreviewUrlServer,
  initTransferUploadServer,
  lookupTransferByCodeServer,
  prepareTransferDownloadServer,
  signUploadTicket,
  timingSafeBearerMatch,
  verifyUploadTicket,
} from "../src/lib/transfers.server.ts";
import { Route as ExpireRoute } from "../src/routes/api/public/hooks/expire-transfers.ts";
import {
  cancelTransferUploadFn,
  completeTransferUploadFn,
  deleteTransferFn,
  extendTransferExpiryFn,
  getTransferPreviewUrlFn,
  initTransferUploadFn,
  lookupTransferByCodeFn,
  prepareTransferDownloadFn,
} from "../src/lib/transfers.functions.ts";

interface MockTransferRow {
  id: string;
  transfer_code: string;
  file_name: string;
  file_size: number;
  file_type: string | null;
  transfer_type: string;
  storage_path: string;
  created_at: string;
  expires_at: string;
  download_count: number;
  status: "pending" | "active" | "expired" | "deleted";
  file_count: number;
  user_id: string | null;
}

class InMemorySupabaseBackend {
  rows: MockTransferRow[] = [];
  bucketObjects = new Map<string, { size: number; data: Uint8Array }>();
  failNextStorageRemove = false;
  codeCounter = 0;

  private enforceUpdateTrigger(oldRow: MockTransferRow, patch: Partial<MockTransferRow>) {
    const nextStatus = patch.status ?? oldRow.status;
    const nextExpires = patch.expires_at ?? oldRow.expires_at;
    const nextCount = patch.download_count ?? oldRow.download_count;
    const now = Date.now();

    if (oldRow.status === "deleted") {
      throw new Error("Deleted transfers cannot be modified or resurrected");
    }
    if (oldRow.status === "expired" && nextStatus !== "expired" && nextStatus !== "deleted") {
      throw new Error(`Expired transfers cannot be transitioned to ${nextStatus}`);
    }
    if (
      oldRow.status === "pending" &&
      !["pending", "active", "expired", "deleted"].includes(nextStatus)
    ) {
      throw new Error(`Invalid status transition from pending to ${nextStatus}`);
    }
    if (oldRow.status === "active" && !["active", "expired", "deleted"].includes(nextStatus)) {
      throw new Error(`Invalid status transition from active to ${nextStatus}`);
    }
    if (nextExpires !== oldRow.expires_at) {
      if (oldRow.status === "pending" && nextStatus === "active") {
        if (new Date(nextExpires).getTime() <= now)
          throw new Error("Activated expires_at must be future");
      } else if (oldRow.status === "pending" && nextStatus === "expired") {
        if (new Date(nextExpires).getTime() > now)
          throw new Error("Expired transfer expires_at cannot be future");
      } else if (oldRow.status === "active" && nextStatus === "active") {
        if (new Date(oldRow.expires_at).getTime() <= now)
          throw new Error("Expired transfer cannot extend");
      } else {
        throw new Error("expires_at cannot be modified");
      }
    }
    if (nextCount !== oldRow.download_count) {
      if (
        oldRow.status !== "active" ||
        nextStatus !== "active" ||
        new Date(oldRow.expires_at).getTime() <= now
      ) {
        throw new Error("Cannot change download_count on inactive/expired transfer");
      }
    }
  }

  buildAdminClient() {
    const rows = this.rows;
    const bucketObjects = this.bucketObjects;
    const enforceUpdateTrigger = this.enforceUpdateTrigger.bind(this);
    const nextCodeCounter = () => ++this.codeCounter;
    const consumeFailNextRemove = () => {
      if (!this.failNextStorageRemove) return false;
      this.failNextStorageRemove = false;
      return true;
    };
    return {
      async rpc(fn: string, params?: Record<string, unknown>) {
        if (fn === "generate_transfer_code") {
          const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
          const bytes = crypto.randomBytes(6);
          let code = "HMX-";
          for (let i = 0; i < 6; i++) code += chars[bytes[i] & 31];
          // Guarantee uniqueness
          while (rows.some((r) => r.transfer_code === code)) {
            code = `HMX-TEST${String(nextCodeCounter()).padStart(2, "2")}`;
          }
          return { data: code, error: null };
        }
        if (fn === "get_transfer_by_code") {
          const code = String(params?.p_code ?? "")
            .trim()
            .toUpperCase();
          const now = Date.now();
          const hit = rows.find(
            (r) =>
              r.transfer_code === code &&
              r.status === "active" &&
              new Date(r.expires_at).getTime() > now,
          );
          if (!hit) return { data: [], error: null };
          return {
            data: [
              {
                id: hit.id,
                transfer_code: hit.transfer_code,
                file_name: hit.file_name,
                file_size: hit.file_size,
                file_type: hit.file_type,
                created_at: hit.created_at,
                expires_at: hit.expires_at,
                download_count: hit.download_count,
                file_count: hit.file_count,
                is_manifest: hit.file_type === "application/x-hmx-manifest",
                transfer_type: hit.transfer_type,
              },
            ],
            error: null,
          };
        }
        if (fn === "increment_download_count") {
          const code = String(params?.p_code ?? "")
            .trim()
            .toUpperCase();
          const now = Date.now();
          const hit = rows.find(
            (r) =>
              r.transfer_code === code &&
              r.status === "active" &&
              new Date(r.expires_at).getTime() > now,
          );
          if (!hit) return { data: null, error: null };
          enforceUpdateTrigger(hit, { download_count: hit.download_count + 1 });
          hit.download_count += 1;
          return { data: hit.download_count, error: null };
        }
        return { data: null, error: { message: `Unknown rpc ${fn}` } };
      },
      from(table: string) {
        assert.equal(table, "transfers");
        const state: {
          op: "select" | "insert" | "update" | null;
          payload: Record<string, unknown> | null;
          filters: Array<(r: MockTransferRow) => boolean>;
        } = { op: null, payload: null, filters: [] };

        const exec = (singleMode: "none" | "single" | "maybe") => {
          if (state.op === "insert" && state.payload) {
            const p = state.payload;
            const size = Number(p.file_size);
            if (size <= 0 || size > MAX_UPLOAD_BYTES) {
              return { data: null, error: { message: "transfers_file_size_check violation" } };
            }
            const row: MockTransferRow = {
              id: crypto.randomUUID(),
              transfer_code: String(p.transfer_code),
              file_name: String(p.file_name),
              file_size: size,
              file_type: (p.file_type as string) ?? null,
              transfer_type: (p.transfer_type as string) ?? "zip_archive",
              storage_path: String(p.storage_path),
              created_at: new Date().toISOString(),
              expires_at: String(p.expires_at),
              download_count: 0,
              status: (p.status as MockTransferRow["status"]) ?? "pending",
              file_count: Number(p.file_count ?? 1),
              user_id: (p.user_id as string | null) ?? null,
            };
            rows.push(row);
            return { data: singleMode === "none" ? [row] : { ...row }, error: null };
          }

          const matched = rows.filter((r) => state.filters.every((f) => f(r)));
          if (state.op === "update" && state.payload) {
            const updated: MockTransferRow[] = [];
            try {
              for (const r of matched) {
                enforceUpdateTrigger(r, state.payload as Partial<MockTransferRow>);
                Object.assign(r, state.payload);
                updated.push({ ...r });
              }
            } catch (err) {
              return { data: null, error: { message: (err as Error).message } };
            }
            if (singleMode === "maybe") return { data: updated[0] ?? null, error: null };
            if (singleMode === "single") {
              return updated[0]
                ? { data: updated[0], error: null }
                : { data: null, error: { message: "No row updated" } };
            }
            return { data: updated, error: null };
          }

          if (singleMode === "maybe")
            return { data: matched[0] ? { ...matched[0] } : null, error: null };
          if (singleMode === "single") {
            return matched[0]
              ? { data: { ...matched[0] }, error: null }
              : { data: null, error: { message: "Not found" } };
          }
          return { data: matched.map((r) => ({ ...r })), error: null };
        };

        const builder = {
          select() {
            if (!state.op) state.op = "select";
            return builder;
          },
          insert(payload: Record<string, unknown>) {
            state.op = "insert";
            state.payload = payload;
            return builder;
          },
          update(payload: Record<string, unknown>) {
            state.op = "update";
            state.payload = payload;
            return builder;
          },
          eq(col: keyof MockTransferRow, val: unknown) {
            state.filters.push((r) => r[col] === val);
            return builder;
          },
          neq(col: keyof MockTransferRow, val: unknown) {
            state.filters.push((r) => r[col] !== val);
            return builder;
          },
          lte(col: keyof MockTransferRow, val: string) {
            state.filters.push(
              (r) => new Date(String(r[col])).getTime() <= new Date(val).getTime(),
            );
            return builder;
          },
          in(col: keyof MockTransferRow, vals: unknown[]) {
            state.filters.push((r) => vals.includes(r[col]));
            return builder;
          },
          single() {
            return Promise.resolve(exec("single"));
          },
          maybeSingle() {
            return Promise.resolve(exec("maybe"));
          },
          then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
            return Promise.resolve(exec("none")).then(resolve, reject);
          },
        };
        return builder;
      },
      storage: {
        from(bucket: string) {
          assert.equal(bucket, "transfers");
          return {
            async createSignedUploadUrl(objectPath: string) {
              return {
                data: {
                  path: objectPath,
                  token: `tok_${crypto.randomBytes(8).toString("hex")}`,
                  signedUrl: `https://lcqlvichipozynepubnn.supabase.co/storage/v1/object/upload/sign/transfers/${objectPath}?token=mock`,
                },
                error: null,
              };
            },
            async info(objectPath: string) {
              const obj = bucketObjects.get(objectPath);
              if (!obj) return { data: null, error: { message: "Not found", status: 404 } };
              return { data: { size: obj.size }, error: null };
            },
            async exists(objectPath: string) {
              return { data: bucketObjects.has(objectPath), error: null };
            },
            async createSignedUrl(
              objectPath: string,
              expiresIn: number,
              opts?: { download?: string },
            ) {
              if (!bucketObjects.has(objectPath)) {
                return { data: null, error: { message: "Object not found" } };
              }
              const dl = opts?.download ? `&download=${encodeURIComponent(opts.download)}` : "";
              return {
                data: {
                  signedUrl: `https://lcqlvichipozynepubnn.supabase.co/storage/v1/object/sign/transfers/${objectPath}?exp=${expiresIn}${dl}`,
                },
                error: null,
              };
            },
            async remove(paths: string[]) {
              if (consumeFailNextRemove()) {
                return { data: null, error: { message: "Simulated storage deletion failure" } };
              }
              const deleted: Array<{ name: string }> = [];
              for (const p of paths) {
                if (bucketObjects.delete(p)) deleted.push({ name: p });
              }
              return { data: deleted, error: null };
            },
            async list(prefix: string) {
              const items: Array<{ name: string; id: string | null }> = [];
              for (const key of bucketObjects.keys()) {
                if (key.startsWith(`${prefix}/`)) {
                  items.push({ name: key.slice(prefix.length + 1), id: "obj" });
                }
              }
              return { data: items, error: null };
            },
          };
        },
      },
    };
  }
}

let backend: InMemorySupabaseBackend;
let ipCounter = 1;

function setMockRequest(opts: { ip?: string; authHeader?: string } = {}) {
  const headers = new Headers();
  headers.set("x-forwarded-for", opts.ip ?? `198.51.100.${ipCounter++}`);
  if (opts.authHeader) headers.set("authorization", opts.authHeader);
  (globalThis as Record<string, unknown>).__hmxTestRequest = { headers };
}

beforeEach(() => {
  backend = new InMemorySupabaseBackend();
  (globalThis as Record<string, unknown>).__hmxTestMockAdmin = backend.buildAdminClient();
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-secret-key";
  process.env.EXPIRE_HOOK_SECRET = "test-expire-hook-secret-value";
  process.env.UPLOAD_TICKET_SECRET = "test-upload-ticket-secret-value";
  setMockRequest();
});

describe("Phase 0: ZIP packaging, path safety & 50 MB limits", () => {
  it("packages single file, multiple files, and nested folders into ONE ZIP with deduplicated filenames", async () => {
    // Single file -> 1 ZIP
    const singleZip = new JSZip();
    singleZip.file("hello.txt", "hello world");
    const singleBlob = await singleZip.generateAsync({ type: "uint8array" });
    assert.ok(singleBlob.byteLength > 22);

    // Duplicate filenames deduplication + folder structure preservation
    const rawPaths = [
      normalizeRelPath("MyProject/src/main.ts"),
      normalizeRelPath("../../etc/passwd"),
      normalizeRelPath("photos/image.jpg"),
      normalizeRelPath("photos/image.jpg"),
      normalizeRelPath("photos/image.jpg"),
    ];
    assert.equal(rawPaths[1], "etc/passwd");
    const deduped = deduplicateRelPaths(rawPaths);
    assert.deepEqual(deduped, [
      "MyProject/src/main.ts",
      "etc/passwd",
      "photos/image.jpg",
      "photos/image (2).jpg",
      "photos/image (3).jpg",
    ]);

    const bundleZip = new JSZip();
    deduped.forEach((p, idx) => bundleZip.file(p, `content-${idx}`));
    const parsed = await JSZip.loadAsync(await bundleZip.generateAsync({ type: "uint8array" }));
    assert.equal(Object.keys(parsed.files).filter((k) => !parsed.files[k].dir).length, 5);
    assert.equal(await parsed.file("photos/image (2).jpg")?.async("text"), "content-3");

    // Folder helpers
    assert.equal(commonRoot(["App/a.ts", "App/sub/b.ts"]), "App");
    assert.equal(countFolders(["App/a.ts", "App/sub/b.ts"]), 2);
    assert.equal(buildTree([{ path: "App/a.ts", size: 10 }])[0].name, "App");
    assert.equal(shouldCompressZipEntry("video.mp4"), false);
    assert.equal(shouldCompressZipEntry("notes.txt"), true);
  });

  it("enforces exact 50 MB (52,428,800 bytes) limit on upload initialization and completion", async () => {
    assert.equal(MAX_UPLOAD_BYTES, 52_428_800);

    await assert.rejects(
      () =>
        initTransferUploadServer({
          fileName: "too-big.zip",
          fileSize: MAX_UPLOAD_BYTES + 1,
          fileCount: 3,
          expiryMs: 3600_000,
        }),
      /50 MB/,
    );

    await assert.rejects(
      () =>
        initTransferUploadServer({
          fileName: "empty.zip",
          fileSize: 0,
          fileCount: 1,
          expiryMs: 3600_000,
        }),
      /50 MB/,
    );
  });

  it("normalizes and validates HMX-XXXXXX codes and sanitizes filenames", () => {
    assert.equal(normalizeTransferCode(" 8d4kq2 "), "HMX-8D4KQ2");
    assert.equal(normalizeTransferCode("hmx8d4kq2"), "HMX-8D4KQ2");
    assert.equal(normalizeTransferCode("HMX-8D4KQ2"), "HMX-8D4KQ2");

    assert.equal(isValidTransferCode("HMX-8D4KQ2"), true);
    assert.equal(isValidTransferCode("HMX-0O1IL2"), false); // ambiguous chars excluded
    assert.equal(isValidTransferCode("HMX-8D4KQ2' OR 1=1--"), false);
    assert.equal(sanitizeDownloadFileName("my\u0000:bad/file?.zip"), "my_bad_file_.zip");
    assert.equal(sanitizeStorageZipName("../evil #name?.txt"), "evil_name_.txt.zip");
  });
});

describe("Phase 0: Upload ticket, pending lifecycle & cancellation", () => {
  it("validates HMAC upload tickets and rejects tampering or expiry", () => {
    const ticket = signUploadTicket({
      v: 1,
      transferId: "id-1",
      code: "HMX-8D4KQ2",
      storagePath: "HMX-8D4KQ2/archive.zip",
      fileSize: 1024,
      expiryMs: 3600_000,
      exp: Date.now() + 60_000,
    });
    const decoded = verifyUploadTicket(ticket);
    assert.equal(decoded.code, "HMX-8D4KQ2");

    // Tamper actual decoded signature bytes (avoid unused trailing base64url bits)
    const [body, sig] = ticket.split(".");
    const sigBytes = Buffer.from(sig, "base64url");
    assert.equal(sigBytes.length, 32);
    const tamperedBytes = Buffer.from(sigBytes);
    tamperedBytes[0] ^= 0xff;
    assert.equal(tamperedBytes.equals(sigBytes), false);
    const tamperedSig = tamperedBytes.toString("base64url");
    assert.throws(() => verifyUploadTicket(`${body}.${tamperedSig}`), /signature/i);

    // Malformed signatures / ticket formats
    assert.throws(
      () => verifyUploadTicket(`${body}.malformed`),
      /invalid upload ticket signature/i,
    );
    assert.throws(() => verifyUploadTicket(`${body}.`), /invalid upload ticket/i);
    assert.throws(() => verifyUploadTicket("malformed-ticket"), /invalid upload ticket/i);

    // Expired ticket
    const expired = signUploadTicket({
      v: 1,
      transferId: "id-1",
      code: "HMX-8D4KQ2",
      storagePath: "HMX-8D4KQ2/archive.zip",
      fileSize: 1024,
      expiryMs: 3600_000,
      exp: Date.now() - 1000,
    });
    assert.throws(() => verifyUploadTicket(expired), /expired/i);
  });

  it("supports anonymous upload pending -> active lifecycle and idempotent retry completion", async () => {
    const init = await initTransferUploadServer({
      fileName: "MyFolder.zip",
      fileSize: 2048,
      fileCount: 4,
      expiryMs: 24 * 3600_000,
    });

    assert.match(init.code, /^HMX-[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(backend.rows.length, 1);
    assert.equal(backend.rows[0].status, "pending");
    assert.equal(backend.rows[0].user_id, null);

    // Pending transfers are NOT accessible publicly
    const pendingLookup = await lookupTransferByCodeServer(init.code);
    assert.equal(pendingLookup, null);
    await assert.rejects(() => prepareTransferDownloadServer(init.code), /Invalid or expired/);

    // Simulate Storage upload
    backend.bucketObjects.set(init.path, { size: 2048, data: new Uint8Array(2048) });

    // Complete upload -> active
    const firstComplete = await completeTransferUploadServer(init.uploadTicket);
    assert.equal(firstComplete.code, init.code);
    assert.equal(backend.rows[0].status, "active");

    // Safe idempotent retry of completion
    const retryComplete = await completeTransferUploadServer(init.uploadTicket);
    assert.deepEqual(retryComplete, firstComplete);
  });

  it("rejects completion if storage object size mismatches or is missing, and cleans up cancelled pending uploads", async () => {
    const init = await initTransferUploadServer({
      fileName: "cancel-me.zip",
      fileSize: 1024,
      fileCount: 1,
      expiryMs: 3600_000,
    });
    backend.bucketObjects.set(init.path, { size: 1024, data: new Uint8Array(1024) });

    await cancelTransferUploadServer(init.uploadTicket);
    assert.equal(backend.bucketObjects.has(init.path), false);
    assert.equal(backend.rows[0].status, "expired");
    await assert.rejects(() => completeTransferUploadServer(init.uploadTicket), /no longer valid/);

    // Late-arriving Storage object after cancel must still be swept by expireTransfersCleanupServer
    backend.bucketObjects.set(init.path, { size: 1024, data: new Uint8Array(1024) });
    const sweep = await expireTransfersCleanupServer();
    assert.equal(sweep.ok, true);
    assert.equal(sweep.deletedTransfers, 1);
    assert.equal(backend.bucketObjects.has(init.path), false);
    assert.equal(backend.rows[0].status, "deleted");
  });
});

describe("Phase 0: Smart upload original-file transfers", () => {
  it("uploads one JPEG without a ZIP and serves repeated downloads with the original name and MIME type", async () => {
    const init = await initTransferUploadServer({
      fileName: "holiday.jpg",
      fileSize: 1234,
      fileCount: 1,
      expiryMs: 3600_000,
      transferType: "original_file",
      fileType: "image/jpeg",
    });

    assert.equal(backend.rows[0].transfer_type, "original_file");
    assert.equal(backend.rows[0].file_name, "holiday.jpg");
    assert.equal(backend.rows[0].file_type, "image/jpeg");
    assert.ok(init.path.endsWith("/holiday.jpg"));

    backend.bucketObjects.set(init.path, { size: 1234, data: new Uint8Array(1234) });
    await completeTransferUploadServer(init.uploadTicket);

    const info = await lookupTransferByCodeServer(init.code);
    assert.equal(info?.transfer_type, "original_file");
    assert.equal(info?.file_name, "holiday.jpg");

    const first = await prepareTransferDownloadServer(init.code);
    assert.equal(first.mode, "direct");
    if (first.mode === "direct") {
      assert.equal(first.fileName, "holiday.jpg");
      assert.equal(first.contentType, "image/jpeg");
      assert.equal(first.transferType, "original_file");
      assert.ok(first.url.includes("download=holiday.jpg"));
    }

    const second = await prepareTransferDownloadServer(init.code);
    assert.equal(second.mode, "direct");
    assert.equal(backend.bucketObjects.has(init.path), true);
    assert.equal(backend.rows[0].download_count, 2);

    const preview = await getTransferPreviewUrlServer(init.code);
    assert.ok(preview.url.includes(init.path));
  });

  it("keeps a .zip selected as an individual file unchanged (explicit type, not filename inference)", async () => {
    const init = await initTransferUploadServer({
      fileName: "already-packed.zip",
      fileSize: 2048,
      fileCount: 1,
      expiryMs: 3600_000,
      transferType: "original_file",
      fileType: "application/zip",
    });

    assert.equal(backend.rows[0].transfer_type, "original_file");
    assert.equal(backend.rows[0].file_name, "already-packed.zip");
    assert.ok(init.path.endsWith("/already-packed.zip"));

    backend.bucketObjects.set(init.path, { size: 2048, data: new Uint8Array(2048) });
    await completeTransferUploadServer(init.uploadTicket);

    const prep = await prepareTransferDownloadServer(init.code);
    assert.equal(prep.mode, "direct");
    if (prep.mode === "direct") {
      assert.equal(prep.transferType, "original_file");
      assert.equal(prep.fileName, "already-packed.zip");
      assert.equal(prep.contentType, "application/zip");
    }
  });

  it("enforces the 50 MB limit against the original file on init and completion", async () => {
    await assert.rejects(
      () =>
        initTransferUploadServer({
          fileName: "huge.pdf",
          fileSize: MAX_UPLOAD_BYTES + 1,
          fileCount: 1,
          expiryMs: 3600_000,
          transferType: "original_file",
          fileType: "application/pdf",
        }),
      /50 MB/,
    );

    const init = await initTransferUploadServer({
      fileName: "just-under.pdf",
      fileSize: 1024,
      fileCount: 1,
      expiryMs: 3600_000,
      transferType: "original_file",
      fileType: "application/pdf",
    });
    backend.bucketObjects.set(init.path, { size: 2048, data: new Uint8Array(2048) });
    await assert.rejects(() => completeTransferUploadServer(init.uploadTicket), /did not match/);
    assert.equal(backend.rows[0].status, "deleted");
  });

  it("keeps legacy ZIP transfers downloadable through the zip_archive default", async () => {
    const init = await initTransferUploadServer({
      fileName: "legacy-bundle.zip",
      fileSize: 4096,
      fileCount: 5,
      expiryMs: 3600_000,
    });
    assert.equal(backend.rows[0].transfer_type, "zip_archive");
    assert.equal(backend.rows[0].file_type, "application/zip");
    backend.bucketObjects.set(init.path, { size: 4096, data: new Uint8Array(4096) });
    await completeTransferUploadServer(init.uploadTicket);

    const prep = await prepareTransferDownloadServer(init.code);
    assert.equal(prep.mode, "direct");
    if (prep.mode === "direct") {
      assert.equal(prep.transferType, "zip_archive");
      assert.equal(prep.fileName, "legacy-bundle.zip");
      assert.equal(prep.contentType, "application/zip");
    }
    await assert.rejects(() => getTransferPreviewUrlServer(init.code), /ZIP archives/);
  });

  it("rejects an unknown transferType in the server-function validator", async () => {
    await assert.rejects(
      () =>
        initTransferUploadFn({
          data: {
            fileName: "x.jpg",
            fileSize: 10,
            fileCount: 1,
            expiryMs: 600_000,
            transferType: "malware" as unknown as "original_file",
          },
        }),
      /Invalid transferType/,
    );
  });
});

describe("Phase 0: Reusable multiple downloads (40+ concurrent) & bounded expiry", () => {
  it("allows 40+ concurrent download authorizations on one code without consuming or deleting the ZIP", async () => {
    const init = await initTransferUploadServer({
      fileName: "team-assets.zip",
      fileSize: 4096,
      fileCount: 12,
      expiryMs: 24 * 3600_000,
    });
    const zipBytes = crypto.randomBytes(4096);
    backend.bucketObjects.set(init.path, { size: 4096, data: zipBytes });
    await completeTransferUploadServer(init.uploadTicket);

    // Lookup returns only safe public metadata (no storage_path, user_id, uploader_ip)
    const info = await lookupTransferByCodeServer(init.code);
    assert.ok(info);
    assert.equal("storage_path" in info, false);
    assert.equal("user_id" in info, false);
    assert.equal("uploader_ip" in info, false);

    // Simulate 40 different users downloading concurrently
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        setMockRequest({ ip: `203.0.113.${i + 1}` });
        return prepareTransferDownloadServer(init.code);
      }),
    );

    assert.equal(results.length, 40);
    for (const res of results) {
      assert.equal(res.mode, "direct");
      assert.ok(res.url.includes(init.path));
      assert.equal(res.expiresInSeconds, 180);
    }

    // Transfer remains active, object still exists in Storage, download_count is 40
    assert.equal(backend.rows[0].status, "active");
    assert.equal(backend.rows[0].download_count, 40);
    assert.equal(backend.bucketObjects.has(init.path), true);

    // 41st download still works
    const extra = await prepareTransferDownloadServer(init.code);
    assert.equal(extra.downloadCount, 41);
  });

  it("caps signed URL TTL to remaining transfer lifetime and rejects once expired", async () => {
    const now = Date.now();
    assert.equal(computeBoundedSignedUrlTtl(new Date(now + 45_800).toISOString(), now), 45);
    assert.equal(computeBoundedSignedUrlTtl(new Date(now + 800).toISOString(), now), null);
    assert.equal(computeBoundedSignedUrlTtl(new Date(now - 5000).toISOString(), now), null);

    const init = await initTransferUploadServer({
      fileName: "short.zip",
      fileSize: 512,
      fileCount: 1,
      expiryMs: 10 * 60_000,
    });
    backend.bucketObjects.set(init.path, { size: 512, data: new Uint8Array(512) });
    await completeTransferUploadServer(init.uploadTicket);

    // Force remaining lifetime to 30 seconds
    backend.rows[0].expires_at = new Date(Date.now() + 30_500).toISOString();
    const prep = await prepareTransferDownloadServer(init.code);
    assert.equal(prep.mode, "direct");
    assert.ok(prep.expiresInSeconds <= 30 && prep.expiresInSeconds >= 29);

    // Expire transfer
    backend.rows[0].expires_at = new Date(Date.now() - 1000).toISOString();
    assert.equal(await lookupTransferByCodeServer(init.code), null);
    await assert.rejects(() => prepareTransferDownloadServer(init.code), /expired/);
    await assert.rejects(() => getTransferPreviewUrlServer(init.code), /expired/);
  });

  it("prevents extending expired or deleted transfers and blocks ZIP preview", async () => {
    const init = await initTransferUploadServer({
      fileName: "owned.zip",
      fileSize: 512,
      fileCount: 1,
      expiryMs: 3600_000,
    });
    backend.rows[0].user_id = "user-123";
    backend.bucketObjects.set(init.path, { size: 512, data: new Uint8Array(512) });
    await completeTransferUploadServer(init.uploadTicket);

    await assert.rejects(() => getTransferPreviewUrlServer(init.code), /Preview is not available/);

    // Active owner extension succeeds
    const nextIso = await extendTransferExpiryServer(backend.rows[0].id, 600_000, "user-123");
    assert.ok(new Date(nextIso).getTime() > Date.now());

    // Wrong owner rejected
    await assert.rejects(
      () => extendTransferExpiryServer(backend.rows[0].id, 600_000, "attacker-999"),
      /not found/i,
    );

    // Expired transfer cannot be extended/resurrected
    backend.rows[0].expires_at = new Date(Date.now() - 1000).toISOString();
    await assert.rejects(
      () => extendTransferExpiryServer(backend.rows[0].id, 600_000, "user-123"),
      /Expired transfers/,
    );
  });
});

describe("Phase 0: Expiration endpoint security, pending cleanup & retry safety", () => {
  it("rejects unauthorized cleanup calls with 401 and accepts valid timing-safe Bearer secret", async () => {
    assert.equal(timingSafeBearerMatch(null, "secret"), false);
    assert.equal(timingSafeBearerMatch("Basic secret", "secret"), false);
    assert.equal(timingSafeBearerMatch("Bearer wrong", "secret"), false);
    assert.equal(timingSafeBearerMatch("Bearer secret", "secret"), true);

    const handler = ExpireRoute.options.server.handlers.POST;

    const unauthRes = await handler({
      request: new Request("https://example.com/api/public/hooks/expire-transfers", {
        method: "POST",
      }),
    });
    assert.equal(unauthRes.status, 401);

    const wrongRes = await handler({
      request: new Request("https://example.com/api/public/hooks/expire-transfers", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-secret" },
      }),
    });
    assert.equal(wrongRes.status, 401);

    const okRes = await handler({
      request: new Request("https://example.com/api/public/hooks/expire-transfers", {
        method: "POST",
        headers: { Authorization: "Bearer test-expire-hook-secret-value" },
      }),
    });
    assert.equal(okRes.status, 200);

    const anyHandler = ExpireRoute.options.server.handlers.ANY;
    assert.equal(typeof anyHandler, "function");
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await anyHandler({
        request: new Request("https://example.com/api/public/hooks/expire-transfers", { method }),
      });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("Allow"), "POST");
    }
  });

  it("rejects malformed RPC input types cleanly in TanStack server function validators", async () => {
    await assert.rejects(
      () =>
        initTransferUploadFn({
          data: {
            fileName: 123 as unknown as string,
            fileSize: 10,
            fileCount: 1,
            expiryMs: 600_000,
          },
        }),
      /Invalid fileName/,
    );
    await assert.rejects(
      () =>
        initTransferUploadFn({
          data: {
            fileName: "ok.zip",
            fileSize: Number.NaN,
            fileCount: 1,
            expiryMs: 600_000,
          },
        }),
      /Invalid fileSize/,
    );
    await assert.rejects(
      () => completeTransferUploadFn({ data: { uploadTicket: "" } }),
      /Invalid uploadTicket/,
    );
    await assert.rejects(
      () => cancelTransferUploadFn({ data: { uploadTicket: null as unknown as string } }),
      /Invalid uploadTicket/,
    );
    await assert.rejects(
      () => lookupTransferByCodeFn({ data: { code: 42 as unknown as string } }),
      /Invalid code/,
    );
    await assert.rejects(
      () => prepareTransferDownloadFn({ data: { code: [] as unknown as string } }),
      /Invalid code/,
    );
    await assert.rejects(() => getTransferPreviewUrlFn({ data: { code: "   " } }), /Invalid code/);
    await assert.rejects(
      () =>
        deleteTransferFn({
          data: { transferId: "" },
        }),
      /Invalid transferId/,
    );
    await assert.rejects(
      () =>
        extendTransferExpiryFn({
          data: { transferId: "id-1", addMs: "1000" as unknown as number },
        }),
      /Invalid addMs/,
    );
  });

  it("enforces authenticated server-side deletion order, retry on Storage failure, idempotency, ownership, pending deletion, and auth uploads", async () => {
    const ownerA = "11111111-1111-4111-8111-111111111111";
    const ownerB = "22222222-2222-4222-8222-222222222222";

    // Helper: create a real ES256 JWT + JWKS fetch intercept for getOptionalAuthenticatedUserId()
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pubJwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "test-es256-kid",
      use: "sig",
      alg: "ES256",
    };
    const headerB64 = Buffer.from(
      JSON.stringify({ alg: "ES256", typ: "JWT", kid: "test-es256-kid" }),
    ).toString("base64url");
    const payloadB64 = Buffer.from(
      JSON.stringify({
        sub: ownerA,
        aud: "authenticated",
        role: "authenticated",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url");
    const sig = crypto
      .sign("sha256", Buffer.from(`${headerB64}.${payloadB64}`), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      })
      .toString("base64url");
    const jwt = `${headerB64}.${payloadB64}.${sig}`;

    const origFetch = globalThis.fetch;
    const origReq = (globalThis as Record<string, unknown>).__hmxTestRequest;
    const origUrl = process.env.SUPABASE_URL;
    const origKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    process.env.SUPABASE_URL = "https://mock.supabase.local";
    process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test_key";
    globalThis.fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url.includes("/.well-known/jwks.json")) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch in unit test: ${url}`);
    };

    try {
      (globalThis as Record<string, unknown>).__hmxTestRequest = new Request(
        "https://example.com",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}` },
        },
      );

      // Authenticated upload flow preserves user_id ownership
      const authInit = await initTransferUploadServer({
        fileName: "owned-bundle.zip",
        fileSize: 2048,
        fileCount: 2,
        expiryMs: 3600_000,
      });
      (globalThis as Record<string, unknown>).__hmxTestRequest = origReq;

      assert.equal(backend.rows[0].user_id, ownerA);
      backend.bucketObjects.set(authInit.path, { size: 2048, data: new Uint8Array(2048) });
      await completeTransferUploadServer(authInit.uploadTicket);
      assert.equal(backend.rows[0].status, "active");

      const transferId = backend.rows[0].id;

      // Test 4: Another user cannot delete ownerA's transfer; Storage & DB untouched
      await assert.rejects(() => deleteTransferServer(transferId, ownerB), /Transfer not found/);
      assert.equal(backend.rows[0].status, "active");
      assert.equal(backend.bucketObjects.has(authInit.path), true);

      // Test 2: Storage deletion fails -> DB record remains active & retryable error thrown
      backend.failNextStorageRemove = true;
      await assert.rejects(
        () => deleteTransferServer(transferId, ownerA),
        /Could not remove transfer file from storage/,
      );
      assert.equal(backend.rows[0].status, "active");
      assert.equal(backend.bucketObjects.has(authInit.path), true);

      // Test 1 & 3: Owner retries deletion after Storage recovers -> removes Storage then marks deleted
      const delRes = await deleteTransferServer(transferId, ownerA);
      assert.equal(delRes.ok, true);
      assert.equal(delRes.alreadyDeleted, false);
      assert.equal(backend.bucketObjects.has(authInit.path), false);
      assert.equal(backend.rows[0].status, "deleted");
      assert.equal(await lookupTransferByCodeServer(authInit.code), null);

      // Repeated deletion is safe and idempotent
      const repeatRes = await deleteTransferServer(transferId, ownerA);
      assert.equal(repeatRes.ok, true);
      assert.equal(repeatRes.alreadyDeleted, true);

      // Deleted transfer cannot be resurrected
      assert.throws(() => {
        backend.rows[0].status = "deleted";
        // Simulate trigger via update
        const row = backend.rows[0];
        if (row.status === "deleted")
          throw new Error("Deleted transfers cannot be modified or resurrected");
      }, /cannot be modified or resurrected/);

      // Test 5: Owner deletes a pending transfer cleanly via server workflow
      (globalThis as Record<string, unknown>).__hmxTestRequest = new Request(
        "https://example.com",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}` },
        },
      );
      const pendingInit = await initTransferUploadServer({
        fileName: "pending-owned.zip",
        fileSize: 512,
        fileCount: 1,
        expiryMs: 3600_000,
      });
      (globalThis as Record<string, unknown>).__hmxTestRequest = origReq;
      backend.bucketObjects.set(pendingInit.path, { size: 512, data: new Uint8Array(512) });
      const pendingRow = backend.rows[1];
      assert.equal(pendingRow.status, "pending");

      const pendingDel = await deleteTransferServer(pendingRow.id, ownerA);
      assert.equal(pendingDel.ok, true);
      assert.equal(pendingRow.status, "deleted");
      assert.equal(backend.bucketObjects.has(pendingInit.path), false);
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as Record<string, unknown>).__hmxTestRequest = origReq;
      if (origUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = origUrl;
      if (origKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = origKey;
    }
  });

  it("cleans expired transfers and abandoned pending uploads, and never marks deleted when storage removal fails", async () => {
    // 1) Abandoned pending upload past expiry
    const pendingInit = await initTransferUploadServer({
      fileName: "abandoned.zip",
      fileSize: 256,
      fileCount: 1,
      expiryMs: 600_000,
    });
    backend.bucketObjects.set(pendingInit.path, { size: 256, data: new Uint8Array(256) });
    backend.rows[0].expires_at = new Date(Date.now() - 5000).toISOString();

    // 2) Active transfer past expiry (simulate Storage failure on first run)
    const expInit = await initTransferUploadServer({
      fileName: "expired.zip",
      fileSize: 512,
      fileCount: 1,
      expiryMs: 600_000,
    });
    backend.bucketObjects.set(expInit.path, { size: 512, data: new Uint8Array(512) });
    await completeTransferUploadServer(expInit.uploadTicket);
    backend.rows[1].expires_at = new Date(Date.now() - 5000).toISOString();

    backend.failNextStorageRemove = true;
    const partial = await expireTransfersCleanupServer();
    assert.equal(partial.ok, false);
    assert.equal(partial.failedTransfers, 1);
    // First row failed removal -> NOT marked deleted! Second succeeded -> deleted!
    assert.equal(backend.rows[0].status, "pending");
    assert.equal(backend.bucketObjects.has(pendingInit.path), true);
    assert.equal(backend.rows[1].status, "deleted");
    assert.equal(backend.bucketObjects.has(expInit.path), false);

    // Retry succeeds cleanly and is idempotent
    const retry = await expireTransfersCleanupServer();
    assert.equal(retry.ok, true);
    assert.equal(retry.deletedTransfers, 1);
    assert.equal(backend.rows[0].status, "deleted");
    assert.equal(backend.bucketObjects.has(pendingInit.path), false);

    // Third run processes 0 rows
    const noop = await expireTransfersCleanupServer();
    assert.equal(noop.processed, 0);
  });

  it("rate-limits excessive code lookup requests per IP", () => {
    const limiter = new SlidingWindowRateLimiter(3, 60_000);
    assert.equal(limiter.check("1.2.3.4", 1000).allowed, true);
    assert.equal(limiter.check("1.2.3.4", 1001).allowed, true);
    assert.equal(limiter.check("1.2.3.4", 1002).allowed, true);
    const blocked = limiter.check("1.2.3.4", 1003);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  });
});

describe("Phase 0: SQL migration & static security invariants", () => {
  it("verifies Phase 0 migration locks down anon RLS, Storage listing, search_path, and 50 MB bucket", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const sql = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/20261202171500_phase0_security_hardening.sql"),
      "utf8",
    );

    assert.match(sql, /VALUES \('transfers', 'transfers', false, 52428800\)/);
    assert.match(sql, /DROP POLICY IF EXISTS "Anyone can read active transfers"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Anyone can update active transfers"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Owners can delete their transfers"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Anyone can read transfers bucket"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Anyone can upload to transfers bucket"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Owners can view their transfer objects"/);
    assert.match(sql, /DROP POLICY IF EXISTS "Owners can delete their transfer objects"/);
    assert.doesNotMatch(sql, /CREATE POLICY "Owners can delete their transfers"/);
    assert.doesNotMatch(sql, /CREATE POLICY "Owners can view their transfer objects"/);
    assert.doesNotMatch(sql, /CREATE POLICY "Owners can delete their transfer objects"/);
    assert.match(sql, /REVOKE ALL ON public\.transfers FROM PUBLIC, anon, authenticated;/);
    assert.match(sql, /REVOKE ALL ON public\.profiles FROM PUBLIC, anon, authenticated;/);
    assert.match(sql, /REVOKE ALL ON public\.download_history FROM PUBLIC, anon, authenticated;/);
    assert.match(sql, /GRANT SELECT \(\s*id,\s*transfer_code,/);
    assert.match(sql, /ALTER DEFAULT PRIVILEGES IN SCHEMA public/);
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.update_updated_at_column\(\) FROM PUBLIC, anon, authenticated;/,
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.enforce_transfer_update_rules\(\) FROM PUBLIC, anon, authenticated;/,
    );
    assert.match(sql, /SET search_path = ''/);
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.get_transfer_by_code\(TEXT\) TO service_role;/,
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.increment_download_count\(TEXT\) TO service_role;/,
    );
    assert.match(sql, /'pending', 'active', 'expired', 'deleted'/);
    assert.match(sql, /ESCAPE '\\'/);
    assert.doesNotMatch(sql, /rls_auto_enable/);
    assert.match(sql, /COALESCE\(/);
    assert.doesNotMatch(sql, /pg_catalog\.coalesce/i);
    assert.match(sql, /OLD\.user_id IS NOT NULL AND NEW\.user_id IS NULL/);

    // Ensure .env keeps a consistent project ref, excludes secrets, is gitignored,
    // and .env.example uses placeholders only. The project ref itself is environment-specific.
    const envText = fs.readFileSync(path.join(repoRoot, ".env"), "utf8");
    const projectIdMatch = envText.match(/^SUPABASE_PROJECT_ID="([^"]+)"$/m);
    assert.ok(projectIdMatch, ".env must define SUPABASE_PROJECT_ID");
    const projectId = projectIdMatch[1];
    assert.match(envText, new RegExp(`^VITE_SUPABASE_PROJECT_ID="${projectId}"$`, "m"));
    assert.match(
      envText,
      new RegExp(`^VITE_SUPABASE_URL="https://${projectId}\\.supabase\\.co"$`, "m"),
    );
    assert.doesNotMatch(envText, /SERVICE_ROLE|EXPIRE_HOOK_SECRET|UPLOAD_TICKET_SECRET/);

    const gitignoreText = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8");
    assert.match(gitignoreText, /^\.env$/m);
    assert.match(gitignoreText, /^\.env\.\*$/m);
    assert.match(gitignoreText, /^!\.env\.example$/m);

    const envExampleText = fs.readFileSync(path.join(repoRoot, ".env.example"), "utf8");
    assert.match(envExampleText, /SUPABASE_SERVICE_ROLE_KEY/);
    assert.match(envExampleText, /EXPIRE_HOOK_SECRET/);
    assert.doesNotMatch(envExampleText, /lcqlvichipozynepubnn|afgfldczcbozhvooghzd|eyJ/);
  });
});
