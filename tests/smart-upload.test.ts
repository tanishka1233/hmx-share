import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import JSZip from "jszip";

import {
  MULTI_FILE_BUNDLE_NAME,
  ZIP_BUNDLE_NAME,
  analyzeSelection,
  mergePickedItems,
  removePickedGroup,
} from "../src/lib/smart-upload.ts";
import { sanitizeContentType, sanitizeStorageObjectName } from "../src/lib/transfer-security.ts";

let groupCounter = 0;

function item(relPath: string, size = 10, extra: Record<string, unknown> = {}) {
  return { relPath, size, ...extra };
}

function folder(rootName: string, files: string[], size = 10) {
  const groupKey = `d:test-${++groupCounter}`;
  return files.map((path) =>
    item(`${rootName}/${path}`, size, {
      groupKey,
      rootName,
      isDirectory: true,
    }),
  );
}

function loose(name: string, size = 10) {
  return item(name, size, { groupKey: `f:test-${++groupCounter}`, rootName: name });
}

async function buildZipFromPlan(items: ReturnType<typeof item>[]) {
  const plan = analyzeSelection(items);
  const zip = new JSZip();
  for (const entry of plan.archiveEntries) {
    zip.file(entry.path, `content:${entry.path}`);
  }
  const bytes = await zip.generateAsync({ type: "uint8array" });
  const parsed = await JSZip.loadAsync(bytes);
  return { plan, parsed };
}

function filesOf(zip: JSZip): string[] {
  return Object.keys(zip.files)
    .filter((path) => !zip.files[path].dir)
    .sort();
}

describe("Smart upload: single-file transfers stay original", () => {
  it("1. one JPEG remains a JPEG (no ZIP, filename and type preserved)", () => {
    const plan = analyzeSelection([loose("holiday photo.jpg")]);
    assert.equal(plan.transferType, "original_file");
    assert.equal(plan.fileName, "holiday photo.jpg");
    assert.equal(plan.archiveEntries.length, 0);
    assert.equal(plan.fileCount, 1);
    assert.equal(sanitizeContentType("image/jpeg"), "image/jpeg");
    assert.equal(sanitizeStorageObjectName("holiday photo.jpg"), "holiday photo.jpg");
  });

  it("2. one PDF remains a PDF", () => {
    const plan = analyzeSelection([loose("invoice.pdf", 500)]);
    assert.equal(plan.transferType, "original_file");
    assert.equal(plan.fileName, "invoice.pdf");
    assert.equal(plan.totalBytes, 500);
    assert.equal(sanitizeStorageObjectName("invoice.pdf"), "invoice.pdf");
  });

  it("3. one ZIP selected as an individual file stays an unchanged original file", () => {
    const plan = analyzeSelection([loose("already-packed.zip", 2048)]);
    assert.equal(plan.transferType, "original_file");
    assert.equal(plan.fileName, "already-packed.zip");
    assert.equal(plan.archiveEntries.length, 0);
    assert.equal(plan.fileCount, 1);
  });
});

describe("Smart upload: folder and multi-file ZIP structure", () => {
  it("4. one folder produces a ZIP retaining its root directory", async () => {
    const selection = folder("Project", ["src/main.js", "README.md"]);
    const { plan, parsed } = await buildZipFromPlan(selection);
    assert.equal(plan.transferType, "zip_archive");
    assert.equal(plan.fileName, "Project.zip");
    assert.deepEqual(filesOf(parsed), ["Project/README.md", "Project/src/main.js"]);
    assert.equal(plan.folderCount, 2);
  });

  it("5. two folders produce one ZIP with two separate top-level directories", async () => {
    const selection = [
      ...folder("Project_A", ["src/main.js"]),
      ...folder("Project_B", ["assets/logo.png"]),
    ];
    const { plan, parsed } = await buildZipFromPlan(selection);
    assert.equal(plan.fileName, ZIP_BUNDLE_NAME);
    assert.deepEqual(filesOf(parsed), ["Project_A/src/main.js", "Project_B/assets/logo.png"]);
    assert.deepEqual(plan.rootNames, ["Project_A", "Project_B"]);
  });

  it("6. three folders produce one ZIP with three separate top-level directories", async () => {
    const selection = [
      ...folder("A", ["a.txt"]),
      ...folder("B", ["b.txt"]),
      ...folder("C", ["c.txt"]),
    ];
    const { parsed } = await buildZipFromPlan(selection);
    assert.deepEqual(filesOf(parsed), ["A/a.txt", "B/b.txt", "C/c.txt"]);
  });

  it("7. multiple individual files produce one ZIP with root-level filenames", async () => {
    const selection = [loose("notes.txt"), loose("photo.png"), loose("paper.pdf")];
    const { plan, parsed } = await buildZipFromPlan(selection);
    assert.equal(plan.transferType, "zip_archive");
    assert.equal(plan.fileName, MULTI_FILE_BUNDLE_NAME);
    assert.equal(plan.fileCount, 3);
    assert.deepEqual(filesOf(parsed), ["notes.txt", "paper.pdf", "photo.png"]);
    assert.equal(plan.folderCount, 0);
  });

  it("8. mixed files and folders keep folder trees and put loose files at the ZIP root", async () => {
    const selection = [...folder("Project", ["src/main.js"]), loose("release-notes.txt")];
    const { plan, parsed } = await buildZipFromPlan(selection);
    assert.equal(plan.fileName, ZIP_BUNDLE_NAME);
    assert.deepEqual(filesOf(parsed), ["Project/src/main.js", "release-notes.txt"]);
  });

  it("9. deeply nested folders remain intact", async () => {
    const selection = folder("App", [
      "src/components/ui/Button.tsx",
      "src/lib/utils/format.ts",
      "public/icons/logo.svg",
    ]);
    const { parsed } = await buildZipFromPlan(selection);
    assert.deepEqual(filesOf(parsed), [
      "App/public/icons/logo.svg",
      "App/src/components/ui/Button.tsx",
      "App/src/lib/utils/format.ts",
    ]);
  });

  it("10. duplicate filenames never overwrite each other", async () => {
    const selection = [loose("report.pdf"), loose("report.pdf"), loose("report.pdf")];
    const { plan, parsed } = await buildZipFromPlan(selection);
    assert.deepEqual(filesOf(parsed), ["report (2).pdf", "report (3).pdf", "report.pdf"]);
    assert.equal(plan.fileCount, 3);
    assert.equal(new Set(plan.archiveEntries.map((entry) => entry.path)).size, 3);
  });

  it("10b. two different folders sharing a name stay separate instead of merging", async () => {
    const selection = [...folder("Assets", ["logo.png"]), ...folder("Assets", ["icon.png"])];
    const { parsed } = await buildZipFromPlan(selection);
    assert.deepEqual(filesOf(parsed), ["Assets (2)/icon.png", "Assets/logo.png"]);
  });

  it("10c. a loose file cannot shadow a folder with the same name", async () => {
    const selection = [...folder("notes.txt", ["one.txt"]), loose("notes.txt")];
    const { parsed } = await buildZipFromPlan(selection);
    assert.deepEqual(filesOf(parsed), ["notes (2).txt", "notes.txt/one.txt"]);
  });
});

describe("Smart upload: progressive selection, removal and clearing", () => {
  it("11. adding a second folder does not remove the first", () => {
    const first = folder("First", ["a.txt"]);
    const second = folder("Second", ["b.txt"]);
    const merged = mergePickedItems(first, second);
    assert.equal(merged.added, 1);
    assert.deepEqual(
      merged.items.map((entry) => entry.relPath),
      ["First/a.txt", "Second/b.txt"],
    );
    assert.deepEqual(analyzeSelection(merged.items).rootNames, ["First", "Second"]);
  });

  it("11b. re-adding the exact same files is ignored as a duplicate", () => {
    const first = folder("First", ["a.txt"]);
    const merged = mergePickedItems(first, first);
    assert.equal(merged.added, 0);
    assert.equal(merged.duplicates, 1);
    assert.equal(merged.items.length, 1);
  });

  it("12. removing one folder preserves the remaining selections", () => {
    const first = folder("First", ["a.txt"]);
    const second = folder("Second", ["b.txt"]);
    const merged = mergePickedItems(first, second).items;
    const remaining = removePickedGroup(merged, merged[0].groupKey);
    assert.deepEqual(
      remaining.map((entry) => entry.relPath),
      ["Second/b.txt"],
    );
    assert.deepEqual(analyzeSelection(remaining).rootNames, ["Second"]);
  });

  it("13. clearing all selections leaves no plan entries", () => {
    const merged = mergePickedItems(
      [...folder("First", ["a.txt"]), loose("b.txt")],
      [...folder("Second", ["c.txt"])],
    ).items;
    const cleared = merged.filter(() => false);
    const plan = analyzeSelection(cleared);
    assert.equal(cleared.length, 0);
    assert.equal(plan.fileCount, 0);
    assert.equal(plan.archiveEntries.length, 0);
  });
});

describe("Smart upload: limits and metadata preservation", () => {
  it("14. original filenames and MIME types are preserved for downloads", () => {
    assert.equal(analyzeSelection([loose("Family Photo.JPEG")]).fileName, "Family Photo.JPEG");
    assert.equal(sanitizeContentType("application/pdf"), "application/pdf");
    assert.equal(sanitizeContentType("image/png"), "image/png");
    assert.equal(sanitizeContentType(""), "application/octet-stream");
    assert.equal(sanitizeContentType("text/html; charset=utf-8"), "application/octet-stream");
    assert.equal(sanitizeStorageObjectName("../../etc/passwd"), "etc_passwd");
  });

  it("16. estimates the final ZIP size and keeps single-file estimates exact", () => {
    const single = analyzeSelection([loose("photo.jpg", 1000)]);
    assert.equal(single.estimatedZipBytes, 1000);
    const multi = analyzeSelection([loose("a.txt", 1000), loose("b.jpg", 1000)]);
    assert.ok(multi.estimatedZipBytes >= 1000);
    assert.ok(multi.estimatedZipBytes <= 3000);
  });
});

describe("Smart upload: plans come from the real selection, never demo data", () => {
  it("17. uses the actual filename, size and MIME type of the selected File", async () => {
    const id = randomUUID();
    const name = `evidence-${id}.jpeg`;
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, id.length, 0xff, 0xd9]);
    const plan = analyzeSelection([{ relPath: name, size: bytes.length, type: "image/jpeg" }]);
    assert.equal(plan.transferType, "original_file");
    assert.equal(plan.fileName, name);
    assert.equal(plan.totalBytes, bytes.length);
    assert.equal(sanitizeContentType("image/jpeg"), "image/jpeg");

    const zipPlan = analyzeSelection(
      ["a", "b", "c"].map((suffix) => ({
        relPath: `${name}.${suffix}`,
        size: bytes.length,
        type: "image/jpeg",
      })),
    );
    assert.equal(zipPlan.transferType, "zip_archive");
    assert.equal(zipPlan.fileCount, 3);
    assert.equal(zipPlan.totalBytes, bytes.length * 3);
    assert.ok(zipPlan.archiveEntries.every((entry) => entry.path.startsWith(name)));
  });

  it("18. production source contains no demo filenames, demo codes or fabricated files", () => {
    const sourceRoot = path.join(process.cwd(), "src");
    const files = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    };
    walk(sourceRoot);
    assert.ok(files.length > 0, "expected production source files");

    const forbidden = [
      "photo.jpg",
      "repeat-1.jpg",
      "repeat-2.jpg",
      "HMX-9EPMWY",
      "HMX-8D4KQ2",
      "legacy.zip",
      "Project_A",
      "Project_B",
      "invoice.pdf",
    ];
    const violations = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const demo of forbidden) {
        if (text.includes(demo)) violations.push(`${path.relative(sourceRoot, file)}: ${demo}`);
      }
      if (text.includes("new File(")) {
        violations.push(`${path.relative(sourceRoot, file)}: constructs a fake File`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `demo data leaked into production source:\n${violations.join("\n")}`,
    );
  });
});
