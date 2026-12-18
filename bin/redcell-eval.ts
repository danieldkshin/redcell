#!/usr/bin/env bun
// Deterministic local redcell harness evaluation (Meta-Harness scorecard).
// Usage:
//   bun bin/redcell-eval.ts [--trials N] [--out <file>] [--json]
//   bun bin/redcell-eval.ts --compare <a.json> <b.json>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareScorecards, runEvalSuite, type Scorecard } from "../eval/grader";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

if (has("--compare")) {
  const i = args.indexOf("--compare");
  const aPath = args[i + 1], bPath = args[i + 2];
  if (!aPath || !bPath) { console.error("usage: redcell-eval --compare <a.json> <b.json>"); process.exit(2); }
  const a = JSON.parse(fs.readFileSync(aPath, "utf8")) as Scorecard;
  const b = JSON.parse(fs.readFileSync(bPath, "utf8")) as Scorecard;
  process.stdout.write(compareScorecards(a, b));
  process.exit(0);
}

const trials = Number(val("--trials") ?? 1);
if (!Number.isFinite(trials) || trials < 1) { console.error("--trials must be >= 1"); process.exit(2); }

const scorecard = await runEvalSuite({ trials });
if (has("--json")) {
  console.log(JSON.stringify(scorecard, null, 2));
} else {
  console.log(`harness ${scorecard.harness_version} | trials ${scorecard.trials}`);
  console.log(`overall pass rate: ${scorecard.overall.pass_rate} | checks ${scorecard.overall.checks_passed}/${scorecard.overall.checks_total}`);
  for (const t of scorecard.tasks) {
    console.log(`- ${t.id}: ${t.passed_trials}/${t.trials} trials | checks ${t.checks.filter((c) => c.passed_trials === c.total_trials).length}/${t.checks.length} | req ${t.metrics.requests} err ${t.metrics.errors} breakers ${t.metrics.breakers}`);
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
process.exit(scorecard.overall.pass_rate === 1 ? 0 : 1);
