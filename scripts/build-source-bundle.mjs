#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const MAX_SOURCE_FILE_BYTES = 150_000;

const INCLUDE_RE =
  /\.(ts|tsx|js|mjs|cjs|vue|sql|java|py|rs|go|r|sh|ya?ml|json|toml|ini|cfg|properties|xml|html|md|scss|css)$|(^|\/)(Dockerfile|Makefile)$/i;
const EXCLUDE_RE =
  /(^|\/)(node_modules|dist|build|vendor|thirdparty|third-party|\.git)\/|(^|\/)(package-lock\.json|yarn\.lock|bun\.lockb?|pnpm-lock\.yaml|deno\.lock)$|\.min\.(js|css)$|swagger-ui|\/data\/cohorts\/|embeddings\.json$/i;

export function keepSourcePath(path) {
  return INCLUDE_RE.test(path) && !EXCLUDE_RE.test(path);
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

export function bundleRepo({ cloneUrl, name, repo, targetRoot }) {
  const work = mkdtempSync(join(tmpdir(), `src-${name}-`));
  try {
    execFileSync("git", ["clone", "--depth", "1", "--quiet", cloneUrl, work], { stdio: "inherit" });
    const branch = git(work, ["branch", "--show-current"]);
    const commit = git(work, ["rev-parse", "HEAD"]);
    const dest = join(targetRoot, name);
    let files = 0;
    let bytes = 0;
    for (const path of git(work, ["ls-files", "-z"]).split("\0")) {
      if (!path || !keepSourcePath(path)) continue;
      const from = join(work, path);
      let size;
      try {
        const stat = statSync(from);
        if (!stat.isFile()) continue;
        size = stat.size;
      } catch {
        continue;
      }
      if (size === 0 || size > MAX_SOURCE_FILE_BYTES) continue;
      mkdirSync(dirname(join(dest, path)), { recursive: true });
      copyFileSync(from, join(dest, path));
      files++;
      bytes += size;
    }
    return { name, repo, branch, commit, files, bytes };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function main() {
  const kbRoot = process.env.KB_ROOT ?? "./knowledge-base";
  const targetRoot = "./source";
  if (existsSync(targetRoot)) rmSync(targetRoot, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true });

  const registry = JSON.parse(readFileSync(join(kbRoot, "repos.json"), "utf8"));
  const manifest = [];
  for (const entry of registry.filter((e) => e.status === "active" && e.sourceRepo)) {
    try {
      const result = bundleRepo({
        cloneUrl: `https://github.com/${entry.sourceRepo}.git`,
        name: entry.name,
        repo: entry.sourceRepo,
        targetRoot,
      });
      manifest.push(result);
      console.log(`source: ${entry.name} ${result.branch}@${result.commit.slice(0, 7)} ${result.files} files ${(result.bytes / 1e6).toFixed(1)} MB`);
    } catch (err) {
      // Answers still work from the KB alone, so a failed clone must not fail the deploy.
      console.error(`source: skipping ${entry.name}: ${err.message}`);
    }
  }
  writeFileSync(join(targetRoot, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
