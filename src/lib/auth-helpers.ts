export interface AuthProfile {
  id: string;
  display_name: string | null;
  avatar_url: string | null;
  created_at: string;
}

export interface AuthUserLike {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}

export const MIN_PASSWORD_LENGTH = 8;
export const MIN_DISPLAY_NAME_LENGTH = 2;
export const MAX_DISPLAY_NAME_LENGTH = 80;

const EMAIL_REGEX = /^\S+@\S+\.\S+$/;

export function validateEmail(email: string): string | null {
  if (!EMAIL_REGEX.test(email.trim())) {
    return "Enter a valid email address.";
  }
  return null;
}

export function validateDisplayName(
  raw: string,
): { valid: true; value: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_DISPLAY_NAME_LENGTH) {
    return {
      valid: false,
      error: `Display name must be at least ${MIN_DISPLAY_NAME_LENGTH} characters.`,
    };
  }
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    return {
      valid: false,
      error: `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
    };
  }
  return { valid: true, value: trimmed };
}

export function validatePasswordPair(password: string, confirm?: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (confirm !== undefined && password !== confirm) {
    return "Passwords do not match.";
  }
  return null;
}

/** Extracts auth link failure details returned in either query string or URL hash fragment. */
export function parseAuthCallbackError(search: string, hash: string): string | null {
  const searchParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const hashParams = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);

  const errorCode =
    hashParams.get("error_code") ||
    searchParams.get("error_code") ||
    hashParams.get("error") ||
    searchParams.get("error");
  const description = hashParams.get("error_description") || searchParams.get("error_description");

  if (!errorCode && !description) return null;

  if (errorCode === "otp_expired" || errorCode === "access_denied") {
    return "This password reset link is invalid or has expired. Please request a new one.";
  }

  return description || "This password reset link is invalid or has expired.";
}

/** Returns true when an error indicates network/connectivity failure rather than an invalid session. */
export function isNetworkAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { status?: number; name?: string; message?: string };
  if (anyErr.status === 0 || (typeof anyErr.status === "number" && anyErr.status >= 500)) {
    return true;
  }
  const name = (anyErr.name ?? "").toLowerCase();
  const msg = (anyErr.message ?? "").toLowerCase();
  return (
    name === "authretryablefetcherror" ||
    msg.includes("failed to fetch") ||
    msg.includes("network") ||
    msg.includes("fetch failed") ||
    msg.includes("timeout")
  );
}

export function deriveFallbackDisplayName(
  user: Pick<AuthUserLike, "email" | "user_metadata">,
): string | null {
  return (
    (user.user_metadata?.full_name as string | undefined)?.trim() ||
    (user.user_metadata?.name as string | undefined)?.trim() ||
    user.email?.split("@")[0]?.trim() ||
    null
  );
}

/** Conflict-safe profile fetch/upsert helper supporting concurrent auth initialization and DB trigger rows. */
export async function ensureProfileConflictSafe(
  user: AuthUserLike,
  store: {
    selectById: (id: string) => Promise<{ data: AuthProfile | null; error: unknown }>;
    upsertIgnore: (row: {
      id: string;
      display_name: string | null;
      avatar_url: string | null;
    }) => Promise<{ data: AuthProfile | null; error: unknown }>;
  },
): Promise<AuthProfile | null> {
  const existing = await store.selectById(user.id);
  if (existing.data) return existing.data;

  const fallbackName = deriveFallbackDisplayName(user);
  const avatarUrl = (user.user_metadata?.avatar_url as string | undefined) ?? null;

  const upserted = await store.upsertIgnore({
    id: user.id,
    display_name: fallbackName,
    avatar_url: avatarUrl,
  });
  if (upserted.data) return upserted.data;

  const refetched = await store.selectById(user.id);
  return refetched.data ?? null;
}
