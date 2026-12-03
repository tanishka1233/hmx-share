import type { TransferRow } from "./transfers";

/** Synchronous ref-backed guard preventing duplicate same-frame invocations cleanly across errors. */
export async function runWithSyncGuard(
  busyRef: { current: boolean },
  onBusyChange: (busy: boolean) => void,
  fn: () => Promise<unknown> | unknown,
): Promise<boolean> {
  if (busyRef.current) return false;
  busyRef.current = true;
  onBusyChange(true);
  try {
    await fn();
    return true;
  } finally {
    busyRef.current = false;
    onBusyChange(false);
  }
}

export async function executeTransferDelete({
  transfer,
  confirm,
  removeTransfer,
  invalidate,
  notifySuccess,
  notifyError,
}: {
  transfer: TransferRow;
  confirm: (message: string) => boolean;
  removeTransfer: (t: TransferRow) => Promise<unknown>;
  invalidate: () => Promise<unknown>;
  notifySuccess: (message: string) => void;
  notifyError: (message: string) => void;
}): Promise<{ cancelled: boolean; ok: boolean }> {
  if (!confirm(`Delete transfer ${transfer.transfer_code}? This cannot be undone.`)) {
    return { cancelled: true, ok: false };
  }
  try {
    await removeTransfer(transfer);
    notifySuccess("Transfer deleted");
    await invalidate();
    return { cancelled: false, ok: true };
  } catch (e) {
    notifyError(e instanceof Error ? e.message : "Delete failed");
    return { cancelled: false, ok: false };
  }
}

export async function executeTransferExtend({
  transfer,
  addMs,
  extendTransfer,
  invalidate,
  notifySuccess,
  notifyError,
}: {
  transfer: TransferRow;
  addMs: number;
  extendTransfer: (t: TransferRow, ms: number) => Promise<unknown>;
  invalidate: () => Promise<unknown>;
  notifySuccess: (message: string) => void;
  notifyError: (message: string) => void;
}): Promise<{ ok: boolean }> {
  try {
    await extendTransfer(transfer, addMs);
    notifySuccess("Expiry extended");
    await invalidate();
    return { ok: true };
  } catch (e) {
    notifyError(e instanceof Error ? e.message : "Could not extend");
    return { ok: false };
  }
}

export async function executeClearDownloadHistory({
  confirm,
  clearHistory,
  invalidate,
  notifySuccess,
  notifyError,
}: {
  confirm: (message: string) => boolean;
  clearHistory: () => Promise<{ error: { message: string } | null }>;
  invalidate: () => Promise<unknown>;
  notifySuccess: (message: string) => void;
  notifyError: (message: string) => void;
}): Promise<{ cancelled: boolean; ok: boolean }> {
  if (!confirm("Clear your entire download history?")) {
    return { cancelled: true, ok: false };
  }
  try {
    const { error } = await clearHistory();
    if (error) {
      notifyError(error.message);
      return { cancelled: false, ok: false };
    }
    notifySuccess("History cleared");
    await invalidate();
    return { cancelled: false, ok: true };
  } catch (e) {
    notifyError(e instanceof Error ? e.message : "Could not clear history");
    return { cancelled: false, ok: false };
  }
}
