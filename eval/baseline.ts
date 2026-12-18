// Operator-owned trusted baseline for harness/eval promotion checks.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { canonical, sha256 } from "../src/hash";
import { computeHarnessManifest, defaultRepoRoot, verifyFrozenCore, type HarnessManifest } from "../src/harness";
import { EVAL_TASKS } from "./tasks";
import { MODEL_TASKS, modelTasksDigest } from "./model/tasks";

export const BASELINE_SCHEMA_VERSION = 3;
export const BASELINE_FILE = "eval/baseline-manifest.json";

export interface BaselineManifest {
  schema_version: number;
  harness_version: string;
  mutable_version: string;
  frozen: Record<string, string>;
  tasks_digest: string;
  check_names: Record<string, string[]>;
  model_tasks_digest: string;
  model_check_names: Record<string, string[]>;
}

export function tasksDigest(tasks = EVAL_TASKS): string {
  return sha256(canonical(tasks.map((t) => ({ id: t.id, check_names: [...t.checkNames].sort() }))));
}

export function makeBaseline(repoRoot = defaultRepoRoot()): BaselineManifest {
  const m = computeHarnessManifest(repoRoot);
  return {
    schema_version: BASELINE_SCHEMA_VERSION,
    harness_version: m.version,
    mutable_version: m.mutable_version,
    frozen: m.frozen,
    tasks_digest: tasksDigest(),
    check_names: Object.fromEntries(EVAL_TASKS.map((t) => [t.id, [...t.checkNames].sort()])),
    model_tasks_digest: modelTasksDigest(),
    model_check_names: Object.fromEntries(MODEL_TASKS.map((t) => [t.id, [...t.checkNames].sort()])),
  };
}

export function baselinePath(repoRoot = defaultRepoRoot()): string {
  return path.join(repoRoot, BASELINE_FILE);
}

export function readBaseline(repoRoot = defaultRepoRoot(), file = baselinePath(repoRoot)): BaselineManifest | null {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as BaselineManifest;
}

export function writeBaseline(repoRoot = defaultRepoRoot()): BaselineManifest {
  const b = makeBaseline(repoRoot);
  fs.writeFileSync(baselinePath(repoRoot), JSON.stringify(b, null, 2) + "\n");
  return b;
}

export function baselineFileDirty(repoRoot = defaultRepoRoot(), file = baselinePath(repoRoot)): boolean {
  const rel = path.relative(repoRoot, file) || path.basename(file);
  const r = spawnSync("git", ["status", "--porcelain", "--", rel], { cwd: repoRoot, encoding: "utf8" });
  if (r.status !== 0) return false; // not a git checkout
  return r.stdout.trim().length > 0;
}

export function verifyBaseline(repoRoot = defaultRepoRoot(), file = baselinePath(repoRoot)): {
  ok: boolean; reasons: string[]; baseline?: BaselineManifest; manifest?: HarnessManifest;
} {
  const baseline = readBaseline(repoRoot, file);
  if (!baseline) return { ok: false, reasons: [`missing baseline manifest: ${file}`] };
  const reasons: string[] = [];
  if (baseline.schema_version !== BASELINE_SCHEMA_VERSION) reasons.push(`baseline schema mismatch: ${baseline.schema_version} != ${BASELINE_SCHEMA_VERSION}`);
  const manifest = computeHarnessManifest(repoRoot);
  const frozen = verifyFrozenCore(repoRoot, baseline);
  if (!frozen.ok) reasons.push(`frozen core changed: ${frozen.changed.join(", ")}`);
  if (baseline.mutable_version && baseline.mutable_version === manifest.mutable_version && baseline.harness_version !== manifest.version) {
    reasons.push("baseline harness version mismatch");
  }
  if (baseline.tasks_digest !== tasksDigest()) reasons.push("eval task inventory changed (tasks_digest mismatch)");
  const expectedChecks = baseline.check_names;
  const currentChecks = Object.fromEntries(EVAL_TASKS.map((t) => [t.id, [...t.checkNames].sort()]));
  if (canonical(expectedChecks) !== canonical(currentChecks)) reasons.push("eval check inventory changed");
  if (baseline.model_tasks_digest !== modelTasksDigest()) reasons.push("model eval task inventory changed (model_tasks_digest mismatch)");
  const expectedModelChecks = baseline.model_check_names ?? {};
  const currentModelChecks = Object.fromEntries(MODEL_TASKS.map((t) => [t.id, [...t.checkNames].sort()]));
  if (canonical(expectedModelChecks) !== canonical(currentModelChecks)) reasons.push("model eval check inventory changed");
  return { ok: reasons.length === 0, reasons, baseline, manifest };
}
