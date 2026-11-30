import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSourceTool, loadSourceRepos, sourceToolDefs } from "./sourceTools.js";

function makeSource(): string {
  const root = mkdtempSync(join(tmpdir(), "source-"));
  const dir = join(root, "d2e", "sql", "person");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gender.sql"), "SELECT c1.concept_id\nFROM achilles_results ar1\nWHERE ar1.analysis_id = 2\n");
  writeFileSync(join(root, "manifest.json"), JSON.stringify([{ name: "d2e", repo: "OHDSI/D2E", branch: "develop", commit: "abc1234def" }]));
  return root;
}

test("grep_source returns repo-relative paths with line numbers", () => {
  const root = makeSource();
  const res = executeSourceTool("grep_source", { pattern: "analysis_id = 2" }, root);
  assert.equal(res.isError, false);
  assert.equal(res.content, "d2e/sql/person/gender.sql:3: WHERE ar1.analysis_id = 2");
});

test("grep_source honours pathPrefix and reports an unknown prefix", () => {
  const root = makeSource();
  assert.match(executeSourceTool("grep_source", { pattern: "achilles", pathPrefix: "d2e/sql" }, root).content, /gender\.sql:2/);
  assert.equal(executeSourceTool("grep_source", { pattern: "x", pathPrefix: "nope" }, root).isError, true);
});

test("read_source_file numbers lines from startLine", () => {
  const root = makeSource();
  const res = executeSourceTool("read_source_file", { path: "d2e/sql/person/gender.sql", startLine: 2 }, root);
  assert.ok(res.content.startsWith("2\tFROM achilles_results ar1"));
});

test("source tools refuse paths outside the source tree", () => {
  const root = makeSource();
  assert.equal(executeSourceTool("read_source_file", { path: "../etc/passwd" }, root).isError, true);
  assert.equal(executeSourceTool("list_source_dir", { path: "../" }, root).isError, true);
});

test("list_source_dir marks directories and the manifest names the repos", () => {
  const root = makeSource();
  assert.equal(executeSourceTool("list_source_dir", { path: "d2e/sql" }, root).content, "person/");
  const repos = loadSourceRepos(root);
  assert.equal(repos[0].repo, "OHDSI/D2E");
  assert.match(sourceToolDefs(repos)[0].description, /\(d2e\)/);
  assert.deepEqual(loadSourceRepos(join(root, "missing")), []);
});
