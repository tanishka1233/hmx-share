import fs from "node:fs";
import path from "node:path";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");

function resolveTsFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, "index.ts"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return pathToFileURL(c).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/integrations/supabase/client.server") {
      return { url: "mock:supabase-admin", shortCircuit: true };
    }
    if (specifier === "@tanstack/react-start/server") {
      return { url: "mock:tanstack-server", shortCircuit: true };
    }
    if (specifier === "@tanstack/react-start") {
      return { url: "mock:tanstack-react-start", shortCircuit: true };
    }
    if (specifier === "@/integrations/supabase/auth-middleware") {
      return { url: "mock:supabase-auth-mw", shortCircuit: true };
    }
    if (specifier === "@tanstack/react-router") {
      return { url: "mock:tanstack-router", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = path.join(repoRoot, "src", specifier.slice(2));
      const resolved = resolveTsFile(target);
      if (resolved) return { url: resolved, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(new URL(context.parentURL).pathname);
      const target = path.resolve(parentDir, specifier);
      if (target.startsWith(path.join(repoRoot, "src"))) {
        const resolved = resolveTsFile(target);
        if (resolved) return { url: resolved, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:supabase-admin") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const supabaseAdmin = new Proxy({}, {
            get(_, prop) {
              const impl = globalThis.__hmxTestMockAdmin;
              if (!impl) throw new Error("Mock supabaseAdmin not initialized");
              return impl[prop];
            }
          });
        `,
      };
    }
    if (url === "mock:tanstack-server") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function getRequest() {
            return globalThis.__hmxTestRequest ?? null;
          }
        `,
      };
    }
    if (url === "mock:tanstack-react-start") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function createServerOnlyFn(fn) { return fn; }
          export function createServerFn() {
            const state = { validate: null };
            const chain = {
              middleware() { return chain; },
              validator(v) { state.validate = v; return chain; },
              handler(h) {
                const run = async ({ data, context } = {}) => {
                  const validated = state.validate ? state.validate(data) : data;
                  return h({ data: validated, context: context ?? { userId: "mock-user-id" } });
                };
                run._validator = state.validate;
                return run;
              },
            };
            return chain;
          }
        `,
      };
    }
    if (url === "mock:supabase-auth-mw") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const requireSupabaseAuth = {};`,
      };
    }
    if (url === "mock:tanstack-router") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function createFileRoute(path) {
            return (opts) => ({ path, options: opts });
          }
        `,
      };
    }
    if (url.startsWith("file:") && (url.endsWith(".ts") || url.endsWith(".tsx"))) {
      const filePath = new URL(url).pathname;
      if (filePath.startsWith(path.join(repoRoot, "src"))) {
        const raw = fs.readFileSync(filePath, "utf8");
        const js = stripTypeScriptTypes(raw, { mode: "transform" });
        return { format: "module", shortCircuit: true, source: js };
      }
    }
    return nextLoad(url, context);
  },
});
