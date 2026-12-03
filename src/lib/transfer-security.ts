import { EXPIRY_OPTIONS } from "./format";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 52,428,800 bytes (Supabase Free Plan limit)
export const PENDING_UPLOAD_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_SIGNED_DOWNLOAD_TTL_SECONDS = 180; // 3 minutes max, bounded by expires_at
export const MAX_EXTENSION_FROM_NOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days cap

export const TRANSFER_CODE_REGEX = /^HMX-[A-HJ-NP-Z2-9]{6}$/;

export const ALLOWED_EXPIRY_MS = new Set<number>(EXPIRY_OPTIONS.map((o) => o.value));

export const TRANSFER_TYPES = ["original_file", "zip_archive"] as const;
export type TransferType = (typeof TRANSFER_TYPES)[number];
export const DEFAULT_TRANSFER_TYPE: TransferType = "zip_archive";

/**
 * Explicit transfer type is stored in the database. It must never be inferred
 * from the filename, because a user may upload a `.zip` as an original file.
 */
export function normalizeTransferType(value: unknown): TransferType {
  return value === "original_file" ? "original_file" : "zip_archive";
}

export function normalizeTransferCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, "");
  if (cleaned.startsWith("HMX-")) return cleaned;
  const withoutDash = /^HMX([A-Z0-9]{6})$/.exec(cleaned);
  if (withoutDash) return `HMX-${withoutDash[1]}`;
  if (/^[A-Z0-9]{6}$/.test(cleaned)) return `HMX-${cleaned}`;
  return cleaned;
}

export function isValidTransferCode(code: string): boolean {
  return TRANSFER_CODE_REGEX.test(code);
}

export function parseLookupCode(
  raw: string,
): { valid: true; code: string } | { valid: false; error: string } {
  const code = normalizeTransferCode(raw);
  if (!code) {
    return { valid: false, error: "Enter the transfer code from your sender." };
  }
  if (!isValidTransferCode(code)) {
    return {
      valid: false,
      error: "Enter the 6-character transfer code (it starts with HMX-).",
    };
  }
  return { valid: true, code };
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += input[i];
  }
  return out;
}

export function sanitizeDownloadFileName(name: string, fallback = "hmx-transfer.zip"): string {
  const cleaned = stripControlChars(name)
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, 180);
}

export function sanitizeStorageZipName(name: string, fallback = "hmx-transfer.zip"): string {
  const base = stripControlChars(name)
    .replace(/[\\/]/g, "_")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 120);
  const safe = base || fallback;
  return safe.toLowerCase().endsWith(".zip") ? safe : `${safe}.zip`;
}

/**
 * Storage key for original-file transfers. Keeps the real extension (a JPEG
 * stays `.jpg`, a PDF stays `.pdf`, and a selected `.zip` remains unchanged)
 * while still restricting the key to inert characters.
 */
export function sanitizeStorageObjectName(name: string, fallback = "hmx-transfer"): string {
  const base = stripControlChars(name)
    .replace(/[\\/]/g, "_")
    .replace(/[^a-zA-Z0-9._ -]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 120)
    .trim();
  return base || fallback;
}

const MIME_TYPE_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** Normalizes a browser-provided MIME type; invalid or missing values are treated as binary. */
export function sanitizeContentType(value: unknown): string {
  if (typeof value !== "string") return "application/octet-stream";
  const cleaned = stripControlChars(value).trim().toLowerCase();
  if (!cleaned || cleaned.length > 128 || !MIME_TYPE_REGEX.test(cleaned)) {
    return "application/octet-stream";
  }
  return cleaned;
}

/**
 * Deduplicates relative paths inside a ZIP archive so two files with the same
 * relative path never overwrite each other silently.
 */
export function deduplicateRelPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.map((raw) => {
    const basePath = raw || "file";
    const keyLower = basePath.toLowerCase();
    if (!seen.has(keyLower)) {
      seen.add(keyLower);
      return basePath;
    }

    const lastSlash = basePath.lastIndexOf("/");
    const dir = lastSlash >= 0 ? basePath.slice(0, lastSlash + 1) : "";
    const file = lastSlash >= 0 ? basePath.slice(lastSlash + 1) : basePath;
    const dot = file.lastIndexOf(".");
    const stem = dot > 0 ? file.slice(0, dot) : file;
    const ext = dot > 0 ? file.slice(dot) : "";

    let n = 2;
    while (true) {
      const candidate = `${dir}${stem} (${n})${ext}`;
      const candKey = candidate.toLowerCase();
      if (!seen.has(candKey)) {
        seen.add(candKey);
        return candidate;
      }
      n++;
    }
  });
}

/**
 * Computes a signed URL TTL in seconds that never exceeds the transfer's
 * remaining lifetime. Returns null if fewer than 1 full second remains.
 */
export function computeBoundedSignedUrlTtl(
  expiresAtIso: string,
  nowMs = Date.now(),
  maxTtlSeconds = MAX_SIGNED_DOWNLOAD_TTL_SECONDS,
): number | null {
  const expiresMs = new Date(expiresAtIso).getTime();
  if (!Number.isFinite(expiresMs)) return null;
  const remainingSeconds = Math.floor((expiresMs - nowMs) / 1000);
  if (remainingSeconds < 1) return null;
  return Math.min(maxTtlSeconds, remainingSeconds);
}

const ALREADY_COMPRESSED_EXTS = new Set([
  "zip",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "zst",
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "avif",
  "heic",
  "mp4",
  "webm",
  "mov",
  "mkv",
  "m4v",
  "mp3",
  "aac",
  "ogg",
  "flac",
  "m4a",
  "pdf",
  "woff",
  "woff2",
]);

export function shouldCompressZipEntry(fileName: string): boolean {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return true;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return !ALREADY_COMPRESSED_EXTS.has(ext);
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  check(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    const prev = this.hits.get(key);
    const active = prev ? prev.filter((ts) => ts > cutoff) : [];

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - nowMs);
      this.hits.set(key, active);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
    }

    active.push(nowMs);
    this.hits.set(key, active);

    // Occasional cleanup to prevent unbounded growth in long-lived server processes
    if (this.hits.size > 5000) {
      for (const [k, timestamps] of this.hits.entries()) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) this.hits.delete(k);
        else this.hits.set(k, fresh);
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }
}
