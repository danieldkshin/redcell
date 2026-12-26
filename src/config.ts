// Defaults come from the accepted spec (2026-12-17-redcell-details-spec section A + B).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Config {
  event: string;
  challenge?: string; // configured canonical challenge slug (pin on all tasks/writeups)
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
  goalPattern?: string; // expected goal response/artifact substring or regex; gates challenge completion
  goalPatternMode?: "substring" | "regex";
  goalSamples?: { text: string; expect: boolean }[];
  goalRejectPattern?: string;
  appendixCommandLimit?: number; // optional contradictory-evidence pattern; blocks goal completion
  mediaReviewed?: boolean; // operator confirmed screenshots/media were transcribed or none exist
  candidateCap?: number; // cap failed candidate/deny attempts per task; 0 disables
  heartbeatMs?: number; // emit periodic broker progress heartbeat events; 0 disables
  firstLaunchedAt?: number; // first launch timestamp across retries (total wall time)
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
    challenge: undefined,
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
    goalPattern: "",
    goalPatternMode: "substring",
    goalSamples: [],
    goalRejectPattern: "",
    appendixCommandLimit: 80,
    mediaReviewed: false,
    candidateCap: 0,
    heartbeatMs: 0,
    firstLaunchedAt: undefined,
    runId: undefined,
    briefVersion: 1,
    briefRunId: undefined,
    briefHistory: [],
    harnessVersion: undefined,
  };
}

// Placeholder detection is purely structural: angle-bracket token, empty/dots/punctuation brace body,
// single-char repetition (`xxx`), or a bare dots/ellipsis token. No list of flag formats.
export function isPlaceholderGoalText(matched: string): boolean {
  const m = String(matched ?? "").trim();
  if (!m) return false;
  if (/^<[^>]+>$/.test(m)) return true;
  const brace = m.match(/^[^{}]*\{([^{}]*)\}$/);
  if (brace) {
    const body = brace[1].trim();
    if (!body) return true;
    if (!/[A-Za-z0-9]/.test(body)) return true; // only punctuation/dots/stars/spaces
    if (/^(.)\1+$/.test(body)) return true; // repeated single character: xxx, 000
  }
  return /^[.…*\-_\s]{3,}$/.test(m);
}

/** Structural probe strings built from the pattern's own literal prefix (e.g. `abc{...}`) plus generic shapes. */
function placeholderProbes(goalPattern: string): string[] {
  const probes = new Set<string>(["<>", "<x>", "{}", "{...}", "a{}", "a{...}", "a{…}", "a{x}", "a{xxx}", "..."]);
  const prefix = goalPattern.match(/^([A-Za-z0-9_-]+)(?:\\?\{)/)?.[1];
  if (prefix) for (const body of ["", "...", "…", "x", "xxx"]) probes.add(`${prefix}{${body}}`);
  return [...probes];
}

/** Returns an issue string when the configured goalPattern matches any placeholder-shaped probe. */
export function goalPatternPlaceholderIssue(goalPattern: string, mode: "substring" | "regex" = "substring"): string | null {
  const p = String(goalPattern ?? "").trim();
  if (!p) return null;
  if (isPlaceholderGoalText(p)) return `goalPattern is itself a placeholder ("${p}"): use a concrete captured win value/format`;
  for (const t of placeholderProbes(p)) {
    let matched = false;
    try { matched = mode === "regex" ? new RegExp(p).test(t) : t.includes(p); } catch { return "goalPattern is not a valid regular expression"; }
    if (matched) return `goalPattern matches placeholder-shaped text "${t}": use a concrete captured win value/format that cannot match placeholder shapes, and add a placeholder as a negative goalSample`;
  }
  return null;
}

export interface BriefPreflightOptions { challenge?: string }
/** Operator preflight gate for live runs: all required context must be in the brief before launch. */
export function preflightBriefIssues(cfg: Config, opts: BriefPreflightOptions = {}): string[] {
  const issues: string[] = [];
  const challenge = cfg.challenge?.trim();
  if (!challenge || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(challenge)) issues.push("challenge slug is missing or invalid (set config.challenge, e.g. 5n4ck3y)");
  if (opts.challenge && challenge && opts.challenge !== challenge) issues.push(`launch challenge "${opts.challenge}" does not match configured challenge "${challenge}"`);
  const brief = cfg.taskDescription ?? "";
  if (brief.trim().length < 80) issues.push("taskDescription is missing or too short: include full challenge description and ticket/item text");
  if (challenge && !brief.toLowerCase().includes(challenge.toLowerCase())) issues.push(`taskDescription must name the configured challenge slug "${challenge}"`);
  if (!Array.isArray(cfg.allowlist) || cfg.allowlist.length === 0) issues.push("allowlist is empty: include every target host/port (machine + any maintenance console)");
  for (const a of cfg.allowlist ?? []) {
    const host = typeof a === "string" ? a : (a as any)?.host;
    if (host && !brief.includes(host)) issues.push(`taskDescription must include allowlisted host "${host}" (add its URL/text)`);
  }
  if (!cfg.goalPattern?.trim()) issues.push("goalPattern is missing: set the expected challenge win response/flag substring (or regex), e.g. \"action\":\"vend\"");
  if (cfg.goalPatternMode !== undefined && cfg.goalPatternMode !== "substring" && cfg.goalPatternMode !== "regex") issues.push("goalPatternMode must be substring or regex");
  if (cfg.goalPattern?.trim()) {
    const phIssue = goalPatternPlaceholderIssue(cfg.goalPattern, cfg.goalPatternMode ?? "substring");
    if (phIssue) issues.push(phIssue);
    const samples = Array.isArray(cfg.goalSamples) ? cfg.goalSamples : [];
    if (!samples.some((x) => x.expect) || !samples.some((x) => !x.expect)) {
      issues.push("goalSamples must include at least one positive (expect:true) and one negative (expect:false) completion response sample");
    } else {
      for (const sample of samples) {
        let matched = false;
        try {
          matched = (cfg.goalPatternMode ?? "substring") === "regex" ? new RegExp(cfg.goalPattern).test(sample.text) : sample.text.includes(cfg.goalPattern);
        } catch { issues.push("goalPattern is not a valid regular expression"); break; }
        if (matched !== !!sample.expect) issues.push(`goalPattern self-test failed on ${sample.expect ? "positive" : "negative"} sample: ${sample.text.slice(0, 80)}`);
      }
    }
  }
  if (cfg.mediaReviewed !== true) issues.push("mediaReviewed is not true: transcribe any screenshot/image into taskDescription (or ask for an OCR/vision tool), then set mediaReviewed=true");
  if (!(Number(cfg.candidateCap) > 0)) issues.push("candidateCap must be > 0: cap blind failed candidate attempts per task");
  if (!(Number(cfg.heartbeatMs) > 0)) issues.push("heartbeatMs must be > 0: emit periodic progress heartbeats for operator monitoring");
  return issues;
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
