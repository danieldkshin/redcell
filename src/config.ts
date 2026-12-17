// Defaults come from the accepted spec (2026-12-17-redcell-details-spec section A + B).
export interface Config {
  event: string;
  roles: { role: string; model: string }[];
  leaseMs: number; // renewed by any event from the lease holder
  captainSilenceMs: number; // captain silent this long => captain_down
  approvalTtlMs: number;
  validatorTimeoutMs: number;
  commandDefaultMs: number;
  commandMaxMs: number;
  attemptCap: number; // per task
  repeatCap: number; // same request hash without new evidence
  roleRatePerMin: number;
  budgetMsgsPerHour: number;
  budgetWallMs: number;
  artifactCapBytes: number; // per event
  approver: { outsideScope: "captain" | "human"; submission: "captain" | "human" };
  allowlist: string[]; // hosts/CIDRs the roles may target without approval
  secrets: string[]; // exact strings scrubbed from redacted copies
  chapterPath: string; // report-level methodology/orchestration chapter text
  ctfDir: string; // the only vault folder the system writes (writeups) and indexes (recall)
  submissionAccept: string; // literal the event's answer-check response contains on success (set at event start)
}

export const DEFAULT_ROLES = [
  { role: "captain", model: "unset" },
  { role: "specialist-1", model: "unset" },
  { role: "specialist-2", model: "unset" },
  { role: "scribe", model: "unset" },
];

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
    attemptCap: 50,
    repeatCap: 3,
    roleRatePerMin: 30,
    budgetMsgsPerHour: 200,
    budgetWallMs: 4 * 3_600_000,
    artifactCapBytes: 2 * 1024 ** 3,
    approver: { outsideScope: "captain", submission: "captain" },
    allowlist: [],
    secrets: [],
    chapterPath: new URL("../docs/orchestration-chapter.md", import.meta.url).pathname,
    ctfDir: "/Users/I513072/Documents/BrainLab/44-ctf",
    submissionAccept: "",
  };
}

export function mergeConfig(base: Config, over: Partial<Config>): Config {
  return { ...base, ...over, approver: { ...base.approver, ...(over.approver ?? {}) } };
}
