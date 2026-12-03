import { countFolders, normalizeRelPath } from "./folder-transfer";
import { shouldCompressZipEntry } from "./transfer-security";

/**
 * Transfer packaging rules:
 *
 * - Exactly one individual file  -> upload the original file (no ZIP).
 * - One folder                   -> one ZIP that keeps the folder root and tree.
 * - Multiple folders             -> one ZIP with every folder as its own top-level directory.
 * - Multiple individual files    -> one ZIP with the files at the ZIP root.
 * - Mixed files + folders        -> one ZIP, folders keep their trees, loose files stay at the root.
 */
export const TRANSFER_TYPES = ["original_file", "zip_archive"] as const;
export type TransferType = (typeof TRANSFER_TYPES)[number];

export const ZIP_BUNDLE_NAME = "HMX-Share.zip";
export const MULTI_FILE_BUNDLE_NAME = "hmx-bundle.zip";
export const FALLBACK_ORIGINAL_NAME = "hmx-transfer";

export interface SelectionItem {
  relPath: string;
  size: number;
  /** Identifies the picker operation / top-level folder that produced this item. */
  groupKey?: string;
  /** Folder (or file) name exactly as selected; used for display and archive roots. */
  rootName?: string;
  isDirectory?: boolean;
}

export interface PlannedZipEntry {
  path: string;
  size: number;
  /** Index of the item in the original selection array (stable for ZIP assembly). */
  sourceIndex: number;
}

export interface SelectionPlan {
  transferType: TransferType;
  /** Name shown to the recipient (original file name, or the ZIP archive name). */
  fileName: string;
  fileCount: number;
  totalBytes: number;
  estimatedZipBytes: number;
  folderCount: number;
  /** Top-level folder / loose-file names in selection order. */
  rootNames: string[];
  /** ZIP entries in selection order. Empty for original_file transfers. */
  archiveEntries: PlannedZipEntry[];
}

interface SelectionGroup {
  key: string;
  rootName: string;
  isDirectory: boolean;
  indexes: number[];
}

function isBlank(name: string): boolean {
  return name.trim().length === 0;
}

function readName(name: string, fallback: string): string {
  return isBlank(name) ? fallback : name.trim();
}

function addNumericSuffix(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0) return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  return `${name} (${n})`;
}

function buildGroups(items: readonly SelectionItem[]): SelectionGroup[] {
  const groups = new Map<string, SelectionGroup>();
  items.forEach((item, index) => {
    const path = normalizeRelPath(item.relPath || `file-${index + 1}`);
    const first = path.includes("/") ? path.split("/")[0] : path;
    const isDirectory = path.includes("/");
    const key = item.groupKey ?? `${isDirectory ? "d" : "f"}:${first.toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        rootName: readName(item.rootName ?? first, isDirectory ? "folder" : "file"),
        isDirectory,
        indexes: [],
      };
      groups.set(key, group);
    }
    group.indexes.push(index);
    if (item.rootName && !isBlank(item.rootName)) group.rootName = item.rootName.trim();
    if (isDirectory) group.isDirectory = true;
  });
  return Array.from(groups.values());
}

/**
 * Assigns unique top-level names so two different folders that happen to share a
 * name never merge, and a loose file can never shadow a folder of the same name.
 * Names are compared case-insensitively because ZIP extraction on Windows/macOS
 * treats them as the same path.
 */
function assignUniqueRootNames(groups: readonly SelectionGroup[]): Map<string, string> {
  const used = new Set<string>();
  const assigned = new Map<string, string>();
  for (const group of groups) {
    const fallback = group.isDirectory ? "folder" : "file";
    const base = readName(group.rootName, fallback);
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = addNumericSuffix(base, n);
      n += 1;
    }
    used.add(candidate.toLowerCase());
    assigned.set(group.key, candidate);
  }
  return assigned;
}

/** Case-insensitive, collision-safe de-duplication for archive paths. */
function uniquePaths(rawPaths: readonly string[]): string[] {
  const used = new Set<string>();
  return rawPaths.map((raw) => {
    const base = raw || "file";
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      const lastSlash = base.lastIndexOf("/");
      const dir = lastSlash >= 0 ? base.slice(0, lastSlash + 1) : "";
      const fileName = lastSlash >= 0 ? base.slice(lastSlash + 1) : base;
      candidate = `${dir}${addNumericSuffix(fileName, n)}`;
      n += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/**
 * Estimated ZIP size used by the UI before compression runs. Compressible files
 * are assumed to shrink to 85%; already-compressed media stays at 100%.
 */
export function estimateZipBytes(entries: readonly { path: string; size: number }[]): number {
  let total = 22; // End-of-central-directory record
  for (const entry of entries) {
    const ratio = shouldCompressZipEntry(entry.path) ? 0.85 : 1;
    total += 120 + Math.ceil(entry.size * ratio);
  }
  return total;
}

export function analyzeSelection(items: readonly SelectionItem[]): SelectionPlan {
  const normalized = items.map((item, index) => {
    const path = normalizeRelPath(item.relPath || `file-${index + 1}`);
    return { ...item, path, index };
  });
  const totalBytes = normalized.reduce((sum, item) => sum + item.size, 0);

  if (normalized.length === 0) {
    return {
      transferType: "zip_archive",
      fileName: ZIP_BUNDLE_NAME,
      fileCount: 0,
      totalBytes: 0,
      estimatedZipBytes: estimateZipBytes([]),
      folderCount: 0,
      rootNames: [],
      archiveEntries: [],
    };
  }

  const onlyItem = normalized[0];
  if (normalized.length === 1 && !onlyItem.path.includes("/")) {
    const fileName = readName(onlyItem.path, FALLBACK_ORIGINAL_NAME);
    return {
      transferType: "original_file",
      fileName,
      fileCount: 1,
      totalBytes,
      estimatedZipBytes: totalBytes,
      folderCount: 0,
      rootNames: [fileName],
      archiveEntries: [],
    };
  }

  const groups = buildGroups(normalized);
  const rootNames = assignUniqueRootNames(groups);
  const groupByIndex = new Map<number, SelectionGroup>();
  for (const group of groups) {
    for (const index of group.indexes) groupByIndex.set(index, group);
  }
  const rawPaths = normalized.map((item, index) => {
    const group = groupByIndex.get(index);
    if (!group) return item.path;
    const resolvedRoot = rootNames.get(group.key) ?? group.rootName;
    if (!group.isDirectory) return resolvedRoot;
    const firstSlash = item.path.indexOf("/");
    if (firstSlash < 0) return resolvedRoot;
    return `${resolvedRoot}${item.path.slice(firstSlash)}`;
  });
  const finalPaths = uniquePaths(rawPaths);

  const archiveEntries: PlannedZipEntry[] = normalized.map((item, index) => ({
    path: finalPaths[index],
    size: item.size,
    sourceIndex: item.index,
  }));

  const hasDirectory = groups.some((group) => group.isDirectory);
  const archiveName = hasDirectory
    ? groups.length === 1
      ? `${readName(groups[0].rootName, "folder")}.zip`
      : ZIP_BUNDLE_NAME
    : MULTI_FILE_BUNDLE_NAME;

  return {
    transferType: "zip_archive",
    fileName: readName(archiveName, ZIP_BUNDLE_NAME),
    fileCount: normalized.length,
    totalBytes,
    estimatedZipBytes: estimateZipBytes(archiveEntries),
    folderCount: countFolders(finalPaths),
    rootNames: finalPaths
      .map((path) => (path.includes("/") ? path.split("/")[0] : path))
      .filter((name, index, all) => all.indexOf(name) === index),
    archiveEntries,
  };
}

function identityKey(item: SelectionItem & { lastModified?: number; type?: string }): string {
  return [normalizeRelPath(item.relPath), item.size, item.lastModified ?? "", item.type ?? ""].join(
    "\u0000",
  );
}

/**
 * Merges a new picker operation into the existing selection. Exact duplicates
 * (same relative path, size, mtime, MIME type) are ignored instead of being
 * added twice; everything else is kept so progressive folder selection works.
 */
export function mergePickedItems<
  T extends SelectionItem & { lastModified?: number; type?: string },
>(
  existing: readonly T[],
  incoming: readonly T[],
): { items: T[]; added: number; duplicates: number } {
  const seen = new Set(existing.map(identityKey));
  const merged = [...existing];
  let added = 0;
  let duplicates = 0;
  for (const item of incoming) {
    const key = identityKey(item);
    if (seen.has(key)) {
      duplicates += 1;
      continue;
    }
    seen.add(key);
    merged.push(item);
    added += 1;
  }
  return { items: merged, added, duplicates };
}

/** Removes an entire folder pick (or one loose file) without touching the rest. */
export function removePickedGroup<T extends SelectionItem>(
  items: readonly T[],
  groupKey: string | undefined,
): T[] {
  if (!groupKey) return [...items];
  return items.filter((item) => item.groupKey !== groupKey);
}

export function selectionRootNames(items: readonly SelectionItem[]): string[] {
  return analyzeSelection(items).rootNames;
}
