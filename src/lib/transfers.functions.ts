import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

function assertRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid request payload.");
  }
  return input as Record<string, unknown>;
}

function assertNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  maxLength = 512,
): string {
  const value = obj[field];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${field}.`);
  }
  return value;
}

function assertFiniteNumber(obj: Record<string, unknown>, field: string): number {
  const value = obj[field];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  return value;
}

function validateTicketInput(input: unknown): { uploadTicket: string } {
  const obj = assertRecord(input);
  return {
    uploadTicket: assertNonEmptyString(obj, "uploadTicket", 2048),
  };
}

function validateCodeInput(input: unknown): { code: string } {
  const obj = assertRecord(input);
  return {
    code: assertNonEmptyString(obj, "code", 64),
  };
}

export const initTransferUploadFn = createServerFn({ method: "POST" })
  .validator(
    (input: {
      fileName: string;
      fileSize: number;
      fileCount: number;
      expiryMs: number;
      transferType?: "original_file" | "zip_archive";
      fileType?: string;
    }) => {
      const obj = assertRecord(input);
      const transferType =
        obj.transferType === undefined
          ? undefined
          : obj.transferType === "original_file" || obj.transferType === "zip_archive"
            ? obj.transferType
            : (() => {
                throw new Error("Invalid transferType.");
              })();
      return {
        fileName: assertNonEmptyString(obj, "fileName", 255),
        fileSize: assertFiniteNumber(obj, "fileSize"),
        fileCount: assertFiniteNumber(obj, "fileCount"),
        expiryMs: assertFiniteNumber(obj, "expiryMs"),
        transferType,
        fileType:
          obj.fileType === undefined ? undefined : assertNonEmptyString(obj, "fileType", 255),
      };
    },
  )
  .handler(async ({ data }) => {
    const { initTransferUploadServer } = await import("./transfers.server");
    return initTransferUploadServer(data);
  });

export const completeTransferUploadFn = createServerFn({ method: "POST" })
  .validator((input: { uploadTicket: string }) => validateTicketInput(input))
  .handler(async ({ data }) => {
    const { completeTransferUploadServer } = await import("./transfers.server");
    return completeTransferUploadServer(data.uploadTicket);
  });

export const cancelTransferUploadFn = createServerFn({ method: "POST" })
  .validator((input: { uploadTicket: string }) => validateTicketInput(input))
  .handler(async ({ data }) => {
    const { cancelTransferUploadServer } = await import("./transfers.server");
    return cancelTransferUploadServer(data.uploadTicket);
  });

export const lookupTransferByCodeFn = createServerFn({ method: "POST" })
  .validator((input: { code: string }) => validateCodeInput(input))
  .handler(async ({ data }) => {
    const { lookupTransferByCodeServer } = await import("./transfers.server");
    return lookupTransferByCodeServer(data.code);
  });

export const prepareTransferDownloadFn = createServerFn({ method: "POST" })
  .validator((input: { code: string }) => validateCodeInput(input))
  .handler(async ({ data }) => {
    const { prepareTransferDownloadServer } = await import("./transfers.server");
    return prepareTransferDownloadServer(data.code);
  });

export const getTransferPreviewUrlFn = createServerFn({ method: "POST" })
  .validator((input: { code: string }) => validateCodeInput(input))
  .handler(async ({ data }) => {
    const { getTransferPreviewUrlServer } = await import("./transfers.server");
    return getTransferPreviewUrlServer(data.code);
  });

function validateTransferIdInput(input: unknown): { transferId: string } {
  const obj = assertRecord(input);
  return {
    transferId: assertNonEmptyString(obj, "transferId", 128),
  };
}

export const deleteTransferFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { transferId: string }) => validateTransferIdInput(input))
  .handler(async ({ data, context }) => {
    const { deleteTransferServer } = await import("./transfers.server");
    return deleteTransferServer(data.transferId, context.userId);
  });

export const extendTransferExpiryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((input: { transferId: string; addMs: number }) => {
    const obj = assertRecord(input);
    return {
      transferId: assertNonEmptyString(obj, "transferId", 128),
      addMs: assertFiniteNumber(obj, "addMs"),
    };
  })
  .handler(async ({ data, context }) => {
    const { extendTransferExpiryServer } = await import("./transfers.server");
    return extendTransferExpiryServer(data.transferId, data.addMs, context.userId);
  });
