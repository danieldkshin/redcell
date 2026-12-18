// Writeup spec enforcement and broker-built appendices (see vault note 2026-12-17-ctf-writeup-best-practices-research).
import type { Config } from "./config";
import type { Store } from "./store";
import { parseFrontmatter } from "./recall";

export const REQUIRED_SECTIONS = ["TL;DR", "Challenge", "First look", "Dead ends", "Solution", "Answer", "Impact", "Mitigation", "Lessons learned"] as const;
const OPTIONAL_SECTIONS = ["References"];
const BROKER_SECTIONS = [/^appendix/i, /^verification record/i, /^command log/i, /^ai orchestration/i];

interface Section { title: string; body: string }

function sections(md: string): { sections: Section[]; fenceIssues: string[] } {
  const out: Section[] = [];
  const fenceIssues: string[] = [];
  let cur: Section | null = null;
  let inFence = false;
  let lineNo = 0;
  for (const line of md.split("\n")) {
    lineNo++;
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      if (!inFence && fence[1].trim() === "") fenceIssues.push(`a code block has no language tag (body line ${lineNo}: change \`\`\` to \`\`\`text, \`\`\`bash, \`\`\`python ...)`);
      inFence = !inFence;
    }
    const h = !inFence && /^## (.+?)\s*$/.exec(line);
    if (h) { cur = { title: h[1].trim(), body: "" }; out.push(cur); continue; }
    if (cur) cur.body += line + "\n";
  }
  return { sections: out, fenceIssues };
}

export interface LintCtx { challenge: string; resolveArtifact(prefix: string): number; hasVerified: boolean }

/** Returns a list of problems; empty means the body meets the spec. */
export function lintWriteup(markdown: string, ctx: LintCtx): string[] {
  const issues: string[] = [];
  const body = parseFrontmatter(markdown).body;
  const { sections: secs, fenceIssues } = sections(body);
  issues.push(...new Set(fenceIssues));

  const titles = secs.map((s) => s.title);
  for (const t of titles) if (BROKER_SECTIONS.some((re) => re.test(t))) issues.push(`section "${t}" is built by the broker; remove it`);
  const known = new Set<string>([...REQUIRED_SECTIONS, ...OPTIONAL_SECTIONS].map((x) => x.toLowerCase()));
  for (const t of titles) if (!known.has(t.toLowerCase()) && !BROKER_SECTIONS.some((re) => re.test(t))) issues.push(`unknown section "${t}" (allowed: ${[...REQUIRED_SECTIONS, ...OPTIONAL_SECTIONS].join(", ")})`);
  const lower = titles.map((t) => t.toLowerCase());
  let at = -1;
  for (const r of REQUIRED_SECTIONS) {
    const i = lower.indexOf(r.toLowerCase());
    if (i < 0) { issues.push(`missing section "## ${r}"`); continue; }
    if (lower.indexOf(r.toLowerCase(), i + 1) >= 0) issues.push(`duplicate section "${r}"`);
    if (i < at) issues.push(`section "${r}" is out of order (required order: ${REQUIRED_SECTIONS.join(" > ")})`);
    at = Math.max(at, i);
  }
  const get = (name: string) => secs.find((s) => s.title.toLowerCase() === name.toLowerCase())?.body ?? "";

  const tldr = get("TL;DR").trim();
  if (tldr) {
    const sentences = tldr.split(/(?<=[.!?])\s+/).filter(Boolean).length;
    if (sentences > 3 || tldr.length > 400) issues.push("TL;DR must be 1-3 sentences and under 400 characters: bug class or trick, and the key insight");
    if (!ctx.hasVerified && !/\b(unverified|not solved|unsolved)\b/i.test(tldr)) issues.push('no finding on this challenge is validator-verified: the TL;DR must say "unverified" or "not solved"');
  }

  // Ignore HTML/attribute text such as placeholder="username" / placeholder: ...; only prose/standalone placeholder tokens count.
  const ph = /\b(?:TODO|TBD)\b|lorem ipsum|\bPLACEHOLDER\b(?!\s*[=:])/i.exec(body) ?? /(^|\s)(\{[A-Z][A-Za-z]+ [A-Za-z ]{1,30}\})/.exec(body);
  if (ph) {
    const matched = (ph[2] ?? ph[1] ?? ph[0]).trim();
    const at = body.slice(0, ph.index).split("\n").length;
    issues.push(`leftover placeholder text: found ${JSON.stringify(matched)} in body line ${at} (remove TODO / TBD / {Template field})`);
  }

  const cites = [...body.matchAll(/\[artifact:([0-9a-f]{8,64})\]/g)].map((m) => m[1]);
  for (const c of new Set(cites)) if (ctx.resolveArtifact(c) !== 1) issues.push(`citation [artifact:${c}] does not match exactly one artifact of this challenge`);
  for (const sec of ["Solution", "Answer"]) {
    if (get(sec) && !/\[artifact:[0-9a-f]{8,64}\]/.test(get(sec))) issues.push(`section "${sec}" must cite at least one artifact as [artifact:<first 12 hex of the hash>]`);
  }
  return issues;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…[truncated]" : s);

/** Deterministic appendices from SQLite: the scribe cannot write or alter these. */
export function buildAppendices(store: Store, cfg: Config, challenge: string): string {
  const evs = store.events().filter((e) => e.challenge === challenge).map((e) => ({ ...e, b: JSON.parse(e.body) as any }));
  const out: string[] = [];

  out.push("## Appendix A: Verification record", "", "Written by the broker from its records. Only a core validator or a named human can set a finding to verified.", "");
  out.push("| Finding | State | Claim | Last check | Evidence |", "|---|---|---|---|---|");
  const findings = store.db.query("SELECT id, state, claim, evidence FROM findings WHERE challenge=? ORDER BY id").all(challenge) as any[];
  if (findings.length === 0) out.push("| (none) | | | | |");
  for (const f of findings) {
    const v = [...evs].reverse().find((e) => e.kind === "validation" && e.b.finding_id === f.id);
    const last = v ? `${v.b.validator}: ${v.b.result}${v.role === "human" ? " (human)" : ""}` : "none";
    out.push(`| #${f.id} | ${f.state} | ${clip(String(f.claim).replace(/\|/g, "/"), 140)} | ${last} | ${(JSON.parse(f.evidence) as string[]).map((h) => h.slice(0, 12)).join(", ")} |`);
  }

  out.push("", "## Appendix B: Command log", "", "Every command the broker dispatched for this challenge, verbatim (very long commands are truncated and marked).", "", "```text");
  const attempts = new Map<string, any>();
  for (const e of evs) if (e.kind === "attempt") attempts.set(e.b.dispatch_id, e.b);
  let n = 0;
  for (const e of evs) {
    if (e.kind !== "dispatch") continue;
    n++;
    const a = attempts.get(e.b.dispatch_id);
    const res = a ? (a.state === "completed" ? `exit ${a.exit} artifact ${String(a.result_artifact ?? "").slice(0, 12)}` : a.state.toUpperCase()) : "NO RESULT RECORDED";
    out.push(`#${e.seq} ${new Date(e.ts).toISOString()} ${e.b.task_id} ${e.b.kind ?? "exec"} [${res}]`, `  $ ${clip(String(e.b.command), 400)}`);
  }
  if (n === 0) out.push("(no commands dispatched)");
  out.push("```");

  const count = (kind: string, f: (b: any) => boolean = () => true) => evs.filter((e) => e.kind === kind && f(e.b)).length;
  const first = evs[0]?.ts, last = evs[evs.length - 1]?.ts;
  out.push("", "## Appendix C: AI orchestration record", "", "| Item | Value |", "|---|---|");
  out.push(`| Roles and models | ${cfg.roles.map((r) => `${r.role} (${r.model})`).join(", ")} |`);
  out.push(`| Window | ${first ? new Date(first).toISOString() : "n/a"} to ${last ? new Date(last).toISOString() : "n/a"} |`);
  out.push(`| Commands dispatched / completed / uncertain | ${count("dispatch")} / ${count("attempt", (b) => b.state === "completed")} / ${count("attempt", (b) => b.state === "uncertain")} |`);
  out.push(`| Validator runs: pass / fail / inconclusive | ${count("validation", (b) => b.result === "pass")} / ${count("validation", (b) => b.result === "fail")} / ${count("validation", (b) => b.result === "inconclusive")} |`);
  out.push(`| Loop-breaker trips / escalations | ${count("breaker")} / ${count("escalate")} |`);
  out.push(`| Approvals (requested / approved / rejected / expired) | ${count("approval-request")} / ${count("approval_state", (b) => b.state === "approved")} / ${count("approval_state", (b) => b.state === "rejected")} / ${count("approval_state", (b) => b.state === "expired")} |`);
  const human = evs.filter((e) => e.role === "human").map((e) => `#${e.seq} ${e.kind}`);
  out.push(`| Human interventions | ${human.length ? human.join(", ") : "none"} |`);
  out.push(`| Findings: verified / unverified / rejected or duplicate | ${findings.filter((f) => f.state === "verified").length} / ${findings.filter((f) => f.state === "unverified").length} / ${findings.filter((f) => f.state === "rejected" || f.state === "duplicate").length} |`);
  out.push("", "Verification is deterministic (hash-pinned validators run by the broker on saved artifacts); agents and models propose, the broker records, and a model never decides what counts as verified.");
  return out.join("\n") + "\n";
}
