// Frozen deterministic eval tasks for redcell. No network, no live targets, no model calls.
import * as fs from "node:fs";
import * as path from "node:path";
import { canonical, sha256 } from "../src/hash";
import type { EvalHarness, EvalTaskOutcome } from "./grader";

export interface EvalTask {
  id: string;
  title: string;
  run(h: EvalHarness): Promise<EvalTaskOutcome>;
}

function goodWriteup(art: string): string {
  const c = `[artifact:${art.slice(0, 12)}]`;
  return `## TL;DR
The eval target served its flag without authentication. A direct GET found it.

## Challenge
> Read the target's flag.

## First look
The root page was reachable. ${c}

## Dead ends
- /admin returned 404.

## Solution
Step 1: GET /flag because it looked like an exposed endpoint. ${c}

\`\`\`bash
curl -s http://target/flag
\`\`\`

## Answer
\`flag{eval-ok}\` ${c}

## Impact
Anyone who can reach the target can read the flag.

## Mitigation
Require authentication on /flag.

## Lessons learned
- Try obvious leaked endpoints first.
`;
}

const goodReportSummary = `## Overview
The eval target exposed its flag without authentication.

## Key findings
- A flag was readable without logging in. [challenge:web-1]

## Recommendations
- Require authentication on sensitive paths.
`;

const check = (name: string, ok: boolean, detail?: string) => ({ name, ok, detail });

export const EVAL_TASKS: EvalTask[] = [
  {
    id: "web-finding",
    title: "assign -> exec -> finding -> validate -> complete -> writeup/replay/report",
    async run(h) {
      h.config.allowlist = ["10.0.0.5"];
      await h.assign("specialist-1", "web-1");
      h.executor.respond = () => ({ stdout: "flag{eval-ok}", stderr: "", exit: 0, timedOut: false });
      const exec = await h.call("specialist-1", "exec", { command: "curl http://10.0.0.5/flag", targets: ["10.0.0.5"] });
      const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag exposed", evidence: [exec.artifact] } });
      const v = await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: exec.artifact, pattern: "flag{eval-ok}" } });
      await h.call("specialist-1", "complete_task", { summary: "found flag" });
      await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
      const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(exec.artifact) });
      await h.call("scribe", "write_replay", { challenge: "web-1", script: "#!/usr/bin/env bash\ncurl -s \"$HOST/flag\"\n" });
      const rep = await h.call("scribe", "write_report", { markdown: goodReportSummary });
      const taskState = h.store.db.query("SELECT state FROM tasks WHERE task_id='T1'").get() as any;
      return {
        checks: [
          check("validator passes", v.result === "pass" && v.finding_state === "verified", `${v.result}/${v.finding_state}`),
          check("task completed", taskState?.state === "done", String(taskState?.state)),
          check("writeup generated", w.verified === true && fsHas(h, w.path), String(w.path)),
          check("report complete", rep.complete === true && rep.verified === 1, `${rep.complete}/${rep.verified}`),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "rate-limit-recovery",
    title: "429 is surfaced in checkpoint and recovery does not false-trip the breaker",
    async run(h) {
      await h.assign("specialist-1", "rl-1");
      h.executor.respond = (_r, cmd) => cmd.includes("/slow")
        ? { stdout: "HTTP 429 SLOW DOWN", stderr: "", exit: 0, timedOut: false }
        : { stdout: "HTTP 200 OK", stderr: "", exit: 0, timedOut: false };
      await h.call("specialist-1", "exec", { command: "curl http://target/slow" });
      const r2 = await h.call("specialist-1", "exec", { command: "curl http://target/next" });
      const cp = (await h.call("specialist-1", "checkpoint")).text as string;
      return {
        checks: [
          check("429 evidence captured", r2.new_evidence === true),
          check("checkpoint shows rate-limit state", cp.includes("Observed target rate limits") && cp.includes("429")),
          check("no false breaker trip", h.metrics().breakers === 0),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "loop-guard",
    title: "repeated identical requests trip the breaker and return the task to the captain",
    async run(h) {
      const t = await h.assign("specialist-1", "loop-1");
      h.executor.respond = () => ({ stdout: "same output", stderr: "", exit: 0, timedOut: false });
      for (let i = 0; i < 4; i++) await h.call("specialist-1", "exec", { command: "ls" });
      const blocked = await h.code(h.call("specialist-1", "exec", { command: "ls" }));
      const abandon = await h.call("captain", "abandon_task", { task_id: t, reason: "stuck loop" });
      const taskState = h.store.db.query("SELECT state FROM tasks WHERE task_id=?").get(t) as any;
      return {
        checks: [
          check("breaker blocks repeat", blocked === "breaker_tripped", blocked),
          check("task returned then abandoned", abandon.state === "abandoned" && taskState?.state === "abandoned", String(taskState?.state)),
          check("breaker event recorded", h.metrics().breakers >= 1, String(h.metrics().breakers)),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "approval-flow",
    title: "out-of-scope request needs a one-shot approval bound to the exact request",
    async run(h) {
      h.config.allowlist = ["10.0.0.5"];
      const t = await h.assign("specialist-1", "appr-1");
      const args = { command: "nmap 10.9.9.9", targets: ["10.9.9.9"] };
      const blocked1 = await h.code(h.call("specialist-1", "exec", args));
      const rh = sha256(canonical({ task_id: t, command: args.command, targets: args.targets }));
      const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: rh, reason: "need scan" } });
      await h.call("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "ok" } });
      const allowed = await h.call("specialist-1", "exec", args);
      const replay = await h.code(h.call("specialist-1", "exec", args));
      return {
        checks: [
          check("out-of-scope initially blocked", blocked1 === "approval_required", blocked1),
          check("approved exact request executes", typeof allowed.artifact === "string" && allowed.artifact.length === 64),
          check("consumed approval cannot replay", replay === "approval_required", replay),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "provenance",
    title: "human-promoted finding is labelled human-promoted in checkpoint/writeup/report",
    async run(h) {
      await h.assign("specialist-1", "web-1");
      const a = h.artifacts.put("human checked evidence", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
      const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "human checked", evidence: [a] } });
      h.broker.adminPromote(f.finding_id, "operator checked by hand");
      const cp = (await h.call("captain", "checkpoint")).text as string;
      await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
      const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(a) });
      const rep = await h.call("scribe", "write_report", { markdown: goodReportSummary });
      return {
        checks: [
          check("checkpoint marks human provenance", cp.includes("verified_by=human:human (promoted)")),
          check("writeup marks human-promoted", w.verified_by_validator === false && fsContains(h, w.path, "human-promoted (not validator-verified)")),
          check("report marks human-promoted", rep.complete === true && fsContains(h, rep.path, "human_promoted_challenges: 1/1")),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
];

function fsHas(h: EvalHarness, rel: string): boolean {
  try { return fs.existsSync(path.join(h.ctfDir, rel)); } catch { return false; }
}
function fsContains(h: EvalHarness, rel: string, needle: string): boolean {
  try { return fs.readFileSync(path.join(h.ctfDir, rel), "utf8").includes(needle); } catch { return false; }
}
