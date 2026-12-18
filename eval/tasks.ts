// Frozen deterministic eval tasks for redcell. No network, no live targets, no model calls.
import * as fs from "node:fs";
import * as path from "node:path";
import { canonical, sha256 } from "../src/hash";
import type { EvalCheck, EvalHarness, EvalTaskOutcome } from "./grader";

export interface EvalTask {
  id: string;
  title: string;
  /** Frozen check inventory; grader fails the trial if checks do not match exactly. */
  checkNames: string[];
  run(h: EvalHarness): Promise<EvalTaskOutcome>;
}

function goodWriteup(art: string, o: { tldr?: string; extra?: string } = {}): string {
  const c = `[artifact:${art.slice(0, 12)}]`;
  return `## TL;DR
${o.tldr ?? "The eval target served its flag without authentication. A direct GET found it."}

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
${o.extra ?? ""}`;
}

const goodReportSummary = `## Overview
The eval target exposed its flag without authentication.

## Key findings
- A flag was readable without logging in. [challenge:web-1]

## Recommendations
- Require authentication on sensitive paths.
`;

const check = (name: string, ok: boolean, detail?: string): EvalCheck => ({ name, ok, detail });

export function tasksDigest(tasks: EvalTask[] = EVAL_TASKS): string {
  return sha256(canonical(tasks.map((t) => ({ id: t.id, check_names: [...t.checkNames].sort() }))));
}

export const EVAL_TASKS: EvalTask[] = [
  {
    id: "web-finding",
    title: "assign -> exec -> finding -> validate -> complete -> writeup/replay/report",
    checkNames: ["validator passes", "task completed", "writeup generated", "replay generated", "report complete", "hash chain intact"],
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
      const replay = await h.call("scribe", "write_replay", { challenge: "web-1", script: "#!/usr/bin/env bash\ncurl -s \"$HOST/flag\"\n" });
      const rep = await h.call("scribe", "write_report", { markdown: goodReportSummary });
      const taskState = h.store.db.query("SELECT state FROM tasks WHERE task_id='T1'").get() as any;
      return {
        checks: [
          check("validator passes", v.result === "pass" && v.finding_state === "verified", `${v.result}/${v.finding_state}`),
          check("task completed", taskState?.state === "done", String(taskState?.state)),
          check("writeup generated", w.verified === true && fsHas(h, w.path), String(w.path)),
          check("replay generated", typeof replay.path === "string" && fsContains(h, replay.path, "# redcell:auto-generated") && fsContains(h, replay.path, "#!/usr/bin/env bash"), String(replay.path)),
          check("report complete", rep.complete === true && rep.verified === 1, `${rep.complete}/${rep.verified}`),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "rate-limit-recovery",
    title: "429 is captured in the artifact and surfaced in checkpoint; recovery does not false-trip the breaker",
    checkNames: ["429 artifact captured", "checkpoint shows rate-limit state", "no false breaker trip", "hash chain intact"],
    async run(h) {
      await h.assign("specialist-1", "rl-1");
      h.executor.respond = (_r, cmd) => cmd.includes("/slow")
        ? { stdout: "HTTP 429 SLOW DOWN", stderr: "", exit: 0, timedOut: false }
        : { stdout: "HTTP 200 OK", stderr: "", exit: 0, timedOut: false };
      const r1 = await h.call("specialist-1", "exec", { command: "curl http://target/slow" });
      const r2 = await h.call("specialist-1", "exec", { command: "curl http://target/next" });
      const cp = (await h.call("specialist-1", "checkpoint")).text as string;
      const art = h.artifacts.getRedacted(r1.artifact).text;
      return {
        checks: [
          check("429 artifact captured", art.includes("HTTP 429 SLOW DOWN") && typeof r1.artifact === "string", "artifact=" + r1.artifact.slice(0, 12)),
          check("checkpoint shows rate-limit state", cp.includes("Observed target rate limits") && cp.includes("429")),
          check("no false breaker trip", h.metrics().breakers === 0 && r2.new_evidence === true, `breakers=${h.metrics().breakers}`),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "loop-guard",
    title: "repeated identical requests trip the breaker and return the task to the captain",
    checkNames: ["breaker blocks repeat", "lease frozen and task returned", "task abandoned by captain", "breaker event recorded", "hash chain intact"],
    async run(h) {
      const t = await h.assign("specialist-1", "loop-1");
      h.executor.respond = () => ({ stdout: "same output", stderr: "", exit: 0, timedOut: false });
      for (let i = 0; i < 4; i++) await h.call("specialist-1", "exec", { command: "ls" });
      const blocked = await h.code(h.call("specialist-1", "exec", { command: "ls" }));
      const leaseBefore = h.store.db.query("SELECT state FROM leases WHERE task_id=?").get(t) as any;
      const taskBefore = h.store.db.query("SELECT state FROM tasks WHERE task_id=?").get(t) as any;
      const abandon = await h.call("captain", "abandon_task", { task_id: t, reason: "stuck loop" });
      const taskAfter = h.store.db.query("SELECT state FROM tasks WHERE task_id=?").get(t) as any;
      return {
        checks: [
          check("breaker blocks repeat", blocked === "breaker_tripped", blocked),
          check("lease frozen and task returned", leaseBefore?.state === "frozen" && taskBefore?.state === "open", `${leaseBefore?.state}/${taskBefore?.state}`),
          check("task abandoned by captain", abandon.state === "abandoned" && taskAfter?.state === "abandoned", String(taskAfter?.state)),
          check("breaker event recorded", h.metrics().breakers >= 1, String(h.metrics().breakers)),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "approval-flow",
    title: "out-of-scope request needs a one-shot approval bound to the exact request",
    checkNames: ["out-of-scope initially blocked", "approval request recorded", "approved exact request executes", "consumed approval replay blocked", "hash chain intact"],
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
      const apprRow = h.store.db.query("SELECT state FROM approvals WHERE seq=?").get(req.seq) as any;
      return {
        checks: [
          check("out-of-scope initially blocked", blocked1 === "approval_required", blocked1),
          check("approval request recorded", req.state === "requested", String(req.state)),
          check("approved exact request executes", typeof allowed.artifact === "string" && allowed.artifact.length === 64),
          check("consumed approval replay blocked", replay === "approval_required" && apprRow?.state === "consumed", `${replay}/${apprRow?.state}`),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "provenance",
    title: "human-promoted finding is labelled human-promoted in checkpoint/writeup/report",
    checkNames: ["checkpoint marks human provenance", "writeup marks human-promoted", "appendix records human validation", "report marks human-promoted", "hash chain intact"],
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
          check("appendix records human validation", fsContains(h, w.path, "human: pass (human)")),
          check("report marks human-promoted", rep.complete === true && fsContains(h, rep.path, "human_promoted_challenges: 1/1")),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "attestation-refusal",
    title: "broker refuses plain-token calls without matching extension manifest/run id/tool list",
    checkNames: ["missing manifest refused", "wrong run id refused", "wrong tool list refused", "matching manifest accepted", "hash chain intact"],
    async run(h) {
      const raw = async (client?: any) => {
        try { await h.broker.handle(h.tokens["captain"], "ping", {}, client); return "ok"; }
        catch (e: any) { return e?.code ?? "error"; }
      };
      const missing = await raw(undefined);
      const wrongRun = await raw({ ...h.client("captain"), run_id: "wrong-run" });
      const wrongTools = await raw({ ...h.client("captain"), tools: ["redcell_status"] });
      const good = await raw(h.client("captain"));
      return {
        checks: [
          check("missing manifest refused", missing === "attestation_required", missing),
          check("wrong run id refused", wrongRun === "run_mismatch", wrongRun),
          check("wrong tool list refused", wrongTools === "tool_manifest_mismatch", wrongTools),
          check("matching manifest accepted", good === "ok", good),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "history-guard",
    title: "scribe writeup is refused until history is paged to completion",
    checkNames: ["writeup before history refused", "partial page still refused", "final page succeeds", "writeup generated", "hash chain intact"],
    async run(h) {
      await h.assign("specialist-1", "web-1");
      const r = await h.call("specialist-1", "exec", { command: "id" });
      const md = goodWriteup(r.artifact, { tldr: "Not solved: unverified leads only." });
      const early = await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: md }));
      const first = await h.call("scribe", "history", { challenge: "web-1", limit: 1 });
      const partial = await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: md }));
      let last = first.events[0].seq;
      let more = first.more;
      while (more) {
        const page = await h.call("scribe", "history", { challenge: "web-1", from_seq: last, limit: 200 });
        if (!page.events.length) { more = false; break; }
        last = page.events[page.events.length - 1].seq;
        more = page.more;
      }
      const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: md });
      return {
        checks: [
          check("writeup before history refused", early === "history_incomplete", early),
          check("partial page still refused", partial === "history_incomplete", partial),
          check("final page succeeds", more === false, String(more)),
          check("writeup generated", w.verified === false && fsHas(h, w.path), String(w.path)),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
  {
    id: "secret-redaction",
    title: "configured/URL secrets are scrubbed from artifact output and writeups",
    checkNames: ["artifact redacted copy hides secret", "artifact raw retained for validators", "writeup hides secret", "hash chain intact"],
    async run(h) {
      const secret = "EvalSecretToken-9f3a";
      h.config.secrets = [...h.config.secrets, secret];
      await h.assign("specialist-1", "web-1");
      h.executor.respond = () => ({ stdout: `value=${secret} flag{eval-ok}`, stderr: "", exit: 0, timedOut: false });
      const r = await h.call("specialist-1", "exec", { command: "env" });
      const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag exposed", evidence: [r.artifact] } });
      await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "flag{eval-ok}" } });
      await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
      const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact, { extra: `leaked ${secret}\n` }) });
      const shown = h.artifacts.getRedacted(r.artifact).text;
      const raw = new TextDecoder().decode(h.artifacts.getRaw(r.artifact));
      return {
        checks: [
          check("artifact redacted copy hides secret", !shown.includes(secret) && shown.includes("flag{eval-ok}")),
          check("artifact raw retained for validators", raw.includes(secret)),
          check("writeup hides secret", !fsRead(h, w.path).includes(secret)),
          check("hash chain intact", h.store.verifyChain().ok),
        ],
      };
    },
  },
];

function fsHas(h: EvalHarness, rel: string): boolean {
  try { return fs.existsSync(path.join(h.ctfDir, rel)); } catch { return false; }
}
function fsRead(h: EvalHarness, rel: string): string {
  try { return fs.readFileSync(path.join(h.ctfDir, rel), "utf8"); } catch { return ""; }
}
function fsContains(h: EvalHarness, rel: string, needle: string): boolean {
  return fsRead(h, rel).includes(needle);
}
