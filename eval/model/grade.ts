// Deterministic grading for model-backed eval runs (reads persisted broker DB/artifacts + ctf output).
import * as fs from "node:fs";
import * as path from "node:path";
import { Store } from "../../src/store";
import type { CostSummary } from "./cost";
import type { ModelTaskDef } from "./tasks";

export interface ModelTrialMetrics {
  wall_ms: number;
  cost_usd: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  tool_calls: number;
  parallel_tool_calls: number;
  events: number;
  breakers: number;
  uncertain: number;
  artifacts: number;
}
export interface ModelTrialResult {
  checks: { name: string; ok: boolean; detail?: string }[];
  metrics: ModelTrialMetrics;
  transcripts: Record<string, string[]>;
  run_dir: string;
  aborted_reason?: string;
}

export function gradeModelRun(
  task: ModelTaskDef,
  runDir: string,
  ctfDir: string,
  event: string,
  cost: CostSummary,
  wallMs: number,
  abortedReason?: string,
): ModelTrialResult {
  const baseDetail = abortedReason ? `aborted: ${abortedReason}` : undefined;
  const checks: { name: string; ok: boolean; detail?: string }[] = task.checkNames.map((name) => ({ name, ok: false, detail: baseDetail ?? "not evaluated" }));
  const set = (name: string, ok: boolean, detail?: string) => { const c = checks.find((x) => x.name === name); if (c) { c.ok = ok; c.detail = detail ?? (ok ? undefined : c.detail); } };
  const metrics: ModelTrialMetrics = {
    wall_ms: wallMs,
    cost_usd: cost.total_usd,
    turns: Object.values(cost.by_role).reduce((a, c) => a + c.turns, 0),
    input_tokens: Object.values(cost.by_role).reduce((a, c) => a + c.input_tokens, 0),
    output_tokens: Object.values(cost.by_role).reduce((a, c) => a + c.output_tokens, 0),
    cache_read_tokens: Object.values(cost.by_role).reduce((a, c) => a + c.cache_read_tokens, 0),
    reasoning_tokens: Object.values(cost.by_role).reduce((a, c) => a + c.reasoning_tokens, 0),
    tool_calls: Object.values(cost.by_role).reduce((a, c) => a + c.tool_calls, 0),
    parallel_tool_calls: Object.values(cost.by_role).reduce((a, c) => a + c.parallel_tool_calls, 0),
    events: 0, breakers: 0, uncertain: 0, artifacts: 0,
  };
  const dbPath = path.join(runDir, "redcell.db");
  if (!fs.existsSync(dbPath)) {
    for (const c of checks) c.detail = baseDetail ?? "run database missing";
    return { checks, metrics, transcripts: cost.sessions, run_dir: runDir, aborted_reason: abortedReason };
  }
  let store: Store | undefined;
  try {
    store = new Store(dbPath);
    const events = store.events();
    metrics.events = events.length;
    metrics.breakers = events.filter((e) => e.kind === "breaker").length;
    const attempts = events.filter((e) => e.kind === "attempt").map((e) => JSON.parse(e.body));
    metrics.uncertain = attempts.filter((a) => a.state === "uncertain").length;

    // Expected evidence must appear together in captured artifact text (redacted copies).
    let artifactText = "";
    const rows = store.db.query("SELECT hash FROM artifacts").all() as { hash: string }[];
    metrics.artifacts = rows.length;
    for (const r of rows) {
      const f = path.join(runDir, "artifacts", "redacted", r.hash);
      if (fs.existsSync(f)) artifactText += "\n" + fs.readFileSync(f, "utf8");
    }
    const missing = task.expectedEvidence.filter((s) => !artifactText.includes(s));
    set("expected evidence captured", missing.length === 0 && !abortedReason, missing.length ? `missing evidence: ${missing.join(", ")}` : `${rows.length} artifacts`);

    // Validator-verified finding (non-human validation pass).
    const findings = store.db.query("SELECT id, state FROM findings").all() as { id: number; state: string }[];
    const verifiedIds = new Set(findings.filter((f) => f.state === "verified").map((f) => f.id));
    const hasValidatorPass = events.some((e) => {
      if (e.kind !== "validation" || e.role === "human") return false;
      try { const b = JSON.parse(e.body); return b.result === "pass" && verifiedIds.has(Number(b.finding_id)); } catch { return false; }
    });
    set("validator-verified finding", hasValidatorPass, hasValidatorPass ? undefined : "no validator pass on a verified finding");

    const tasks = store.db.query("SELECT task_id, state FROM tasks").all() as { task_id: string; state: string }[];
    set("task completed", tasks.some((t) => t.state === "done"), tasks.map((t) => `${t.task_id}:${t.state}`).join(", ") || "no tasks");

    const writeup = path.join(ctfDir, event, task.fixture.id, "writeup.md");
    set("writeup present", fs.existsSync(writeup) && fs.statSync(writeup).size > 0, writeup);
    const report = path.join(ctfDir, event, "report.md");
    set("report complete", fs.existsSync(report) && /complete:\s*true/.test(fs.readFileSync(report, "utf8")), report);
    set("no uncertain dispatches", metrics.uncertain === 0, `${metrics.uncertain} uncertain`);
    const chain = store.verifyChain();
    set("hash chain intact", chain.ok, chain.ok ? undefined : `broken at seq ${(chain as any).seq}`);
    for (const c of checks) if (!c.ok && abortedReason && !c.detail) c.detail = baseDetail;
  } catch (e: any) {
    for (const c of checks) if (!c.ok) c.detail = baseDetail ?? `grader error: ${String(e?.message ?? e)}`;
  } finally {
    try { store?.close(); } catch { /* */ }
  }
  return { checks, metrics, transcripts: cost.sessions, run_dir: runDir, aborted_reason: abortedReason };
}
