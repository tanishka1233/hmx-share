import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import {
  Download as DownloadIcon,
  FileIcon,
  Clock,
  Search,
  AlertCircle,
  Eye,
  ExternalLink,
} from "lucide-react";
import { toast } from "sonner";
import { Nav } from "@/components/Nav";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { runDownloadLookup, syncDownloadInitialCode } from "@/lib/download-lookup";
import { MANIFEST_TYPE } from "@/lib/folder-transfer";
import { formatBytes, formatRemaining } from "@/lib/format";
import { sanitizeDownloadFileName } from "@/lib/transfer-security";
import {
  getTransferPreviewUrlFn,
  lookupTransferByCodeFn,
  prepareTransferDownloadFn,
} from "@/lib/transfers.functions";
import type { PublicTransferInfo } from "@/lib/transfers.server";

export const Route = createFileRoute("/download")({
  head: () => ({
    meta: [
      { title: "Download — HMX Share" },
      { name: "description", content: "Enter a transfer code to download the shared file or ZIP." },
      { property: "og:title", content: "Download — HMX Share" },
      { property: "og:description", content: "Enter a transfer code to download the shared file." },
    ],
  }),
  validateSearch: (s: Record<string, unknown>) => ({
    code: typeof s.code === "string" ? s.code : undefined,
  }),
  component: DownloadPage,
});

type PreviewKind = "image" | "video" | "pdf";

function getPreviewKind(transfer: PublicTransferInfo): PreviewKind | null {
  if (transfer.is_manifest || transfer.file_type === MANIFEST_TYPE) return null;
  // Explicit type wins: a single original .jpg is previewable, a ZIP archive is not.
  // The file_count check only applies to legacy rows without an explicit type.
  if (transfer.transfer_type === "zip_archive") return null;
  if (!transfer.transfer_type && transfer.file_count > 1) return null;
  const type = (transfer.file_type ?? "").toLowerCase();
  const ext = transfer.file_name.toLowerCase().split(".").pop() ?? "";
  if (type.includes("zip") || ext === "zip") return null;
  if (
    type.startsWith("image/") ||
    ["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "svg"].includes(ext)
  ) {
    return "image";
  }
  if (type.startsWith("video/") || ["mp4", "webm", "ogg", "mov", "m4v"].includes(ext)) {
    return "video";
  }
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  return null;
}

function triggerDirectUrlDownload(url: string, fileName: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeDownloadFileName(fileName);
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function triggerBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeDownloadFileName(fileName);
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function buildLegacyManifestZip(
  files: Array<{ path: string; size: number; type?: string; url: string }>,
) {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();

  for (const entry of files) {
    const response = await fetch(entry.url);
    if (!response.ok) {
      throw new Error("Download failed. A file in the archive could not be retrieved.");
    }
    const blob = await response.blob();
    zip.file(entry.path, blob);
  }

  const archive = await zip.generateAsync({
    type: "blob",
    mimeType: "application/zip",
    compression: "STORE",
  });
  if (archive.size === 0) {
    throw new Error("Download failed. The ZIP archive was empty.");
  }
  return archive;
}

function DownloadPage() {
  const { code: initialCode } = Route.useSearch();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [code, setCode] = useState(initialCode ?? "");
  const [loading, setLoading] = useState(false);
  const [transfer, setTransfer] = useState<PublicTransferInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const lookupRunIdRef = useRef(0);
  const lastResolvedCodeRef = useRef<string | null>(null);
  const preservingFormErrorRef = useRef(false);
  const currentUrlCodeRef = useRef<string | undefined>(initialCode);

  useEffect(() => {
    setPreviewUrl(null);
  }, [transfer?.id]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const createLookupCtx = () => ({
    lookupRunIdRef,
    lastResolvedCodeRef,
    preservingFormErrorRef,
    currentUrlCodeRef,
    lookupByCode: (c: string) => lookupTransferByCodeFn({ data: { code: c } }),
    navigateCode: (nextCode: string | undefined) => {
      void navigate({ to: "/download", search: { code: nextCode }, replace: true });
    },
    setState: (patch: {
      code?: string;
      loading?: boolean;
      transfer?: PublicTransferInfo | null;
      error?: string | null;
      errorTitle?: string | null;
    }) => {
      if (patch.code !== undefined) setCode(patch.code);
      if (patch.loading !== undefined) setLoading(patch.loading);
      if (patch.transfer !== undefined) setTransfer(patch.transfer);
      if (patch.error !== undefined) setError(patch.error);
      if (patch.errorTitle !== undefined) setErrorTitle(patch.errorTitle);
    },
    clearPreviewUrl: () => setPreviewUrl(null),
  });

  useEffect(() => {
    void syncDownloadInitialCode(createLookupCtx(), initialCode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCode]);

  const lookup = (raw: string) => {
    currentUrlCodeRef.current = initialCode;
    return runDownloadLookup(createLookupCtx(), raw, "form");
  };

  const startDownload = async () => {
    if (!transfer) return;
    setDownloading(true);
    try {
      const prep = await prepareTransferDownloadFn({
        data: { code: transfer.transfer_code },
      });

      setTransfer((prev) => (prev ? { ...prev, download_count: prep.downloadCount } : prev));

      if (prep.mode === "manifest") {
        const archive = await buildLegacyManifestZip(prep.files);
        triggerBlobDownload(archive, prep.fileName);
      } else {
        triggerDirectUrlDownload(prep.url, prep.fileName);
      }

      if (user) {
        void supabase
          .from("download_history")
          .insert({
            user_id: user.id,
            transfer_code: transfer.transfer_code,
            file_name: transfer.file_name,
            file_size: transfer.file_size,
            file_count: transfer.file_count ?? 1,
          })
          .then(() => {});
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Download failed");
    } finally {
      setDownloading(false);
    }
  };

  const openPreview = async () => {
    if (!transfer) return;
    setPreviewLoading(true);
    try {
      const res = await getTransferPreviewUrlFn({ data: { code: transfer.transfer_code } });
      setPreviewUrl(res.url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load preview");
    } finally {
      setPreviewLoading(false);
    }
  };

  const previewKind = transfer ? getPreviewKind(transfer) : null;
  const msLeft = transfer ? new Date(transfer.expires_at).getTime() - now : 0;
  const expired = transfer && msLeft <= 0;

  return (
    <div className="min-h-screen">
      <Nav />
      <main className="mx-auto max-w-xl px-4 py-8 sm:px-6 sm:py-14">
        <h1 className="text-3xl font-bold sm:text-4xl">
          Enter a <span className="gradient-text">transfer code</span>
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Codes start with <span className="font-mono">HMX-</span> followed by 6 characters.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            lookup(code);
          }}
          className="mt-8 rounded-2xl glass p-2 shadow-[var(--shadow-card)]"
        >
          <div className="flex items-center gap-2">
            <div className="pl-3 text-muted-foreground">
              <Search className="h-5 w-5" />
            </div>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="HMX-XXXXXX"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              className="w-full min-w-0 bg-transparent py-3 font-mono text-lg tracking-widest outline-none placeholder:text-muted-foreground/50"
            />
            <button
              type="submit"
              disabled={loading || !code.trim()}
              className="shrink-0 rounded-xl gradient-bg px-5 py-3 text-sm font-semibold text-primary-foreground disabled:opacity-50"
            >
              {loading ? "…" : "Find"}
            </button>
          </div>
        </form>

        {error && (
          <motion.div
            initial={{ opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-5 flex items-start gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-semibold">{errorTitle || "Not found"}</p>
              <p className="text-destructive/80">{error}</p>
            </div>
          </motion.div>
        )}

        {transfer && !expired && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-6 rounded-3xl glass p-6 shadow-[var(--shadow-card)]"
          >
            <div className="flex items-start gap-4">
              <div className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl gradient-bg text-primary-foreground shadow-[var(--shadow-glow)]">
                <FileIcon className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-lg font-semibold">{transfer.file_name}</p>
                <p className="text-xs text-muted-foreground">
                  {formatBytes(transfer.file_size)} · {transfer.file_count} file
                  {transfer.file_count === 1 ? "" : "s"} ·{" "}
                  {transfer.transfer_type === "original_file"
                    ? "original file"
                    : transfer.transfer_type === "zip_archive"
                      ? "ZIP archive"
                      : transfer.file_type || "application/zip"}
                </p>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-3 text-xs">
              <Meta label="Uploaded" value={new Date(transfer.created_at).toLocaleString()} />
              <Meta label="Expires in" value={formatRemaining(msLeft)} accent />
            </div>

            {previewKind && (
              <div className="mt-6">
                {!previewUrl ? (
                  <button
                    onClick={openPreview}
                    disabled={previewLoading}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-border bg-muted/40 py-3 text-sm font-semibold transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    <Eye className="h-4 w-4" />
                    {previewLoading ? "Loading preview…" : "Preview"}
                  </button>
                ) : (
                  <div className="overflow-hidden rounded-2xl border border-border bg-background/40">
                    {previewKind === "image" && (
                      <img
                        src={previewUrl}
                        alt={transfer.file_name}
                        className="max-h-[70vh] w-full object-contain"
                      />
                    )}
                    {previewKind === "video" && (
                      <video
                        src={previewUrl}
                        controls
                        playsInline
                        className="max-h-[70vh] w-full"
                      />
                    )}
                    {previewKind === "pdf" && (
                      <div className="flex flex-col items-center gap-3 p-6 text-center">
                        <p className="text-sm font-medium">PDF preview opens in a separate tab</p>
                        <p className="text-xs text-muted-foreground">
                          For safety and mobile compatibility, open the signed PDF directly in your
                          browser viewer or download below.
                        </p>
                        <a
                          href={previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-2 rounded-xl border border-border bg-muted/50 px-4 py-2 text-sm font-semibold transition-colors hover:bg-muted"
                        >
                          <ExternalLink className="h-4 w-4" />
                          Open PDF in new tab
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              onClick={startDownload}
              disabled={downloading}
              className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-2xl gradient-bg py-4 text-base font-semibold text-primary-foreground shadow-[var(--shadow-glow)] transition-transform hover:scale-[1.01] active:scale-[0.99] disabled:opacity-50"
            >
              <DownloadIcon className="h-5 w-5" />
              {downloading
                ? "Preparing…"
                : transfer.transfer_type === "original_file"
                  ? "Download file"
                  : "Download ZIP"}
            </button>
          </motion.div>
        )}

        {expired && (
          <div className="mt-6 rounded-2xl border border-destructive/40 bg-destructive/10 p-5 text-sm">
            <p className="font-semibold text-destructive">This transfer has expired.</p>
            <p className="mt-1 text-destructive/80">Ask the sender to upload it again.</p>
          </div>
        )}
      </main>
    </div>
  );
}

function Meta({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="rounded-xl bg-muted/60 px-3 py-2.5">
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</p>
      <p
        className={`mt-0.5 font-mono text-sm ${accent ? "text-primary" : "text-foreground"} flex items-center gap-1`}
      >
        {accent && <Clock className="h-3 w-3" />}
        {value}
      </p>
    </div>
  );
}
