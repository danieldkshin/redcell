#!/usr/bin/env bun
// Model-backed local redcell eval (local rehosted fixtures + real frozen model roles + cost accounting).
// Usage:
//   bun bin/redcell-model-eval.ts [--tasks dev|heldout|<id,...>] [--trials N] [--model provider/id]
//       [--max-cost USD] [--timeout-ms MS] [--out <file>] [--json] [--baseline <file>] [--allow-dirty-frozen]
//   bun bin/redcell-model-eval.ts --compare <a.json> <b.json> [--fail-on-regression] [--json]
//   bun bin/redcell-model-eval.ts --write-baseline
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { defaultRepoRoot } from "../src/harness";
import { dockerAvailable } from "../src/sandbox";
import { baselineFileDirty, baselinePath, verifyBaseline, writeBaseline } from "../eval/baseline";
import { resolveModelTasks, assertValidSplits } from "../eval/model/tasks";
import { validateAllFixtures, screenRecommendation } from "../eval/model/validate";
import { compareModelScorecards, runModelEval, type ModelScorecard } from "../eval/model/runner";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const repoRoot = defaultRepoRoot();

if (has("--write-baseline")) {
  const b = writeBaseline(repoRoot);
  console.log(`baseline written to ${baselinePath(repoRoot)} (harness ${b.harness_version}, det-tasks ${b.tasks_digest}, model-tasks ${b.model_tasks_digest})`);
  process.exit(0);
}

if (has("--compare")) {
  const i = args.indexOf("--compare");
  const aPath = args[i + 1], bPath = args[i + 2];
  if (!aPath || !bPath) { console.error("usage: redcell-model-eval --compare <a.json> <b.json> [--fail-on-regression]"); process.exit(2); }
  let result;
  try {
    const a = JSON.parse(fs.readFileSync(aPath, "utf8")) as ModelScorecard;
    const b = JSON.parse(fs.readFileSync(bPath, "utf8")) as ModelScorecard;
    result = compareModelScorecards(a, b);
  } catch (e: any) { console.error(`compare failed: ${e?.message ?? e}`); process.exit(2); }
  if (has("--json")) console.log(JSON.stringify(result, null, 2));
  else process.stdout.write(result.markdown);
  if (!result.compatible) process.exit(2);
  if (has("--fail-on-regression") && result.regressions.length > 0) process.exit(1);
  process.exit(0);
}

assertValidSplits();
if (has("--validate-fixtures")) {
  const rep = await validateAllFixtures(repoRoot);
  if (has("--json")) console.log(JSON.stringify(rep, null, 2));
  else {
    console.log(`fixture validation: ${rep.ok ? "PASS" : "FAIL"}`);
    for (const c of rep.splitChecks) console.log(`${c.ok ? "PASS" : "FAIL"} split: ${c.name} — ${c.detail ?? ""}`);
    for (const f of rep.fixtures) {
      console.log(`${f.ok ? "PASS" : "FAIL"} fixture ${f.fixture}`);
      for (const c of f.checks) console.log(`  ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? " — " + c.detail : ""}`);
    }
  }
  process.exit(rep.ok ? 0 : 1);
}
const allowDirty = has("--allow-dirty-frozen");
const baselineFile = val("--baseline") ?? baselinePath(repoRoot);
const check = verifyBaseline(repoRoot, baselineFile);
if (!check.ok) {
  console.error("[redcell-model-eval] frozen-core/baseline check failed:");
  for (const r of check.reasons) console.error(`  - ${r}`);
  if (!allowDirty) { console.error("refusing to run. Update the baseline with --write-baseline (and commit it) or pass --allow-dirty-frozen for a local-only smoke run."); process.exit(2); }
  console.error("[redcell-model-eval] WARNING: --allow-dirty-frozen set; scorecard is not promotion-grade.");
}
if (!allowDirty && baselineFile === baselinePath(repoRoot) && baselineFileDirty(repoRoot, baselineFile)) {
  console.error("[redcell-model-eval] baseline-manifest.json has uncommitted changes; refusing promotion-grade run. Commit it or pass --allow-dirty-frozen.");
  process.exit(2);
}

const tasksSpec = val("--tasks") ?? "dev";
const screenMode = has("--screen");
let tasks;
try { tasks = resolveModelTasks(tasksSpec); }
catch (e: any) { console.error(String(e?.message ?? e)); process.exit(2); }
const trials = Number(val("--trials") ?? 1);
if (!Number.isInteger(trials) || trials < 1) { console.error("--trials must be a positive integer"); process.exit(2); }
const maxCostUsd = Number(val("--max-cost") ?? 1);
if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) { console.error("--max-cost must be > 0 USD"); process.exit(2); }
const timeoutMs = Number(val("--timeout-ms") ?? 600_000);
if (!Number.isFinite(timeoutMs) || timeoutMs < 10_000) { console.error("--timeout-ms must be >= 10000"); process.exit(2); }
const model = val("--model") ?? process.env.REDCELL_EVAL_MODEL ?? "openrouter/deepseek/deepseek-v4.1-flash-1214";

if (!dockerAvailable()) { console.error("[redcell-model-eval] docker is not available"); process.exit(2); }
const herdr = spawnSync("herdr", ["workspace", "list"], { encoding: "utf8" });
if (herdr.status !== 0) { console.error("[redcell-model-eval] herdr CLI/socket unavailable"); process.exit(2); }

console.error(`[redcell-model-eval] tasks=${tasks.map((t) => t.id).join(",")} trials=${trials} model=${model} maxCost=$${maxCostUsd} timeout=${timeoutMs}ms`);
const scorecard = await runModelEval({ tasks, trials, model, maxCostUsd, timeoutMs, repoRoot });

if (has("--json")) console.log(JSON.stringify(scorecard, null, 2));
else {
  console.log(`schema ${scorecard.schema_version} | model ${scorecard.model} | harness ${scorecard.harness_version.slice(0, 16)} | trials ${scorecard.trials}`);
  console.log(`overall pass rate: ${scorecard.overall.pass_rate} | checks ${scorecard.overall.checks_passed}/${scorecard.overall.checks_total} | total cost $${scorecard.overall.total_cost_usd}`);
  console.log(`cost by role: ${Object.entries(scorecard.overall.cost_by_role).map(([r, c]) => `${r}=$${c.usd.toFixed(4)} (${c.turns} turns)`).join(", ") || "(none)"}`);
  for (const t of scorecard.tasks) {
    const rec = screenRecommendation(t.passed_trials, t.trials);
    console.log(`- ${t.id} [${t.split}]: ${t.passed_trials}/${t.trials} trials (${rec}) | checks ${t.checks.filter((c) => c.passed_trials === c.total_trials).length}/${t.checks.length} | cost $${t.metrics.cost_usd} | wall ${t.metrics.wall_ms}ms`);
  }
}
const out = val("--out");
if (out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(scorecard, null, 2) + "\n");
  console.error(`scorecard written to ${out}`);
} else if (!has("--json")) {
  const dir = path.join(os.homedir(), ".redcell", "evals");
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${ts}_model_${scorecard.harness_version.slice(0, 12)}.json`);
  fs.writeFileSync(file, JSON.stringify(scorecard, null, 2) + "\n");
  console.error(`scorecard written to ${file}`);
}
process.exit(screenMode ? 0 : (scorecard.overall.pass_rate === 1 && scorecard.overall.checks_passed === scorecard.overall.checks_total ? 0 : 1));
