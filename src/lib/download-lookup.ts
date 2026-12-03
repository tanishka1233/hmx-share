import { normalizeTransferCode, parseLookupCode } from "./transfer-security";
import type { PublicTransferInfo } from "./transfers.server";

export interface MutableRef<T> {
  current: T;
}

export interface DownloadLookupViewState {
  code: string;
  loading: boolean;
  transfer: PublicTransferInfo | null;
  error: string | null;
  errorTitle: string | null;
}

export interface DownloadLookupContext {
  lookupRunIdRef: MutableRef<number>;
  lastResolvedCodeRef: MutableRef<string | null>;
  preservingFormErrorRef: MutableRef<boolean>;
  currentUrlCodeRef: MutableRef<string | undefined>;
  lookupByCode: (code: string) => Promise<PublicTransferInfo | null>;
  navigateCode: (code: string | undefined) => void;
  setState: (patch: Partial<DownloadLookupViewState>) => void;
  clearPreviewUrl: () => void;
}

function clearStaleUrlCodeOnFormFailure(ctx: DownloadLookupContext) {
  if (ctx.currentUrlCodeRef.current) {
    ctx.preservingFormErrorRef.current = true;
    ctx.navigateCode(undefined);
  }
}

/** Execute a transfer code lookup while guarding against stale out-of-order async responses. */
export async function runDownloadLookup(
  ctx: DownloadLookupContext,
  raw: string,
  source: "form" | "url",
): Promise<void> {
  const runId = ++ctx.lookupRunIdRef.current;
  const parsed = parseLookupCode(raw);

  if (!parsed.valid) {
    ctx.lastResolvedCodeRef.current = null;
    ctx.clearPreviewUrl();
    ctx.setState({
      loading: false,
      transfer: null,
      error: parsed.error,
      errorTitle: "Invalid code",
    });
    if (source === "form") {
      clearStaleUrlCodeOnFormFailure(ctx);
    }
    return;
  }

  const normalized = parsed.code;
  ctx.lastResolvedCodeRef.current = null;
  ctx.clearPreviewUrl();
  ctx.setState({
    code: normalized,
    loading: true,
    transfer: null,
    error: null,
    errorTitle: null,
  });

  try {
    const data = await ctx.lookupByCode(normalized);
    if (runId !== ctx.lookupRunIdRef.current) {
      return;
    }

    if (!data) {
      ctx.lastResolvedCodeRef.current = null;
      ctx.setState({
        loading: false,
        transfer: null,
        error: "Invalid or expired transfer code.",
        errorTitle: "Not found",
      });
      if (source === "form") {
        clearStaleUrlCodeOnFormFailure(ctx);
      }
      return;
    }

    ctx.lastResolvedCodeRef.current = data.transfer_code;
    ctx.setState({
      loading: false,
      transfer: data,
      error: null,
      errorTitle: null,
    });

    if (normalizeTransferCode(ctx.currentUrlCodeRef.current ?? "") !== data.transfer_code) {
      ctx.navigateCode(data.transfer_code);
    }
  } catch (e) {
    if (runId !== ctx.lookupRunIdRef.current) {
      return;
    }
    ctx.lastResolvedCodeRef.current = null;
    ctx.setState({
      loading: false,
      transfer: null,
      error: e instanceof Error ? e.message : "Something went wrong.",
      errorTitle: "Lookup failed",
    });
    if (source === "form") {
      clearStaleUrlCodeOnFormFailure(ctx);
    }
  }
}

/** Synchronize DownloadPage when URL `?code=` changes (including resetting on bare `/download`). */
export async function syncDownloadInitialCode(
  ctx: DownloadLookupContext,
  initialCode: string | undefined,
): Promise<void> {
  ctx.currentUrlCodeRef.current = initialCode;

  if (!initialCode) {
    if (ctx.preservingFormErrorRef.current) {
      ctx.preservingFormErrorRef.current = false;
      return;
    }

    ctx.lookupRunIdRef.current += 1;
    ctx.lastResolvedCodeRef.current = null;
    ctx.clearPreviewUrl();
    ctx.setState({
      code: "",
      loading: false,
      transfer: null,
      error: null,
      errorTitle: null,
    });
    return;
  }

  const normalized = normalizeTransferCode(initialCode);
  if (normalized && normalized === ctx.lastResolvedCodeRef.current) {
    return;
  }

  ctx.setState({ code: initialCode });
  await runDownloadLookup(ctx, initialCode, "url");
}
