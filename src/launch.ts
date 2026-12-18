import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Config } from "./config";
import { computeHarnessManifest } from "./harness";
import { canonical, sha256 } from "./hash";

const PINNED = ["validators.ts", "validator-worker.ts", "kinds.ts"];

export interface LaunchRecord {
  run_id: string;
  started_at: number;
  event: string;
  config_sha256: string;
  pinned: Record<string, string>;
  extension_sha256: string;
  allowlist_sha256: string;
  roles: { role: string; model: string }[];
  harness_version: string;
  harness_mutable_version: string;
  harness_frozen: Record<string, string>;
  git: { commit: string | null; dirty: boolean | null };
}

function pinnedHashes(srcDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of PINNED) out[f] = sha256(fs.readFileSync(path.join(srcDir, f)));
  return out;
}

function extensionHash(srcDir: string): string {
  const f = path.join(srcDir, "..", "extension", "redcell.ts");
  return fs.existsSync(f) ? sha256(fs.readFileSync(f)) : "";
}

export function readLaunchRecord(runDir: string): LaunchRecord | null {
  const f = path.join(runDir, "launch.json");
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, "utf8")) as LaunchRecord; } catch { return null; }
}

/** Written once at launch. Validator code, the kind schema, extension, roles and config are hash-pinned here. */
export function writeLaunchRecord(runDir: string, srcDir: string, cfg: Config, startedAt: number, runId?: string): LaunchRecord {
  const manifest = computeHarnessManifest(path.join(srcDir, ".."));
  const rec: LaunchRecord = {
    run_id: runId ?? cfg.runId ?? randomUUID(),
    started_at: startedAt, event: cfg.event, config_sha256: sha256(canonical(cfg)),
    pinned: pinnedHashes(srcDir), extension_sha256: extensionHash(srcDir),
    allowlist_sha256: sha256(canonical([...cfg.allowlist].sort())),
    roles: [...cfg.roles].map((r) => ({ role: r.role, model: r.model })),
    harness_version: cfg.harnessVersion ?? manifest.version,
    harness_mutable_version: manifest.mutable_version,
    harness_frozen: manifest.frozen,
    git: manifest.git,
  };
  fs.writeFileSync(path.join(runDir, "launch.json"), JSON.stringify(rec, null, 2), { mode: 0o600 });
  return rec;
}

/** Fail closed: refuse to start if pinned code or config differs from the launch record. */
export function verifyLaunchRecord(runDir: string, srcDir: string, cfg: Config): void {
  const rec = JSON.parse(fs.readFileSync(path.join(runDir, "launch.json"), "utf8")) as LaunchRecord;
  const now = pinnedHashes(srcDir);
  for (const f of PINNED) if (now[f] !== rec.pinned[f]) throw new Error(`launch record mismatch: ${f} changed since launch`);
  const ext = extensionHash(srcDir);
  if (rec.extension_sha256 && ext !== rec.extension_sha256) throw new Error("launch record mismatch: extension/redcell.ts changed since launch");
  if (sha256(canonical(cfg)) !== rec.config_sha256) throw new Error("launch record mismatch: config changed since launch");
  if (cfg.harnessVersion && rec.harness_version && cfg.harnessVersion !== rec.harness_version) throw new Error("launch record mismatch: cfg harnessVersion differs from launch record");
  const current = computeHarnessManifest(path.join(srcDir, ".."));
  if (rec.harness_version && rec.harness_version !== current.version) throw new Error("launch record mismatch: harness version changed since launch");
  if (rec.harness_frozen) {
    const keys = new Set([...Object.keys(rec.harness_frozen), ...Object.keys(current.frozen)]);
    for (const f of keys) {
      if (rec.harness_frozen[f] !== current.frozen[f]) throw new Error(`launch record mismatch: frozen harness changed: ${f}`);
    }
  }
}
