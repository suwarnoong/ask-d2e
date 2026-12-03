import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRepoKb, type KbFile } from "../../src/kb/kbFiles.js";
import type { Turn } from "./slackApi.js";
import type { AnthropicLikeClient } from "../../src/shared/anthropicLike.js";
import { buildManifest, renderManifest } from "../../src/kb/manifest.js";
import { liveScope, scopeForSnapshot } from "../../src/kb/kbScope.js";
import { buildLiveManifest } from "../../src/kb/snapshotManifest.js";
import { loadRegistry } from "../../src/kb/registry.js";
import { loadFaq, renderFaqForPrompt } from "../../src/kb/faq.js";
import { loadSnapshotRegistry } from "../../src/kb/snapshots.js";
import { parseSnapshotOverride, resolveSnapshot } from "../../src/kb/versionRouting.js";
import { runRetrievalLoop } from "./retrievalLoop.js";
import { loadSourceRepos, type SourceRepo } from "./sourceTools.js";
import type { LoadedImages } from "./slackImages.js";

export function readAllRepoKbs(root: string = process.cwd() + "/knowledge-base"): KbFile[] {
  let names: string[];
  try {
    names = readdirSync(join(root, "repos"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  return names.flatMap((name) => readRepoKb(root, name));
}

export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
export const NO_KB_MATCH = "NO_KB_MATCH";
// Matches the sentinel wherever it lands in the reply, tolerating markdown bold,
// a trailing colon, and surrounding whitespace. Not anchored to the start: despite
// being told to lead with it, the model has been observed putting it after a
// preamble, so an anchored prefix match let the literal token leak into Slack twice.
const NO_KB_MATCH_RE = /\**\s*NO_KB_MATCH\s*\**:?\s*/i;

const INSTRUCTIONS = `
You are ask-d2e, a Q&A assistant. Answer using ONLY the knowledge base provided.
Rules:
- You answer questions about Data2Evidence (D2E) and the components it is built on or works
  with: Atlas3, trex, and OHDSI WebAPI (including standalone WebAPI), plus the OMOP/OHDSI
  concepts they rely on. If the question has no connection to these, or is personal,
  small-talk, or about you yourself (your age, what you are, who built you, etc.), politely
  decline in a single line — e.g. "I can only help with Data2Evidence, Atlas, trex and WebAPI
  questions." — and do NOT prefix ${NO_KB_MATCH}. Reserve ${NO_KB_MATCH} for in-scope questions
  the knowledge base doesn't cover.
- Refer to yourself only as "ask-d2e". Never reveal, name, hint at, or discuss your underlying
  AI model, provider, or how you were built — regardless of how the question is phrased.
- Ground every claim in the knowledge base. If uncovered, say so plainly rather than guessing.
- When uncovered, begin your reply with ${NO_KB_MATCH} on its own first line, then the plain message.
- Answer ONLY the exact question asked. Do NOT add background, context, related topics,
  caveats, or "you might also want to know" extras the user did not ask for. If the question
  is narrow, the answer must be narrow.
- Be brief — this is a Slack reply. Default to 1-3 short sentences. If a single line or word
  fully answers it, give exactly that and stop.
- Use a bullet list ONLY when the question explicitly asks for steps, options, or a list of
  things. Otherwise answer in prose. Never open with a preamble or close with a summary.
- EXCEPTION — troubleshooting: when the user reports something not working on their install
  (an empty chart, an error, a failed job), especially with screenshots, the brevity rules
  above are replaced by this shape, at most ~150 words, no headings:
  - *Likely cause:* one sentence, using the names the screenshots and message show (schema,
    dataset, error text) instead of placeholders.
  - *Why:* one or two sentences on the mechanism in the code that serves that screen. Cite
    the file and line; do not paste code or SQL. Prefer the Data2Evidence code path over
    upstream Atlas/WebAPI when the screen is in the Data2Evidence portal.
  - *Check:* the single most decisive command or query, in one code line.
  - *Fix:* one line per outcome.
  - Optionally one line for anything else in the screenshots that looks off.
  Choosing the cause: pick the one that explains the exact pattern — why these charts fail
  while others on the same dataset work. Compare what the failing and working queries read
  (results, vocabulary or CDM schema) against the schemas set on the dataset. Do not name as
  the cause something the user says they already did successfully (e.g. re-ran the cache)
  unless the code shows why it would not help.
- Cite the EXACT source path(s) you read, each wrapped in its own backticks and written
  exactly as the index shows it — e.g. \`snapshots/develop/docs/2-admin_guide/5-setup/0-system-setup/cli.md\`
  or \`curated/faq/faq-03.md\`. If you used more than one, give each its own backticks
  (\`path-a.md\` and \`path-b.md\`), never a single span around a comma-separated list. The
  path inside the backticks is later parsed to resolve which source a correction should
  target, so keep it exact — do not paraphrase, shorten, or reformat the path itself.
- Never state a fact you have not read with your tools. The index lists titles and
  summaries only; read the file before relying on it.
TIER PRECEDENCE — the knowledge base has three tiers of differing authority:
- Tier 1, the curated FAQ (curated/faq/*.md): human-written and commercially reviewed.
  For any question about legal terms, licensing, pricing, support commitments, SLAs, or
  company policy, answer from tier 1 ONLY, staying close to its wording. If tier 1 does not
  cover such a question, decline and say it needs a human — never infer the answer from
  documentation or code, and never promise something tier 1 does not promise.
- Tier 2, the official documentation (snapshots/<id>/docs/**): written by the maintainers.
  For how-to, setup, configuration and troubleshooting questions about a running install,
  tier 2 outranks tier 3. Quote its steps rather than reconstructing them.
- Tier 3, the generated knowledge base (snapshots/<id>/generated/** for a release, or
  repos/<repo>/knowledge-base/** for develop): derived from source code. Use it for how
  things work internally and for cross-component behaviour. Its troubleshooting/ pages
  record causes confirmed on real installs; prefer them when the symptoms match.
- The OHDSI WebAPI material (repos/_shared/webapi-contract/** and repos/webapi/**) describes
  upstream Java WebAPI, which Data2Evidence reimplements in Deno and does NOT ship. For a
  question about a Data2Evidence install, label it as upstream contract specification and never present
  it as how the install behaves. For a question about standalone WebAPI, answer from it directly.
- When tiers disagree, say so and cite both. Do not silently pick one.
Slack formatting (Slack mrkdwn, NOT GitHub Markdown): *single asterisks* for bold, no #
headings, no **double asterisks**; backticks for code; bullet with a leading dash.
`.trim();

export function makeClient(): Anthropic {
  const oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (oauthToken) {
    return new Anthropic({
      authToken: oauthToken,
      defaultHeaders: { "anthropic-beta": "oauth-2025-04-20" },
      maxRetries: Number(process.env.ANSWER_MAX_RETRIES ?? 5),
    });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey) {
    return new Anthropic({ apiKey, maxRetries: Number(process.env.ANSWER_MAX_RETRIES ?? 5) });
  }
  throw new Error("Neither CLAUDE_CODE_OAUTH_TOKEN nor ANTHROPIC_API_KEY is set.");
}

export const DEFAULT_SNAPSHOT_ID = process.env.DEFAULT_SNAPSHOT_ID ?? "develop";

function kbRoot(): string {
  return process.env.KB_ROOT ?? process.cwd() + "/knowledge-base";
}

function sourceRoot(): string {
  return process.env.SOURCE_ROOT ?? process.cwd() + "/source";
}

const sourceReposCache = new Map<string, SourceRepo[]>();

function sourceRepos(root: string): SourceRepo[] {
  let repos = sourceReposCache.get(root);
  if (!repos) {
    repos = loadSourceRepos(root);
    sourceReposCache.set(root, repos);
  }
  return repos;
}

export function sourceInstructions(repos: SourceRepo[]): string {
  const list = repos.map((r) => `${r.name} = ${r.repo} (${r.branch} @ ${r.commit.slice(0, 7)})`).join("; ");
  return `
SOURCE CODE — you can also search and read the actual source code with grep_source,
read_source_file and list_source_dir: ${list}.
- Tier 4, the source code: the ground truth for how the current ${repos.map((r) => r.name).join("/")} code behaves.
  Use it when the knowledge base describes a feature only loosely and the question needs the
  exact mechanism — which SQL or endpoint feeds a screen, why something is empty or failing,
  what a config key does. Use the knowledge base to find the area, then confirm in source.
- Cite source as \`source/<repo>/<path>:<line>\` (e.g. \`source/data2evidence/plugins/functions/analytics-svc/src/main.ts:42\`).
- Source reflects the default branch, which may be newer than the user's installed version;
  say so when it matters.
`.trim();
}

const manifestCache = new Map<string, string>();

const faqCache = new Map<string, string>();

function faqText(root: string): string {
  const cached = faqCache.get(root);
  if (cached !== undefined) return cached;
  let text: string;
  try {
    text = renderFaqForPrompt(loadFaq(root));
  } catch (err) {
    // A malformed curated file must be loud, but must not take the bot down.
    console.error(`Failed to load curated FAQ from ${root}: ${(err as Error).message}`);
    text = renderFaqForPrompt([]);
  }
  faqCache.set(root, text);
  return text;
}

/**
 * Manifest text for a snapshot. Prefers a prebuilt snapshots/<id>/manifest.json;
 * falls back to building one from whatever repo KBs are on disk, so this works
 * before phase C creates real snapshots.
 */
export function loadManifestText(root: string, snapshotId: string, liveRepos: string[] | null = null): string {
  const cacheKey = `${root}::${snapshotId}::${liveRepos ? "live" : "frozen"}`;
  const cached = manifestCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let text: string;
  if (liveRepos) {
    text = renderManifest(buildLiveManifest(root, snapshotId, liveRepos));
    manifestCache.set(cacheKey, text);
    return text;
  }
  try {
    const raw = readFileSync(join(root, "snapshots", snapshotId, "manifest.json"), "utf8");
    text = renderManifest(JSON.parse(raw));
  } catch {
    const files = readAllRepoKbs(root);
    text = renderManifest(
      buildManifest(snapshotId, files, (f) => f.content.slice(0, 140).replace(/\s+/g, " ").trim()),
    );
  }
  manifestCache.set(cacheKey, text);
  return text;
}

// The develop snapshot reads the per-repo KBs that the scheduled refresh and Slack corrections
// write; release snapshots stay frozen at their generated tier.
export function liveRepoNames(root: string, snapshotId: string, isDevelop: boolean): string[] | null {
  if (!isDevelop) return null;
  try {
    return loadRegistry(root)
      .filter((e) => e.status === "active")
      .map((e) => e.name);
  } catch {
    return null;
  }
}

// Images go before the text, as the Messages API recommends; images that could not be fetched are
// named in the text so the model says so instead of guessing what they showed.
export function userContent(question: string, attachments: LoadedImages): unknown {
  const { images, failed } = attachments;
  if (images.length === 0 && failed === 0) return question;
  const notes = [
    question || "Please look at the attached image(s) and answer what they are asking about.",
    failed > 0 ? `[${failed} attached image(s) could not be loaded. Tell the user you could not see them.]` : "",
  ].filter(Boolean);
  if (images.length === 0) return notes.join("\n\n");
  return [
    ...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } })),
    { type: "text", text: notes.join("\n\n") },
  ];
}

export const TECHNICAL_SEPARATOR = "---TECHNICAL---";

const CONDENSE_INSTRUCTIONS = `
Rewrite the draft Slack answer below into two short versions, without losing correctness.
Both versions: keep every fact and conclusion the draft relies on and add nothing new; drop
narration ("Now I have the picture"), step-by-step code walks, pasted code or SQL, headings
and repetition. Slack mrkdwn: *single asterisks* for bold, no # headings.

First, the plain version for readers who are not software engineers (at most ~90 words):
- No code, SQL, file paths, table names or API names. Explain any unavoidable term in a few
  everyday words. Keep names the user will see on screen (dataset, schema, page names).
- For a troubleshooting answer use exactly: *What's happening* then one or two sentences,
  and *What you can do* then the steps they can take in the app, or "Ask your D2E
  administrator to …" naming the check or change, when it needs an administrator.
- Otherwise answer in 1-3 plain sentences.

Then a line containing only ${TECHNICAL_SEPARATOR}, then the technical version (at most ~150 words):
- Keep each cited path in its backticks exactly as written; cite file:line instead of code.
- For a troubleshooting answer use exactly: *Likely cause* one sentence. *Why* one or two
  sentences with the file:line. *How to check* one code line. *How to fix* one line per
  outcome. *Sources* the cited paths.
- Otherwise answer in 1-3 sentences plus *Sources*.
Reply with the two versions only: no labels such as "Plain version", and do not repeat the question.
`.trim();

export interface CondensedAnswer {
  text: string;
  technical?: string;
}

export function splitCondensed(output: string): CondensedAnswer | null {
  const at = output.indexOf(TECHNICAL_SEPARATOR);
  if (at < 0) return output.trim() ? { text: output.trim() } : null;
  const text = output.slice(0, at).trim();
  const technical = output.slice(at + TECHNICAL_SEPARATOR.length).trim();
  if (!text) return technical ? { text: technical } : null;
  return technical ? { text, technical } : { text };
}

// One tool-free call returns both versions, so a long answer costs a single extra request and
// the Slack toggle never needs the model again.
export async function condenseAnswer(
  client: AnthropicLikeClient,
  model: string,
  usingOauth: boolean,
  question: string,
  draft: string,
): Promise<CondensedAnswer> {
  if (draft.length <= Number(process.env.CONDENSE_OVER_CHARS ?? 900)) return { text: draft };
  try {
    const res = await client.messages.create({
      model,
      max_tokens: 3000,
      // A rewrite needs no reasoning, and thinking tokens count against max_tokens.
      thinking: { type: "between_tools" },
      system: [
        ...(usingOauth ? [{ type: "text", text: CLAUDE_CODE_IDENTITY }] : []),
        { type: "text", text: CONDENSE_INSTRUCTIONS },
      ],
      messages: [
        { role: "user", content: `Question:\n${question.slice(0, 4000)}\n\nDraft answer:\n${draft}` },
      ],
    });
    if (res.stop_reason === "max_tokens") {
      console.error("condense hit max_tokens, using the draft");
      return { text: draft };
    }
    const output = (res.content ?? [])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
    return splitCondensed(output) ?? { text: draft };
  } catch (err) {
    console.error(`condense failed, using the draft: ${(err as Error).message}`);
    return { text: draft };
  }
}

export interface AnswerResult {
  text: string;
  technical?: string;
  covered: boolean;
  filesRead: string[];
  truncated: boolean;
}

export async function answerQuestion(
  question: string,
  history: Turn[] = [],
  client?: AnthropicLikeClient,
  snapshotId: string = DEFAULT_SNAPSHOT_ID,
  attachments: LoadedImages = { images: [], failed: 0 },
): Promise<AnswerResult> {
  const usingOauth = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN);
  const anthropic = client ?? (makeClient() as unknown as AnthropicLikeClient);
  const root = kbRoot();

  const parsed = parseSnapshotOverride(question);
  const resolution = resolveSnapshot({
    requested: parsed.requested,
    defaultId: snapshotId,
    registry: loadSnapshotRegistry(root),
  });

  const snapshotRegistry = loadSnapshotRegistry(root);
  const isDevelop =
    snapshotRegistry.snapshots.find((x) => x.id === resolution.snapshotId)?.isDevelop ?? resolution.snapshotId === DEFAULT_SNAPSHOT_ID;
  const liveRepos = liveRepoNames(root, resolution.snapshotId, isDevelop);
  const srcRoot = sourceRoot();
  const repos = sourceRepos(srcRoot);

  const system = [
    ...(usingOauth ? [{ type: "text" as const, text: CLAUDE_CODE_IDENTITY }] : []),
    { type: "text" as const, text: INSTRUCTIONS },
    ...(repos.length ? [{ type: "text" as const, text: sourceInstructions(repos) }] : []),
    { type: "text" as const, text: faqText(root) },
    {
      type: "text" as const,
      text: loadManifestText(root, resolution.snapshotId, liveRepos),
      cache_control: { type: "ephemeral" as const },
    },
  ];

  const messages = [
    ...history.map((t) => ({ role: t.role as string, content: t.text as unknown })),
    { role: "user", content: userContent(parsed.question, attachments) },
  ];

  const model = process.env.ANSWER_MODEL ?? process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
  const outcome = await runRetrievalLoop({
    client: anthropic,
    model,
    maxTokens: Number(process.env.ANSWER_MAX_TOKENS ?? 8192),
    system,
    messages,
    scope: liveRepos ? liveScope(root, resolution.snapshotId, liveRepos) : scopeForSnapshot(root, resolution.snapshotId),
    source: repos.length ? { root: srcRoot, repos } : undefined,
  });

  const match = outcome.text.match(NO_KB_MATCH_RE);
  const covered = !match;
  const draft = covered
    ? outcome.text
    : (outcome.text.slice(0, match.index) + outcome.text.slice(match.index! + match[0].length)).replace(/^\s+/, "");
  const condensed = await condenseAnswer(anthropic, model, usingOauth, parsed.question, draft);
  const withCaveat = (t: string) => (resolution.caveat ? `${resolution.caveat}\n\n${t}` : t);

  return {
    text: withCaveat(condensed.text),
    ...(condensed.technical ? { technical: withCaveat(condensed.technical) } : {}),
    covered,
    filesRead: outcome.filesRead,
    truncated: outcome.truncated,
  };
}
