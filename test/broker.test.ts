import { expect, test } from "bun:test";
import { harness } from "./helpers";

test("wrong token and wrong-class kinds are rejected", async () => {
  const h = harness();
  expect(await h.code(h.broker.handle("nope", "ping"))).toBe("unauthorized");
  expect(await h.code(h.call("specialist-1", "post", { kind: "task", body: {} }))).toBe("forbidden_kind");
  expect(await h.code(h.call("captain", "post", { kind: "validation", body: {} }))).toBe("forbidden_kind"); // broker-only
  expect(await h.code(h.call("scribe", "post", { kind: "finding", body: {} }))).toBe("forbidden_kind");
});

test("captain task creates a lease; specialist events take the lease challenge", async () => {
  const h = harness();
  expect(await h.code(h.call("specialist-1", "post", { kind: "observation", body: { text: "x" } }))).toBe("no_lease");
  const t = await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "post", { kind: "observation", body: { text: "seen" } });
  const ev = h.store.events().find((e) => e.seq === r.seq)!;
  expect(ev.challenge).toBe("web-1");
  expect(ev.role).toBe("specialist-1");
  expect(t).toMatch(/^T\d+$/);
  // specialist-2 has no lease on it
  expect(await h.code(h.call("specialist-2", "post", { kind: "observation", body: { text: "x" } }))).toBe("no_lease");
  expect(h.store.verifyChain()).toEqual({ ok: true });
});

test("A1: a role cannot forge verified; verified only through a passing validator", async () => {
  const h = harness();
  await h.assign();
  const art = h.artifacts.put("uid=0(root) gid=0(root)", { task_id: "T1", challenge: "c1", role: "specialist-1" });
  // forged status field is rejected, evidence is mandatory
  expect(await h.code(h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce", evidence: [art], state: "verified" } }))).toBe("bad_event");
  expect(await h.code(h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce", evidence: [] } }))).toBe("evidence_required");
  expect(await h.code(h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce", evidence: ["0".repeat(64)] } }))).toBe("evidence_unknown");
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "rce as root", evidence: [art] } });
  expect(f.state).toBe("unverified");
  // the captain cannot verify by decision
  expect(await h.code(h.call("captain", "post", { kind: "decision", body: { ref: f.finding_id, ruling: "verify", reason: "trust me" } }))).toBe("bad_ruling");
  // wrong evidence, trivial pattern, failing pattern: stay unverified
  const other = h.artifacts.put("something else", { task_id: "T1", challenge: "c1", role: "x" });
  expect((await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: other, pattern: "uid=0(root)" } })).result).toBe("inconclusive");
  expect((await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: art, pattern: "ab" } })).result).toBe("inconclusive");
  expect((await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: art, pattern: "uid=1000" } })).result).toBe("fail");
  expect(h.store.db.query("SELECT state FROM findings WHERE id=?").get(f.finding_id)).toEqual({ state: "unverified" });
  expect(await h.code(h.call("captain", "validate", { finding_id: f.finding_id, validator: "agent_checker", params: { artifact: art } }))).toBe("ok"); // recorded inconclusive
  const v = await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: art, pattern: "uid=0(root)" } });
  expect(v.result).toBe("pass");
  expect(v.finding_state).toBe("verified");
  expect(await h.code(h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: art, pattern: "uid=0(root)" } }))).toBe("bad_state");
  expect(h.store.verifyChain()).toEqual({ ok: true });
});

test("regex validator is bounded by a timeout (catastrophic pattern)", async () => {
  const h = harness({ validatorTimeoutMs: 300 });
  await h.assign();
  const art = h.artifacts.put("a".repeat(120) + "!", { task_id: "T1", challenge: "c1", role: "x" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c", evidence: [art] } });
  const t0 = Date.now();
  const v = await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: art, pattern: "^(a+)+$", mode: "regex" } });
  expect(v.result).toBe("inconclusive");
  expect(Date.now() - t0).toBeLessThan(5000);
});

test("exec runs in scope, captures an artifact, and records attempt events", async () => {
  const h = harness({ allowlist: ["10.0.0.5"] });
  const t = await h.assign();
  const r = await h.call("specialist-1", "exec", { command: "id", targets: ["10.0.0.5"] });
  expect(r.output).toContain("out:id");
  expect(r.new_evidence).toBe(true);
  const kinds = h.store.events().map((e) => e.kind);
  expect(kinds).toEqual(expect.arrayContaining(["task", "lease", "dispatch", "attempt"]));
  expect(h.artifacts.exists(r.artifact)).toBe(true);
  expect(await h.code(h.call("captain", "exec", { command: "id" }))).toBe("forbidden");
  expect(t).toBe("T1");
});

test("A2: out-of-scope needs a one-shot approval bound to the exact request", async () => {
  const h = harness({ allowlist: ["10.0.0.5"] });
  const t = await h.assign();
  const args = { command: "nmap 10.9.9.9", targets: ["10.9.9.9"] };
  expect(await h.code(h.call("specialist-1", "exec", args))).toBe("approval_required");
  // compute the real request hash the way the broker does
  const { canonical } = await import("../src/hash");
  const rh = h.sha256(canonical({ task_id: t, command: args.command, targets: args.targets }));
  const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: rh, reason: "need to scan" } });
  expect(await h.code(h.call("specialist-1", "exec", args))).toBe("approval_required"); // still not approved
  await h.call("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "ok" } });
  // approval bound to this exact request: a different command is still blocked
  expect(await h.code(h.call("specialist-1", "exec", { command: "nmap -sV 10.9.9.9", targets: ["10.9.9.9"] }))).toBe("approval_required");
  expect(await h.code(h.call("specialist-1", "exec", args))).toBe("ok");
  // consumed: replay is rejected
  expect(await h.code(h.call("specialist-1", "exec", args))).toBe("approval_required");
});

test("approvals expire; human-required approvals cannot be granted by the captain", async () => {
  const h = harness({ approver: { outsideScope: "human", submission: "captain" } });
  const t = await h.assign();
  const { canonical } = await import("../src/hash");
  const rh = h.sha256(canonical({ task_id: t, command: "curl x", targets: ["evil"] }));
  const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "exec_out_of_scope", request_hash: rh, reason: "r" } });
  expect(await h.code(h.call("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "x" } }))).toBe("human_required");
  h.broker.adminDecideApproval(req.seq, true);
  h.clock.t += h.config.approvalTtlMs + 1;
  h.broker.tick();
  expect(await h.code(h.call("specialist-1", "exec", { command: "curl x", targets: ["evil"] }))).toBe("approval_required");
});

test("repeat breaker blocks the same request without new evidence, returns the task, escalates on the second trip", async () => {
  const h = harness();
  const t = await h.assign();
  h.executor.respond = () => ({ stdout: "same", stderr: "", exit: 0, timedOut: false });
  await h.call("specialist-1", "exec", { command: "ls" }); // new evidence, count reset
  await h.call("specialist-1", "exec", { command: "ls" }); // count 1
  await h.call("specialist-1", "exec", { command: "ls" }); // count 2
  await h.call("specialist-1", "exec", { command: "ls" }); // count 3
  expect(await h.code(h.call("specialist-1", "exec", { command: "ls" }))).toBe("breaker_tripped");
  expect(h.store.db.query("SELECT state FROM tasks WHERE task_id=?").get(t)).toEqual({ state: "open" });
  expect(await h.code(h.call("specialist-1", "exec", { command: "ls" }))).toBe("no_lease"); // lease frozen
  expect(h.notifier.msgs.length).toBe(0);
  // captain re-assigns the same task id via new task; trip again on that task id is separate, so force trips on same task
  h.store.db.query("UPDATE leases SET state='active' WHERE task_id=?").run(t);
  h.store.db.query("UPDATE tasks SET state='leased' WHERE task_id=?").run(t);
  expect(await h.code(h.call("specialist-1", "exec", { command: "ls" }))).toBe("breaker_tripped");
  expect(h.notifier.msgs.some((m) => m.includes("escalation"))).toBe(true);
  expect(h.store.events().some((e) => e.kind === "escalate")).toBe(true);
});

test("attempt cap trips the breaker", async () => {
  const h = harness({ attemptCap: 3, repeatCap: 99 });
  await h.assign();
  let n = 0;
  h.executor.respond = () => ({ stdout: "o" + n++, stderr: "", exit: 0, timedOut: false });
  for (let i = 0; i < 3; i++) await h.call("specialist-1", "exec", { command: "c" + i });
  expect(await h.code(h.call("specialist-1", "exec", { command: "c9" }))).toBe("breaker_tripped");
});

test("per-role rate cap and hourly budget", async () => {
  const h = harness({ roleRatePerMin: 5, budgetMsgsPerHour: 8 });
  for (let i = 0; i < 5; i++) await h.call("captain", "ping");
  expect(await h.code(h.call("captain", "ping"))).toBe("rate_limited");
  for (let i = 0; i < 3; i++) await h.call("specialist-1", "ping");
  expect(await h.code(h.call("specialist-2", "ping"))).toBe("halted"); // 8 msgs in the hour -> halt
  expect(h.broker.isHalted()).toBe(true);
  expect(await h.code(h.call("captain", "ping"))).toBe("halted");
});

test("leases renew on activity and lapse back to the captain", async () => {
  const h = harness();
  const t = await h.assign();
  h.clock.t += h.config.leaseMs - 1000;
  await h.call("specialist-1", "ping"); // renews
  h.clock.t += h.config.leaseMs - 1000;
  h.broker.tick();
  expect(h.store.db.query("SELECT state FROM leases WHERE task_id=?").get(t)).toEqual({ state: "active" });
  h.clock.t += 2000;
  h.broker.tick();
  expect(h.store.db.query("SELECT state FROM leases WHERE task_id=?").get(t)).toEqual({ state: "lapsed" });
  expect(h.store.db.query("SELECT state FROM tasks WHERE task_id=?").get(t)).toEqual({ state: "open" });
});

test("captain down: no new work, halt when no active leases remain; captain returning clears it", async () => {
  const h = harness();
  await h.assign();
  h.clock.t += h.config.captainSilenceMs + 1;
  await h.call("specialist-1", "ping"); // renews its lease so it stays active
  h.broker.tick();
  expect(h.notifier.msgs.some((m) => m.includes("captain down"))).toBe(true);
  expect(h.broker.isHalted()).toBe(false); // lease still active
  await h.call("captain", "ping"); // captain returns
  expect((await h.call("captain", "ping")).captain_down).toBe(false);
  // go silent again, let leases lapse -> halt
  h.clock.t += h.config.captainSilenceMs + 1;
  h.broker.tick(); // captain down again, lease still active (renewed at ping time)
  h.clock.t += h.config.leaseMs + 1;
  h.broker.tick();
  expect(h.broker.isHalted()).toBe(true);
});

test("crash recovery: a dispatch with no recorded result becomes uncertain and is not retried", async () => {
  const h = harness();
  const t = await h.assign();
  h.executor.respond = () => new Promise(() => {}); // never returns: simulates a crash mid-run
  void h.call("specialist-1", "exec", { command: "slow" }).catch(() => {});
  await Bun.sleep(20);
  expect(h.store.db.query("SELECT state FROM dispatches").get()).toEqual({ state: "dispatched" });
  const n = h.broker.recover();
  expect(n).toBe(1);
  expect(h.store.db.query("SELECT state FROM dispatches").get()).toEqual({ state: "uncertain" });
  const att = h.store.events().filter((e) => e.kind === "attempt").map((e) => JSON.parse(e.body));
  expect(att.at(-1).state).toBe("uncertain");
  expect(h.executor.calls.length).toBe(1); // never auto-retried
  expect(t).toBe("T1");
});

test("artifacts: raw kept for validators, redacted copy scrubs our secrets only; display truncation is visible; cap enforced", async () => {
  const h = harness({ secrets: ["SECRET-TOKEN-123"], artifactCapBytes: 500 });
  await h.assign();
  h.executor.respond = () => ({ stdout: "flag{abc} key=SECRET-TOKEN-123", stderr: "", exit: 0, timedOut: false });
  const r = await h.call("specialist-1", "exec", { command: "env" });
  expect(r.output).not.toContain("SECRET-TOKEN-123");
  expect(r.output).toContain("flag{abc}"); // target/challenge data untouched
  expect(new TextDecoder().decode(h.artifacts.getRaw(r.artifact))).toContain("SECRET-TOKEN-123");
  // roles cannot write artifacts: there is no op for it
  expect(await h.code(h.call("specialist-1", "artifact.put", { data: "x" }))).toBe("bad_op");
  // cap
  h.executor.respond = () => ({ stdout: "x".repeat(600), stderr: "", exit: 0, timedOut: false });
  expect(await h.code(h.call("specialist-1", "exec", { command: "big" }))).toBe("cap_reached");
  expect(h.store.events().some((e) => e.kind === "cap_hit")).toBe(true);
  expect(h.store.db.query("SELECT state FROM dispatches ORDER BY seq DESC").get()).toEqual({ state: "uncertain" });
});

test("display truncation is visible", async () => {
  const h = harness();
  await h.assign();
  h.executor.respond = () => ({ stdout: "y".repeat(20000), stderr: "", exit: 0, timedOut: false });
  const r = await h.call("specialist-1", "exec", { command: "big" });
  expect(r.truncated).toBe(true);
  expect(r.output).toContain("TRUNCATED");
});

test("submissions always need an approved request and are checked by submission_result", async () => {
  const submitter = { submit: async (v: string) => (v === "flag{ok}" ? "RESULT: correct" : "RESULT: wrong") };
  const h = harness({ submissionAccept: "RESULT: correct" }, submitter);
  const t = await h.assign();
  const val = h.artifacts.put("flag{ok}", { task_id: t, challenge: "c1", role: "specialist-1" });
  expect(await h.code(h.call("specialist-1", "submit", { value_ref: val }))).toBe("approval_required");
  const { canonical } = await import("../src/hash");
  const rh = h.sha256(canonical({ task_id: t, value_ref: val, kind: "submit" }));
  const req = await h.call("specialist-1", "post", { kind: "approval-request", body: { action: "submit", request_hash: rh, reason: "found it" } });
  await h.call("captain", "post", { kind: "decision", body: { ref: req.seq, ruling: "approve", reason: "ok" } });
  const r = await h.call("specialist-1", "submit", { value_ref: val });
  expect(await h.code(h.call("specialist-1", "submit", { value_ref: val }))).toBe("approval_required"); // consumed
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag ok", evidence: [r.artifact] } });
  const v = await h.call("captain", "validate", { finding_id: f.finding_id, validator: "submission_result", params: { artifact: r.artifact, accept: "wrong" } });
  expect(v.result).toBe("pass"); // accept literal comes from config, not from the role
  expect(v.finding_state).toBe("verified");
});

test("kill: revokes tokens, halts, asks the executor to stop sandboxes, records the event", async () => {
  const h = harness();
  await h.assign();
  const res = await h.broker.adminKill("test");
  expect(res.stopped).toEqual(["c1"]);
  expect(h.executor.killed).toBe(true);
  expect(await h.code(h.call("captain", "ping"))).toBe("halted");
  expect(h.store.events().some((e) => e.kind === "kill")).toBe(true);
  expect(h.store.getMeta("token_hashes")).toBe("{}");
  expect(h.store.verifyChain()).toEqual({ ok: true });
});

test("human promotion of an unverified finding is recorded as a human validation", async () => {
  const h = harness();
  await h.assign();
  const art = h.artifacts.put("x data here", { task_id: "T1", challenge: "c1", role: "x" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c", evidence: [art] } });
  h.broker.adminPromote(f.finding_id, "checked by hand");
  expect(h.store.db.query("SELECT state FROM findings WHERE id=?").get(f.finding_id)).toEqual({ state: "verified" });
  const ev = h.store.events().filter((e) => e.kind === "validation").at(-1)!;
  expect(ev.role).toBe("human");
});
