// Harness version + frozen/mutable surface manifest for the Meta-Harness loop.
// Everything under src/, bin/, eval/, extension/, test/ (plus package/bun.lock/chapter)
// is frozen by default; only explicitly listed mutable files may be tuned by a candidate.
// Missing or unclassified files fail closed.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { canonical, sha256 } from "./hash";

export const MUTABLE_FILES = [
  "extension/redcell.ts",
  "src/checkpoint.ts",
  "src/report.ts",
  "src/stitch.ts",
  "src/writeup.ts",
  "src/config.ts",
];

const ENUM_DIRS = ["src", "bin", "eval", "extension", "test"];
const EXTRA_FROZEN = ["package.json", "bun.lock", "docs/orchestration-chapter.md"];
const EXCLUDE_FROM_MANIFEST = new Set(["eval/baseline-manifest.json"]);

export interface HarnessManifest {
  version: string;
  mutable_version: string;
  frozen: Record<string, string>;
  mutable: Record<string, string>;
  git: { commit: string | null; dirty: boolean | null };
}

function walk(root: string, relDir: string, out: string[]): void {
  const abs = path.join(root, relDir);
  if (!fs.existsSync(abs)) return;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const rel = path.join(relDir, ent.name);
    if (ent.isDirectory()) walk(root, rel, out);
    else if (ent.isFile()) out.push(rel.split(path.sep).join("/"));
  }
}

export function classifyFiles(repoRoot = defaultRepoRoot()): { frozenFiles: string[]; mutableFiles: string[] } {
  const found: string[] = [];
  for (const d of ENUM_DIRS) walk(repoRoot, d, found);
  for (const f of EXTRA_FROZEN) {
    if (!fs.existsSync(path.join(repoRoot, f))) throw new Error(`harness manifest: missing classified file ${f}`);
    found.push(f);
  }
  const unique = [...new Set(found)].filter((f) => !EXCLUDE_FROM_MANIFEST.has(f)).sort();
  for (const m of MUTABLE_FILES) if (!unique.includes(m)) throw new Error(`harness manifest: missing mutable file ${m}`);
  const mutable = new Set(MUTABLE_FILES);
  const frozenFiles = unique.filter((f) => !mutable.has(f));
  return { frozenFiles, mutableFiles: [...MUTABLE_FILES].sort() };
}

export function defaultRepoRoot(): string {
  return path.join(import.meta.dir, "..");
}

function gitInfo(root: string): { commit: string | null; dirty: boolean | null } {
  const c = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  if (c.status !== 0) return { commit: null, dirty: null };
  const s = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" });
  return { commit: c.stdout.trim() || null, dirty: s.status === 0 ? s.stdout.trim().length > 0 : null };
}

export function computeHarnessManifest(repoRoot = defaultRepoRoot()): HarnessManifest {
  const { frozenFiles, mutableFiles } = classifyFiles(repoRoot);
  const frozen: Record<string, string> = {};
  const mutable: Record<string, string> = {};
  for (const rel of frozenFiles) {
    const f = path.join(repoRoot, rel);
    if (!fs.existsSync(f)) throw new Error(`harness manifest: frozen file missing: ${rel}`);
    frozen[rel] = sha256(fs.readFileSync(f));
  }
  for (const rel of mutableFiles) {
    const f = path.join(repoRoot, rel);
    if (!fs.existsSync(f)) throw new Error(`harness manifest: mutable file missing: ${rel}`);
    mutable[rel] = sha256(fs.readFileSync(f));
  }
  const mutable_version = sha256(canonical(mutable));
  const version = sha256(canonical({ frozen, mutable }));
  return { version, mutable_version, frozen, mutable, git: gitInfo(repoRoot) };
}

export function harnessVersion(repoRoot = defaultRepoRoot()): string {
  return computeHarnessManifest(repoRoot).version;
}

/** Fail closed if any frozen core/oracle file changed, was added, or removed relative to a baseline. */
export function verifyFrozenCore(repoRoot = defaultRepoRoot(), expected?: Pick<HarnessManifest, "frozen">): { ok: boolean; changed: string[] } {
  if (!expected) return { ok: true, changed: [] };
  const current = computeHarnessManifest(repoRoot);
  const changed: string[] = [];
  const allKeys = new Set([...Object.keys(expected.frozen), ...Object.keys(current.frozen)]);
  for (const f of [...allKeys].sort()) {
    const a = expected.frozen[f];
    const b = current.frozen[f];
    if (a === undefined) changed.push(`added:${f}`);
    else if (b === undefined) changed.push(`removed:${f}`);
    else if (a !== b) changed.push(f);
  }
  return { ok: changed.length === 0, changed };
}
