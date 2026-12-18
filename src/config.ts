// Defaults come from the accepted spec (2026-12-17-redcell-details-spec section A + B).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Config {
  event: string;
  roles: { role: string; model: string }[];
  leaseMs: number; // renewed by any event from the lease holder
  captainSilenceMs: number; // captain silent this long => captain_down
  approvalTtlMs: number;
  validatorTimeoutMs: number;
  commandDefaultMs: number;
  commandMaxMs: number;
  attemptCap: number; // per task; 0 = unlimited
  repeatCap: number; // same request hash without new evidence; 0 = unlimited
  roleRatePerMin: number; // 0 = unlimited
  budgetMsgsPerHour: number; // 0 = unlimited
  budgetWallMs: number; // 0 = unlimited
  artifactCapBytes: number; // per event
  approver: { outsideScope: "captain" | "human"; submission: "captain" | "human" };
  allowlist: string[]; // hosts/CIDRs the roles may target without approval
  secrets: string[]; // exact strings scrubbed from redacted copies
  chapterPath: string; // report-level methodology/orchestration chapter text
  ctfDir: string; // the only vault folder the system writes (writeups) and indexes (recall)
  submissionAccept: string; // literal the event's answer-check response contains on success (set at event start)
  taskDescription?: string; // optional free-text brief shown to the captain in its first checkpoint
  runId?: string; // active run identity (also in launch.json and broker meta)
  briefVersion?: number; // operator brief version for this run
  briefRunId?: string; // run id the current taskDescription belongs to
  briefHistory?: { run_id: string; text: string; archived_at: number }[]; // previous briefs, historical only
  harnessVersion?: string; // mutable harness hash used for this run
}

export const DEFAULT_ROLES = [
  { role: "captain", model: "unset" },
  { role: "specialist-1", model: "unset" },
  { role: "specialist-2", model: "unset" },
  { role: "scribe", model: "unset" },
];

/** Vault folder: explicit env wins, then the Mac vault path, then the local ~/Documents/BrainLab/44-ctf if it exists. */
function defaultCtfDir(): string {
  if (process.env.REDCELL_CTF_DIR) return process.env.REDCELL_CTF_DIR;
  const mac = "/Users/I513072/Documents/BrainLab/44-ctf";
  if (fs.existsSync(mac)) return mac;
  const local = path.join(os.homedir(), "Documents", "BrainLab", "44-ctf");
  if (fs.existsSync(local)) return local;
  return mac;
}

export function defaultConfig(event: string): Config {
  return {
    event,
    roles: DEFAULT_ROLES,
    leaseMs: 20 * 60_000,
    captainSilenceMs: 60 * 60_000,
    approvalTtlMs: 10 * 60_000,
    validatorTimeoutMs: 60_000,
    commandDefaultMs: 5 * 60_000,
    commandMaxMs: 30 * 60_000,
    attemptCap: 0,         // unlimited — captain decides when to change approach
    repeatCap: 3,          // keep: 3 identical requests without new evidence = stuck loop
    roleRatePerMin: 0,     // unlimited
    budgetMsgsPerHour: 0,  // unlimited
    budgetWallMs: 0,       // unlimited
    artifactCapBytes: 2 * 1024 ** 3,
    approver: { outsideScope: "captain", submission: "captain" },
    allowlist: [],
    secrets: [],
    chapterPath: new URL("../docs/orchestration-chapter.md", import.meta.url).pathname,
    ctfDir: defaultCtfDir(),
    submissionAccept: "",
    taskDescription: "",
    runId: undefined,
    briefVersion: 1,
    briefRunId: undefined,
    briefHistory: [],
    harnessVersion: undefined,
  };
}

/** Minimum runtime secret hygiene: never let player tokens/dna from brief URLs sit unredacted. */
export function extractUrlSecrets(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:tokens|dna)=([A-Za-z0-9._~%-]{4,})/g)) out.push(m[1]);
  for (const m of text.matchAll(/[?&](?:tokens|dna)=([A-Za-z0-9._~%-]{4,})/g)) out.push(m[1]);
  return [...new Set(out)];
}

export function mergeConfig(base: Config, over: Partial<Config>): Config {
  const merged = { ...base, ...over, approver: { ...base.approver, ...(over.approver ?? {}) } };
  const auto = extractUrlSecrets(merged.taskDescription ?? "");
  merged.secrets = [...new Set([...(merged.secrets ?? []), ...auto])];
  return merged;
}
