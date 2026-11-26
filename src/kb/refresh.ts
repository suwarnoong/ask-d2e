import { join, resolve } from "node:path";
import { required, optional, taskModel, parseWebhooks, type ClaudeAuth } from "../shared/config.js";
import { callClaude as realCallClaude } from "../shared/claude.js";
import { gatherRepoPrs as realGatherRepoPrs } from "../shared/githubDiff.js";
import { postBlocks, toSlackMrkdwn, chunkText, type Block } from "../shared/slackBlocks.js";
import { buildIncrementalPrompt, batchPrs } from "./incrementalPrompt.js";
import { parseKbResponse, type KbChange, type KbPlan } from "./responseParsing.js";
import { applyKbChanges, readRepoKb, renderKb } from "./kbFiles.js";
import { commitAndPushMany, cloneSourceRepo as realCloneSourceRepo } from "./gitOps.js";
import { loadRegistry, isDue, cadenceWindowMs, withRegistryRetry, type RegistryEntry } from "./registry.js";
import { triggerDeployHook } from "./initialBuild.js";

export interface RefreshConfig extends ClaudeAuth {
  kbRepoToken: string;
  sourceReposToken: string;
  kbTargetBranch: string;
  dryRun: boolean;
  skipIfEmpty: boolean;
  force: boolean;
  kbRoot: string;
  workDir: string;
  deployHookUrl: string;
}

export function loadRefreshConfig(): RefreshConfig {
  return {
    claudeOauthToken: required("CLAUDE_CODE_OAUTH_TOKEN"),
    claudeModel: taskModel("REFRESH_MODEL", "claude-sonnet-4-5"),
    kbRepoToken: required("KB_REPO_TOKEN"),
    sourceReposToken: required("SOURCE_REPOS_TOKEN"),
    kbTargetBranch: optional("KB_TARGET_BRANCH", "main"),
    dryRun: optional("KB_DRY_RUN", "false") === "true",
    skipIfEmpty: optional("SKIP_IF_EMPTY", "true") === "true",
    force: optional("FORCE_REFRESH", "false") === "true",
    kbRoot: optional("KB_ROOT", "./kb"),
    workDir: optional("WORK_DIR", "./src-checkout"),
    deployHookUrl: optional("DEPLOY_HOOK_URL", ""),
  };
}

export interface RefreshDeps {
  callClaude: typeof realCallClaude;
  gatherRepoPrs: typeof realGatherRepoPrs;
  cloneSourceRepo: typeof realCloneSourceRepo;
  notify: (text: string) => Promise<void>;
  now: Date;
}

export interface ProcessedEntry {
  entry: RegistryEntry;
  plan: KbPlan;
  prCount: number;
}

async function defaultNotify(text: string): Promise<void> {
  const raw = process.env.SLACK_WEBHOOK_URLS;
  if (!raw) return;
  const blocks: Block[] = chunkText(toSlackMrkdwn(text)).map((c) => ({
    type: "section",
    text: { type: "mrkdwn", text: c },
  }));
  await postBlocks(parseWebhooks(raw), blocks, text).catch(() => {});
}

// The full KB no longer fits next to the PR diffs, so the prompt carries an index and Claude reads pages from disk.
export const REFRESH_KB_BUDGET = 100_000;

export function summarize(processed: ProcessedEntry[]): string {
  const lines = processed.map(({ entry, plan, prCount }) => {
    const count = plan.changes.length;
    const changed = count === 0 ? "no changes needed" : `${count} page(s) updated`;
    return `- *${entry.name}* — ${prCount} merged PR(s), ${changed}`;
  });
  return [`KB refresh — ${processed.length} repo(s) processed:`, ...lines].join("\n");
}

export async function runRefresh(config: RefreshConfig, deps: Partial<RefreshDeps> = {}): Promise<void> {
  const callClaude = deps.callClaude ?? realCallClaude;
  const gatherRepoPrs = deps.gatherRepoPrs ?? realGatherRepoPrs;
  const cloneSourceRepo = deps.cloneSourceRepo ?? realCloneSourceRepo;
  const notify = deps.notify ?? defaultNotify;
  const now = deps.now ?? new Date();

  const registry = loadRegistry(config.kbRoot);
  // Refresh only the entries with the status active. An entry with the status
  // pending-initial-build has no KB pages to update. Its lastRefreshedAt is also null, and a
  // null value makes isDue() return true. `force` ignores the cadence, but it does not change
  // this rule.
  const due = registry.filter((e) => e.status === "active" && (config.force || isDue(e, now)));
  if (due.length === 0) {
    console.log(config.force ? "No active repos in the registry." : "No repos are due for refresh.");
    return;
  }
  const label = config.force ? "Forced refresh (cadence ignored)" : "Due for refresh";
  console.log(`${label}: ${due.map((e) => e.name).join(", ")}`);

  const processed: ProcessedEntry[] = [];
  for (const entry of due) {
    const sinceIso =
      entry.lastRefreshedAt ?? new Date(now.getTime() - cadenceWindowMs(entry.cadence)).toISOString();
    const data = await gatherRepoPrs(entry.sourceRepo, sinceIso, config.sourceReposToken);

    if (data.totals.prCount === 0 && config.skipIfEmpty) {
      // Do not add this entry to `processed`. Its lastRefreshedAt does not change. The next
      // run then makes the same window larger, and no quiet period is lost.
      console.log(`${entry.name}: no merged PRs since ${sinceIso} — skipping.`);
      continue;
    }

    const sourceDir = join(config.workDir, entry.name);
    cloneSourceRepo(entry.sourceRepo, config.sourceReposToken, sourceDir);

    const kbRoot = resolve(config.kbRoot);
    const batches = batchPrs(data);
    const changes = new Map<string, KbChange>();
    const summaries: string[] = [];
    for (const [i, batch] of batches.entries()) {
      if (batches.length > 1) console.log(`${entry.name}: batch ${i + 1}/${batches.length} (${batch.prs.length} PR(s))`);
      const renderedKb = renderKb(readRepoKb(kbRoot, entry.name), REFRESH_KB_BUDGET);
      const prompt = buildIncrementalPrompt(entry.sourceRepo, entry.name, entry.promptSpec, batch, renderedKb, kbRoot);
      const batchPlan = parseKbResponse(
        await callClaude(prompt, config, {
          cwd: sourceDir,
          allowedTools: ["Read", "Grep", "Glob"],
          addDirs: [join(kbRoot, "repos", entry.name, "knowledge-base")],
        }),
      );
      // Apply each batch before the next one so later batches see (and build on) earlier edits.
      if (batchPlan.changes.length > 0) applyKbChanges(batchPlan.changes, kbRoot, entry.name);
      for (const c of batchPlan.changes) {
        const prev = changes.get(c.path);
        changes.set(c.path, prev ? { ...c, source_prs: [...new Set([...prev.source_prs, ...c.source_prs])] } : c);
      }
      if (batchPlan.summary) summaries.push(batchPlan.summary);
    }
    const plan: KbPlan = { summary: summaries.join(" "), changes: [...changes.values()] };

    // A result with no changes is a correct result. Add the entry to `processed`.
    processed.push({ entry, plan, prCount: data.totals.prCount });
    console.log(`${entry.name}: ${data.totals.prCount} PR(s), ${plan.changes.length} change(s).`);
  }

  if (processed.length === 0) {
    console.log("Every due repo had no merged PRs in its window — nothing to commit.");
    return;
  }

  if (config.dryRun) {
    console.log("[KB_DRY_RUN] would commit:", processed.flatMap((p) => p.plan.changes.map((c) => c.path)));
    console.log("[KB_DRY_RUN] would bump lastRefreshedAt for:", processed.map((p) => p.entry.name));
    return;
  }

  // The sequence is important. Commit and push the markdown BEFORE you update the registry.
  // withRegistryRetry starts each attempt with `git reset --hard origin/<branch>`. That command
  // removes the changes to the tracked KB files if you do not commit them first. After the push,
  // the reset goes to a commit that contains those changes. The registry write stays separate
  // because repos.json is the one file that the wizard and the correction flows also write.
  const names = processed.map((p) => p.entry.name);
  const wrote = commitAndPushMany(
    config.kbRoot,
    processed.map(({ entry, plan }) => ({ repoName: entry.name, plan })),
    config.kbTargetBranch,
    `docs(kb): scheduled refresh for ${names.join(", ")}`,
  );

  const nowIso = now.toISOString();
  const processedNames = new Set(names);
  await withRegistryRetry(
    config.kbRoot,
    config.kbTargetBranch,
    (entries) =>
      entries.map((e) => (processedNames.has(e.name) ? { ...e, lastRefreshedAt: nowIso } : e)),
    `chore(kb): bump lastRefreshedAt for ${names.join(", ")}`,
  );

  if (wrote) await triggerDeployHook(config.deployHookUrl || undefined);
  await notify(summarize(processed)).catch(() => {});
}

async function main() {
  const config = loadRefreshConfig();
  await runRefresh(config);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
