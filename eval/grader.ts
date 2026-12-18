// Deterministic local evaluation harness for redcell (Meta-Harness scorecard).
// Frozen oracle: scripts roles deterministically against the real in-process broker/harness.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactStore } from "../src/artifacts";
import { Broker } from "../src/broker";
import { clientAttestation } from "../src/attest";
import { defaultConfig, mergeConfig, type Config } from "../src/config";
import { computeHarnessManifest } from "../src/harness";
import { Store } from "../src/store";
import type { ExecResult, Executor, Notifier } from "../src/types";
import { EVAL_TASKS, type EvalTask } from "./tasks";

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
  requests: number; errors: number; events: number; breakers: number; uncertain: number;
  duplicate_requests: number; artifacts: number;
}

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

  constructor(over: Partial<Config> = {}) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-eval-"));
    this.ctfDir = path.join(this.dir, "ctf");
    fs.mkdirSync(this.ctfDir, { recursive: true });
    const clock = { t: 1_000_000 };
    this.config = mergeConfig(defaultConfig("eval"), { ...over, ctfDir: this.ctfDir });
    this.store = new Store(path.join(this.dir, "eval.db"), () => clock.t, path.join(this.dir, "events.jsonl"));
    this.artifacts = new ArtifactStore(path.join(this.dir, "artifacts"), this.store, () => this.config.secrets, this.config.artifactCapBytes);
    this.executor = new FakeExecutor();
    this.notifier = new FakeNotifier();
    this.broker = new Broker({ store: this.store, artifacts: this.artifacts, config: this.config, executor: this.executor, notifier: this.notifier, now: () => clock.t, runId: "eval-run" });
    this.tokens = this.broker.issueTokens();
  }
  client(role: string) { return clientAttestation(role, this.broker.runId); }
  call(role: string, op: string, args: any = {}) {
    this.calls++;
    return this.broker.handle(this.tokens[role], op, args, this.client(role)).catch((e) => { this.errors++; throw e; });
  }
  async code(p: Promise<any>) { try { await p; return "ok"; } catch (e: any) { return e?.code ?? ("error:" + e?.message); } }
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
      events: events.length,
      breakers: events.filter((e) => e.kind === "breaker").length,
      uncertain: events.filter((e) => e.kind === "attempt" && JSON.parse(e.body).state === "uncertain").length,
      duplicate_requests: Number(dup) || 0,
      artifacts,
    };
  }
  cleanup() { try { this.store.close(); } catch { /* */ } fs.rmSync(this.dir, { recursive: true, force: true }); }
}

export interface TaskScore {
  id: string; title: string; trials: number; passed_trials: number; pass_rate: number;
  checks: { name: string; passed_trials: number; total_trials: number }[];
  metrics: EvalMetrics; // means across trials
}
export interface Scorecard {
  harness_version: string;
  trials: number;
  tasks: TaskScore[];
  overall: { pass_rate: number; checks_passed: number; checks_total: number; metrics: EvalMetrics };
}

export async function runEvalSuite(opts: { trials?: number; repoRoot?: string } = {}): Promise<Scorecard> {
  const trials = Math.max(1, Number(opts.trials ?? 1));
  const manifest = computeHarnessManifest(opts.repoRoot);
  const tasksOut: TaskScore[] = [];
  const overallMetrics: EvalMetrics = { requests: 0, errors: 0, events: 0, breakers: 0, uncertain: 0, duplicate_requests: 0, artifacts: 0 };
  let totalChecks = 0, passedChecks = 0, passedAllTrials = 0;
  const totalTaskTrials = EVAL_TASKS.length * trials;

  for (const task of EVAL_TASKS) {
    const checkCounts = new Map<string, { passed: number; total: number }>();
    const metricSums: EvalMetrics = { requests: 0, errors: 0, events: 0, breakers: 0, uncertain: 0, duplicate_requests: 0, artifacts: 0 };
    let taskPassedTrials = 0;
    for (let t = 0; t < trials; t++) {
      const h = new EvalHarness();
      let outcome: EvalTaskOutcome;
      try {
        outcome = await task.run(h);
      } catch (e: any) {
        outcome = { checks: [{ name: "task completed without exception", ok: false, detail: String(e?.message ?? e) }] };
      } finally {
        const m = h.metrics();
        for (const k of Object.keys(metricSums) as (keyof EvalMetrics)[]) metricSums[k] += m[k];
        h.cleanup();
      }
      const allOk = outcome.checks.length > 0 && outcome.checks.every((c) => c.ok);
      if (allOk) taskPassedTrials++;
      for (const c of outcome.checks) {
        const cur = checkCounts.get(c.name) ?? { passed: 0, total: 0 };
        cur.total++;
        if (c.ok) cur.passed++;
        checkCounts.set(c.name, cur);
        totalChecks++;
        if (c.ok) passedChecks++;
      }
    }
    const mean = (v: number) => Math.round((v / trials) * 1000) / 1000;
    const metrics: EvalMetrics = {
      requests: mean(metricSums.requests), errors: mean(metricSums.errors), events: mean(metricSums.events),
      breakers: mean(metricSums.breakers), uncertain: mean(metricSums.uncertain),
      duplicate_requests: mean(metricSums.duplicate_requests), artifacts: mean(metricSums.artifacts),
    };
    for (const k of Object.keys(overallMetrics) as (keyof EvalMetrics)[]) overallMetrics[k] += metricSums[k] / trials;
    if (taskPassedTrials === trials) passedAllTrials++;
    tasksOut.push({
      id: task.id, title: task.title, trials, passed_trials: taskPassedTrials,
      pass_rate: taskPassedTrials / trials,
      checks: [...checkCounts.entries()].map(([name, v]) => ({ name, passed_trials: v.passed, total_trials: v.total })),
      metrics,
    });
  }
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const overallMetricsMean = Object.fromEntries(Object.entries(overallMetrics).map(([k, v]) => [k, round(v / EVAL_TASKS.length)])) as unknown as EvalMetrics;
  return {
    harness_version: manifest.version,
    trials,
    tasks: tasksOut,
    overall: {
      pass_rate: passedAllTrials / EVAL_TASKS.length,
      checks_passed: passedChecks,
      checks_total: totalChecks,
      metrics: overallMetricsMean,
    },
  };
}

function row(label: string, a: number, b?: number) {
  const delta = b === undefined ? "" : ` | ${b} | ${(b - a >= 0 ? "+" : "") + round(b - a)}`;
  return `| ${label} | ${a}${delta} |`;
}
function round(v: number) { return Math.round(v * 1000) / 1000; }

export function compareScorecards(a: Scorecard, b: Scorecard): string {
  const lines: string[] = [];
  lines.push(`## Harness comparison`);
  lines.push(``);
  lines.push(`- A: \`${a.harness_version}\` (trials: ${a.trials})`);
  lines.push(`- B: \`${b.harness_version}\` (trials: ${b.trials})`);
  lines.push(``);
  lines.push(`| Task | A pass rate | B pass rate | Delta |`);
  lines.push(`|---|---:|---:|---:|`);
  const ids = [...new Set([...a.tasks.map((t) => t.id), ...b.tasks.map((t) => t.id)])];
  for (const id of ids) {
    const ta = a.tasks.find((t) => t.id === id), tb = b.tasks.find((t) => t.id === id);
    const va = ta?.pass_rate ?? 0, vb = tb?.pass_rate ?? 0;
    lines.push(`| ${id} | ${va} | ${vb} | ${(vb - va >= 0 ? "+" : "") + round(vb - va)} |`);
  }
  lines.push(`| **overall** | **${a.overall.pass_rate}** | **${b.overall.pass_rate}** | **${(b.overall.pass_rate - a.overall.pass_rate >= 0 ? "+" : "") + round(b.overall.pass_rate - a.overall.pass_rate)}** |`);
  lines.push(``);
  lines.push(`| Metric (mean/task) | A | B | Delta |`);
  lines.push(`|---|---:|---:|---:|`);
  const keys: (keyof EvalMetrics)[] = ["requests", "errors", "breakers", "uncertain", "duplicate_requests", "artifacts", "events"];
  for (const k of keys) lines.push(row(k, a.overall.metrics[k], b.overall.metrics[k]) + " |");
  return lines.join("\n") + "\n";
}
