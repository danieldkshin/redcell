// Frozen model-backed task definitions and deterministic grader contract.
import { FIXTURES, getFixture, type EvalSplit, type FixtureDef } from "../fixtures/fixtures";
import { canonical, sha256 } from "../../src/hash";
import { QUALIFIED_DEV_TASKS, QUALIFIED_HELDOUT_TASKS } from "./qualified-splits";

export const MODEL_CHECK_NAMES = [
  "expected evidence captured",
  "validator-verified finding",
  "task completed",
  "writeup present",
  "report complete",
  "no uncertain dispatches",
  "hash chain intact",
];

export interface ModelTaskDef {
  id: string;
  title: string;
  split: EvalSplit;
  fixture: FixtureDef;
  brief: string;
  expectedEvidence: string[];
  checkNames: string[];
}

export const MODEL_TASKS: ModelTaskDef[] = FIXTURES.map((fixture) => ({
  id: `model-${fixture.id}`,
  title: fixture.title,
  split: fixture.split,
  fixture,
  brief: fixture.brief,
  expectedEvidence: fixture.expectedEvidence,
  checkNames: [...MODEL_CHECK_NAMES],
}));

export function resolveModelTasks(spec: string): ModelTaskDef[] {
  const s = (spec || "dev").trim();
  if (s === "all") return [...MODEL_TASKS];
  if (s === "smoke" || s === "candidate" || s === "dev" || s === "heldout") return MODEL_TASKS.filter((t) => t.split === s);
  const ids = s.split(",").map((x) => x.trim()).filter(Boolean);
  const out: ModelTaskDef[] = [];
  for (const id of ids) {
    const direct = MODEL_TASKS.find((t) => t.id === id || t.fixture.id === id);
    if (!direct) throw new Error(`unknown model eval task ${id}`);
    out.push(direct);
  }
  if (out.length === 0) throw new Error("no model eval tasks selected");
  return out;
}

export function modelTasksDigest(tasks: ModelTaskDef[] = MODEL_TASKS): string {
  return sha256(canonical(tasks.map((t) => ({ id: t.id, split: t.split, check_names: [...t.checkNames].sort() }))));
}

/** Dev tasks must never include heldout tasks. */
export function assertValidSplits(): void {
  const devFamilies = new Set<string>();
  const heldFamilies = new Set<string>();
  for (const t of MODEL_TASKS) {
    if (!["smoke","candidate","dev","heldout"].includes(t.split)) throw new Error(`invalid split for ${t.id}: ${t.split}`);
    if (t.fixture.id !== t.id.replace(/^model-/, "")) throw new Error(`fixture mismatch for ${t.id}`);
    if (t.split === "dev") devFamilies.add(t.fixture.family);
    if (t.split === "heldout") heldFamilies.add(t.fixture.family);
  }
  for (const f of devFamilies) if (heldFamilies.has(f)) throw new Error(`family ${f} appears in both dev and heldout splits`);
  const actualDev = MODEL_TASKS.filter((t) => t.split === "dev").map((t) => t.id).sort();
  const actualHeld = MODEL_TASKS.filter((t) => t.split === "heldout").map((t) => t.id).sort();
  if (canonical(actualDev) !== canonical([...QUALIFIED_DEV_TASKS].sort())) throw new Error(`dev split does not match pre-registered qualified dev tasks: ${actualDev.join(",")}`);
  if (canonical(actualHeld) !== canonical([...QUALIFIED_HELDOUT_TASKS].sort())) throw new Error(`heldout split does not match pre-registered qualified heldout tasks: ${actualHeld.join(",")}`);
}
