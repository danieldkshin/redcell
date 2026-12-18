import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { goodWriteup, harness } from "./helpers";

const summary = `## Overview
A secret file was exposed.

## Key findings
- A secret file was readable without authentication. [challenge:web-1]

## Recommendations
- Require authentication on the secret path.
`;

test("writeup and report record broker timing: started, first task, solved, time to solve, elapsed", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-timing-");
  const h = harness({ ctfDir: dir, event: "hh-test" });
  await h.assign("specialist-1", "web-1");
  h.clock.t = 1_001_000;
  const r = await h.call("specialist-1", "exec", { command: "wget -qO- http://target/flag" });
  h.clock.t = 1_002_000;
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag exposed", evidence: [r.artifact] } });
  h.clock.t = 1_005_000;
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "out:wget" } });
  await h.call("specialist-1", "complete_task", {});
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  h.clock.t = 1_008_000;
  const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact) });
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${w.path}`, "utf8");
  expect(text).toContain(`run_id: ${h.broker.runId}`);
  expect(text).toContain('started_at: "1970-01-01T00:16:40.000Z"');
  expect(text).toContain('first_task_at: "1970-01-01T00:16:40.000Z"');
  expect(text).toContain('solved_at: "1970-01-01T00:16:45.000Z"');
  expect(text).toContain("time_to_solve_ms: 5000");
  expect(text).toContain("elapsed_ms: 5000");
  expect(text).toContain("timing_source: broker");
  expect(text).toContain("| Time to solve | 5.0 s |");
  expect(text).toContain("| Time to solve | 5.0 s (5000 ms) |");
  expect(text).toContain("| Timing source | broker |");

  h.clock.t = 1_010_000;
  const rep = await h.call("scribe", "write_report", { markdown: summary });
  const rtext = fs.readFileSync(`${fs.realpathSync(dir)}/${rep.path}`, "utf8");
  expect(rtext).toContain("| [web-1](#web-1) | solved, validator-verified | 5.0 s |");
  expect(rtext).toContain("| Timing coverage | 1/1 writeups have solve timings (frontmatter) |");
  expect(rtext).toContain("| Time to solve (recorded) | web-1: 5.0 s (total wall 5.0 s) |");
  fs.rmSync(dir, { recursive: true });
});

test("unverified writeup has activity timing but no solve time", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-timing-");
  const h = harness({ ctfDir: dir, event: "hh-test" });
  await h.assign("specialist-1", "web-1");
  h.clock.t = 1_003_000;
  const r = await h.call("specialist-1", "exec", { command: "id" });
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  h.clock.t = 1_004_000;
  const w = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact, { tldr: "Not solved: unverified only." }) });
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${w.path}`, "utf8");
  expect(text).toContain("| Time to solve | not solved |");
  expect(text).toContain("timing_source: broker");
  expect(text).not.toContain("solved_at:");
  expect(text).not.toContain("time_to_solve_ms:");
  expect(text).toContain("elapsed_ms: 3000");
  fs.rmSync(dir, { recursive: true });
});
