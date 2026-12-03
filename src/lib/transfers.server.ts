import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { createServerOnlyFn } from "@tanstack/react-start";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";
import { fileStoragePath, type TransferManifest } from "./folder-transfer";
import {
  ALLOWED_EXPIRY_MS,
  DEFAULT_TRANSFER_TYPE,
  MAX_EXTENSION_FROM_NOW_MS,
  MAX_UPLOAD_BYTES,
  PENDING_UPLOAD_TTL_MS,
  SlidingWindowRateLimiter,
  computeBoundedSignedUrlTtl,
  isValidTransferCode,
  normalizeTransferCode,
  normalizeTransferType,
  sanitizeContentType,
  sanitizeDownloadFileName,
  sanitizeStorageObjectName,
  sanitizeStorageZipName,
  type TransferType,
} from "./transfer-security";

export interface PublicTransferInfo {
  id: string;
  transfer_code: string;
  file_name: string;
  file_size: number;
  file_type: string | null;
  created_at: string;
  expires_at: string;
  download_count: number;
  file_count: number;
  is_manifest: boolean;
  transfer_type: TransferType | null;
}

export interface UploadTicketPayload {
  v: 1;
  transferId: string;
  code: string;
  storagePath: string;
  fileSize: number;
  expiryMs: number;
  exp: number;
}

export interface InitUploadInput {
  fileName: string;
  fileSize: number;
  fileCount: number;
  expiryMs: number;
  transferType?: TransferType | string;
  fileType?: string;
}

export interface InitUploadResult {
  code: string;
  path: string;
  token: string;
  uploadTicket: string;
}

export interface CompleteUploadResult {
  code: string;
  fileName: string;
  fileSize: number;
  expiresAt: string;
}

export type PrepareDownloadResult =
  | {
      mode: "direct";
      url: string;
      fileName: string;
      fileSize: number;
      contentType: string;
      transferType: TransferType;
      expiresInSeconds: number;
      downloadCount: number;
    }
  | {
      mode: "manifest";
      fileName: string;
      fileSize: number;
      contentType: "application/zip";
      transferType: "zip_archive";
      expiresInSeconds: number;
      downloadCount: number;
      files: Array<{
        path: string;
        size: number;
        type?: string;
        url: string;
      }>;
    };

const uploadInitLimiter = new SlidingWindowRateLimiter(30, 60_000);
const lookupLimiter = new SlidingWindowRateLimiter(100, 60_000);
const downloadLimiter = new SlidingWindowRateLimiter(120, 60_000);

const readServerRequest = createServerOnlyFn(async () => {
  const { getRequest } = await import("@tanstack/react-start/server");
  return getRequest();
});

async function getClientIp(): Promise<string> {
  try {
    const req = await readServerRequest();
    if (!req?.headers) return "unknown";
    const cf = req.headers.get("cf-connecting-ip");
    if (cf) return cf.trim();
    const xff = req.headers.get("x-forwarded-for");
    if (xff) return xff.split(",")[0].trim() || "unknown";
    const xri = req.headers.get("x-real-ip");
    if (xri) return xri.trim();
  } catch {
    // Outside active request context (e.g. direct unit tests)
  }
  return "unknown";
}

function getTicketSigningKey(): Buffer {
  const dedicated = process.env.UPLOAD_TICKET_SECRET?.trim();
  if (dedicated) {
    return crypto.createHash("sha256").update(dedicated).digest();
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceKey) {
    throw new Error("Server upload configuration is incomplete");
  }
  return crypto.createHmac("sha256", serviceKey).update("hmx-upload-ticket-v1").digest();
}

export function signUploadTicket(payload: UploadTicketPayload, signingKey?: Buffer): string {
  const key = signingKey ?? getTicketSigningKey();
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", key).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyUploadTicket(
  ticket: string,
  nowMs = Date.now(),
  signingKey?: Buffer,
): UploadTicketPayload {
  const parts = ticket.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Invalid upload ticket");
  }
  const [encoded, sig] = parts;
  const key = signingKey ?? getTicketSigningKey();
  const expectedSig = crypto.createHmac("sha256", key).update(encoded).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sig, "base64url");
  } catch {
    throw new Error("Invalid upload ticket");
  }
  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    throw new Error("Invalid upload ticket signature");
  }

  let parsed: Partial<UploadTicketPayload>;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<UploadTicketPayload>;
  } catch {
    throw new Error("Malformed upload ticket");
  }

  if (
    parsed.v !== 1 ||
    typeof parsed.transferId !== "string" ||
    typeof parsed.code !== "string" ||
    typeof parsed.storagePath !== "string" ||
    typeof parsed.fileSize !== "number" ||
    typeof parsed.expiryMs !== "number" ||
    typeof parsed.exp !== "number"
  ) {
    throw new Error("Malformed upload ticket payload");
  }

  if (parsed.exp <= nowMs) {
    throw new Error("Upload session expired. Please try uploading again.");
  }

  return parsed as UploadTicketPayload;
}

export function timingSafeBearerMatch(
  authHeader: string | null | undefined,
  expectedSecret: string,
): boolean {
  if (!authHeader || !expectedSecret) return false;
  if (!authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  const a = crypto.createHash("sha256").update(provided, "utf8").digest();
  const b = crypto.createHash("sha256").update(expectedSecret, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function isNewSupabaseApiKey(value: string): boolean {
  return value.startsWith("sb_publishable_") || value.startsWith("sb_secret_");
}

function createSupabaseAuthFetch(supabaseKey: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(
      typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    if (
      isNewSupabaseApiKey(supabaseKey) &&
      headers.get("Authorization") === `Bearer ${supabaseKey}`
    ) {
      headers.delete("Authorization");
    }
    headers.set("apikey", supabaseKey);
    return fetch(input, { ...init, headers });
  };
}

async function getOptionalAuthenticatedUserId(): Promise<string | null> {
  const req = await readServerRequest();
  const authHeader = req?.headers?.get("authorization");
  if (!authHeader) return null;
  if (!authHeader.startsWith("Bearer ")) {
    throw new Error("Unauthorized: Invalid authorization header");
  }
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token || token.split(".").length !== 3) {
    throw new Error("Unauthorized: Invalid session token");
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Server authentication configuration is incomplete");
  }

  const client = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    global: {
      fetch: createSupabaseAuthFetch(SUPABASE_PUBLISHABLE_KEY),
      headers: { Authorization: `Bearer ${token}` },
    },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await client.auth.getClaims(token);
  if (error || !data?.claims?.sub) {
    throw new Error("Unauthorized: Invalid or expired session");
  }
  return data.claims.sub;
}

export async function initTransferUploadServer(input: InitUploadInput): Promise<InitUploadResult> {
  const ip = await getClientIp();
  const rate = uploadInitLimiter.check(ip);
  if (!rate.allowed) {
    throw new Error(`Too many upload requests. Please wait ${rate.retryAfterSeconds}s.`);
  }

  if (
    !Number.isInteger(input.fileSize) ||
    input.fileSize <= 0 ||
    input.fileSize > MAX_UPLOAD_BYTES
  ) {
    throw new Error("Upload must be between 1 byte and 50 MB.");
  }

  if (!Number.isInteger(input.fileCount) || input.fileCount < 1 || input.fileCount > 50_000) {
    throw new Error("Invalid file count.");
  }

  if (!ALLOWED_EXPIRY_MS.has(input.expiryMs)) {
    throw new Error("Invalid expiry duration.");
  }

  const userId = await getOptionalAuthenticatedUserId();
  const transferType = normalizeTransferType(input.transferType ?? DEFAULT_TRANSFER_TYPE);
  const isOriginalFile = transferType === "original_file";

  // ZIP transfers always advertise a .zip display name. Original-file transfers
  // keep the exact filename and extension the uploader selected.
  const fallbackName = isOriginalFile ? "hmx-transfer" : "hmx-transfer.zip";
  const sanitizedDisplayName = sanitizeDownloadFileName(input.fileName, fallbackName);
  const displayName = isOriginalFile
    ? sanitizedDisplayName
    : sanitizedDisplayName.toLowerCase().endsWith(".zip")
      ? sanitizedDisplayName
      : `${sanitizedDisplayName}.zip`;
  const storageObjectName = isOriginalFile
    ? sanitizeStorageObjectName(displayName)
    : sanitizeStorageZipName(displayName);
  const contentType = isOriginalFile ? sanitizeContentType(input.fileType) : "application/zip";

  const { data: codeData, error: codeErr } = await supabaseAdmin.rpc("generate_transfer_code");
  if (codeErr || !codeData) {
    throw new Error("Could not generate transfer code.");
  }
  const code = String(codeData);
  const storagePath = `${code}/${storageObjectName}`;
  const pendingExpiresAt = new Date(Date.now() + PENDING_UPLOAD_TTL_MS).toISOString();

  const { data: created, error: insertErr } = await supabaseAdmin
    .from("transfers")
    .insert({
      transfer_code: code,
      file_name: displayName,
      file_size: input.fileSize,
      file_type: contentType,
      transfer_type: transferType,
      storage_path: storagePath,
      expires_at: pendingExpiresAt,
      status: "pending",
      user_id: userId,
      file_count: input.fileCount,
    })
    .select("id")
    .single();

  if (insertErr || !created) {
    throw new Error("Could not initialize transfer.");
  }

  const { data: signed, error: signedErr } = await supabaseAdmin.storage
    .from("transfers")
    .createSignedUploadUrl(storagePath);

  if (signedErr || !signed) {
    await supabaseAdmin.from("transfers").update({ status: "deleted" }).eq("id", created.id);
    throw new Error("Could not create upload authorization.");
  }

  const uploadTicket = signUploadTicket({
    v: 1,
    transferId: created.id,
    code,
    storagePath: signed.path,
    fileSize: input.fileSize,
    expiryMs: input.expiryMs,
    exp: Date.now() + PENDING_UPLOAD_TTL_MS,
  });

  return {
    code,
    path: signed.path,
    token: signed.token,
    uploadTicket,
  };
}

export async function completeTransferUploadServer(
  uploadTicket: string,
): Promise<CompleteUploadResult> {
  const ticket = verifyUploadTicket(uploadTicket);

  const { data: row, error: fetchErr } = await supabaseAdmin
    .from("transfers")
    .select("id, transfer_code, file_name, file_size, storage_path, expires_at, status")
    .eq("id", ticket.transferId)
    .maybeSingle();

  if (fetchErr || !row) {
    throw new Error("Transfer session not found.");
  }

  if (row.storage_path !== ticket.storagePath || row.transfer_code !== ticket.code) {
    throw new Error("Upload ticket mismatch.");
  }

  // Idempotent retry support if already activated by an earlier completion call
  if (row.status === "active") {
    return {
      code: row.transfer_code,
      fileName: row.file_name,
      fileSize: row.file_size,
      expiresAt: row.expires_at,
    };
  }

  if (row.status !== "pending") {
    throw new Error("This upload session is no longer valid.");
  }

  // Verify the uploaded object actually landed in private Storage and matches the validated size <= 50 MB
  const { data: info, error: infoErr } = await supabaseAdmin.storage
    .from("transfers")
    .info(row.storage_path);

  if (infoErr || !info) {
    throw new Error("Uploaded file was not found in storage.");
  }

  const actualSize = typeof info.size === "number" ? info.size : Number(info.size ?? 0);
  if (!Number.isFinite(actualSize) || actualSize <= 0 || actualSize > MAX_UPLOAD_BYTES) {
    const removed = await removeTransferStorageObjects([row.storage_path]);
    await supabaseAdmin
      .from("transfers")
      .update(
        removed.ok
          ? { status: "deleted" }
          : { status: "expired", expires_at: new Date().toISOString() },
      )
      .eq("id", row.id)
      .eq("status", "pending");
    throw new Error("Uploaded file exceeds the 50 MB limit.");
  }

  if (actualSize !== row.file_size) {
    const removed = await removeTransferStorageObjects([row.storage_path]);
    await supabaseAdmin
      .from("transfers")
      .update(
        removed.ok
          ? { status: "deleted" }
          : { status: "expired", expires_at: new Date().toISOString() },
      )
      .eq("id", row.id)
      .eq("status", "pending");
    throw new Error("Uploaded file size did not match the initialized upload.");
  }

  const expiresAt = new Date(Date.now() + ticket.expiryMs).toISOString();
  const { data: activated, error: updateErr } = await supabaseAdmin
    .from("transfers")
    .update({ status: "active", expires_at: expiresAt })
    .eq("id", row.id)
    .eq("status", "pending")
    .select("transfer_code, file_name, file_size, expires_at")
    .maybeSingle();

  if (updateErr) {
    throw new Error("Could not activate transfer.");
  }

  if (!activated) {
    // Concurrent duplicate completion request check
    const { data: current } = await supabaseAdmin
      .from("transfers")
      .select("transfer_code, file_name, file_size, expires_at, status")
      .eq("id", row.id)
      .maybeSingle();
    if (current?.status === "active") {
      return {
        code: current.transfer_code,
        fileName: current.file_name,
        fileSize: current.file_size,
        expiresAt: current.expires_at,
      };
    }
    throw new Error("Transfer could not be activated.");
  }

  return {
    code: activated.transfer_code,
    fileName: activated.file_name,
    fileSize: activated.file_size,
    expiresAt: activated.expires_at,
  };
}

export async function cancelTransferUploadServer(uploadTicket: string): Promise<{ ok: boolean }> {
  let ticket: UploadTicketPayload;
  try {
    ticket = verifyUploadTicket(uploadTicket);
  } catch {
    return { ok: false };
  }

  const { data: row } = await supabaseAdmin
    .from("transfers")
    .select("id, storage_path, status")
    .eq("id", ticket.transferId)
    .maybeSingle();

  if (!row || row.status !== "pending") {
    return { ok: true };
  }

  const removed = await removeTransferStorageObjects([row.storage_path]);
  const { error: updErr } = await supabaseAdmin
    .from("transfers")
    .update({ status: "expired", expires_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("status", "pending");

  return { ok: removed.ok && !updErr };
}

type RpcClient = {
  rpc: (
    fn: string,
    params?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

export async function lookupTransferByCodeServer(
  rawCode: string,
): Promise<PublicTransferInfo | null> {
  const ip = await getClientIp();
  const rate = lookupLimiter.check(ip);
  if (!rate.allowed) {
    throw new Error(`Too many lookup attempts. Please wait ${rate.retryAfterSeconds}s.`);
  }

  const code = normalizeTransferCode(rawCode);
  if (!isValidTransferCode(code)) {
    return null;
  }

  const rpcClient = supabaseAdmin as unknown as RpcClient;
  const { data, error } = await rpcClient.rpc("get_transfer_by_code", { p_code: code });
  if (error) {
    throw new Error("Could not look up transfer.");
  }

  const rows = Array.isArray(data) ? (data as PublicTransferInfo[]) : [];
  return rows[0] ?? null;
}

export async function prepareTransferDownloadServer(
  rawCode: string,
): Promise<PrepareDownloadResult> {
  const ip = await getClientIp();
  const rate = downloadLimiter.check(ip);
  if (!rate.allowed) {
    throw new Error(`Too many download requests. Please wait ${rate.retryAfterSeconds}s.`);
  }

  const code = normalizeTransferCode(rawCode);
  if (!isValidTransferCode(code)) {
    throw new Error("Invalid transfer code.");
  }

  const { data: row, error: fetchErr } = await supabaseAdmin
    .from("transfers")
    .select(
      "id, transfer_code, file_name, file_size, file_type, transfer_type, storage_path, expires_at, status",
    )
    .eq("transfer_code", code)
    .maybeSingle();

  if (fetchErr || !row || row.status !== "active") {
    throw new Error("Invalid or expired transfer code.");
  }

  const ttlSeconds = computeBoundedSignedUrlTtl(row.expires_at);
  if (ttlSeconds === null) {
    throw new Error("This transfer has expired.");
  }

  const isManifest =
    row.file_type === "application/x-hmx-manifest" ||
    row.storage_path.endsWith("/__hmx_manifest.json");

  // Legacy rows created before explicit transfer_type existed are ZIP archives.
  const transferType: TransferType = isManifest
    ? "zip_archive"
    : row.transfer_type === "original_file"
      ? "original_file"
      : "zip_archive";

  const { data: objectExists, error: existsErr } = await supabaseAdmin.storage
    .from("transfers")
    .exists(row.storage_path);
  if (existsErr || !objectExists) {
    throw new Error("Transfer archive is no longer available.");
  }

  const rpcClient = supabaseAdmin as unknown as RpcClient;
  const { data: nextCount, error: incErr } = await rpcClient.rpc("increment_download_count", {
    p_code: code,
  });
  if (incErr || typeof nextCount !== "number") {
    throw new Error("This transfer has expired.");
  }

  const safeName = sanitizeDownloadFileName(
    row.file_name,
    transferType === "original_file" ? "hmx-transfer" : "hmx-bundle.zip",
  );

  if (isManifest) {
    const { data: manifestBlob, error: dlErr } = await supabaseAdmin.storage
      .from("transfers")
      .download(row.storage_path);
    if (dlErr || !manifestBlob) {
      throw new Error("Could not load legacy transfer manifest.");
    }
    const manifest = JSON.parse(await manifestBlob.text()) as Partial<TransferManifest>;
    if (manifest.version !== 1 || !Array.isArray(manifest.files)) {
      throw new Error("Transfer metadata is invalid.");
    }

    const files: Array<{ path: string; size: number; type?: string; url: string }> = [];
    for (const entry of manifest.files) {
      if (!entry.path) continue;
      const childPath = fileStoragePath(row.transfer_code, entry.path);
      const { data: childSigned, error: childErr } = await supabaseAdmin.storage
        .from("transfers")
        .createSignedUrl(childPath, ttlSeconds, {
          download: sanitizeDownloadFileName(entry.path),
        });
      if (childErr || !childSigned?.signedUrl) {
        throw new Error("Could not prepare legacy transfer file download.");
      }
      files.push({
        path: entry.path,
        size: entry.size,
        type: entry.type,
        url: childSigned.signedUrl,
      });
    }

    return {
      mode: "manifest",
      fileName: safeName,
      fileSize: row.file_size,
      contentType: "application/zip",
      transferType: "zip_archive",
      expiresInSeconds: ttlSeconds,
      downloadCount: nextCount,
      files,
    };
  }

  const { data: signed, error: signErr } = await supabaseAdmin.storage
    .from("transfers")
    .createSignedUrl(row.storage_path, ttlSeconds, {
      download: safeName,
    });

  if (signErr || !signed?.signedUrl) {
    throw new Error("Could not prepare download link.");
  }

  return {
    mode: "direct",
    url: signed.signedUrl,
    fileName: safeName,
    fileSize: row.file_size,
    contentType:
      row.file_type ??
      (transferType === "original_file" ? "application/octet-stream" : "application/zip"),
    transferType,
    expiresInSeconds: ttlSeconds,
    downloadCount: nextCount,
  };
}

export async function getTransferPreviewUrlServer(rawCode: string): Promise<{ url: string }> {
  const ip = await getClientIp();
  const rate = lookupLimiter.check(ip);
  if (!rate.allowed) {
    throw new Error(`Too many preview requests. Please wait ${rate.retryAfterSeconds}s.`);
  }

  const code = normalizeTransferCode(rawCode);
  if (!isValidTransferCode(code)) {
    throw new Error("Invalid transfer code.");
  }

  const { data: row } = await supabaseAdmin
    .from("transfers")
    .select("storage_path, file_type, file_name, file_count, transfer_type, status, expires_at")
    .eq("transfer_code", code)
    .maybeSingle();

  if (!row || row.status !== "active") {
    throw new Error("Invalid or expired transfer code.");
  }

  const ttlSeconds = computeBoundedSignedUrlTtl(row.expires_at);
  if (ttlSeconds === null) {
    throw new Error("This transfer has expired.");
  }

  const type = (row.file_type ?? "").toLowerCase();
  const ext = row.file_name.toLowerCase().split(".").pop() ?? "";
  // Explicit transfer_type is authoritative. The filename/file_count heuristic
  // only remains as a fallback for any row created before the column existed.
  const isZipArchive =
    row.transfer_type === "original_file"
      ? false
      : row.transfer_type === "zip_archive"
        ? true
        : row.file_count > 1 || type.includes("zip") || ext === "zip";
  if (isZipArchive) {
    throw new Error("Preview is not available for ZIP archives.");
  }

  const { data: signed, error } = await supabaseAdmin.storage
    .from("transfers")
    .createSignedUrl(row.storage_path, ttlSeconds);

  if (error || !signed?.signedUrl) {
    throw new Error("Could not load preview.");
  }

  return { url: signed.signedUrl };
}

export async function extendTransferExpiryServer(
  transferId: string,
  addMs: number,
  authenticatedUserId: string,
): Promise<string> {
  if (!ALLOWED_EXPIRY_MS.has(addMs)) {
    throw new Error("Invalid extension duration.");
  }

  const { data: row, error: fetchErr } = await supabaseAdmin
    .from("transfers")
    .select("id, user_id, status, expires_at")
    .eq("id", transferId)
    .maybeSingle();

  if (fetchErr || !row || row.user_id !== authenticatedUserId) {
    throw new Error("Transfer not found.");
  }

  if (row.status === "deleted") {
    throw new Error("Deleted transfers cannot be extended.");
  }

  const currentExpiryMs = new Date(row.expires_at).getTime();
  if (
    row.status !== "active" ||
    !Number.isFinite(currentExpiryMs) ||
    currentExpiryMs <= Date.now()
  ) {
    throw new Error("Expired transfers cannot be reactivated.");
  }

  const cappedNextMs = Math.min(Date.now() + MAX_EXTENSION_FROM_NOW_MS, currentExpiryMs + addMs);
  const nextIso = new Date(cappedNextMs).toISOString();

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from("transfers")
    .update({ expires_at: nextIso })
    .eq("id", row.id)
    .eq("user_id", authenticatedUserId)
    .eq("status", "active")
    .select("expires_at")
    .maybeSingle();

  if (updateErr || !updated) {
    throw new Error("Could not extend transfer expiry.");
  }

  return updated.expires_at;
}

export async function deleteTransferServer(
  transferId: string,
  authenticatedUserId: string,
): Promise<{ ok: boolean; alreadyDeleted: boolean }> {
  const { data: row, error: fetchErr } = await supabaseAdmin
    .from("transfers")
    .select("id, user_id, transfer_code, storage_path, file_type, status")
    .eq("id", transferId)
    .maybeSingle();

  if (fetchErr || !row || row.user_id !== authenticatedUserId) {
    throw new Error("Transfer not found.");
  }

  if (row.status === "deleted") {
    return { ok: true, alreadyDeleted: true };
  }

  let paths: string[];
  try {
    paths = await collectTransferStoragePaths(row);
  } catch {
    throw new Error("Could not remove transfer file from storage. Please try again.");
  }

  const removed = await removeTransferStorageObjects(paths);
  if (!removed.ok) {
    throw new Error("Could not remove transfer file from storage. Please try again.");
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from("transfers")
    .update({ status: "deleted" })
    .eq("id", row.id)
    .eq("user_id", authenticatedUserId)
    .neq("status", "deleted")
    .select("id")
    .maybeSingle();

  if (updateErr) {
    throw new Error("Could not finalize transfer deletion. Please try again.");
  }

  if (!updated) {
    const { data: latest } = await supabaseAdmin
      .from("transfers")
      .select("status")
      .eq("id", row.id)
      .maybeSingle();
    if (latest?.status === "deleted") {
      return { ok: true, alreadyDeleted: true };
    }
    throw new Error("Could not finalize transfer deletion. Please try again.");
  }

  return { ok: true, alreadyDeleted: false };
}

export interface ExpireCleanupResult {
  ok: boolean;
  processed: number;
  deletedTransfers: number;
  deletedFiles: number;
  failedTransfers: number;
}

async function collectStoragePathsRecursive(prefix: string): Promise<string[]> {
  const paths: string[] = [];
  const { data: items, error } = await supabaseAdmin.storage
    .from("transfers")
    .list(prefix, { limit: 1000 });
  if (error) {
    throw new Error(`Failed to list storage prefix ${prefix}`);
  }
  if (!items) return paths;
  for (const item of items) {
    if (!item.name) continue;
    const fullPath = `${prefix}/${item.name}`;
    if (item.id === null) {
      paths.push(...(await collectStoragePathsRecursive(fullPath)));
    } else {
      paths.push(fullPath);
    }
  }
  return paths;
}

async function collectTransferStoragePaths(row: {
  transfer_code: string;
  storage_path: string;
  file_type?: string | null;
}): Promise<string[]> {
  const isManifest =
    row.file_type === "application/x-hmx-manifest" ||
    row.storage_path.endsWith("/__hmx_manifest.json");

  const pathsToRemove = new Set<string>([row.storage_path]);
  if (isManifest) {
    const nested = await collectStoragePathsRecursive(`${row.transfer_code}/files`);
    for (const p of nested) pathsToRemove.add(p);
  }
  return Array.from(pathsToRemove);
}

async function removeTransferStorageObjects(
  paths: string[],
): Promise<{ ok: boolean; deletedFiles: number }> {
  const targets = Array.from(new Set(paths.filter(Boolean)));
  if (targets.length === 0) {
    return { ok: true, deletedFiles: 0 };
  }

  let deletedFiles = 0;
  const STORAGE_BATCH_SIZE = 100;
  for (let i = 0; i < targets.length; i += STORAGE_BATCH_SIZE) {
    const chunk = targets.slice(i, i + STORAGE_BATCH_SIZE);
    const { data: removed, error: rmErr } = await supabaseAdmin.storage
      .from("transfers")
      .remove(chunk);
    if (rmErr) {
      return { ok: false, deletedFiles };
    }
    deletedFiles += Array.isArray(removed) ? removed.length : 0;
  }

  return { ok: true, deletedFiles };
}

export async function expireTransfersCleanupServer(): Promise<ExpireCleanupResult> {
  const nowIso = new Date().toISOString();
  const { data: due, error: dueErr } = await supabaseAdmin
    .from("transfers")
    .select("id, transfer_code, storage_path, file_type, status")
    .lte("expires_at", nowIso)
    .neq("status", "deleted");

  if (dueErr) {
    throw new Error("Database query failed during expiration sweep.");
  }

  if (!due || due.length === 0) {
    return { ok: true, processed: 0, deletedTransfers: 0, deletedFiles: 0, failedTransfers: 0 };
  }

  let deletedFiles = 0;
  let failedTransfers = 0;
  const deletedIds: string[] = [];

  for (const row of due) {
    let targets: string[];
    try {
      targets = await collectTransferStoragePaths(row);
    } catch {
      failedTransfers++;
      continue;
    }

    const removed = await removeTransferStorageObjects(targets);
    if (!removed.ok) {
      failedTransfers++;
      continue;
    }

    deletedFiles += removed.deletedFiles;
    deletedIds.push(row.id);
  }

  let deletedTransfers = 0;
  const DB_BATCH_SIZE = 100;
  for (let i = 0; i < deletedIds.length; i += DB_BATCH_SIZE) {
    const idChunk = deletedIds.slice(i, i + DB_BATCH_SIZE);
    const { data: updatedRows, error: updErr } = await supabaseAdmin
      .from("transfers")
      .update({ status: "deleted" })
      .in("id", idChunk)
      .neq("status", "deleted")
      .select("id");

    if (updErr) {
      throw new Error("Failed to mark cleaned transfers as deleted.");
    }
    deletedTransfers += updatedRows?.length ?? idChunk.length;
  }

  return {
    ok: failedTransfers === 0,
    processed: due.length,
    deletedTransfers,
    deletedFiles,
    failedTransfers,
  };
}
