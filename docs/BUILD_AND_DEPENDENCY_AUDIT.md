# HMX Share — Build, Configuration & Dependency Audit

**Audit Date:** 2026-12-02  
**Environment Observed:** Android Linux (`aarch64`), Node.js `v24.22.3`, npm `10.9.2` (repo originally locked via `bun.lock` + `bunfig.toml`).

---

## 1. Static Analysis & Build Verification Results

All checks were executed **without modifying any tracked source file, `package.json`, or `bun.lock`**:

| Check | Exact Command | Outcome | Summary of Output |
| --- | --- | --- | --- |
| **Dependency Install** | `npm install --no-bin-links --no-package-lock` | **PASSED** (exit `0`) | Installed 436 packages in `node_modules` (`--no-bin-links` required because `/storage/emulated/0` FUSE denies `ln -s`; `--no-package-lock` avoided adding an untracked lockfile). |
| **TypeScript Check** | `node ./node_modules/typescript/bin/tsc --noEmit` | **FAILED** (exit `2`) | **3 errors in 2 files:** `src/routes/__root.tsx:98` (`TS2322`), `src/routes/upload.tsx:448` (`TS2578`), `src/routes/upload.tsx:450` (`TS2322`). |
| **ESLint Check** | `node ./node_modules/eslint/bin/eslint.js .` | **FAILED** (exit `1`) | **313 problems (305 errors, 8 warnings):** 7 non-Prettier errors, 8 warnings, 298 `prettier/prettier` errors across 23 files. |
| **Prettier Check** | `node ./node_modules/prettier/bin/prettier.cjs --check .` | **WARNINGS** (exit `0` with `--check` notice) | Code style issues found in 23 files (matches ESLint Prettier failures). |
| **Production Build** | `node ./node_modules/vite/bin/vite.js build` | **BLOCKED BY ENV** (exit `1`) | Failed at startup loading native addon `rolldown-binding.android-arm64.node`: Android linker namespace restricts `dlopen` from `/storage/emulated/0`. **Cannot verify production Vite/Nitro bundle output in this Android storage directory.** |
| **Dependency Audit** | `npm audit` | **FAILED** (`ENOLOCK`) | `npm audit` requires `package-lock.json`; project uses `bun.lock`. Note `npm install` advisory log flagged `zod < 4.6.6` high-severity advisory (`GHSA-mrhx-c7xc-m3w5`) during resolution. |
| **Automated Tests** | Inspected `package.json` & repo | **NONE PRESENT** | No `test` script, no Vitest/Jest/Playwright configuration, zero test files (`AUD-037`). |
| **Route Tree Check** | Manual + `src/routes` vs `src/routeTree.gen.ts` | **CONSISTENT** | All 13 route files + `__root.tsx` match `src/routeTree.gen.ts` (note `router-generator`'s raw `physicalGetRouteNodes` helper requires `Generator` config init). |

---

## 2. Detailed Build, Config & Dependency Findings

### AUD-004 — TypeScript Check Fails (3 Errors)
*(Full 12-part record in [BUGS_AND_ERRORS.md](./BUGS_AND_ERRORS.md#aud-004--typescript-compilation-fails-tsc---noemit-exits-with-code-2).)*
- `src/routes/__root.tsx:98`: `ErrorComponent` parameter `error: Error` is incompatible with TanStack Router `ErrorComponentProps` (`error: unknown`).
- `src/routes/upload.tsx:448, 450`: Unused `@ts-expect-error` above `webkitdirectory=""` and un-suppressed `directory=""` error (`TS2322`).

### AUD-017 — ESLint Fails (313 Problems)
*(Full 12-part record in [BUGS_AND_ERRORS.md](./BUGS_AND_ERRORS.md#aud-017--eslint-fails-with-313-problems-7-non-prettier-errors-8-warnings-298-formatting-errors).)*
- Non-formatting defects hidden by Prettier noise: `no-control-regex` (`download.tsx:50`), 5x `@typescript-eslint/no-explicit-any` (`upload.tsx`), `prefer-const` (`previewAuthStorage.ts:38`), unused `eslint-disable` (`upload.tsx:229`).
- Note `eslint.config.js:36` disables `@typescript-eslint/no-unused-vars: "off"`, which hid dead variables like `contentLength` in `download.tsx:99` and `failed` in `upload.tsx:157`.

---

### AUD-025 — Massive Unused UI Components, Unused Dependencies & Duplicate 748 KB PNG Assets

1. **Issue ID:** `AUD-025`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Dependency footprint, maintenance, initial asset download
4. **Exact file path:** `package.json`, `src/components/ui/*`, `public/favicon.png`, `public/hmx-logo.png`
5. **Line number / section:** `package.json:14-71`; `src/components/ui/` (46 files); `public/*`
6. **Actual evidence:**
   - Repo-wide `grep` confirms **zero** files outside `src/components/ui/` import any component from `src/components/ui/`.
   - Over 30 dependencies in `package.json` are unused by the application (`@radix-ui/*` x27, `recharts`, `embla-carousel-react`, `cmdk`, `vaul`, `react-day-picker`, `input-otp`, `react-resizable-panels`, `react-hook-form`, `@hookform/resolvers`, `zod`, `date-fns`, `class-variance-authority`).
   - `npm install` warned `recharts@2.15.4` is deprecated (`1.x and 2.x branches are no longer active`) and `eslint@9.39.5` is EOL (`no longer supported`).
   - `public/favicon.png` (748 KB) and `public/hmx-logo.png` (748 KB) have identical SHA-256 hashes (`ee4a82569710ecde09484cb2771727f7b61c630873934045191f9a069f33b9d3`).
7. **Root cause:** Lovable template scaffolded a full shadcn/ui component kit and large assets, while the app was built with lightweight custom Tailwind glassmorphic components.
8. **Expected behavior:** Keep only dependencies and assets actually used by the app (especially for a personal project).
9. **Actual behavior:** 436 npm packages installed, 4,360 lines of unused UI code checked by TypeScript/ESLint, and 1.5 MB of duplicate logo PNGs served to browsers.
10. **User impact:** Slower installs/CI/linting, unnecessary security advisory surface (e.g., `zod`), and wasted mobile bandwidth.
11. **Recommended solution:** Remove unused shadcn/ui files and unused `package.json` dependencies in a cleanup PR, and compress/resize `hmx-logo.png` + `favicon.png` (target < 25 KB each).

---

### AUD-026 — Configuration & Environment Gaps (`.gitignore`, Browser `process.env`, Bucket DDL)

1. **Issue ID:** `AUD-026`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Git secret safety, runtime config, local/self-hosted setup
4. **Exact file path:** `.gitignore`, `src/integrations/supabase/client.ts`, `src/lib/error-capture.ts`, `supabase/migrations/`
5. **Line number / section:** `.gitignore:17`; `client.ts:34-35`; `error-capture.ts:4-16`
6. **Actual evidence:**
   - `.gitignore` ignores `*.local` and `.dev.vars`, **not** `.env`.
   - `client.ts:34-35` evaluates `process.env.SUPABASE_URL` as fallback if `VITE_SUPABASE_URL` is falsy — unsafe in strict browser environments where `process` is undefined.
   - `tsconfig.json:19-20` sets `noUnusedLocals: false` and `noUnusedParameters: false`, and `eslint.config.js:36` turns off `@typescript-eslint/no-unused-vars`.
   - `vite.config.ts` relies on `@lovable.dev/vite-tanstack-config` (`nitro` defaulting to `cloudflare` target), which is coupled to Lovable's build wrapper (`AUD-041`).
7. **Recommended solution:** Add `.env` / `.env.*` to `.gitignore`, keep server-only secrets (`SUPABASE_SERVICE_ROLE_KEY`, `EXPIRE_HOOK_SECRET`) strictly out of `.env`, and document required env vars in `.env.example`.

---

### AUD-028 — Package Manager Lockfile Mismatch & Android Build Environment Constraint

1. **Issue ID:** `AUD-028`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Local builds & security auditing
4. **Exact file path:** `package.json`, `bun.lock`, `bunfig.toml`
5. **Actual evidence:**
   - Project commits `bun.lock` + `bunfig.toml` (`minimumReleaseAge = 86400`), while `README.md` instructs `npm i` / `npm run dev` without a `package-lock.json`, causing `npm audit` to fail with `ENOLOCK`.
   - On Android (`/storage/emulated/0`), `vite build` (Vite 8 / Rolldown) fails because Android's dynamic linker namespace blocks `dlopen` of native `.node` binaries (`@rolldown/binding-android-arm64/rolldown-binding.android-arm64.node`) stored outside app-private executable storage (`EACCES` / namespace restriction).
6. **Recommended solution:** Standardize documentation on either `bun` (matching `bun.lock`) or `npm` (with a lockfile), and run production `vite build` in CI (GitHub Actions / Lovable / Linux container) or an app-private filesystem rather than Android shared storage.

---

### AUD-037 — No Automated Tests (`INFO`)

1. **Issue ID:** `AUD-037`
2. **Severity:** `INFO`
3. **Feature affected:** Regression prevention
4. **Exact file path:** `package.json`
5. **Observation:** There are no unit tests (for `normalizeRelPath`, `commonRoot`, `buildTree`, `formatBytes`, `normalizeCode`, `isExpired`) and no integration/E2E tests. Adding Vitest for `src/lib/*` pure helpers would take minimal setup and immediately catch utility regressions (`AUD-033`, `AUD-034`).

---

### AUD-041 — Cloudflare Nitro Default Target (`INFO`)

1. **Issue ID:** `AUD-041`
2. **Severity:** `INFO`
3. **Feature affected:** Deployment portability
4. **Exact file path:** `vite.config.ts`
5. **Line number / section:** Lines `4, 7-14`
6. **Observation:** `@lovable.dev/vite-tanstack-config` configures Nitro with `cloudflare` as the default target. If deploying outside Lovable (e.g., Node server, Docker, Vercel, or Cloudflare Workers), explicitly set or verify the Nitro preset and runtime env bindings (`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`).
