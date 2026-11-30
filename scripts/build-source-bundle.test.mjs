import { test } from "node:test";
import assert from "node:assert/strict";
import { keepSourcePath } from "./build-source-bundle.mjs";

test("keepSourcePath keeps code, SQL and config", () => {
  for (const p of ["a/b.ts", "x/gender.sql", "Dockerfile", "svc/Dockerfile", "c.vue", "d.yml", "pom.xml", "README.md"]) {
    assert.equal(keepSourcePath(p), true, p);
  }
});

test("keepSourcePath drops lockfiles, vendored, minified and generated data", () => {
  for (const p of [
    "package-lock.json",
    "web/node_modules/x/index.js",
    "lib/thirdparty/jspdf.js",
    "a/app.min.js",
    "mcp-server/data/cohorts/1094.json",
    "mcp-server/data/phenotype-embeddings.json",
    "img/logo.png",
  ]) {
    assert.equal(keepSourcePath(p), false, p);
  }
});
