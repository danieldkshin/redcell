// Harness version + frozen/mutable surface manifest for the Meta-Harness loop.
// Frozen security/oracle files must never be changed by a candidate harness;
// mutable files are the tuning surface (charters, tool docs, checkpoint/report UX, defaults).
import * as fs from "node:fs";
import * as path from "node:path";
import { canonical, sha256 } from "./hash";

export const FROZEN_FILES = [
  "src/broker.ts",
  "src/validators.ts",
  "src/validator-worker.ts",
  "src/kinds.ts",
  "src/attest.ts",
  "src/lock.ts",
  "src/server.ts",
  "src/store.ts",
  "src/artifacts.ts",
  "src/launch.ts",
  "src/hash.ts",
  "src/harness.ts",
  "eval/grader.ts",
  "eval/tasks.ts",
  "test/gate/gate.ts",
];

export const MUTABLE_FILES = [
  "extension/redcell.ts",
  "src/checkpoint.ts",
  "src/report.ts",
  "src/stitch.ts",
  "src/writeup.ts",
  "src/config.ts",
  "bin/redcell-launch.ts",
];

export interface HarnessManifest {
  version: string;
  frozen: Record<string, string>;
  mutable: Record<string, string>;
}

function fileHashes(root: string, files: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of files) {
    const f = path.join(root, rel);
    out[rel] = fs.existsSync(f) ? sha256(fs.readFileSync(f)) : "missing";
  }
  return out;
}

export function defaultRepoRoot(): string {
  return path.join(import.meta.dir, "..");
}

export function computeHarnessManifest(repoRoot = defaultRepoRoot()): HarnessManifest {
  const frozen = fileHashes(repoRoot, FROZEN_FILES);
  const mutable = fileHashes(repoRoot, MUTABLE_FILES);
  const version = sha256(canonical({ mutable }));
  return { version, frozen, mutable };
}

export function harnessVersion(repoRoot = defaultRepoRoot()): string {
  return computeHarnessManifest(repoRoot).version;
}

/** Fail closed if any frozen core/oracle file changed relative to a recorded manifest. */
export function verifyFrozenCore(repoRoot = defaultRepoRoot(), expected?: HarnessManifest): { ok: boolean; changed: string[] } {
  const current = computeHarnessManifest(repoRoot);
  if (!expected) return { ok: true, changed: [] };
  const changed = FROZEN_FILES.filter((f) => current.frozen[f] !== expected.frozen[f]);
  return { ok: changed.length === 0, changed };
}
