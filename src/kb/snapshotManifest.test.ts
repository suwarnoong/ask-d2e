import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLiveManifest, collectLiveFiles, collectSnapshotFiles, rebuildSnapshotManifest } from "./snapshotManifest.js";

function makeSnapshot(): string {
  const root = mkdtempSync(join(tmpdir(), "snap-manifest-"));
  const docs = join(root, "snapshots", "develop", "docs", "2-admin_guide");
  const generated = join(root, "snapshots", "develop", "generated", "atlas3", "00-overview");
  mkdirSync(docs, { recursive: true });
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(docs, "cli.md"), "# CLI\n\nRun ./d2e up.");
  writeFileSync(join(generated, "intro.md"), "# Atlas3\n\nEmbedded cohort builder.");
  writeFileSync(
    join(root, "snapshots", "develop", "troubleshooting.md"),
    "TROUBLESHOOTING INDEX\n\n### Port in use",
  );
  return root;
}

test("collectSnapshotFiles gathers docs, generated content and the troubleshooting index", () => {
  const root = makeSnapshot();
  assert.deepEqual(
    collectSnapshotFiles(root, "develop").map((f) => f.path),
    [
      "snapshots/develop/docs/2-admin_guide/cli.md",
      "snapshots/develop/generated/atlas3/00-overview/intro.md",
      "snapshots/develop/troubleshooting.md",
    ],
  );
});

test("collectSnapshotFiles returns an empty array for an unknown snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "snap-none-"));
  assert.deepEqual(collectSnapshotFiles(root, "develop"), []);
});

test("rebuildSnapshotManifest indexes generated files alongside the docs", () => {
  const root = makeSnapshot();
  const manifest = rebuildSnapshotManifest(root, "develop");

  assert.deepEqual(
    manifest.entries.map((e) => e.path),
    [
      "snapshots/develop/docs/2-admin_guide/cli.md",
      "snapshots/develop/generated/atlas3/00-overview/intro.md",
      "snapshots/develop/troubleshooting.md",
    ],
  );
  assert.equal(manifest.entries[1].title, "Atlas3");
  assert.match(manifest.entries[1].summary, /Embedded cohort builder/);

  const written = JSON.parse(readFileSync(join(root, "snapshots", "develop", "manifest.json"), "utf8"));
  assert.equal(written.snapshotId, "develop");
  assert.equal(written.entries.length, 3);
});

test("rebuildSnapshotManifest is idempotent apart from generatedAt", () => {
  const root = makeSnapshot();
  const first = rebuildSnapshotManifest(root, "develop");
  const second = rebuildSnapshotManifest(root, "develop");
  assert.deepEqual(first.entries, second.entries);
});

test("the live develop index swaps the frozen generated tier for the live repo KBs", () => {
  const root = mkdtempSync(join(tmpdir(), "live-"));
  const put = (path: string, body: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  put("snapshots/develop/docs/setup.md", "# Setup\n\nRun it.\n");
  put("snapshots/develop/troubleshooting.md", "# Troubleshooting\n\nIndex.\n");
  put("snapshots/develop/generated/d2e/old.md", "# Old\n\nFrozen.\n");
  put("repos/data2evidence/knowledge-base/troubleshooting/blank.md", "# Blank charts\n\nEmpty vocab.\n");
  put("repos/trex/knowledge-base/intro.md", "# Trex\n\nIntro.\n");

  const paths = collectLiveFiles(root, "develop", ["data2evidence"]).map((f) => f.path);
  assert.deepEqual(paths, [
    "repos/data2evidence/knowledge-base/troubleshooting/blank.md",
    "snapshots/develop/docs/setup.md",
    "snapshots/develop/troubleshooting.md",
  ]);
  assert.equal(buildLiveManifest(root, "develop", ["data2evidence"]).entries[0].title, "Blank charts");
});
