import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { computeHarnessManifest, FROZEN_FILES, MUTABLE_FILES, verifyFrozenCore } from "../src/harness";
import { compareScorecards, runEvalSuite } from "../eval/grader";

test("harness manifest is deterministic, covers frozen+mutable surfaces, and detects frozen tampering", () => {
  const m1 = computeHarnessManifest();
  const m2 = computeHarnessManifest();
  expect(m1.version).toBe(m2.version);
  expect(Object.keys(m1.frozen).sort()).toEqual([...FROZEN_FILES].sort());
  expect(Object.keys(m1.mutable).sort()).toEqual([...MUTABLE_FILES].sort());
  expect(verifyFrozenCore(undefined, m1)).toEqual({ ok: true, changed: [] });

  const root = fs.mkdtempSync("/tmp/rc-harness-");
  for (const f of [...FROZEN_FILES, ...MUTABLE_FILES]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), `// ${f}\n`);
  }
  const base = computeHarnessManifest(root);
  fs.appendFileSync(path.join(root, "src/checkpoint.ts"), "// mutable change\n");
  const mutableManifest = computeHarnessManifest(root);
  expect(mutableManifest.version).not.toBe(base.version);
  expect(verifyFrozenCore(root, base)).toEqual({ ok: true, changed: [] });
  fs.appendFileSync(path.join(root, "src/broker.ts"), "// frozen change\n");
  const tampered = computeHarnessManifest(root);
  expect(verifyFrozenCore(root, base)).toEqual({ ok: false, changed: ["src/broker.ts"] });
  fs.rmSync(root, { recursive: true });
});

test("deterministic eval suite passes current harness and scorecard comparison works", async () => {
  const a = await runEvalSuite({ trials: 2 });
  const b = await runEvalSuite({ trials: 2 });
  expect(a.overall.pass_rate).toBe(1);
  expect(a.overall.checks_passed).toBe(a.overall.checks_total);
  expect(a.tasks.length).toBe(5);
  for (const t of a.tasks) {
    expect(t.pass_rate).toBe(1);
    expect(t.checks.every((c) => c.passed_trials === c.total_trials)).toBe(true);
  }
  // scorecard content is deterministic across runs
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  const cmp = compareScorecards(a, b);
  expect(cmp).toContain("Harness comparison");
  expect(cmp).toContain("web-finding");
  expect(cmp).toContain("| **overall** | **1** | **1** | **+0** |");
});
