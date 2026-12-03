import { useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { deleteTransfer, extendExpiry, type TransferRow } from "@/lib/transfers";
import { executeTransferDelete, executeTransferExtend } from "@/lib/transfer-actions";

/** Shared transfer delete/extend mutations with synchronous duplicate-call guards and cache invalidation. */
export function useTransferActions() {
  const queryClient = useQueryClient();
  const pendingIdsRef = useRef<Set<string>>(new Set());

  const invalidateTransfers = () => queryClient.invalidateQueries({ queryKey: ["my-transfers"] });

  const onDelete = async (tr: TransferRow) => {
    if (pendingIdsRef.current.has(tr.id)) return;
    pendingIdsRef.current.add(tr.id);
    try {
      await executeTransferDelete({
        transfer: tr,
        confirm: (msg) => window.confirm(msg),
        removeTransfer: deleteTransfer,
        invalidate: invalidateTransfers,
        notifySuccess: (msg) => toast.success(msg),
        notifyError: (msg) => toast.error(msg),
      });
    } finally {
      pendingIdsRef.current.delete(tr.id);
    }
  };

  const onExtend = async (tr: TransferRow, ms: number) => {
    if (pendingIdsRef.current.has(tr.id)) return;
    pendingIdsRef.current.add(tr.id);
    try {
      await executeTransferExtend({
        transfer: tr,
        addMs: ms,
        extendTransfer: extendExpiry,
        invalidate: invalidateTransfers,
        notifySuccess: (msg) => toast.success(msg),
        notifyError: (msg) => toast.error(msg),
      });
    } finally {
      pendingIdsRef.current.delete(tr.id);
    }
  };

  return { onDelete, onExtend };
}
