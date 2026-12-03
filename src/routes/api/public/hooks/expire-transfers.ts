import { createFileRoute } from "@tanstack/react-router";

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

type ExpireRouteOptions = Parameters<
  ReturnType<typeof createFileRoute<"/api/public/hooks/expire-transfers">>
>[0];

export const Route = createFileRoute("/api/public/hooks/expire-transfers")({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        const expectedSecret = process.env.EXPIRE_HOOK_SECRET?.trim();
        if (!expectedSecret) {
          console.error("[expire-transfers] EXPIRE_HOOK_SECRET is not configured");
          return jsonResponse({ ok: false, error: "Cleanup endpoint is not configured" }, 500);
        }

        const { timingSafeBearerMatch, expireTransfersCleanupServer } =
          await import("@/lib/transfers.server");

        const authHeader = request.headers.get("authorization");
        if (!timingSafeBearerMatch(authHeader, expectedSecret)) {
          return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
        }

        try {
          const result = await expireTransfersCleanupServer();
          return jsonResponse(result, result.ok ? 200 : 207);
        } catch (err) {
          console.error("[expire-transfers] cleanup error:", err);
          return jsonResponse({ ok: false, error: "Expiration cleanup failed" }, 500);
        }
      },
      ANY: async () =>
        jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, { Allow: "POST" }),
    },
  },
} as ExpireRouteOptions);
