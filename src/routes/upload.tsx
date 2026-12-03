import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { AnimatePresence, motion } from "framer-motion";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Upload as UploadIcon,
  FileIcon,
  X,
  Check,
  Copy,
  Share2,
  Clock,
  ArrowLeft,
  FolderIcon,
  Package,
  AlertCircle,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { Nav } from "@/components/Nav";
import { FileTree } from "@/components/FileTree";
import {
  EXPIRY_OPTIONS,
  formatBytes,
  formatDuration,
  formatRemaining,
  formatSpeed,
} from "@/lib/format";
import { buildTree } from "@/lib/folder-transfer";
import { MAX_UPLOAD_BYTES, shouldCompressZipEntry } from "@/lib/transfer-security";
import {
  analyzeSelection,
  mergePickedItems,
  removePickedGroup,
  type SelectionPlan,
} from "@/lib/smart-upload";
import {
  cancelTransferUploadFn,
  completeTransferUploadFn,
  initTransferUploadFn,
} from "@/lib/transfers.functions";
import { classifyUploadError, emptyDropMessage } from "@/lib/upload-helpers";

// qrcode.react is loaded lazily to keep the initial bundle lean.
const LazyQRCode = lazy(() => import("qrcode.react").then((m) => ({ default: m.QRCodeSVG })));

export const Route = createFileRoute("/upload")({
  head: () => ({
    meta: [
      { title: "Upload — HMX Share" },
      {
        name: "description",
        content:
          "Share a single file exactly as-is, or package folders and multiple files into one ZIP.",
      },
      { property: "og:title", content: "Upload — HMX Share" },
      {
        property: "og:description",
        content: "Share a single file as-is, or package folders and files into one ZIP.",
      },
    ],
  }),
  component: UploadPage,
});

type Phase = "idle" | "picked" | "uploading" | "done" | "error";

interface Result {
  code: string;
  fileName: string;
  fileSize: number;
  expiresAt: string;
}

interface PickedItem {
  file: File;
  relPath: string;
  size: number;
  lastModified: number;
  type: string;
  /** One id per picker operation / top-level folder, used for folder-level removal. */
  groupKey: string;
  rootName: string;
  isDirectory: boolean;
}

interface RawPickedItem {
  file: File;
  relPath: string;
}

interface FileWithRelativePath extends File {
  webkitRelativePath: string;
}

// Guard against browser tab OOM before compression when raw files are far beyond 50 MB
const MAX_RAW_SELECTION_BYTES = 250 * 1024 * 1024;

type GroupKeyFactory = (prefix: "d" | "f") => string;

function isFileEntry(entry: FileSystemEntry): entry is FileSystemFileEntry {
  return entry.isFile;
}

function isDirectoryEntry(entry: FileSystemEntry): entry is FileSystemDirectoryEntry {
  return entry.isDirectory;
}

// Walk a DataTransferItem tree (files + folders) into a flat list with relative paths.
async function readEntries(entry: FileSystemEntry | null, path = ""): Promise<RawPickedItem[]> {
  if (!entry) return [];
  if (isFileEntry(entry)) {
    const file = await new Promise<File>((res, rej) => entry.file(res, rej));
    return [{ file, relPath: path + file.name }];
  }
  if (isDirectoryEntry(entry)) {
    const reader = entry.createReader();
    const items: RawPickedItem[] = [];
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
        reader.readEntries(res, rej),
      );
      if (!batch.length) break;
      for (const child of batch) {
        items.push(...(await readEntries(child, `${path}${entry.name}/`)));
      }
    }
    return items;
  }
  return [];
}

function toPickedItem(
  raw: RawPickedItem,
  groupKey: string,
  rootName: string,
  isDirectory: boolean,
): PickedItem {
  return {
    file: raw.file,
    relPath: raw.relPath,
    size: raw.file.size,
    lastModified: raw.file.lastModified,
    type: raw.file.type,
    groupKey,
    rootName,
    isDirectory,
  };
}

async function collectFromDataTransfer(
  dt: DataTransfer,
  nextGroupKey: GroupKeyFactory,
): Promise<{ items: PickedItem[]; hadDirectory: boolean }> {
  const items = dt.items;
  const out: PickedItem[] = [];
  let hadDirectory = false;
  if (items && items.length) {
    const entries: FileSystemEntry[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const entry = typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null;
      if (entry) {
        if (isDirectoryEntry(entry)) hadDirectory = true;
        entries.push(entry);
      } else {
        const f = it.getAsFile?.();
        if (f) {
          out.push(toPickedItem({ file: f, relPath: f.name }, nextGroupKey("f"), f.name, false));
        }
      }
    }
    for (const entry of entries) {
      const groupKey = nextGroupKey(entry.isDirectory ? "d" : "f");
      const children = await readEntries(entry);
      for (const child of children) {
        out.push(toPickedItem(child, groupKey, entry.name, entry.isDirectory));
      }
    }
  } else {
    for (const f of Array.from(dt.files)) {
      out.push(toPickedItem({ file: f, relPath: f.name }, nextGroupKey("f"), f.name, false));
    }
  }
  return { items: out, hadDirectory };
}

function parseXhrHeaders(rawHeaders: string): Headers {
  const headers = new Headers();
  for (const line of rawHeaders.trim().split(/[\r\n]+/)) {
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    headers.append(key, val);
  }
  return headers;
}

function createXhrProgressFetch(
  onProgress: (loaded: number, total: number) => void,
  registerXhr: (xhr: XMLHttpRequest | null) => void,
): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      registerXhr(xhr);
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "PUT").toUpperCase();
      xhr.open(method, url);

      const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          const lower = key.toLowerCase();
          if (isFormData && lower === "content-type") return;
          if (lower === "content-length") return;
          xhr.setRequestHeader(key, value);
        });
      }

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
      };
      xhr.onload = () => {
        registerXhr(null);
        resolve(
          new Response(xhr.responseText, {
            status: xhr.status,
            statusText: xhr.statusText,
            headers: parseXhrHeaders(xhr.getAllResponseHeaders()),
          }),
        );
      };
      xhr.onerror = () => {
        registerXhr(null);
        reject(new Error("Network error during upload"));
      };
      xhr.onabort = () => {
        registerXhr(null);
        reject(new Error("Upload cancelled"));
      };

      const body = init?.body;
      if (body === undefined || body === null) xhr.send();
      else xhr.send(body as XMLHttpRequestBodyInit);
    });
}

async function uploadBlobViaSignedUrl({
  path,
  token,
  blob,
  contentType,
  onProgress,
  registerXhr,
}: {
  path: string;
  token: string;
  blob: Blob;
  contentType: string;
  onProgress: (loaded: number, total: number) => void;
  registerXhr: (xhr: XMLHttpRequest | null) => void;
}) {
  const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
  const SUPABASE_PUBLISHABLE_KEY =
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error("Supabase public configuration is missing");
  }

  const uploadClient = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    global: {
      fetch: createXhrProgressFetch(onProgress, registerXhr),
    },
    auth: {
      storage: undefined,
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  const { error } = await uploadClient.storage
    .from("transfers")
    .uploadToSignedUrl(path, token, blob, {
      contentType,
    });

  if (error) {
    throw new Error(error.message || "Upload failed");
  }
}

function UploadPage() {
  useAuth();
  const [items, setItems] = useState<PickedItem[]>([]);
  const [expiry, setExpiry] = useState<number>(EXPIRY_OPTIONS[2].value);
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [uploadTargetBytes, setUploadTargetBytes] = useState(0);
  const [speed, setSpeed] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [currentFile, setCurrentFile] = useState("");
  const [currentPct, setCurrentPct] = useState(0);
  const [completed, setCompleted] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [dragging, setDragging] = useState(false);
  const [folderSupported, setFolderSupported] = useState(true);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const uploadRunIdRef = useRef(0);
  const activeTicketRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const groupSeqRef = useRef(0);

  useEffect(() => {
    const el = document.createElement("input");
    setFolderSupported("webkitdirectory" in el);
  }, []);

  const nextGroupKey = useCallback<GroupKeyFactory>(
    (prefix) => `${prefix}:${++groupSeqRef.current}`,
    [],
  );

  const selectionPlan: SelectionPlan = useMemo(() => analyzeSelection(items), [items]);
  const totalSize = selectionPlan.totalBytes;
  const isFolderOrMulti = selectionPlan.transferType === "zip_archive";
  const folderCount = selectionPlan.folderCount;
  const tree = useMemo(
    () =>
      buildTree(
        selectionPlan.archiveEntries.map((entry) => ({ path: entry.path, size: entry.size })),
      ),
    [selectionPlan],
  );
  const bundleName = selectionPlan.fileName;
  const selectionLabel =
    selectionPlan.transferType === "original_file"
      ? selectionPlan.fileName
      : selectionPlan.rootNames.length === 1
        ? selectionPlan.rootNames[0]
        : `${selectionPlan.rootNames.length} selections`;

  const itemsRef = useRef<PickedItem[]>([]);
  itemsRef.current = items;

  const setPicked = useCallback((list: PickedItem[], emptyMsg = "No files selected") => {
    if (!list.length) {
      toast.error(emptyMsg);
      return;
    }
    const merged = mergePickedItems(itemsRef.current, list);
    if (merged.added === 0) {
      toast.info("Those items are already selected");
      return;
    }
    const plan = analyzeSelection(merged.items);
    if (plan.transferType === "original_file" && plan.totalBytes > MAX_UPLOAD_BYTES) {
      toast.error(
        `That file is ${formatBytes(plan.totalBytes)}. The maximum single upload is ${formatBytes(MAX_UPLOAD_BYTES)}.`,
      );
      return;
    }
    if (plan.transferType === "zip_archive" && plan.totalBytes > MAX_RAW_SELECTION_BYTES) {
      toast.error(
        `Selection is too large to zip safely in browser (${formatBytes(plan.totalBytes)}). Final ZIP must be ${formatBytes(MAX_UPLOAD_BYTES)} or less.`,
      );
      return;
    }
    itemsRef.current = merged.items;
    setItems(merged.items);
    setPhase("picked");
    setError(null);
    setProgress(0);
  }, []);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      try {
        const { items: picked, hadDirectory } = await collectFromDataTransfer(
          e.dataTransfer,
          nextGroupKey,
        );
        setPicked(picked, emptyDropMessage(hadDirectory));
      } catch {
        toast.error("Could not read dropped items");
      }
    },
    [nextGroupKey, setPicked],
  );

  const onFilesPicked = (files: FileList | null, source: "files" | "folder") => {
    if (!files) return;
    const picked = Array.from(files).map((f) => ({
      file: f,
      relPath: (f as FileWithRelativePath).webkitRelativePath || f.name,
    }));

    if (source === "folder") {
      const rootName = picked.find((p) => p.relPath.includes("/"))?.relPath.split("/")[0];
      if (rootName) {
        const groupKey = nextGroupKey("d");
        setPicked(
          picked.map((p) => toPickedItem(p, groupKey, rootName, true)),
          "No files selected",
        );
        return;
      }
      // Mobile browsers that do not expose webkitRelativePath fall back to
      // adding the files individually (no folder hierarchy to preserve).
      toast.info(
        "This browser did not expose the folder name, so its files were added individually.",
      );
    }

    setPicked(
      picked.map((p) => toPickedItem(p, nextGroupKey("f"), p.file.name, false)),
      "No files selected",
    );
  };

  const cancelUpload = () => {
    uploadRunIdRef.current += 1;
    xhrRef.current?.abort();
    xhrRef.current = null;
    const ticket = activeTicketRef.current;
    activeTicketRef.current = null;
    if (ticket) {
      void cancelTransferUploadFn({ data: { uploadTicket: ticket } }).catch(() => {});
    }
    setPhase("picked");
    setProgress(0);
    setUploadedBytes(0);
    setUploadTargetBytes(0);
    setSpeed(0);
    setRemaining(0);
    setCurrentFile("");
    setCurrentPct(0);
  };

  const reset = () => {
    uploadRunIdRef.current += 1;
    activeTicketRef.current = null;
    itemsRef.current = [];
    setItems([]);
    setResult(null);
    setPhase("idle");
    setProgress(0);
    setUploadedBytes(0);
    setUploadTargetBytes(0);
    setSpeed(0);
    setRemaining(0);
    setCurrentFile("");
    setCurrentPct(0);
    setCompleted(0);
    setError(null);
  };

  const applySelection = (next: PickedItem[]) => {
    if (!next.length) {
      reset();
      return;
    }
    itemsRef.current = next;
    setItems(next);
    setError(null);
    setPhase("picked");
  };

  const removeFileByPath = (targetPath: string) => {
    const plan = analyzeSelection(itemsRef.current);
    const entry = plan.archiveEntries.find((candidate) => candidate.path === targetPath);
    if (!entry) return;
    applySelection(itemsRef.current.filter((_, index) => index !== entry.sourceIndex));
  };

  const removeGroupByRootPath = (rootPath: string) => {
    const plan = analyzeSelection(itemsRef.current);
    const entry = plan.archiveEntries.find(
      (candidate) => candidate.path === rootPath || candidate.path.startsWith(`${rootPath}/`),
    );
    if (!entry) return;
    const source = itemsRef.current[entry.sourceIndex];
    applySelection(removePickedGroup(itemsRef.current, source?.groupKey));
  };

  const startUpload = async () => {
    const selected = itemsRef.current;
    if (!selected.length) return;
    const plan = analyzeSelection(selected);
    const runId = ++uploadRunIdRef.current;
    activeTicketRef.current = null;
    setError(null);
    setCompleted(0);
    setUploadedBytes(0);
    setUploadTargetBytes(
      plan.transferType === "original_file" ? plan.totalBytes : plan.estimatedZipBytes,
    );
    setProgress(0);
    setSpeed(0);
    setRemaining(0);
    setCurrentPct(0);

    try {
      setPhase("uploading");
      setCurrentFile(plan.fileName);

      let uploadBlob: Blob;
      let uploadContentType: string;

      if (plan.transferType === "original_file") {
        // Rule: one individual file is uploaded exactly as-is (no ZIP).
        const source = selected[0]?.file;
        if (!source) throw new Error("Could not read the selected file.");
        if (source.size <= 0) throw new Error("The selected file is empty.");
        if (source.size > MAX_UPLOAD_BYTES) {
          throw new Error(
            `That file is ${formatBytes(source.size)}, which exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} limit.`,
          );
        }
        uploadBlob = source;
        uploadContentType = source.type || "application/octet-stream";
      } else {
        // Rule: folders and/or multiple files become exactly one ZIP archive.
        const JSZip = (await import("jszip")).default;
        if (uploadRunIdRef.current !== runId) return;

        const zip = new JSZip();
        for (const entry of plan.archiveEntries) {
          const source = selected[entry.sourceIndex];
          if (!source) continue;
          const compress = shouldCompressZipEntry(entry.path);
          zip.file(entry.path, source.file, {
            compression: compress ? "DEFLATE" : "STORE",
            ...(compress ? { compressionOptions: { level: 3 } } : {}),
          });
        }

        const zipBlob = await zip.generateAsync(
          {
            type: "blob",
            mimeType: "application/zip",
          },
          (metadata) => {
            if (uploadRunIdRef.current !== runId) return;
            const pct = Math.min(metadata.percent, 100);
            setCurrentFile(metadata.currentFile || plan.fileName);
            setCurrentPct(pct);
            setProgress(pct * 0.2);
            setUploadedBytes(Math.round((pct / 100) * plan.totalBytes * 0.2));
          },
        );

        if (uploadRunIdRef.current !== runId) return;
        if (zipBlob.size === 0) throw new Error("Could not create ZIP archive");

        // Enforce the 50 MB limit against the FINAL ZIP archive before uploading.
        if (zipBlob.size > MAX_UPLOAD_BYTES) {
          throw new Error(
            `Final ZIP archive is ${formatBytes(zipBlob.size)}, which exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} limit. Remove some files or select smaller ones.`,
          );
        }

        uploadBlob = zipBlob;
        uploadContentType = "application/zip";
      }

      if (uploadRunIdRef.current !== runId) return;
      setUploadTargetBytes(uploadBlob.size);
      setUploadedBytes(0);

      // Server-side upload initialization (creates pending transfer + signed upload token)
      const init = await initTransferUploadFn({
        data: {
          fileName: plan.fileName,
          fileSize: uploadBlob.size,
          fileCount: plan.fileCount,
          expiryMs: expiry,
          transferType: plan.transferType,
          fileType: uploadContentType,
        },
      });

      if (uploadRunIdRef.current !== runId) {
        void cancelTransferUploadFn({ data: { uploadTicket: init.uploadTicket } }).catch(() => {});
        return;
      }
      activeTicketRef.current = init.uploadTicket;

      // Upload via the official Supabase signed upload SDK with XHR progress & cancel
      const uploadStartTime = Date.now();
      const uploadBasePct = plan.transferType === "zip_archive" ? 20 : 0;
      await uploadBlobViaSignedUrl({
        path: init.path,
        token: init.token,
        blob: uploadBlob,
        contentType: uploadContentType,
        onProgress: (loaded, total) => {
          if (uploadRunIdRef.current !== runId) return;
          const effectiveTotal = Math.max(total || uploadBlob.size, 1);
          const pct = Math.min((loaded / effectiveTotal) * 100, 100);
          const elapsed = (Date.now() - uploadStartTime) / 1000;
          const bps = loaded / Math.max(elapsed, 0.001);
          setCurrentFile(plan.fileName);
          setCurrentPct(pct);
          setProgress(uploadBasePct + pct * ((100 - uploadBasePct) / 100));
          setUploadedBytes(Math.min(uploadBlob.size, loaded));
          setSpeed(bps);
          setRemaining(Math.max(0, uploadBlob.size - loaded) / Math.max(bps, 1));
        },
        registerXhr: (x) => (xhrRef.current = x),
      });

      if (uploadRunIdRef.current !== runId) {
        const ticket = activeTicketRef.current;
        activeTicketRef.current = null;
        if (ticket) void cancelTransferUploadFn({ data: { uploadTicket: ticket } }).catch(() => {});
        return;
      }
      setCompleted(plan.fileCount);

      // Server-side upload verification & activation (idempotent retry once on transient failure)
      let completedRes: Result;
      try {
        completedRes = await completeTransferUploadFn({
          data: { uploadTicket: init.uploadTicket },
        });
      } catch {
        if (uploadRunIdRef.current !== runId) return;
        completedRes = await completeTransferUploadFn({
          data: { uploadTicket: init.uploadTicket },
        });
      }

      if (uploadRunIdRef.current !== runId) return;
      activeTicketRef.current = null;
      setResult(completedRes);
      setPhase("done");
      toast.success("Upload complete!");
    } catch (e) {
      if (uploadRunIdRef.current !== runId) return;
      const ticket = activeTicketRef.current;
      activeTicketRef.current = null;
      if (ticket) {
        void cancelTransferUploadFn({ data: { uploadTicket: ticket } }).catch(() => {});
      }
      const msg = classifyUploadError(e, MAX_UPLOAD_BYTES);
      if (msg !== "Upload cancelled" && msg !== "Upload cancelled.") {
        setError(msg);
        setPhase("error");
        toast.error(msg);
      }
    }
  };

  const busy = phase === "uploading";
  const folderInputProps = {
    webkitdirectory: "",
    directory: "",
    mozdirectory: "",
  } as React.InputHTMLAttributes<HTMLInputElement>;

  return (
    <div className="min-h-screen">
      <Nav />
      <main className="mx-auto max-w-2xl px-4 py-8 sm:px-6 sm:py-14">
        <AnimatePresence mode="wait">
          {phase === "done" && result ? (
            <ResultView key="done" result={result} onReset={reset} />
          ) : (
            <motion.div
              key="form"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
            >
              <h1 className="text-3xl font-bold sm:text-4xl">
                Upload <span className="gradient-text">anything</span>
              </h1>
              <p className="mt-2 text-sm text-muted-foreground">
                Drop one file to send it unchanged, or drop folders and multiple files to package
                them into one ZIP — up to {formatBytes(MAX_UPLOAD_BYTES)}.
              </p>

              <div
                role={!items.length ? "button" : undefined}
                tabIndex={!items.length ? 0 : undefined}
                aria-label={!items.length ? "Choose or drop files to upload" : undefined}
                onKeyDown={(e) => {
                  if (
                    !items.length &&
                    e.target === e.currentTarget &&
                    (e.key === "Enter" || e.key === " ")
                  ) {
                    e.preventDefault();
                    inputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                onClick={() => !items.length && inputRef.current?.click()}
                className={`mt-8 rounded-3xl glass p-8 text-center transition-all sm:p-12 ${
                  dragging ? "border-primary/60 bg-primary/5 scale-[1.01]" : ""
                } ${items.length ? "cursor-default" : "cursor-pointer hover:border-primary/40"}`}
              >
                <input
                  ref={inputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    onFilesPicked(e.target.files, "files");
                    e.target.value = "";
                  }}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  className="hidden"
                  {...folderInputProps}
                  multiple
                  onChange={(e) => {
                    onFilesPicked(e.target.files, "folder");
                    e.target.value = "";
                  }}
                />
                {!items.length ? (
                  <>
                    <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl gradient-bg shadow-[var(--shadow-glow)]">
                      <UploadIcon className="h-7 w-7 text-primary-foreground" />
                    </div>
                    <h3 className="mt-5 text-lg font-semibold">Drop files or folders here</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      One file stays exactly as-is. Folders and multiple files are packaged into one
                      ZIP with the original structure preserved.
                    </p>
                    <div className="mt-5 flex flex-wrap justify-center gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          inputRef.current?.click();
                        }}
                        className="inline-flex items-center gap-2 rounded-xl bg-muted px-4 py-2 text-sm font-medium hover:bg-muted/70"
                      >
                        <FileIcon className="h-4 w-4" /> Choose files
                      </button>
                      {folderSupported && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            folderInputRef.current?.click();
                          }}
                          className="inline-flex items-center gap-2 rounded-xl bg-muted px-4 py-2 text-sm font-medium hover:bg-muted/70"
                        >
                          <FolderIcon className="h-4 w-4" /> Choose folder
                        </button>
                      )}
                    </div>
                    {!folderSupported && (
                      <div className="mx-auto mt-5 flex max-w-md items-start gap-2 rounded-xl border border-border/60 bg-muted/40 p-3 text-left text-xs text-muted-foreground">
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>
                          Your browser doesn&apos;t support folder picking. You can still select the
                          individual files inside the folder, but their folder hierarchy cannot be
                          preserved.
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-left">
                    <div className="flex items-center gap-4">
                      <div className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-muted">
                        {!isFolderOrMulti ? (
                          <FileIcon className="h-5 w-5 text-primary" />
                        ) : selectionPlan.rootNames.length === 1 ? (
                          <FolderIcon className="h-5 w-5 text-primary" />
                        ) : (
                          <Package className="h-5 w-5 text-primary" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{selectionLabel}</p>
                        <p className="text-xs text-muted-foreground">
                          {isFolderOrMulti
                            ? `${items.length} file${items.length === 1 ? "" : "s"} · ${folderCount} folder${folderCount === 1 ? "" : "s"} · ${formatBytes(totalSize)} selected · ~${formatBytes(selectionPlan.estimatedZipBytes)} ZIP`
                            : `${formatBytes(totalSize)} · original file (no ZIP)`}
                        </p>
                      </div>
                      {!busy && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            reset();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                          aria-label="Clear all"
                        >
                          <X className="h-4 w-4" /> Clear all
                        </button>
                      )}
                    </div>

                    {!busy && (
                      <div className="mt-4 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            inputRef.current?.click();
                          }}
                          className="inline-flex items-center gap-2 rounded-xl bg-muted px-3 py-2 text-xs font-medium hover:bg-muted/70"
                        >
                          <FileIcon className="h-3.5 w-3.5" /> Add files
                        </button>
                        {folderSupported && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              folderInputRef.current?.click();
                            }}
                            className="inline-flex items-center gap-2 rounded-xl bg-muted px-3 py-2 text-xs font-medium hover:bg-muted/70"
                          >
                            <FolderIcon className="h-3.5 w-3.5" /> Add folder
                          </button>
                        )}
                      </div>
                    )}

                    {!isFolderOrMulti && totalSize > MAX_UPLOAD_BYTES && !busy && (
                      <p className="mt-3 text-xs text-amber-400">
                        This file is {formatBytes(totalSize)}. The maximum single upload is{" "}
                        {formatBytes(MAX_UPLOAD_BYTES)}.
                      </p>
                    )}
                    {isFolderOrMulti &&
                      selectionPlan.estimatedZipBytes > MAX_UPLOAD_BYTES &&
                      !busy && (
                        <p className="mt-3 text-xs text-amber-400">
                          Estimated ZIP size is ~{formatBytes(selectionPlan.estimatedZipBytes)}. The
                          final ZIP must be {formatBytes(MAX_UPLOAD_BYTES)} or less to upload.
                        </p>
                      )}
                    {isFolderOrMulti && !busy && (
                      <div className="mt-4" onClick={(e) => e.stopPropagation()}>
                        <FileTree
                          nodes={tree}
                          onRemoveFile={removeFileByPath}
                          onRemoveDir={removeGroupByRootPath}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {items.length > 0 && !busy && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="mt-6 rounded-2xl glass p-5"
                >
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <Clock className="h-4 w-4 text-primary" /> Expires after
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
                    {EXPIRY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        onClick={() => setExpiry(opt.value)}
                        className={`rounded-xl border px-3 py-2.5 text-xs font-medium transition-all ${
                          expiry === opt.value
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </motion.div>
              )}

              {busy && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="mt-6 rounded-2xl glass p-5"
                >
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="truncate font-medium">Uploading {bundleName}</span>
                    <span className="font-mono tabular-nums text-primary">
                      {progress.toFixed(1)}%
                    </span>
                  </div>
                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
                    <motion.div
                      className="h-full gradient-bg"
                      animate={{ width: `${progress}%` }}
                      transition={{ ease: "linear", duration: 0.15 }}
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {formatBytes(uploadedBytes)} / {formatBytes(uploadTargetBytes || totalSize)}
                    </span>
                    <span>
                      {completed} / {items.length} files
                    </span>
                  </div>

                  {currentFile && (
                    <div className="mt-4 rounded-xl bg-background/40 p-3">
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {currentFile}
                      </p>
                      <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-primary transition-[width] duration-150"
                          style={{ width: `${currentPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                    <span>{formatSpeed(speed)}</span>
                    <span>{formatDuration(remaining)} remaining</span>
                  </div>
                  <button
                    onClick={cancelUpload}
                    className="mt-4 w-full rounded-xl border border-border py-2.5 text-sm font-medium text-muted-foreground transition-colors hover:border-destructive hover:text-destructive"
                  >
                    Cancel upload
                  </button>
                </motion.div>
              )}

              {error && phase === "error" && (
                <div className="mt-6 rounded-2xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
                  {error}
                </div>
              )}

              {items.length > 0 && !busy && (
                <button
                  onClick={startUpload}
                  className="mt-6 w-full rounded-2xl gradient-bg py-4 text-base font-semibold text-primary-foreground shadow-[var(--shadow-glow)] transition-transform hover:scale-[1.01] active:scale-[0.99]"
                >
                  {phase === "error"
                    ? "Try again"
                    : isFolderOrMulti
                      ? `Upload ${items.length} files as ZIP`
                      : "Upload file & generate code"}
                </button>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </main>
    </div>
  );
}

function ResultView({ result, onReset }: { result: Result; onReset: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const msLeft = new Date(result.expiresAt).getTime() - now;

  const shareUrl =
    typeof window !== "undefined" ? `${window.location.origin}/download?code=${result.code}` : "";

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Copy failed");
    }
  };

  const share = async () => {
    if (navigator.share) {
      try {
        await navigator.share({
          title: "HMX Share",
          text: `File "${result.fileName}" — code ${result.code}`,
          url: shareUrl,
        });
      } catch {
        /* dismissed */
      }
    } else {
      copy(shareUrl, "Link");
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.4 }}
    >
      <div className="flex items-center gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-full bg-success/15">
          <Check className="h-5 w-5 text-success" />
        </div>
        <div>
          <h1 className="text-2xl font-bold sm:text-3xl">File is ready to share</h1>
          <p className="text-sm text-muted-foreground">Send this code to your recipient.</p>
        </div>
      </div>

      <div className="mt-8 rounded-3xl glass p-6 sm:p-8 text-center shadow-[var(--shadow-card)]">
        <p className="text-xs uppercase tracking-widest text-muted-foreground">Transfer code</p>
        <p className="mt-3 font-mono text-3xl font-bold tracking-widest sm:text-5xl gradient-text">
          {result.code}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => copy(result.code, "Code")}
            className="inline-flex items-center gap-2 rounded-xl bg-muted px-4 py-2.5 text-sm font-medium hover:bg-muted/70"
          >
            <Copy className="h-4 w-4" /> Copy code
          </button>
          <button
            onClick={() => copy(shareUrl, "Link")}
            className="inline-flex items-center gap-2 rounded-xl bg-muted px-4 py-2.5 text-sm font-medium hover:bg-muted/70"
          >
            <Copy className="h-4 w-4" /> Copy link
          </button>
          <button
            onClick={share}
            className="inline-flex items-center gap-2 rounded-xl gradient-bg px-4 py-2.5 text-sm font-medium text-primary-foreground"
          >
            <Share2 className="h-4 w-4" /> Share
          </button>
        </div>

        <div
          className="mx-auto mt-8 w-fit rounded-2xl bg-white p-3"
          style={{ minHeight: 168, minWidth: 168 }}
        >
          <Suspense
            fallback={<div className="h-[144px] w-[144px] animate-pulse rounded bg-muted" />}
          >
            <LazyQRCode value={shareUrl} size={144} level="M" />
          </Suspense>
        </div>

        <div className="mt-6 flex items-center justify-center gap-2 text-sm">
          <Clock className="h-4 w-4 text-primary" />
          <span className="text-muted-foreground">Expires in</span>
          <span className="font-mono font-semibold tabular-nums text-foreground">
            {formatRemaining(msLeft)}
          </span>
        </div>
      </div>

      <div className="mt-4 rounded-2xl glass p-4 text-sm">
        <div className="flex items-center gap-3">
          <FileIcon className="h-4 w-4 text-primary" />
          <span className="truncate flex-1">{result.fileName}</span>
          <span className="text-muted-foreground shrink-0">{formatBytes(result.fileSize)}</span>
        </div>
      </div>

      <button
        onClick={onReset}
        className="mt-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" /> Upload another file
      </button>
    </motion.div>
  );
}
