import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { KbToolDef, KbToolResult } from "./kbTools.js";

export interface SourceRepo {
  name: string;
  repo: string;
  branch: string;
  commit: string;
}

const MAX_PATTERN_LENGTH = 200;
const MAX_GREP_MATCHES = 60;
const MAX_LINE_CHARS = 300;
const MAX_READ_LINES = 400;

export const SOURCE_TOOL_NAMES = new Set(["grep_source", "read_source_file", "list_source_dir"]);

export function sourceToolDefs(repos: SourceRepo[]): KbToolDef[] {
  const names = repos.map((r) => r.name).join(", ");
  return [
    {
      name: "grep_source",
      description:
        `Search the actual source code of the product repos (${names}) with a JavaScript regular ` +
        "expression. Returns matching lines as <repo>/<path>:<line>. Use it to find the code, SQL, " +
        "config or error message behind a behaviour the knowledge base only describes loosely.",
      input_schema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript regular expression source, max 200 chars" },
          pathPrefix: {
            type: "string",
            description: "Optional prefix to narrow the search, e.g. data2evidence/plugins/functions/analytics-svc",
          },
        },
        required: ["pattern"],
      },
    },
    {
      name: "read_source_file",
      description: `Read a source file (up to ${MAX_READ_LINES} lines per call) with line numbers. Path is <repo>/<path>.`,
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "e.g. data2evidence/plugins/functions/analytics-svc/src/main.ts" },
          startLine: { type: "number", description: "Optional 1-based first line" },
        },
        required: ["path"],
      },
    },
    {
      name: "list_source_dir",
      description: "List one source directory. Directory names end with a slash. Use a repo name alone for its root.",
      input_schema: {
        type: "object",
        properties: { path: { type: "string", description: "e.g. data2evidence/plugins/functions" } },
        required: ["path"],
      },
    },
  ];
}

export function loadSourceRepos(sourceRoot: string): SourceRepo[] {
  try {
    return JSON.parse(readFileSync(join(sourceRoot, "manifest.json"), "utf8")) as SourceRepo[];
  } catch {
    return [];
  }
}

function ok(content: string): KbToolResult {
  return { content, isError: false, bytes: content.length };
}

function fail(content: string): KbToolResult {
  return { content, isError: true, bytes: content.length };
}

function stringArg(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim().replace(/^\/+|\/+$/g, "") : null;
}

function resolveInRoot(sourceRoot: string, relPath: string): string | null {
  const root = resolve(sourceRoot);
  const target = resolve(root, relPath);
  return target.startsWith(root + sep) ? target : null;
}

const fileListCache = new Map<string, string[]>();

function walk(dir: string, rel: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    const full = join(dir, entry);
    const relPath = rel ? `${rel}/${entry}` : entry;
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walk(full, relPath, out);
    else if (relPath !== "manifest.json") out.push(relPath);
  }
}

function allFiles(sourceRoot: string): string[] {
  let files = fileListCache.get(sourceRoot);
  if (!files) {
    files = [];
    walk(resolve(sourceRoot), "", files);
    fileListCache.set(sourceRoot, files);
  }
  return files;
}

function grepSource(input: Record<string, unknown>, sourceRoot: string): KbToolResult {
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) return fail('grep_source requires a non-empty string "pattern".');
  if (pattern.length > MAX_PATTERN_LENGTH) return fail(`Pattern too long (max ${MAX_PATTERN_LENGTH} chars).`);
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch (err) {
    return fail(`Invalid regular expression: ${(err as Error).message}`);
  }
  const prefix = stringArg(input, "pathPrefix");
  const files = allFiles(sourceRoot).filter((f) => !prefix || f === prefix || f.startsWith(prefix + "/"));
  if (prefix && files.length === 0) return fail(`No source files under ${prefix}. Use list_source_dir to explore.`);

  const matches: string[] = [];
  for (const relPath of files) {
    if (matches.length >= MAX_GREP_MATCHES) break;
    let content: string;
    try {
      content = readFileSync(join(sourceRoot, relPath), "utf8");
    } catch {
      continue;
    }
    if (!re.test(content)) continue;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length && matches.length < MAX_GREP_MATCHES; i++) {
      if (re.test(lines[i])) matches.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, MAX_LINE_CHARS)}`);
    }
  }
  if (matches.length === 0) return ok(`No matches for /${pattern}/${prefix ? ` under ${prefix}` : ""}.`);
  const more = matches.length >= MAX_GREP_MATCHES ? `\n(truncated at ${MAX_GREP_MATCHES} matches — narrow the pattern or pathPrefix)` : "";
  return ok(matches.join("\n") + more);
}

function readSourceFile(input: Record<string, unknown>, sourceRoot: string): KbToolResult {
  const path = stringArg(input, "path");
  if (!path) return fail('read_source_file requires a non-empty string "path".');
  const abs = resolveInRoot(sourceRoot, path);
  if (!abs) return fail(`Refusing to read outside the source tree: "${path}".`);
  let content: string;
  try {
    content = readFileSync(abs, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return fail(`File not found: ${path}. Use grep_source or list_source_dir to find it.`);
    if (code === "EISDIR") return fail(`${path} is a directory. Use list_source_dir instead.`);
    return fail(`Could not read ${path}: ${(err as Error).message}`);
  }
  const lines = content.split("\n");
  const start = Math.max(1, Math.floor(Number(input.startLine) || 1));
  const end = Math.min(lines.length, start + MAX_READ_LINES - 1);
  const body = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}\t${line}`)
    .join("\n");
  const more = end < lines.length ? `\n(lines ${start}-${end} of ${lines.length}; call again with startLine=${end + 1} for more)` : "";
  return ok(body + more);
}

function listSourceDir(input: Record<string, unknown>, sourceRoot: string): KbToolResult {
  const path = stringArg(input, "path");
  if (!path) return fail('list_source_dir requires a non-empty string "path".');
  const abs = resolveInRoot(sourceRoot, path);
  if (!abs) return fail(`Refusing to list outside the source tree: "${path}".`);
  let entries: string[];
  try {
    entries = readdirSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return fail(`Directory not found: ${path}`);
    if (code === "ENOTDIR") return fail(`${path} is a file. Use read_source_file instead.`);
    return fail(`Could not list ${path}: ${(err as Error).message}`);
  }
  if (entries.length === 0) return ok(`${path} is empty.`);
  return ok(
    entries
      .sort()
      .map((e) => (statSync(join(abs, e)).isDirectory() ? `${e}/` : e))
      .join("\n"),
  );
}

export function executeSourceTool(name: string, input: Record<string, unknown>, sourceRoot: string): KbToolResult {
  switch (name) {
    case "grep_source":
      return grepSource(input, sourceRoot);
    case "read_source_file":
      return readSourceFile(input, sourceRoot);
    case "list_source_dir":
      return listSourceDir(input, sourceRoot);
    default:
      return fail(`Unknown tool "${name}".`);
  }
}
