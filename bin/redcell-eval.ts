#!/usr/bin/env bun
// Deterministic local redcell harness evaluation (Meta-Harness scorecard).
// Usage:
//   bun bin/redcell-eval.ts [--trials N] [--out <file>] [--json] [--baseline <file>] [--allow-dirty-frozen]
//   bun bin/redcell-eval.ts --compare <a.json> <b.json> [--fail-on-regression] [--json]
//   bun bin/redcell-eval.ts --write-baseline
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareScorecards, runEvalSuite, type Scorecard } from "../eval/grader";
import { baselineFileDirty, baselinePath, verifyBaseline, writeBaseline } from "../eval/baseline";
import { defaultRepoRoot } from "../src/harness";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const repoRoot = defaultRepoRoot();

if (has("--write-baseline")) {
  const b = writeBaseline(repoRoot);
  console.log(`baseline written to ${baselinePath(repoRoot)} (harness ${b.harness_version}, tasks ${b.tasks_digest})`);
  process.exit(0);
}

if (has("--compare")) {
  const i = args.indexOf("--compare");
  const aPath = args[i + 1], bPath = args[i + 2];
  if (!aPath || !bPath) { console.error("usage: redcell-eval --compare <a.json> <b.json> [--fail-on-regression]"); process.exit(2); }
  let result;
  try {
    const a = JSON.parse(fs.readFileSync(aPath, "utf8")) as Scorecard;
    const b = JSON.parse(fs.readFileSync(bPath, "utf8")) as Scorecard;
    result = compareScorecards(a, b);
  } catch (e: any) { console.error(`compare failed: ${e?.message ?? e}`); process.exit(2); }
  if (has("--json")) console.log(JSON.stringify(result, null, 2));
  else process.stdout.write(result.markdown);
  if (!result.compatible) process.exit(2);
  if (has("--fail-on-regression") && result.regressions.length > 0) process.exit(1);
  process.exit(0);
}

const trialsRaw = val("--trials") ?? "1";
const trials = Number(trialsRaw);
if (!Number.isInteger(trials) || trials < 1) { console.error("--trials must be a positive integer"); process.exit(2); }

const allowDirty = has("--allow-dirty-frozen");
const baselineFile = val("--baseline") ?? baselinePath(repoRoot);
const check = verifyBaseline(repoRoot, baselineFile);
if (!check.ok) {
  console.error("[redcell-eval] frozen-core/baseline check failed:");
  for (const r of check.reasons) console.error(`  - ${r}`);
  if (!allowDirty) { console.error("refusing to run. Update the operator-owned baseline with --write-baseline (and commit it) or pass --allow-dirty-frozen for a local-only smoke run."); process.exit(2); }
  console.error("[redcell-eval] WARNING: --allow-dirty-frozen set; scorecard is not promotion-grade.");
}
if (!allowDirty && baselineFile === baselinePath(repoRoot) && baselineFileDirty(repoRoot, baselineFile)) {
  console.error("[redcell-eval] baseline-manifest.json has uncommitted changes; refusing promotion-grade run. Commit the baseline or pass --allow-dirty-frozen.");
  process.exit(2);
}

const scorecard = await runEvalSuite({ trials, repoRoot });
if (has("--json")) {
  console.log(JSON.stringify(scorecard, null, 2));
} else {
  console.log(`schema ${scorecard.schema_version} | harness ${scorecard.harness_version.slice(0, 16)} | trials ${scorecard.trials}`);
  console.log(`overall pass rate: ${scorecard.overall.pass_rate} | checks ${scorecard.overall.checks_passed}/${scorecard.overall.checks_total}`);
  for (const t of scorecard.tasks) {
    const m = t.metrics;
    console.log(`- ${t.id}: ${t.passed_trials}/${t.trials} trials | checks ${t.checks.filter((c) => c.passed_trials === c.total_trials).length}/${t.checks.length} | req ${m.requests} err ${m.errors} denial ${m.policy_denials} breakers ${m.breakers}`);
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
  const file = path.join(dir, `${ts}_${scorecard.harness_version.slice(0, 12)}.json`);
  fs.writeFileSync(file, JSON.stringify(scorecard, null, 2) + "\n");
  console.error(`scorecard written to ${file}`);
}
process.exit(scorecard.overall.pass_rate === 1 && scorecard.overall.checks_passed === scorecard.overall.checks_total ? 0 : 1);
