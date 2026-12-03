# HMX Share — Performance & Mobile Compatibility Audit

**Audit Date:** 2026-12-02  
**Focus Areas:** Browser RAM consumption, Android Chrome & low-RAM mobile stability, ZIP generation, large file upload/download, React re-rendering, database query efficiency, asset/bundle bloat.

---

## 1. Executive Performance Assessment

For small files (< 20 MB) on desktop, HMX Share feels fast because uploads go directly from the browser to Supabase Storage signed URLs and `qrcode.react` is lazy-loaded.  
However, **for the advertised `MAX_SIZE = 2 GB` limit and folder uploads on Android Chrome / mobile devices**, the current architecture has severe memory and reliability bottlenecks (`AUD-010`), alongside noisy 1-second React re-render loops (`AUD-018`) and ~1.5 MB of duplicate unoptimized PNG assets (`AUD-025`).

---

## 2. Detailed Performance & Mobile Findings

### AUD-010 — Full-Blob RAM Buffering in Upload (`JSZip`) and Download (`response.blob()`) Causes Mobile OOM Crashes

1. **Issue ID:** `AUD-010`
2. **Severity:** `P1` — High
3. **Feature affected:** Large file upload, folder/multi-file ZIP upload, file download
4. **Exact file path:** `src/routes/upload.tsx`, `src/routes/download.tsx`
5. **Line number / section:** `upload.tsx:66, 112-143, 327-360`; `download.tsx:118-126, 155-175`
6. **Actual evidence:**
   - `upload.tsx:66`: `const MAX_SIZE = 2 * 1024 * 1024 * 1024; // 2GB`
   - `upload.tsx:334-340`: `await zip.generateAsync({ type: "blob", mimeType: "application/zip", compression: "DEFLATE", compressionOptions: { level: 6 } })`
   - `upload.tsx:120-141`: Single non-resumable `xhr.open("PUT", url); xhr.send(blob);`
   - `download.tsx:118`: `const blob = await response.blob();` (followed by `buildLegacyManifestZip` reading every file into Blobs and generating another `Blob` in RAM).
7. **Root cause:**
   - `JSZip` runs synchronous/main-thread JS compression and buffers the entire compressed output as a single in-memory `Blob` while all input `File` objects stay referenced in React state (`items`).
   - `fetchVerifiedBlob` downloads the entire file into browser RAM (`response.blob()`) just to run a client-side `blob.size !== expectedSize` check before calling `URL.createObjectURL(blob)`.
   - Single-request `XHR PUT` cannot resume dropped mobile connections and exceeds Supabase's default 50 MB standard upload limit (requiring TUS resumable uploads for >50 MB or configurable Pro limits).
8. **Expected behavior:** Single-file downloads should stream directly to the browser's native download manager (`<a href={signedUrl} download>`), and bundle/large-file limits should match realistic mobile browser RAM + Supabase Storage limits (or use Web Worker / streaming compression like `fflate` + TUS).
9. **Actual behavior:**
   - Compressing 300–800 MB folders on Android Chrome (typically 2–4 GB RAM with strict per-tab heap/blob limits) freezes the UI thread and frequently triggers tab crashes (`Aw, Snap!`) or OS process kills.
   - Downloading a 500 MB–2 GB file loads the entire payload into JS/Blob memory before the browser even starts saving to disk.
10. **User impact:** App crashes or hangs on mobile and mid-range laptops for medium/large folders or files well below the advertised 2 GB limit.
11. **Recommended solution (simple, non-overengineered):**
    1. **Download:** For standard transfers (`!isManifestTransfer`), trigger native browser streaming download directly via the signed URL (`createSignedUrl(path, 300, { download: safeFileName })` with `<a href={signedUrl} download>`), eliminating `fetch()` + `response.blob()` buffering completely!
    2. **Upload:** Set an honest, realistic `MAX_SIZE` aligned with your Supabase plan & browser RAM (e.g., 50 MB on Supabase Free or 250–500 MB for client-side ZIP on Pro), switch ZIP compression level to `1` or `STORE` for already-compressed media (`.jpg`, `.mp4`, `.zip`, `.pdf`, `.png`) to avoid wasting mobile CPU/battery, and surface clear `413` error messages when Supabase Storage rejects oversized files. (If >100 MB uploads are genuinely needed later, adopt Supabase's built-in `tus-js-client` resumable upload.)

---

### AUD-018 — 1-Second `setInterval` Timers on Parent Pages Force Full-Tree Re-renders Every Second

1. **Issue ID:** `AUD-018`
2. **Severity:** `P2` — Medium
3. **Feature affected:** Dashboard, My Transfers, Download page, Upload ResultView
4. **Exact file path:** `src/routes/_authenticated/dashboard.tsx`, `src/routes/_authenticated/transfers.tsx`, `src/routes/download.tsx`, `src/routes/upload.tsx`
5. **Line number / section:** `dashboard.tsx:28-33`; `transfers.tsx:29-34`; `download.tsx:186, 194-197`; `upload.tsx:656-660`
6. **Actual evidence:**
   ```tsx
   const [now, setNow] = useState(Date.now());
   useEffect(() => {
     const t = setInterval(() => setNow(Date.now()), 1000);
     return () => clearInterval(t);
   }, []);
   ```
7. **Root cause:** Lifting a 1-second tick state `now` to the top-level page component causes the entire page, stat cards, navigation shell, and every `TransferCard` (and `list = useMemo(...)` on `transfers.tsx:42-45`) to re-render 60 times per minute — even when transfers expire in `"7d 0h"` or `"23h 59m"` (which only changes once per minute or hour!).
8. **Expected behavior:** Only the countdown text leaf component should update, and only at an interval appropriate to the remaining duration (1s when `< 1 hour`, 30–60s when `>= 1 hour`).
9. **Actual behavior:** Constant 1 Hz full-page React reconciliations drain mobile battery and can interfere with open dropdowns/animations.
10. **User impact:** Unnecessary CPU/battery drain on mobile devices.
11. **Recommended solution:** Isolate countdown rendering into a small `<Countdown expiresAt={...} />` leaf component (or adaptive interval hook) instead of holding `now` in parent page components.

---

### AUD-019 (Performance Aspect) — Unbounded `fetchMyTransfers` & Missing DB Indexes

*(See [DATABASE_AND_SUPABASE_AUDIT.md](./DATABASE_AND_SUPABASE_AUDIT.md#aud-019--unpaginated-fetchmytransfers--missing-compositepartial-database-indexes) for full 12-part details.)*
- `DashboardPage` calls `fetchMyTransfers(user.id)` which fetches all rows (`select("*")`) without limit, only to render `.slice(0, 4)`.
- Adding `(user_id, created_at DESC)` and partial `(expires_at) WHERE status <> 'deleted'` indexes prevents full user-row sorts and expired-row scans.

---

### AUD-023 (Mobile Performance Aspect) — `background-attachment: fixed` & 1s Blob Revoke Timing

*(See [BUGS_AND_ERRORS.md](./BUGS_AND_ERRORS.md#aud-023--uithememobile-defects-dark-only-toaster-invalid-xsinline-class-mobile-scroll-jank-short-object-url-revoke) for full details.)*
- `src/styles.css:97`: `background-attachment: fixed` disables GPU-composited scrolling on many mobile browsers, causing stuttered scrolling and background clipping on Android Chrome / iOS Safari.
- `src/routes/download.tsx:138`: `window.setTimeout(() => URL.revokeObjectURL(url), 1000)` is too tight for slower mobile devices handing off Blobs to the browser download manager.

---

### AUD-025 (Asset & Bundle Performance Aspect) — 1.5 MB Duplicate PNG Assets & 46 Unused UI Modules

*(See [BUILD_AND_DEPENDENCY_AUDIT.md](./BUILD_AND_DEPENDENCY_AUDIT.md#aud-025--massive-unused-ui-components-unused-dependencies--duplicate-748-kb-png-assets) for full details.)*
- `public/favicon.png` (748 KB) and `public/hmx-logo.png` (748 KB) are byte-for-byte identical unoptimized PNGs (`sha256: ee4a82569710ecde09484cb2771727f7b61c630873934045191f9a069f33b9d3`). Every visitor downloads ~1.5 MB just for the navbar logo (`h-9`) and browser tab favicon.
- Compressing/resizing the logo/favicon to ~5–20 KB WebP/PNG cuts initial page weight by >1.4 MB on mobile networks.

---

### AUD-033 (Performance Aspect) — `buildTree` Quadratic Child Search on Large Folders

*(See [BUGS_AND_ERRORS.md](./BUGS_AND_ERRORS.md#aud-033--buildtree-uses-linear-find-and-produces-blank-node-for-empty-paths) for full details.)*
- `src/lib/folder-transfer.ts:72` uses `node.children.find(...)` per segment instead of a `Map`, degrading when previewing folders with thousands of sibling files.
- `FileTree` (`src/components/FileTree.tsx`) renders all expanded DOM nodes at once without capping or lazy-rendering huge trees (a 5,000-file folder renders 5,000+ `<li>` elements in the DOM).

---

## 3. Positive Performance Practices Already Present

- `qrcode.react` is properly code-split via `React.lazy` + `<Suspense>` in both `src/routes/upload.tsx:19` and `src/components/TransferCard.tsx:17`.
- `jszip` is properly dynamically imported (`await import("jszip")`) only when needed for bundle uploads (`upload.tsx:327`) or legacy manifest downloads (`download.tsx:157`), keeping initial route JS lean.
- `useMemo` is used in `upload.tsx:174-180` for `paths`, `root`, `folderCount`, and `tree` so typing/countdowns don't recompute the tree unnecessarily.
