// Deterministic local evaluation harness for redcell (Meta-Harness scorecard).
// Frozen oracle: scripted roles against the real in-process broker/harness.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ArtifactStore } from "../src/artifacts";
import { Broker } from "../src/broker";
import { clientAttestation } from "../src/attest";
import type { Config } from "../src/config";
import { canonical } from "../src/hash";
import { computeHarnessManifest } from "../src/harness";
import { Store } from "../src/store";
import type { ExecResult, Executor, Notifier } from "../src/types";
import { EVAL_TASKS, tasksDigest, type EvalTask } from "./tasks";

const EVAL_ROLES: Config["roles"] = [
  { role: "captain", model: "eval-frozen" },
  { role: "specialist-1", model: "eval-frozen" },
  { role: "specialist-2", model: "eval-frozen" },
  { role: "scribe", model: "eval-frozen" },
];
const EVAL_BASE_CONFIG: Omit<Config, "ctfDir"> = {
  event: "eval",
  roles: EVAL_ROLES,
  leaseMs: 20 * 60_000,
  captainSilenceMs: 60 * 60_000,
  approvalTtlMs: 10 * 60_000,
  validatorTimeoutMs: 60_000,
  commandDefaultMs: 5 * 60_000,
  commandMaxMs: 30 * 60_000,
  attemptCap: 0,
  repeatCap: 3,
  roleRatePerMin: 0,
  budgetMsgsPerHour: 0,
  budgetWallMs: 0,
  artifactCapBytes: 2 * 1024 ** 3,
  approver: { outsideScope: "captain", submission: "captain" },
  allowlist: [],
  secrets: [],
  chapterPath: path.join(import.meta.dir, "..", "docs", "orchestration-chapter.md"),
  submissionAccept: "",
  taskDescription: "",
  runId: undefined,
  briefVersion: 1,
  briefRunId: undefined,
  briefHistory: [],
  harnessVersion: undefined,
};

class FakeExecutor implements Executor {
  calls: { role: string; command: string }[] = [];
  respond: (role: string, command: string) => ExecResult | Promise<ExecResult> = () => ({ stdout: "ok", stderr: "", exit: 0, timedOut: false });
  async run(role: string, command: string) { this.calls.push({ role, command }); return this.respond(role, command); }
  async killAll() { return { stopped: [], failed: [] }; }
}
class FakeNotifier implements Notifier {
  msgs: string[] = [];
  notify(t: string, m: string) { this.msgs.push(`${t}: ${m}`); }
}

export interface EvalCheck { name: string; ok: boolean; detail?: string }
export interface EvalTaskOutcome { checks: EvalCheck[]; metrics?: Record<string, number> }
export interface EvalMetrics {
  requests: number; errors: number; policy_denials: number; exceptions: number;
  events: number; breakers: number; uncertain: number; duplicate_requests: number;
  artifacts: number; validator_nonpasses: number; human_interventions: number;
}
const POLICY_CODES = new Set([
  "approval_required", "breaker_tripped", "history_incomplete", "no_lease", "forbidden", "forbidden_kind",
  "attestation_required", "run_mismatch", "tool_manifest_mismatch", "attestation_mismatch", "rate_limited", "halted",
]);

export class EvalHarness {
  dir: string;
  ctfDir: string;
  config: Config;
  store: Store;
  artifacts: ArtifactStore;
  executor: FakeExecutor;
  notifier: FakeNotifier;
  broker: Broker;
  tokens: Record<string, string>;
  calls = 0;
  errors = 0;
  policyDenials = 0;
  exceptions = 0;

  constructor(over: Partial<Config> = {}) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-eval-"));
    this.ctfDir = path.join(this.dir, "ctf");
    fs.mkdirSync(this.ctfDir, { recursive: true });
    const clock = { t: 1_000_000 };
    this.config = {
      ...EVAL_BASE_CONFIG,
      ...over,
      ctfDir: this.ctfDir,
      approver: { ...EVAL_BASE_CONFIG.approver, ...(over.approver ?? {}) },
      roles: over.roles ?? EVAL_ROLES.map((r) => ({ ...r })),
    };
    this.store = new Store(path.join(this.dir, "eval.db"), () => clock.t, path.join(this.dir, "events.jsonl"));
    this.artifacts = new ArtifactStore(path.join(this.dir, "artifacts"), this.store, () => this.config.secrets, this.config.artifactCapBytes);
    this.executor = new FakeExecutor();
    this.notifier = new FakeNotifier();
    this.broker = new Broker({ store: this.store, artifacts: this.artifacts, config: this.config, executor: this.executor, notifier: this.notifier, now: () => clock.t, runId: "eval-" + randomUUID(), harnessVersion: "eval-frozen" });
    this.tokens = this.broker.issueTokens();
  }
  client(role: string) { return clientAttestation(role, this.broker.runId); }
  call(role: string, op: string, args: any = {}) {
    this.calls++;
    return this.broker.handle(this.tokens[role], op, args, this.client(role));
  }
  async code(p: Promise<any>) {
    try { await p; return "ok"; }
    catch (e: any) {
      const code = e?.code ?? "error";
      if (POLICY_CODES.has(code)) this.policyDenials++;
      else this.errors++;
      return code;
    }
  }
  assign(assignee = "specialist-1", challenge = "eval-ch") {
    return this.call("captain", "post", { kind: "task", body: { goal: "eval goal", assignee, challenge } }).then((r: any) => r.task_id as string);
  }
  metrics(): EvalMetrics {
    const events = this.store.events();
    const dup = (this.store.db.query("SELECT COALESCE(SUM(n - 1),0) AS d FROM request_counts").get() as { d: number }).d;
    const artifacts = (this.store.db.query("SELECT COUNT(*) AS n FROM artifacts").get() as { n: number }).n;
    return {
      requests: this.calls,
      errors: this.errors,
      policy_denials: this.policyDenials,
      exceptions: this.exceptions,
      events: events.length,
      breakers: events.filter((e) => e.kind === "breaker").length,
      uncertain: events.filter((e) => e.kind === "attempt" && JSON.parse(e.body).state === "uncertain").length,
      duplicate_requests: Number(dup) || 0,
      artifacts,
      validator_nonpasses: events.filter((e) => e.kind === "validation" && JSON.parse(e.body).result !== "pass").length,
      human_interventions: events.filter((e) => e.role === "human").length,
    };
  }
  cleanup() { try { this.store.close(); } catch { /* */ } fs.rmSync(this.dir, { recursive: true, force: true }); }
}

export interface TaskScore {
  id: string; title: string; trials: number; passed_trials: number; pass_rate: number;
  checks: { name: string; passed_trials: number; total_trials: number }[];
  metrics: EvalMetrics;
  failures: { trial: number; check: string; detail?: string }[];
}
export interface Scorecard {
  schema_version: number;
  harness_version: string;
  mutable_version: string;
  harness_frozen: Record<string, string>;
  git: { commit: string | null; dirty: boolean | null };
  tasks_digest: string;
  trials: number;
  tasks: TaskScore[];
  overall: { pass_rate: number; checks_passed: number; checks_total: number; metrics: EvalMetrics };
}

export async function runTasks(tasks: EvalTask[], opts: { trials?: number; repoRoot?: string } = {}): Promise<Scorecard> {
  const trials = Number(opts.trials ?? 1);
  if (!Number.isInteger(trials) || trials < 1) throw new Error("trials must be a positive integer");
  const manifest = computeHarnessManifest(opts.repoRoot);
  const tasksOut: TaskScore[] = [];
  const metricKeys: (keyof EvalMetrics)[] = [
    "requests", "errors", "policy_denials", "exceptions", "events", "breakers", "uncertain",
    "duplicate_requests", "artifacts", "validator_nonpasses", "human_interventions",
  ];
  const overallMetricSums: EvalMetrics = Object.fromEntries(metricKeys.map((k) => [k, 0])) as unknown as EvalMetrics;
  let totalChecks = 0, passedChecks = 0, passedTaskTrials = 0;
  let fixedCheckCount = 0;

  for (const task of tasks) {
    fixedCheckCount += task.checkNames.length;
    const checkCounts = new Map<string, { passed: number; total: number }>(task.checkNames.map((n) => [n, { passed: 0, total: 0 }]));
    const metricSums: EvalMetrics = Object.fromEntries(metricKeys.map((k) => [k, 0])) as unknown as EvalMetrics;
    const failures: { trial: number; check: string; detail?: string }[] = [];
    let taskPassedTrials = 0;

    for (let t = 0; t < trials; t++) {
      const h = new EvalHarness();
      let rawChecks: EvalCheck[] = task.checkNames.map((name) => ({ name, ok: false, detail: "task did not run" }));
      try {
        const outcome = await task.run(h);
        const byName = new Map<string, EvalCheck>();
        let duplicate = false;
        for (const c of outcome.checks) { if (byName.has(c.name)) duplicate = true; byName.set(c.name, c); }
        const extra = [...byName.keys()].filter((n) => !task.checkNames.includes(n));
        const missing = task.checkNames.filter((n) => !byName.has(n));
        if (duplicate || extra.length || missing.length) {
          const bits = [
            duplicate ? "duplicate check name" : "",
            missing.length ? "missing checks " + missing.join(",") : "",
            extra.length ? "unexpected checks " + extra.join(",") : "",
          ].filter(Boolean);
          const detail = `task contract violation: ${bits.join("; ")}`;
          rawChecks = task.checkNames.map((name) => ({ name, ok: false, detail }));
        } else {
          rawChecks = task.checkNames.map((name) => byName.get(name)!);
        }
      } catch (e: any) {
        h.exceptions++;
        const detail = String(e?.message ?? e);
        rawChecks = task.checkNames.map((name) => ({ name, ok: false, detail: `task exception: ${detail}` }));
      } finally {
        const m = h.metrics();
        for (const k of metricKeys) metricSums[k] += m[k];
        h.cleanup();
      }
      const allOk = rawChecks.length > 0 && rawChecks.every((c) => c.ok);
      if (allOk) { taskPassedTrials++; passedTaskTrials++; }
      for (const c of rawChecks) {
        const cur = checkCounts.get(c.name)!;
        cur.total++;
        if (c.ok) { cur.passed++; passedChecks++; }
        else failures.push({ trial: t, check: c.name, detail: c.detail });
        totalChecks++;
      }
    }
    const mean = (v: number) => Math.round((v / trials) * 1000) / 1000;
    const metrics = Object.fromEntries(metricKeys.map((k) => [k, mean(metricSums[k])])) as unknown as EvalMetrics;
    for (const k of metricKeys) overallMetricSums[k] += metricSums[k] / trials;
    tasksOut.push({
      id: task.id, title: task.title, trials, passed_trials: taskPassedTrials,
      pass_rate: taskPassedTrials / trials,
      checks: task.checkNames.map((name) => ({ name, passed_trials: checkCounts.get(name)!.passed, total_trials: checkCounts.get(name)!.total })),
      metrics,
      failures,
    });
  }
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const overallMetrics = Object.fromEntries(metricKeys.map((k) => [k, round(overallMetricSums[k] / Math.max(1, tasks.length))])) as unknown as EvalMetrics;
  return {
    schema_version: 1,
    harness_version: manifest.version,
    mutable_version: manifest.mutable_version,
    harness_frozen: manifest.frozen,
    git: manifest.git,
    tasks_digest: tasksDigest(tasks),
    trials,
    tasks: tasksOut,
    overall: {
      pass_rate: round(passedTaskTrials / Math.max(1, tasks.length * trials)),
      checks_passed: passedChecks,
      checks_total: Math.max(totalChecks, fixedCheckCount * trials),
      metrics: overallMetrics,
    },
  };
}

export async function runEvalSuite(opts: { trials?: number; repoRoot?: string } = {}): Promise<Scorecard> {
  return runTasks(EVAL_TASKS, opts);
}

export interface CompareResult {
  compatible: boolean;
  reasons: string[];
  regressions: string[];
  markdown: string;
}

function round(v: number) { return Math.round(v * 1000) / 1000; }

export function compareScorecards(a: Scorecard, b: Scorecard): CompareResult {
  const reasons: string[] = [];
  if (a.schema_version !== b.schema_version) reasons.push(`schema mismatch: ${a.schema_version} vs ${b.schema_version}`);
  if (JSON.stringify(a.harness_frozen) !== JSON.stringify(b.harness_frozen)) reasons.push("frozen core manifest mismatch");
  if (a.trials !== b.trials) reasons.push(`trial count mismatch: ${a.trials} vs ${b.trials}`);
  if (a.tasks_digest !== b.tasks_digest) reasons.push("task/check inventory mismatch");
  const aIds = a.tasks.map((t) => t.id).sort();
  const bIds = b.tasks.map((t) => t.id).sort();
  if (JSON.stringify(aIds) !== JSON.stringify(bIds)) reasons.push(`task set mismatch: ${aIds.join(",")} vs ${bIds.join(",")}`);
  for (const id of aIds) {
    const ta = a.tasks.find((t) => t.id === id), tb = b.tasks.find((t) => t.id === id);
    if (!ta || !tb) continue;
    const ca = ta.checks.map((c) => c.name).sort(), cb = tb.checks.map((c) => c.name).sort();
    if (JSON.stringify(ca) !== JSON.stringify(cb)) reasons.push(`check set mismatch for ${id}`);
  }
  const compatible = reasons.length === 0;
  const regressions: string[] = [];
  const lines: string[] = [];
  lines.push("## Harness comparison");
  lines.push("");
  lines.push(`- A: \`${a.harness_version}\` (trials: ${a.trials})`);
  lines.push(`- B: \`${b.harness_version}\` (trials: ${b.trials})`);
  if (!compatible) {
    lines.push("");
    lines.push("**INCOMPATIBLE:** " + reasons.join("; "));
  }
  lines.push("");
  lines.push("| Task | A pass rate | B pass rate | Delta |");
  lines.push("|---|---:|---:|---:|");
  for (const id of aIds) {
    const ta = a.tasks.find((t) => t.id === id), tb = b.tasks.find((t) => t.id === id);
    const va = ta?.pass_rate ?? 0, vb = tb?.pass_rate ?? 0;
    if (tb && vb < va) regressions.push(`task ${id} pass rate ${va} -> ${vb}`);
    lines.push(`| ${id} | ${va} | ${vb} | ${(vb - va >= 0 ? "+" : "") + round(vb - va)} |`);
  }
  if (b.overall.pass_rate < a.overall.pass_rate) regressions.push(`overall pass rate ${a.overall.pass_rate} -> ${b.overall.pass_rate}`);
  lines.push(`| **overall** | **${a.overall.pass_rate}** | **${b.overall.pass_rate}** | **${(b.overall.pass_rate - a.overall.pass_rate >= 0 ? "+" : "") + round(b.overall.pass_rate - a.overall.pass_rate)}** |`);
  lines.push("");
  lines.push("| Metric (mean/task) | A | B | Delta |");
  lines.push("|---|---:|---:|---:|");
  const keys: (keyof EvalMetrics)[] = ["requests", "errors", "policy_denials", "exceptions", "breakers", "uncertain", "duplicate_requests", "artifacts", "validator_nonpasses", "human_interventions", "events"];
  for (const k of keys) {
    const va = a.overall.metrics[k], vb = b.overall.metrics[k];
    const worse = (k === "errors" || k === "exceptions" || k === "breakers" || k === "uncertain" || k === "duplicate_requests" || k === "validator_nonpasses") && vb > va;
    if (worse) regressions.push(`metric ${k} ${va} -> ${vb}`);
    lines.push(`| ${k} | ${va} | ${vb} | ${(vb - va >= 0 ? "+" : "") + round(vb - va)} |`);
  }
  if (regressions.length) { lines.push(""); lines.push("**REGRESSIONS:** " + regressions.join("; ")); }
  return { compatible, reasons, regressions, markdown: lines.join("\n") + "\n" };
}
