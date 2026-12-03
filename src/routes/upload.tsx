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
import { buildTree, commonRoot, countFolders, normalizeRelPath } from "@/lib/folder-transfer";
import {
  MAX_UPLOAD_BYTES,
  deduplicateRelPaths,
  shouldCompressZipEntry,
} from "@/lib/transfer-security";
import {
  cancelTransferUploadFn,
  completeTransferUploadFn,
  initTransferUploadFn,
} from "@/lib/transfers.functions";
import { applyRemovePickedFile, classifyUploadError, emptyDropMessage } from "@/lib/upload-helpers";

// qrcode.react is loaded lazily to keep the initial bundle lean.
const LazyQRCode = lazy(() => import("qrcode.react").then((m) => ({ default: m.QRCodeSVG })));

export const Route = createFileRoute("/upload")({
  head: () => ({
    meta: [
      { title: "Upload — HMX Share" },
      {
        name: "description",
        content: "Package files or folders into a single ZIP and get a transfer code to share.",
      },
      { property: "og:title", content: "Upload — HMX Share" },
      {
        property: "og:description",
        content: "Package files or folders into a single ZIP and get a transfer code.",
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
}

interface FileWithRelativePath extends File {
  webkitRelativePath: string;
}

// Guard against browser tab OOM before compression when raw files are far beyond 50 MB
const MAX_RAW_SELECTION_BYTES = 250 * 1024 * 1024;

function isFileEntry(entry: FileSystemEntry): entry is FileSystemFileEntry {
  return entry.isFile;
}

function isDirectoryEntry(entry: FileSystemEntry): entry is FileSystemDirectoryEntry {
  return entry.isDirectory;
}

// Walk a DataTransferItem tree (files + folders) into a flat list with relative paths.
async function readEntries(entry: FileSystemEntry | null, path = ""): Promise<PickedItem[]> {
  if (!entry) return [];
  if (isFileEntry(entry)) {
    const file = await new Promise<File>((res, rej) => entry.file(res, rej));
    return [{ file, relPath: path + file.name }];
  }
  if (isDirectoryEntry(entry)) {
    const reader = entry.createReader();
    const items: PickedItem[] = [];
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

async function collectFromDataTransfer(
  dt: DataTransfer,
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
        if (f) out.push({ file: f, relPath: f.name });
      }
    }
    for (const e of entries) out.push(...(await readEntries(e)));
  } else {
    for (const f of Array.from(dt.files)) out.push({ file: f, relPath: f.name });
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

async function uploadZipViaSignedUrl({
  path,
  token,
  zipBlob,
  onProgress,
  registerXhr,
}: {
  path: string;
  token: string;
  zipBlob: Blob;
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
    .uploadToSignedUrl(path, token, zipBlob, {
      contentType: "application/zip",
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

  useEffect(() => {
    const el = document.createElement("input");
    setFolderSupported("webkitdirectory" in el);
  }, []);

  const totalSize = items.reduce((s, it) => s + it.file.size, 0);
  const isFolderOrMulti =
    items.length > 1 || (items.length === 1 && items[0].relPath.includes("/"));
  const paths = useMemo(
    () => deduplicateRelPaths(items.map((it) => normalizeRelPath(it.relPath) || it.file.name)),
    [items],
  );
  const root = useMemo(() => commonRoot(paths), [paths]);
  const folderCount = useMemo(() => countFolders(paths), [paths]);
  const tree = useMemo(
    () => buildTree(items.map((it, i) => ({ path: paths[i], size: it.file.size }))),
    [items, paths],
  );
  const bundleName = useMemo(() => {
    if (root) return `${root}.zip`;
    if (items.length === 1) return `${items[0].file.name}.zip`;
    return "hmx-bundle.zip";
  }, [root, items]);

  const itemsRef = useRef<PickedItem[]>([]);
  itemsRef.current = items;

  const setPicked = useCallback((list: PickedItem[], emptyMsg = "No files selected") => {
    if (!list.length) {
      toast.error(emptyMsg);
      return;
    }
    const merged = [...itemsRef.current, ...list];
    const rawTotal = merged.reduce((s, it) => s + it.file.size, 0);
    if (rawTotal > MAX_RAW_SELECTION_BYTES) {
      toast.error(
        `Selection is too large to zip safely in browser (${formatBytes(rawTotal)}). Final ZIP must be ${formatBytes(MAX_UPLOAD_BYTES)} or less.`,
      );
      return;
    }
    itemsRef.current = merged;
    setItems(merged);
    setPhase("picked");
    setError(null);
    setProgress(0);
  }, []);

  const onDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      try {
        const { items: picked, hadDirectory } = await collectFromDataTransfer(e.dataTransfer);
        setPicked(picked, emptyDropMessage(hadDirectory));
      } catch {
        toast.error("Could not read dropped items");
      }
    },
    [setPicked],
  );

  const onFilesPicked = (files: FileList | null) => {
    if (!files) return;
    const list: PickedItem[] = Array.from(files).map((f) => ({
      file: f,
      relPath: (f as FileWithRelativePath).webkitRelativePath || f.name,
    }));
    setPicked(list, "No files selected");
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

  const removeFileByPath = (targetPath: string) => {
    const next = applyRemovePickedFile(itemsRef.current, paths, targetPath);
    if (!next.length) {
      reset();
      return;
    }
    itemsRef.current = next;
    setItems(next);
    setError(null);
    setPhase("picked");
  };

  const startUpload = async () => {
    if (!items.length) return;
    const runId = ++uploadRunIdRef.current;
    activeTicketRef.current = null;
    setError(null);
    setCompleted(0);
    setUploadedBytes(0);
    setUploadTargetBytes(totalSize);
    setProgress(0);
    setSpeed(0);
    setRemaining(0);
    setCurrentPct(0);

    try {
      setPhase("uploading");
      setCurrentFile(bundleName);

      // 1) Combine all selected files/folders into ONE ZIP archive
      const JSZip = (await import("jszip")).default;
      if (uploadRunIdRef.current !== runId) return;

      const zip = new JSZip();
      items.forEach((it, i) => {
        const rel = paths[i];
        if (!rel) return;
        const compress = shouldCompressZipEntry(rel);
        zip.file(rel, it.file, {
          compression: compress ? "DEFLATE" : "STORE",
          ...(compress ? { compressionOptions: { level: 3 } } : {}),
        });
      });

      const zipBlob = await zip.generateAsync(
        {
          type: "blob",
          mimeType: "application/zip",
        },
        (metadata) => {
          if (uploadRunIdRef.current !== runId) return;
          const pct = Math.min(metadata.percent, 100);
          setCurrentFile(metadata.currentFile || bundleName);
          setCurrentPct(pct);
          setProgress(pct * 0.2);
          setUploadedBytes(Math.round((pct / 100) * totalSize * 0.2));
        },
      );

      if (uploadRunIdRef.current !== runId) return;
      if (zipBlob.size === 0) throw new Error("Could not create ZIP archive");

      // 2) Enforce Supabase Free-plan 50 MB limit against the FINAL ZIP archive before uploading
      if (zipBlob.size > MAX_UPLOAD_BYTES) {
        throw new Error(
          `Final ZIP archive is ${formatBytes(zipBlob.size)}, which exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} limit. Remove some files or select smaller ones.`,
        );
      }

      // 3) Server-side upload initialization (creates pending transfer + signed upload token)
      setUploadTargetBytes(zipBlob.size);
      setUploadedBytes(0);
      const init = await initTransferUploadFn({
        data: {
          fileName: bundleName,
          fileSize: zipBlob.size,
          fileCount: items.length,
          expiryMs: expiry,
        },
      });

      if (uploadRunIdRef.current !== runId) {
        void cancelTransferUploadFn({ data: { uploadTicket: init.uploadTicket } }).catch(() => {});
        return;
      }
      activeTicketRef.current = init.uploadTicket;

      // 4) Upload ZIP via official Supabase signed upload SDK with XHR progress & cancel
      const uploadStartTime = Date.now();
      await uploadZipViaSignedUrl({
        path: init.path,
        token: init.token,
        zipBlob,
        onProgress: (loaded, total) => {
          if (uploadRunIdRef.current !== runId) return;
          const effectiveTotal = Math.max(total || zipBlob.size, 1);
          const pct = Math.min((loaded / effectiveTotal) * 100, 100);
          const elapsed = (Date.now() - uploadStartTime) / 1000;
          const bps = loaded / Math.max(elapsed, 0.001);
          setCurrentFile(bundleName);
          setCurrentPct(pct);
          setProgress(20 + pct * 0.8);
          setUploadedBytes(Math.min(zipBlob.size, loaded));
          setSpeed(bps);
          setRemaining(Math.max(0, zipBlob.size - loaded) / Math.max(bps, 1));
        },
        registerXhr: (x) => (xhrRef.current = x),
      });

      if (uploadRunIdRef.current !== runId) {
        const ticket = activeTicketRef.current;
        activeTicketRef.current = null;
        if (ticket) void cancelTransferUploadFn({ data: { uploadTicket: ticket } }).catch(() => {});
        return;
      }
      setCompleted(items.length);

      // 5) Server-side upload verification & activation (idempotent retry once on transient failure)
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
                Drop files or entire folders — packaged into one ZIP, up to{" "}
                {formatBytes(MAX_UPLOAD_BYTES)}.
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
                    onFilesPicked(e.target.files);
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
                    onFilesPicked(e.target.files);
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
                      Any file type, single or multiple, nested folders — structure is preserved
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
                          Your browser doesn&apos;t support folder upload. Please select the files
                          inside the folder or use a supported desktop browser.
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-left">
                    <div className="flex items-center gap-4">
                      <div className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-muted">
                        {isFolderOrMulti ? (
                          root ? (
                            <FolderIcon className="h-5 w-5 text-primary" />
                          ) : (
                            <Package className="h-5 w-5 text-primary" />
                          )
                        ) : (
                          <FileIcon className="h-5 w-5 text-primary" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">
                          {isFolderOrMulti ? root || `${items.length} items` : items[0].file.name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {isFolderOrMulti
                            ? `${items.length} files · ${folderCount} folders · ${formatBytes(totalSize)}`
                            : formatBytes(totalSize)}{" "}
                          → {bundleName}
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
                    {totalSize > MAX_UPLOAD_BYTES && !busy && (
                      <p className="mt-3 text-xs text-amber-400">
                        Selected files total {formatBytes(totalSize)}. The final ZIP must be{" "}
                        {formatBytes(MAX_UPLOAD_BYTES)} or less to upload.
                      </p>
                    )}
                    {isFolderOrMulti && !busy && (
                      <div className="mt-4" onClick={(e) => e.stopPropagation()}>
                        <FileTree nodes={tree} onRemoveFile={removeFileByPath} />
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
                      : "Upload ZIP & generate code"}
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
