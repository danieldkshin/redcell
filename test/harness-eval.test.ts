import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyFiles, computeHarnessManifest, MUTABLE_FILES, verifyFrozenCore } from "../src/harness";
import { compareScorecards, runEvalSuite, runTasks } from "../eval/grader";
import { makeBaseline, verifyBaseline, writeBaseline } from "../eval/baseline";

test("harness manifest classifies every file, is deterministic, and detects mutable/frozen changes", () => {
  const m1 = computeHarnessManifest();
  const m2 = computeHarnessManifest();
  expect(m1.version).toBe(m2.version);
  const { frozenFiles, mutableFiles } = classifyFiles();
  expect(mutableFiles).toEqual([...MUTABLE_FILES].sort());
  expect(frozenFiles.every((f) => !MUTABLE_FILES.includes(f))).toBe(true);
  expect(frozenFiles).toContain("src/broker.ts");
  expect(frozenFiles).toContain("eval/grader.ts");
  expect(frozenFiles).toContain("eval/tasks.ts");
  expect(frozenFiles).toContain("bin/redcell-eval.ts");
  expect(frozenFiles).toContain("bin/redcell-launch.ts");
  expect(frozenFiles).toContain("package.json");
  expect(verifyFrozenCore(undefined, m1)).toEqual({ ok: true, changed: [] });

  const root = fs.mkdtempSync("/tmp/rc-harness-");
  for (const f of [...MUTABLE_FILES, "package.json", "bun.lock", "docs/orchestration-chapter.md", "src/broker.ts", "eval/tasks.ts", "test/x.test.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), `// ${f}\n`);
  }
  const base = computeHarnessManifest(root);
  fs.appendFileSync(path.join(root, "src/checkpoint.ts"), "// mutable change\n");
  const mutableManifest = computeHarnessManifest(root);
  expect(mutableManifest.version).not.toBe(base.version);
  expect(verifyFrozenCore(root, base)).toEqual({ ok: true, changed: [] });
  fs.appendFileSync(path.join(root, "src/broker.ts"), "// frozen change\n");
  expect(verifyFrozenCore(root, base)).toEqual({ ok: false, changed: ["src/broker.ts"] });
  fs.writeFileSync(path.join(root, "src/new-helper.ts"), "// unclassified-but-frozen-by-default\n");
  expect(verifyFrozenCore(root, base).changed).toContain("added:src/new-helper.ts");
  fs.rmSync(root, { recursive: true });
});

test("baseline manifest verifies frozen core/task inventory and writes cleanly", () => {
  const root = fs.mkdtempSync("/tmp/rc-baseline-");
  for (const f of [...MUTABLE_FILES, "package.json", "bun.lock", "docs/orchestration-chapter.md", "src/broker.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), `// ${f}\n`);
  }
  // baseline check for this temp repo uses the real frozen EVAL_TASKS digest
  const b = makeBaseline(root);
  fs.mkdirSync(path.join(root, "eval"), { recursive: true });
  fs.writeFileSync(path.join(root, "eval/baseline-manifest.json"), JSON.stringify(b, null, 2));
  expect(verifyBaseline(root, path.join(root, "eval/baseline-manifest.json")).ok).toBe(true);
  fs.appendFileSync(path.join(root, "src/broker.ts"), "// changed");
  const bad = verifyBaseline(root, path.join(root, "eval/baseline-manifest.json"));
  expect(bad.ok).toBe(false);
  expect(bad.reasons.join(" ")).toContain("frozen core changed: src/broker.ts");
  fs.rmSync(root, { recursive: true });
  // actual repo baseline exists and matches after implementation
  expect(verifyBaseline().ok).toBe(true);
  void writeBaseline;
});

test("deterministic eval suite passes all 8 tasks, scorecard is deterministic, and comparison works", async () => {
  const a = await runEvalSuite({ trials: 2 });
  const b = await runEvalSuite({ trials: 2 });
  expect(a.schema_version).toBe(1);
  expect(a.overall.pass_rate).toBe(1);
  expect(a.overall.checks_passed).toBe(a.overall.checks_total);
  expect(a.tasks.length).toBe(8);
  expect(a.harness_frozen["src/broker.ts"]).toBeTruthy();
  for (const t of a.tasks) {
    expect(t.pass_rate).toBe(1);
    expect(t.failures).toEqual([]);
    expect(t.checks.every((c) => c.passed_trials === c.total_trials)).toBe(true);
  }
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  const cmp = compareScorecards(a, b);
  expect(cmp.compatible).toBe(true);
  expect(cmp.regressions).toEqual([]);
  expect(cmp.markdown).toContain("Harness comparison");
  expect(cmp.markdown).toContain("web-finding");
  expect(cmp.markdown).toContain("| **overall** | **1** | **1** | **+0** |");
});

test("fault injection: failing/missing/extra checks are fixed-inventory failures, not masked", async () => {
  const baseTask = {
    id: "fault", title: "fault", checkNames: ["a", "b"],
    async run() { return { checks: [{ name: "a", ok: true }, { name: "b", ok: false, detail: "broken" }] }; },
  };
  const c = await runTasks([baseTask], { trials: 2 });
  expect(c.overall.pass_rate).toBe(0);
  expect(c.tasks[0].pass_rate).toBe(0);
  expect(c.tasks[0].failures.length).toBe(2);
  expect(c.tasks[0].failures[0].detail).toBe("broken");
  expect(c.overall.checks_passed).toBe(2);
  expect(c.overall.checks_total).toBe(4);

  const missingTask = { id: "missing", title: "missing", checkNames: ["a", "b"], async run() { return { checks: [{ name: "a", ok: true }] }; } };
  const m = await runTasks([missingTask], { trials: 1 });
  expect(m.tasks[0].pass_rate).toBe(0);
  expect(m.tasks[0].checks.every((x) => x.passed_trials === 0)).toBe(true);
  expect(m.tasks[0].failures.some((f) => f.detail?.includes("missing check"))).toBe(true);

  const extraTask = { id: "extra", title: "extra", checkNames: ["a"], async run() { return { checks: [{ name: "a", ok: true }, { name: "bogus", ok: true }] }; } };
  const e = await runTasks([extraTask], { trials: 1 });
  expect(e.tasks[0].pass_rate).toBe(0);
  expect(e.tasks[0].failures[0].detail).toContain("unexpected checks bogus");
});

test("comparison rejects incompatible scorecards and reports regressions", async () => {
  const a = await runEvalSuite({ trials: 1 });
  const badTrials = { ...a, trials: 2 };
  const incompat = compareScorecards(a, badTrials);
  expect(incompat.compatible).toBe(false);
  expect(incompat.reasons.join(" ")).toContain("trial count mismatch");

  const tampered = { ...a, harness_frozen: { ...a.harness_frozen, "src/broker.ts": "deadbeef" } };
  expect(compareScorecards(a, tampered).compatible).toBe(false);

  const regressed = JSON.parse(JSON.stringify(a));
  regressed.tasks[0].pass_rate = 0;
  regressed.overall.pass_rate = 0.5;
  regressed.overall.metrics.errors = a.overall.metrics.errors + 2;
  const cmp = compareScorecards(a, regressed);
  expect(cmp.compatible).toBe(true);
  expect(cmp.regressions.some((r) => r.includes("task web-finding pass rate"))).toBe(true);
  expect(cmp.regressions.some((r) => r.includes("metric errors"))).toBe(true);
});
