import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { defaultConfig, mergeConfig, preflightBriefIssues } from "../src/config";
import { goodWriteup, harness } from "./helpers";

test("preflight brief gate requires full context, goal pattern, reviewed media, and bounds", () => {
  const base = defaultConfig("2026-11-holiday-hack-challenge");
  expect(preflightBriefIssues(base).length).toBeGreaterThan(0);
  const cfg = mergeConfig(base, {
    challenge: "5n4ck3y",
    allowlist: [{ host: "snackey.example", port: 443 }] as any,
    taskDescription: "Challenge: 5n4ck3y. Full challenge description and ticket text. Target: https://snackey.example/?id=12345678-1234-1234-1234-123456789abc with maintenance console details.",
    goalPattern: '"action":"vend"',
    goalSamples: [{ text: '{"action":"vend"}', expect: true }, { text: '{"action":"flag"}', expect: false }],
    mediaReviewed: true,
    candidateCap: 5,
    heartbeatMs: 30000,
  });
  expect(preflightBriefIssues(cfg, { challenge: "5n4ck3y" })).toEqual([]);
  expect(preflightBriefIssues(cfg, { challenge: "termSnackey" })).toContain('launch challenge "termSnackey" does not match configured challenge "5n4ck3y"');
});

test("challenge slug is pinned; goal-level completion gates verified writeups; duplicate findings are suppressed", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-retro-");
  const h = harness({ ctfDir: dir, event: "hh-test", challenge: "5n4ck3y", goalPattern: '"action":"vend"' });
  expect(await h.code(h.call("captain", "post", { kind: "task", body: { goal: "g", assignee: "specialist-1", challenge: "termSnackey" } }))).toBe("challenge_mismatch");
  await h.assign("specialist-1", "5n4ck3y");
  const r1 = await h.call("specialist-1", "exec", { command: "echo recon" });
  const f1 = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "recon only", evidence: [r1.artifact] } });
  await h.call("captain", "validate", { finding_id: f1.finding_id, validator: "output_match", params: { artifact: r1.artifact, pattern: "out:echo" } });
  const dup = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "recon only", evidence: [r1.artifact] } });
  expect(dup.duplicate).toBe(true);
  expect(dup.finding_id).toBe(f1.finding_id);
  await h.call("scribe", "history", { challenge: "5n4ck3y", limit: 200 });
  const w1 = await h.call("scribe", "write_writeup", { challenge: "5n4ck3y", markdown: goodWriteup(r1.artifact, { tldr: "Not solved: only recon evidence was validated." }) });
  expect(w1.verified).toBe(false);
  expect(fs.readFileSync(`${fs.realpathSync(dir)}/${w1.path}`, "utf8")).toContain("| Status | NOT verified (see Appendix A) |");

  h.executor.respond = () => ({ stdout: '{"ok":true,"action":"vend"}', stderr: "", exit: 0, timedOut: false });
  const r2 = await h.call("specialist-1", "exec", { command: "curl /api/panel/code" });
  const f2 = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "vend achieved", evidence: [r2.artifact] } });
  await h.call("captain", "validate", { finding_id: f2.finding_id, validator: "output_match", params: { artifact: r2.artifact, pattern: '"action":"vend"' } });
  await h.call("scribe", "history", { challenge: "5n4ck3y", limit: 200 });
  const w2 = await h.call("scribe", "write_writeup", { challenge: "5n4ck3y", markdown: goodWriteup(r2.artifact) });
  expect(w2.verified).toBe(true);
  expect(fs.readFileSync(`${fs.realpathSync(dir)}/${w2.path}`, "utf8")).toContain("| Status | solved, validator-verified |");
  fs.rmSync(dir, { recursive: true });
});

test("escalations, operator notes/progress, heartbeat, candidate cap, and total-wall timing are recorded", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-retro-");
  const h = harness({ ctfDir: dir, event: "hh-test", candidateCap: 2, heartbeatMs: 30000, repeatCap: 0, firstLaunchedAt: 900_000 });
  await h.assign("specialist-1", "web-1");
  const esc = await h.call("specialist-1", "post", { kind: "escalation", body: { kind: "unreadable_media", reason: "cannot read screenshot; need transcription" } });
  expect(esc.seq).toBeGreaterThan(0);
  expect(h.notifier.msgs.some((m) => m.includes("redcell escalation"))).toBe(true);
  const note = h.broker.adminNote("operator relayed challenge text");
  expect(note.logged).toBe(true);
  h.clock.t = 1_030_000;
  h.broker.tick();
  const progress = h.broker.adminProgress();
  expect(progress.escalations.count).toBeGreaterThanOrEqual(1);
  expect(progress.operator_interventions).toBeGreaterThanOrEqual(1);
  expect(progress.last_heartbeat).toBeTruthy();

  h.executor.respond = () => ({ stdout: '{"ok":false,"action":"deny","message":"INVALID CODE"}', stderr: "", exit: 0, timedOut: false });
  await h.call("specialist-1", "exec", { command: "curl candidate-1" });
  expect(await h.code(h.call("specialist-1", "exec", { command: "curl candidate-2" }))).toBe("breaker_tripped");
  const events = h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) }));
  expect(events.some((e) => e.kind === "breaker" && e.b.breaker === "candidate_cap")).toBe(true);
  expect(events.some((e) => e.kind === "escalate" && /candidate/.test(e.b.reason))).toBe(true);

  // Total wall uses firstLaunchedAt while time_to_solve uses challenge activity start.
  const h2 = harness({ ctfDir: dir, event: "hh-test", firstLaunchedAt: 900_000 });
  await h2.assign("specialist-1", "web-1");
  h2.clock.t = 1_001_000;
  const r = await h2.call("specialist-1", "exec", { command: "id" });
  h2.clock.t = 1_005_000;
  const f = await h2.call("specialist-1", "post", { kind: "finding", body: { claim: "id", evidence: [r.artifact] } });
  await h2.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "out:id" } });
  await h2.call("scribe", "history", { challenge: "web-1", limit: 200 });
  const w = await h2.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact) });
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${w.path}`, "utf8");
  expect(text).toContain("total_wall_ms: 105000");
  expect(text).toContain("| Total wall (first launch) | 1.8 min |");
  fs.rmSync(dir, { recursive: true });
});

test("goal verification auto-stops other active branches on the same challenge", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-retro-");
  const h = harness({ ctfDir: dir, event: "hh-test", goalPattern: '"action":"vend"' });
  const t1 = await h.assign("specialist-1", "web-1");
  const t2 = await h.assign("specialist-2", "web-1");
  h.executor.respond = () => ({ stdout: '{"ok":true,"action":"vend"}', stderr: "", exit: 0, timedOut: false });
  const r = await h.call("specialist-2", "exec", { task_id: t2, command: "curl vend" });
  const f = await h.call("specialist-2", "post", { kind: "finding", body: { claim: "vend achieved", evidence: [r.artifact] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: '"action":"vend"' } });
  const tasks = h.broker.adminStatus().tasks as any[];
  expect(tasks.find((t) => t.task_id === t1).state).toBe("abandoned");
  expect(tasks.find((t) => t.task_id === t2).state).toBe("leased");
  const events = h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) }));
  expect(events.some((e) => e.kind === "task_state" && e.b.task_id === t1 && /goal_verified/.test(e.b.reason))).toBe(true);
  expect(events.some((e) => e.kind === "state_change" && e.b.what === "goal_verified")).toBe(true);
  fs.rmSync(dir, { recursive: true });
});

test("human confirm-goal is a first-class event and unblocks a missed goalPattern", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-retro-");
  const h = harness({ ctfDir: dir, event: "hh-test", challenge: "web-1", goalPattern: '"never-matches"' });
  await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "exec", { command: "curl goal" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "goal achieved", evidence: [r.artifact] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "out:curl" } });
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  const w1 = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact, { tldr: "Not solved: regex missed goal." }) });
  expect(w1.verified).toBe(false);
  const c = h.broker.adminConfirmGoal("user confirmed green checkmark");
  expect(c.goal_verified).toBe(true);
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  const w2 = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(r.artifact) });
  expect(w2.verified).toBe(true);
  const events = h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) }));
  expect(events.some((e) => e.role === "human" && e.kind === "validation" && /green checkmark/.test(String(e.b.receipt?.reason)))).toBe(true);
  expect(events.some((e) => e.kind === "state_change" && e.b.what === "goal_verified" && /human-confirmed/.test(e.b.detail))).toBe(true);
  fs.rmSync(dir, { recursive: true });
});

test("finding epistemics require confidence rationale below high and render in report; approval request redacts secrets", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-epi-");
  const h = harness({ ctfDir: dir, event: "hh-test", challenge: "web-1" });
  await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "exec", { command: "echo hi" });
  expect(await h.code(h.call("specialist-1", "post", { kind: "finding", body: { claim: "x", evidence: [r.artifact], confidence: "low" } }))).toBe("confidence_rationale_required");
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "x", evidence: [r.artifact], confidence: "medium", confidence_rationale: "one sample", counterevidence: "not yet tried other path", severity_change_conditions: "would drop if 403" } });
  expect(f.finding_id).toBeGreaterThan(0);
  const u = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: "a".repeat(64), reason: "token=abc" } });
  expect(u.seq).toBeGreaterThan(0);
  const events = h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) }));
  const req = events.find((e) => e.kind === "approval-request");
  expect(req?.b.reason).toBe("token=abc");
  const cp = await h.call("specialist-1", "checkpoint", { challenge: "web-1" });
  expect(cp.text).toContain("counterevidence=not yet tried other path");
  fs.rmSync(dir, { recursive: true });
});

test("preflight rejects goalPattern that matches placeholder text (ehe{...})", () => {
  const cfg = mergeConfig(defaultConfig("2026-12-operacion-carbon"), {
    challenge: "la-mesa-de-incidencias",
    allowlist: [{ host: "retos.example", port: 443 }] as any,
    taskDescription: "Challenge la-mesa-de-incidencias full description text with host retos.example and enough detail about the service desk and seal.",
    goalPattern: "ehe\\{[^}]+\\}",
    goalPatternMode: "regex",
    goalSamples: [{ text: "ehe{80ce2b6b9a88}", expect: true }, { text: "no flag here", expect: false }],
    mediaReviewed: true,
    candidateCap: 5,
    heartbeatMs: 30000,
  });
  const issues = preflightBriefIssues(cfg, { challenge: "la-mesa-de-incidencias" });
  expect(issues.some((i) => /placeholder/.test(i))).toBe(true);
  // structural guard: any prefix or bracket shape is caught without a list of flag formats
  for (const bad of ["ehe\\{[^}]+\\}", "qzk\\{[^}]+\\}", "[A-Za-z]+\\{[^}]+\\}"]) {
    const c2 = mergeConfig(cfg, { goalPattern: bad, goalPatternMode: "regex", goalSamples: [{ text: "qzk{80ce2b6b9a88}", expect: true }, { text: "no flag here", expect: false }] });
    expect(preflightBriefIssues(c2, { challenge: "la-mesa-de-incidencias" }).some((i) => /placeholder/.test(i))).toBe(true);
  }
  const strict = mergeConfig(cfg, {
    goalPattern: "ehe\\{[a-f0-9]{12}\\}",
    goalSamples: [{ text: "ehe{80ce2b6b9a88}", expect: true }, { text: "ehe{...}", expect: false }],
  });
  expect(preflightBriefIssues(strict, { challenge: "la-mesa-de-incidencias" })).toEqual([]);
});

test("goal verification ignores placeholder ehe{...} matches; real flag latches and operator can unverify; bad artifact receipt lists allowed evidence", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-retro-");
  const h = harness({ ctfDir: dir, event: "hh-test", challenge: "web-1", goalPattern: "ehe\\{[^}]+\\}", goalPatternMode: "regex" });
  await h.assign("specialist-1", "web-1");
  const r1 = await h.call("specialist-1", "exec", { command: "echo 'literal example ehe{...} in the page'" });
  const f1 = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "recon mentions placeholder ehe{...}", evidence: [r1.artifact] } });

  // wrong artifact: receipt tells the caller which hashes are allowed
  const wrong = "0".repeat(64);
  const bad = await h.call("captain", "validate", { finding_id: f1.finding_id, validator: "output_match", params: { artifact: wrong, pattern: "ehe{...}" } });
  expect(bad.result).toBe("inconclusive");
  const badEv = h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) })).filter((e) => e.kind === "validation" && e.b.finding_id === f1.finding_id).at(-1)!;
  expect(badEv.b.receipt.attempted_artifact).toBe(wrong);
  expect(badEv.b.receipt.allowed_evidence).toContain(r1.artifact);

  // placeholder match must NOT verify the goal
  const pass1 = await h.call("captain", "validate", { finding_id: f1.finding_id, validator: "output_match", params: { artifact: r1.artifact, pattern: "ehe{...}" } });
  expect(pass1.result).toBe("pass");
  expect(h.store.getMeta("goal_verified:web-1")).toBeNull();
  expect(h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) })).some((e) => e.kind === "state_change" && e.b.what === "goal_verified")).toBe(false);

  // a real flag match latches goal_verified
  const r2 = await h.call("specialist-1", "exec", { command: "echo 'SELLO ehe{80ce2b6b9a88}'" });
  const f2 = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag captured", evidence: [r2.artifact] } });
  const pass2 = await h.call("captain", "validate", { finding_id: f2.finding_id, validator: "output_match", params: { artifact: r2.artifact, pattern: "ehe{80ce2b6b9a88}" } });
  expect(pass2.result).toBe("pass");
  expect(h.store.getMeta("goal_verified:web-1")).toBeTruthy();
  expect(h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) })).some((e) => e.kind === "state_change" && e.b.what === "goal_verified" && e.b.detail === `finding:${f2.finding_id}`)).toBe(true);

  // operator rollback clears the latch with an audit event and reopens the challenge
  const un = h.broker.adminUnverifyGoal("placeholder false positive");
  expect(un.goal_verified).toBe(false);
  expect(h.store.getMeta("goal_verified:web-1")).toBeNull();
  expect(h.store.events().map((e) => ({ ...e, b: JSON.parse(e.body) })).some((e) => e.kind === "state_change" && e.b.what === "goal_unverified")).toBe(true);
  fs.rmSync(dir, { recursive: true });
});
