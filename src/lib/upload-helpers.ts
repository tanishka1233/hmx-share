export type PickedFileItem = {
  file: File;
  relPath: string;
};

/**
 * Classifies upload/transfer errors into actionable, user-facing recovery guidance.
 */
export function classifyUploadError(err: unknown, maxBytes: number): string {
  const anyErr = err as {
    statusCode?: unknown;
    status?: unknown;
    message?: unknown;
  } | null;

  const status =
    typeof anyErr?.statusCode === "number"
      ? anyErr.statusCode
      : typeof anyErr?.statusCode === "string"
        ? Number.parseInt(anyErr.statusCode, 10)
        : typeof anyErr?.status === "number"
          ? anyErr.status
          : NaN;

  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof anyErr?.message === "string"
        ? anyErr.message
        : String(err ?? "");
  const lower = rawMessage.toLowerCase();

  if (
    status === 413 ||
    lower.includes("413") ||
    lower.includes("payload too large") ||
    lower.includes("exceeds the maximum allowed size") ||
    lower.includes("max limit") ||
    lower.includes("limit is")
  ) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    return `Upload rejected (413): the file exceeds the ${mb} MB limit. Remove some files or choose a smaller folder and try again.`;
  }

  if (
    status === 429 ||
    lower.includes("429") ||
    lower.includes("too many") ||
    lower.includes("rate limit")
  ) {
    return "Too many upload attempts right now (429). Please wait a moment and try again.";
  }

  if (lower.includes("aborted") || lower.includes("cancelled") || lower.includes("canceled")) {
    return "Upload cancelled.";
  }

  if (
    lower.includes("network error") ||
    lower.includes("failed to fetch") ||
    lower.includes("load failed") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("connection")
  ) {
    return "Network connection interrupted during upload. Your files are still selected — click Try again.";
  }

  return rawMessage || "Upload failed. Your files are still selected — click Try again.";
}

/**
 * Returns a specific empty-drop message depending on whether a folder was dropped.
 */
export function emptyDropMessage(hadDirectory: boolean): string {
  return hadDirectory
    ? "That folder is empty — drop a folder containing at least one file."
    : "No readable files found in the dropped items.";
}

/**
 * Removes picked items whose normalized relative path equals `targetPath`.
 */
export function applyRemovePickedFile<T extends PickedFileItem>(
  items: readonly T[],
  paths: readonly string[],
  targetPath: string,
): T[] {
  return items.filter((_, idx) => paths[idx] !== targetPath);
}
