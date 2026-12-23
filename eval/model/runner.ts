// Frozen model-backed local eval runner. Uses a temporary Herdr workspace, local fixtures,
// internal Docker network sandboxes, real broker + omp role sessions, then kills/cleans.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { computeHarnessManifest, defaultRepoRoot } from "../../src/harness";
import { sandboxDown, sandboxUp, fixtureUp, fixtureHealthy, DEFAULT_IMAGE } from "../../src/sandbox";
import { summarizeRunCost, emptyCost, costExceedsLimit, type CostSummary, type UsageCost } from "./cost";
import { gradeModelRun, type ModelTrialResult } from "./grade";
import { modelTasksDigest, type ModelTaskDef } from "./tasks";

const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const round = (v: number) => Math.round(v * 1000) / 1000;

export interface CompletionPredicate {
  allTerminal: boolean;
  reportWritten: boolean;
  agentsWorking: boolean;
  lastActivityAt: number;
  now: number;
  idleGraceMs: number;
}
/** Stop when the report is written, or work is terminal + all agents idle + no session/event activity for the grace period. */
export function shouldStopForCompletion(s: CompletionPredicate): boolean {
  if (s.reportWritten) return true;
  return s.allTerminal && !s.agentsWorking && (s.now - s.lastActivityAt) > s.idleGraceMs;
}

function latestSessionMtime(runDir: string): number {
  const root = path.join(runDir, "sessions");
  let latest = 0;
  if (!fs.existsSync(root)) return 0;
  for (const role of fs.readdirSync(root, { withFileTypes: true })) {
    if (!role.isDirectory()) continue;
    const dir = path.join(root, role.name);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".jsonl")) continue;
      try { latest = Math.max(latest, fs.statSync(path.join(dir, f)).mtimeMs); } catch { /* ignore */ }
    }
  }
  return latest;
}

function agentsWorking(workspaceId: string, paneIds: string[]): boolean {
  try {
    const r = herdrJson(["agent", "list"]);
    const set = new Set(paneIds);
    return (r?.result?.agents ?? []).some((a: any) => set.has(a.pane_id) && (a.agent_status === "working" || a.agent_status === "blocked"));
  } catch { return false; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ModelEvalOptions {
  tasks: ModelTaskDef[];
  trials?: number;
  model?: string;
  maxCostUsd?: number;
  timeoutMs?: number;
  repoRoot?: string;
  idleGraceMs?: number;
  pollMs?: number;
  logger?: (msg: string) => void;
}

export interface ModelTaskScore {
  id: string;
  title: string;
  split: string;
  fixture_id: string;
  model: string;
  provider: string;
  trials: number;
  passed_trials: number;
  pass_rate: number;
  checks: { name: string; passed_trials: number; total_trials: number }[];
  metrics: {
    wall_ms: number; cost_usd: number; cost_usd_median: number; cost_usd_variance: number;
    turns: number; turns_median: number; tool_calls: number; tool_calls_median: number;
    input_tokens: number; output_tokens: number; cache_read_tokens: number; reasoning_tokens: number;
    parallel_tool_calls: number; events: number; breakers: number; uncertain: number; artifacts: number;
  };
  trial_values: {
    trial: number; passed: boolean; checks_passed: number; checks_total: number;
    cost_usd: number; turns: number; tool_calls: number; parallel_tool_calls: number; wall_ms: number;
  }[];
  failures: { trial: number; check: string; detail?: string }[];
  run_dirs: string[];
  transcripts: Record<string, string[]>;
}
export interface ModelScorecard {
  schema_version: 2;
  kind: "model-eval";
  harness_version: string;
  mutable_version: string;
  harness_frozen: Record<string, string>;
  git: { commit: string | null; dirty: boolean | null };
  tasks_digest: string;
  model: string;
  provider: string;
  trials: number;
  tasks: ModelTaskScore[];
  overall: {
    pass_rate: number;
    checks_passed: number;
    checks_total: number;
    total_cost_usd: number;
    cost_by_role: Record<string, UsageCost>;
    metrics: ModelTaskScore["metrics"];
  };
}

function providerOf(model: string): string {
  const i = model.indexOf("/");
  return i > 0 ? model.slice(0, i) : model;
}

function herdrJson(args: string[]): any {
  return JSON.parse(execFileSync("herdr", args, { encoding: "utf8" }));
}

function createEvalWorkspace(label: string, repo: string): { workspace_id: string; panes: Record<string, string> } {
  const created = herdrJson(["workspace", "create", "--label", label, "--cwd", repo, "--no-focus"]);
  const ws = created?.result?.workspace;
  const root = created?.result?.root_pane;
  const workspace_id = ws?.workspace_id ?? ws?.id;
  const rootId = root?.pane_id ?? root;
  if (!workspace_id || !rootId) throw new Error("could not create temporary Herdr workspace");
  const rename = (pane: string, lbl: string) => { try { herdrJson(["pane", "rename", pane, lbl]); } catch { /* best effort */ } };
  const split = (pane: string, direction: "right" | "down"): string => {
    const r = herdrJson(["pane", "split", "--pane", pane, "--direction", direction, "--cwd", repo, "--no-focus"]);
    const id = r?.result?.pane?.pane_id;
    if (!id) throw new Error(`herdr split failed: ${JSON.stringify(r)}`);
    return id;
  };
  rename(rootId, "captain");
  const spec1 = split(rootId, "right"); rename(spec1, "specialist-1");
  const spec2 = split(rootId, "down"); rename(spec2, "specialist-2");
  const scribe = split(spec1, "down"); rename(scribe, "scribe");
  return { workspace_id, panes: { captain: rootId, "specialist-1": spec1, "specialist-2": spec2, scribe } };
}

function closeWorkspace(id: string): void {
  try { execFileSync("herdr", ["workspace", "close", id], { encoding: "utf8", timeout: 10_000 }); } catch { /* best effort */ }
}

function roleCommand(repo: string, runDir: string, runName: string, runId: string, role: string, model: string): { work: string; cmd: string } {
  const ompDir = path.join(runDir, "omp", role);
  const work = path.join(runDir, "work", role);
  const sessions = path.join(runDir, "sessions", role);
  fs.mkdirSync(ompDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
  // Throwaway omp agent dir per role: model definitions only, no ambient extensions/AGENTS.md.
  const models = path.join(os.homedir(), ".omp", "agent", "models.yml");
  if (fs.existsSync(models)) fs.copyFileSync(models, path.join(ompDir, "models.yml"));
  fs.writeFileSync(path.join(ompDir, "config.yml"), "startup:\n  quiet: true\n");
  const tools = role.startsWith("specialist") ? "redcell_*,sandbox_exec" : "redcell_*";
  const env = [
    `REDCELL_ROLE=${role}`, `REDCELL_RUN_ID=${q(runId)}`, `REDCELL_SOCK=${q(path.join(runDir, "broker.sock"))}`,
    `REDCELL_TOKEN_FILE=${q(path.join(runDir, "tokens", role))}`, `PI_CODING_AGENT_DIR=${q(ompDir)}`,
  ].join(" ");
  // omp has no --name flag: the extension sets the session name at session_start.
  const cmd = `cd ${q(work)} && ${env} omp --no-extensions --no-skills --no-rules --no-context-files --model ${q(model)} --session-dir ${q(sessions)} --tools ${q(tools)} -e ${q(path.join(repo, "extension", "redcell.ts"))}`;
  return { work, cmd };
}

interface TrialRecord extends ModelTrialResult {
  cost_by_role: Record<string, UsageCost>;
}

interface RunningBroker { child: ReturnType<typeof spawn>; exited: boolean; code: number | null }

function startBroker(repo: string, home: string, runName: string, runId: string, ctfDir: string): RunningBroker {
  const child = spawn("bun", [path.join(repo, "bin", "redcell-broker.ts"), runName], {
    cwd: repo,
    env: { ...process.env, REDCELL_HOME: home, REDCELL_RUN_ID: runId, REDCELL_CTF_DIR: ctfDir },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const state: RunningBroker = { child, exited: false, code: null };
  child.on("exit", (code) => { state.exited = true; state.code = code; });
  child.stderr?.on("data", () => { /* broker logs are not needed in eval output */ });
  return state;
}

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(file)) return true;
    await sleep(200);
  }
  return false;
}

function readEvents(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  const out: any[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* ignore partial write */ }
  }
  return out;
}

async function runTrial(task: ModelTaskDef, opts: Required<Pick<ModelEvalOptions, "model" | "maxCostUsd" | "timeoutMs" | "idleGraceMs" | "pollMs" | "repoRoot">> & { logger: (m: string) => void }): Promise<TrialRecord> {
  const repo = opts.repoRoot;
  const runId = randomUUID();
  const runName = `eval-model-${task.fixture.id}-${runId.slice(0, 8)}`;
  const home = path.join(os.homedir(), ".redcell", "evals", "model-runs");
  const runDir = path.join(home, runName);
  const ctfDir = path.join(runDir, "out-ctf");
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ctfDir, { recursive: true, mode: 0o700 });
  const manifest = computeHarnessManifest(repo);
  const model = opts.model;
  const roles = [
    { role: "captain", model },
    { role: "specialist-1", model },
    { role: "specialist-2", model },
    { role: "scribe", model },
  ];
  const configPartial = {
    event: "eval-model",
    challenge: task.fixture.id,
    allowlist: ["target"],
    submissionAccept: "",
    secrets: [],
    taskDescription: task.brief,
    roles,
    ctfDir,
    runId,
    harnessVersion: manifest.version,
    briefVersion: 1,
    briefRunId: runId,
    briefHistory: [],
  };
  fs.writeFileSync(path.join(runDir, "config.json"), JSON.stringify(configPartial, null, 2), { mode: 0o600 });

  let workspaceId: string | undefined;
  let broker: RunningBroker | undefined;
  let abortedReason: string | undefined;
  const startedAt = Date.now();
  let cost: CostSummary = { total_usd: 0, by_role: {}, sessions: {} };
  try {
    broker = startBroker(repo, home, runName, runId, ctfDir);
    const sock = path.join(runDir, "broker.sock");
    if (!(await waitForFile(sock, 20_000))) throw new Error("broker did not come up");

    fixtureUp(runName, task.fixture.id, path.join(repo, "eval", "fixtures"), DEFAULT_IMAGE);
    sandboxUp(runName, ["specialist-1", "specialist-2"], DEFAULT_IMAGE, false);
    for (let i = 0; i < 50 && !fixtureHealthy(runName); i++) await sleep(300);

    workspaceId = (() => {
      const ws = createEvalWorkspace(`redcell-eval-${runId.slice(0, 6)}`, repo);
      return ws.workspace_id;
    })();
    const created = herdrJson(["pane", "list", "--workspace", workspaceId]);
    const panes: Record<string, string> = {};
    for (const p of created?.result?.panes ?? []) if (p.label) panes[p.label] = p.pane_id;
    const paneIds: string[] = [];
    for (const role of ["captain", "specialist-1", "specialist-2", "scribe"]) {
      if (!panes[role]) throw new Error(`eval workspace missing pane ${role}`);
      paneIds.push(panes[role]);
      const rc = roleCommand(repo, runDir, runName, runId, role, model);
      execFileSync("herdr", ["pane", "run", panes[role], rc.cmd], { encoding: "utf8" });
    }

    const eventsFile = path.join(runDir, "events.jsonl");
    const deadline = startedAt + opts.timeoutMs;
    let lastEventCount = 0;
    let lastEventTime = Date.now();
    let lastCostCheck = 0;
    while (Date.now() < deadline) {
      if (broker.exited) { abortedReason = `broker exited (${broker.code})`; break; }
      const events = readEvents(eventsFile);
      if (events.length > lastEventCount) {
        lastEventCount = events.length;
        lastEventTime = Date.now();
      }
      const tasks = new Map<string, string>();
      let reportWritten = false;
      for (const e of events) {
        const b = e.body ?? {};
        if (e.kind === "task" && b.task_id) tasks.set(String(b.task_id), String(b.state ?? "leased"));
        if (e.kind === "task_state" && b.task_id) tasks.set(String(b.task_id), String(b.state));
        if (e.kind === "state_change" && b.what === "report_written") reportWritten = true;
      }
      const allTerminal = tasks.size > 0 && [...tasks.values()].every((s) => s === "done" || s === "abandoned");
      if (shouldStopForCompletion({
        allTerminal,
        reportWritten,
        agentsWorking: allTerminal ? agentsWorking(workspaceId, paneIds) : false,
        lastActivityAt: Math.max(lastEventTime, latestSessionMtime(runDir)),
        now: Date.now(),
        idleGraceMs: opts.idleGraceMs,
      })) break;
      if (Date.now() - lastCostCheck > 2000) {
        lastCostCheck = Date.now();
        cost = summarizeRunCost(path.join(runDir, "sessions"));
        if (costExceedsLimit(cost, opts.maxCostUsd)) { abortedReason = `max cost exceeded (${cost.total_usd} > ${opts.maxCostUsd})`; break; }
      }
      await sleep(opts.pollMs);
    }
    if (!abortedReason && Date.now() >= deadline) abortedReason = "timeout";
  } catch (e: any) {
    abortedReason = abortedReason ?? `runner error: ${String(e?.message ?? e)}`;
  } finally {
    try {
      spawnSync("bun", [path.join(repo, "bin", "redcell-kill.ts"), runName], { env: { ...process.env, REDCELL_HOME: home }, encoding: "utf8", timeout: 60_000 });
    } catch { /* best effort */ }
    try { sandboxDown(runName); } catch { /* best effort */ }
    if (workspaceId) closeWorkspace(workspaceId);
    try { broker?.child.kill("SIGTERM"); } catch { /* already gone */ }
  }
  const wallMs = Date.now() - startedAt;
  cost = summarizeRunCost(path.join(runDir, "sessions"));
  const graded = gradeModelRun(task, runDir, ctfDir, "eval-model", cost, wallMs, abortedReason);
  return { ...graded, cost_by_role: cost.by_role };
}

export async function runModelEval(opts: ModelEvalOptions): Promise<ModelScorecard> {
  const trials = Number(opts.trials ?? 1);
  if (!Number.isInteger(trials) || trials < 1) throw new Error("trials must be a positive integer");
  const repoRoot = opts.repoRoot ?? defaultRepoRoot();
  const model = opts.model ?? "openrouter/deepseek/deepseek-v4.1-flash-1214";
  const manifest = computeHarnessManifest(repoRoot);
  const logger = opts.logger ?? ((m: string) => process.stderr.write(`[model-eval] ${m}\n`));
  const taskScores: ModelTaskScore[] = [];
  const metricKeys = ["wall_ms", "cost_usd", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "reasoning_tokens", "tool_calls", "parallel_tool_calls", "events", "breakers", "uncertain", "artifacts"] as const;
  const overallMetricSums = Object.fromEntries(metricKeys.map((k) => [k, 0])) as Record<(typeof metricKeys)[number], number>;
  let totalCost = 0;
  const costByRole: Record<string, UsageCost> = {};
  let totalChecks = 0, passedChecks = 0, passedTaskTrials = 0;
  const opt = {
    model, maxCostUsd: opts.maxCostUsd ?? 1, timeoutMs: opts.timeoutMs ?? 600_000,
    idleGraceMs: opts.idleGraceMs ?? 15_000, pollMs: opts.pollMs ?? 750, repoRoot, logger,
  };

  for (const task of opts.tasks) {
    const checkCounts = new Map<string, { passed: number; total: number }>(task.checkNames.map((n) => [n, { passed: 0, total: 0 }]));
    const metricSums = Object.fromEntries(metricKeys.map((k) => [k, 0])) as Record<(typeof metricKeys)[number], number>;
    const failures: ModelTaskScore["failures"] = [];
    const trialValues: ModelTaskScore["trial_values"] = [];
    const runDirs: string[] = [];
    const transcripts: Record<string, string[]> = {};
    let taskPassedTrials = 0;
    for (let t = 0; t < trials; t++) {
      logger(`starting ${task.id} trial ${t + 1}/${trials} model=${model} maxCost=$${opt.maxCostUsd}`);
      const r = await runTrial(task, opt);
      runDirs.push(r.run_dir);
      const trialChecksPassed = r.checks.filter((c) => c.ok).length;
      trialValues.push({ trial: t, passed: r.checks.every((c) => c.ok), checks_passed: trialChecksPassed, checks_total: r.checks.length, cost_usd: r.metrics.cost_usd, turns: r.metrics.turns, tool_calls: r.metrics.tool_calls, parallel_tool_calls: r.metrics.parallel_tool_calls, wall_ms: r.metrics.wall_ms });
      for (const [role, files] of Object.entries(r.transcripts)) transcripts[role] = [...(transcripts[role] ?? []), ...files];
      for (const [role, c] of Object.entries(r.cost_by_role)) {
        const dst = costByRole[role] ?? emptyCost();
        dst.usd += c.usd; dst.turns += c.turns; dst.input_tokens += c.input_tokens; dst.output_tokens += c.output_tokens;
        dst.cache_read_tokens += c.cache_read_tokens; dst.reasoning_tokens += c.reasoning_tokens;
        dst.tool_calls += c.tool_calls; dst.parallel_tool_calls += c.parallel_tool_calls;
        costByRole[role] = dst;
      }
      const allOk = r.checks.length === task.checkNames.length && r.checks.every((c) => c.ok);
      if (allOk) { taskPassedTrials++; passedTaskTrials++; }
      for (const [name, cur] of checkCounts) {
        const c = r.checks.find((x) => x.name === name);
        cur.total++;
        if (c?.ok) { cur.passed++; passedChecks++; }
        else failures.push({ trial: t, check: name, detail: c?.detail ?? (r.aborted_reason ?? "missing check") });
        totalChecks++;
      }
      for (const k of metricKeys) metricSums[k] += r.metrics[k];
    }
    const mean = (v: number) => Math.round((v / trials) * 1000) / 1000;
    const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? Math.round(((a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2) * 1000) / 1000 : 0; };
    const variance = (xs: number[]) => { if (xs.length < 2) return 0; const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.round((xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length) * 1000) / 1000; };
    const metrics = Object.fromEntries(metricKeys.map((k) => [k, mean(metricSums[k])])) as unknown as ModelTaskScore["metrics"];
    metrics.cost_usd_median = median(trialValues.map((v) => v.cost_usd));
    metrics.cost_usd_variance = variance(trialValues.map((v) => v.cost_usd));
    metrics.turns_median = median(trialValues.map((v) => v.turns));
    metrics.tool_calls_median = median(trialValues.map((v) => v.tool_calls));
    for (const k of metricKeys) overallMetricSums[k] += metricSums[k] / trials;
    taskScores.push({
      id: task.id, title: task.title, split: task.split, fixture_id: task.fixture.id, model, provider: providerOf(model),
      trials, passed_trials: taskPassedTrials, pass_rate: taskPassedTrials / trials,
      checks: task.checkNames.map((name) => ({ name, passed_trials: checkCounts.get(name)!.passed, total_trials: checkCounts.get(name)!.total })),
      metrics, trial_values: trialValues, failures, run_dirs: runDirs, transcripts,
    });
  }
  totalCost = Math.round(Object.values(costByRole).reduce((a, c) => a + c.usd, 0) * 1e8) / 1e8;
  for (const c of Object.values(costByRole)) c.usd = Math.round(c.usd * 1e8) / 1e8;
  const overallMetrics = Object.fromEntries(metricKeys.map((k) => [k, round(overallMetricSums[k] / Math.max(1, opts.tasks.length))])) as unknown as ModelTaskScore["metrics"];
  const allTrialCosts = taskScores.flatMap((t) => t.trial_values.map((v) => v.cost_usd));
  const allTrialTurns = taskScores.flatMap((t) => t.trial_values.map((v) => v.turns));
  const allTrialTools = taskScores.flatMap((t) => t.trial_values.map((v) => v.tool_calls));
  const medianOf = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? round((a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2) : 0; };
  const varOf = (xs: number[]) => { if (xs.length < 2) return 0; const m = xs.reduce((a, b) => a + b, 0) / xs.length; return round(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length); };
  overallMetrics.cost_usd_median = medianOf(allTrialCosts);
  overallMetrics.cost_usd_variance = varOf(allTrialCosts);
  overallMetrics.turns_median = medianOf(allTrialTurns);
  overallMetrics.tool_calls_median = medianOf(allTrialTools);
  return {
    schema_version: 2,
    kind: "model-eval",
    harness_version: manifest.version,
    mutable_version: manifest.mutable_version,
    harness_frozen: manifest.frozen,
    git: manifest.git,
    tasks_digest: modelTasksDigest(opts.tasks),
    model,
    provider: providerOf(model),
    trials,
    tasks: taskScores,
    overall: {
      pass_rate: round(passedTaskTrials / Math.max(1, opts.tasks.length * trials)),
      checks_passed: passedChecks,
      checks_total: totalChecks,
      total_cost_usd: totalCost,
      cost_by_role: costByRole,
      metrics: overallMetrics,
    },
  };
}

export interface ModelCompareResult {
  compatible: boolean;
  reasons: string[];
  regressions: string[];
  markdown: string;
}

export function compareModelScorecards(a: ModelScorecard, b: ModelScorecard): ModelCompareResult {
  const reasons: string[] = [];
  if (a.schema_version !== b.schema_version || a.kind !== b.kind || b.kind !== "model-eval") reasons.push("schema/kind mismatch");
  if (JSON.stringify(a.harness_frozen) !== JSON.stringify(b.harness_frozen)) reasons.push("frozen core manifest mismatch");
  if (a.tasks_digest !== b.tasks_digest) reasons.push("task/check inventory mismatch");
  if (a.trials !== b.trials) reasons.push(`trial count mismatch: ${a.trials} vs ${b.trials}`);
  if (a.model !== b.model) reasons.push(`model mismatch: ${a.model} vs ${b.model}`);
  const aIds = a.tasks.map((t) => t.id).sort(), bIds = b.tasks.map((t) => t.id).sort();
  if (JSON.stringify(aIds) !== JSON.stringify(bIds)) reasons.push("task set mismatch");
  const compatible = reasons.length === 0;
  const regressions: string[] = [];
  const lines: string[] = [`## Model harness comparison`, "", `- A: \`${a.harness_version}\` model \`${a.model}\` trials ${a.trials} cost $${a.overall.total_cost_usd}`, `- B: \`${b.harness_version}\` model \`${b.model}\` trials ${b.trials} cost $${b.overall.total_cost_usd}`];
  if (!compatible) { lines.push("", "**INCOMPATIBLE:** " + reasons.join("; ")); }
  lines.push("", "| Task | A pass rate | B pass rate | Delta | A cost | B cost | A tool calls | B tool calls |", "|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const id of aIds) {
    const ta = a.tasks.find((t) => t.id === id), tb = b.tasks.find((t) => t.id === id);
    const va = ta?.pass_rate ?? 0, vb = tb?.pass_rate ?? 0;
    if (tb && vb < va) regressions.push(`task ${id} pass rate ${va} -> ${vb}`);
    lines.push(`| ${id} | ${va} | ${vb} | ${(vb - va >= 0 ? "+" : "") + round(vb - va)} | $${ta?.metrics.cost_usd ?? 0} | $${tb?.metrics.cost_usd ?? 0} | ${ta?.metrics.tool_calls ?? 0} | ${tb?.metrics.tool_calls ?? 0} |`);
  }
  if (b.overall.pass_rate < a.overall.pass_rate) regressions.push(`overall pass rate ${a.overall.pass_rate} -> ${b.overall.pass_rate}`);
  lines.push(`| **overall** | **${a.overall.pass_rate}** | **${b.overall.pass_rate}** | **${(b.overall.pass_rate - a.overall.pass_rate >= 0 ? "+" : "") + round(b.overall.pass_rate - a.overall.pass_rate)}** | **$${a.overall.total_cost_usd}** | **$${b.overall.total_cost_usd}** | **${a.overall.metrics.tool_calls}** | **${b.overall.metrics.tool_calls}** |`);
  return { compatible, reasons, regressions, markdown: lines.join("\n") + "\n" };
}
