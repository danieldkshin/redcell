// Stitches per-challenge writeups into one contest report. Deterministic apart from the scribe's summary prose.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./config";
import { parseFrontmatter } from "./recall";
import { computeRunTelemetry, formatDurationMs, timingFromFrontmatter, type TimingSummary } from "./report";
import type { Store } from "./store";
import { slug } from "./writeup";

const SUMMARY_SECTIONS = ["Overview", "Key findings", "Recommendations"];

/** Rules for the executive-summary prose written by the scribe. Returns problems; empty = OK. */
export function lintSummary(md: string, challengeSlugs: Set<string>, verifiedSlugs: Set<string>): string[] {
  const issues: string[] = [];
  const body = parseFrontmatter(md).body;
  const parts: Record<string, string> = {};
  let cur = "", order: string[] = [], fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const h = !fence && /^## (.+?)\s*$/.exec(line);
    if (h) { cur = h[1].trim(); order.push(cur); parts[cur] = ""; continue; }
    if (cur) parts[cur] += line + "\n";
  }
  if (order.join("|") !== SUMMARY_SECTIONS.join("|")) issues.push(`sections must be exactly, in order: ${SUMMARY_SECTIONS.map((s) => "## " + s).join(", ")}`);
  if (/\b(TODO|TBD|PLACEHOLDER|lorem ipsum)\b/i.test(body)) issues.push("leftover placeholder text");
  if (/appendix/i.test(body)) issues.push("do not write appendices; the stitcher builds them");
  const noTokens = (parts["Overview"] ?? "").replace(/\[challenge:[^\]]*\]/g, "");
  const digit = /\d+/.exec(noTokens);
  if (digit) {
    const near = noTokens.slice(Math.max(0, digit.index - 25), digit.index + digit[0].length + 25).replace(/\s+/g, " ").trim();
    issues.push(`Overview must not state numbers or counts (found "${digit[0]}" near "${near}"; the results table is built from the broker's records); describe in words`);
  }
  const bullets = (parts["Key findings"] ?? "").split("\n").filter((l) => /^\s*[-*] /.test(l));
  if (bullets.length === 0) issues.push("Key findings needs at least one bullet");
  for (const b of bullets) {
    const refs = [...b.matchAll(/\[challenge:([^\]]+)\]/g)].map((m) => m[1]);
    if (refs.length === 0) issues.push(`Key findings bullet needs a [challenge:<slug>] reference: "${b.trim().slice(0, 60)}"`);
    for (const r of refs) {
      if (!challengeSlugs.has(r)) issues.push(`[challenge:${r}] is not a challenge with a writeup (known: ${[...challengeSlugs].join(", ")})`);
      else if (!verifiedSlugs.has(r) && !/\bunverified\b|\bnot solved\b/i.test(b)) issues.push(`[challenge:${r}] is not validator-verified; the bullet must say "unverified" or "not solved"`);
    }
  }
  if (!/^\s*[-*] /m.test(parts["Recommendations"] ?? "")) issues.push("Recommendations needs at least one bullet");
  return issues;
}

const demote = (md: string, by: number): string => {
  let fence = false;
  return md.split("\n").map((l) => {
    if (/^\s*```/.test(l)) fence = !fence;
    const m = !fence && /^(#{1,5}) /.exec(l);
    return m ? "#".repeat(m[1].length + by) + l.slice(m[1].length) : l;
  }).join("\n");
};

export interface StitchInput { ctfDir: string; event: string; store: Store; config: Config; now: Date; chapterPath: string }

export function challengeWriteups(ctfDir: string, event: string) {
  const root = path.join(ctfDir, slug(event));
  const out: { slug: string; title: string; verified: boolean; promoted: boolean; status: string; body: string; appendix: string; tldr: string; timing: TimingSummary }[] = [];
  if (!fs.existsSync(root)) return out;
  for (const d of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("_")).sort((a, b) => a.name.localeCompare(b.name))) {
    const f = path.join(root, d.name, "writeup.md");
    if (!fs.existsSync(f)) continue;
    const { fm, body } = parseFrontmatter(fs.readFileSync(f, "utf8"));
    const i = body.indexOf("\n## Appendix A");
    const main = (i >= 0 ? body.slice(0, i) : body).replace(/^\s*# [^\n]*\n+/, "");
    const tl = /## TL;DR\s*\n+([\s\S]*?)\n## /.exec(main + "\n## ")?.[1]?.trim().replace(/\s+/g, " ") ?? "";
    out.push({ slug: d.name, title: fm.challenge ?? d.name, verified: fm.verified === "true", promoted: /\|\s*Status\s*\|\s*solved, human-promoted/i.test(body), status: fm.status ?? "", body: main.trim(), appendix: i >= 0 ? body.slice(i).trim() : "", tldr: tl, timing: timingFromFrontmatter(fm) });
  }
  return out;
}

export function buildReport(i: StitchInput): { markdown: string; complete: boolean; challenges: number; verified: number } {
  const ws = challengeWriteups(i.ctfDir, i.event);
  const findingRows = i.store.db.query("SELECT id, challenge, state FROM findings").all() as { id: number; challenge: string; state: string }[];
  const valRows = i.store.events().filter((e) => e.kind === "validation").map((e) => ({ role: e.role, b: JSON.parse(e.body) as any }));
  const lastPass = new Map<number, string>();
  for (const v of valRows) if (v.b.result === "pass") lastPass.set(Number(v.b.finding_id), v.role);
  const kindByChallenge = new Map<string, "validator" | "human">();
  for (const f of findingRows) {
    if (f.state !== "verified") continue;
    const role = lastPass.get(Number(f.id));
    if (role === "human") { if (!kindByChallenge.has(f.challenge)) kindByChallenge.set(f.challenge, "human"); }
    else kindByChallenge.set(f.challenge, "validator");
  }
  const humanPromoted = (w: { slug: string; verified: boolean; promoted?: boolean }) => w.verified && (!!w.promoted || kindByChallenge.get(w.slug) === "human");
  const summaryFile = path.join(i.ctfDir, slug(i.event), "_report-summary.md");
  const summary = fs.existsSync(summaryFile) ? parseFrontmatter(fs.readFileSync(summaryFile, "utf8")).body.trim() : "";
  const verified = ws.filter((w) => w.verified).length;
  const evs = i.store.events();
  const body = evs.map((e) => ({ ...e, b: JSON.parse(e.body) as any }));
  const c = (kind: string, f: (b: any) => boolean = () => true) => body.filter((e) => e.kind === kind && f(e.b)).length;
  const L: string[] = [];

  L.push(`# ${i.event}: security assessment report`, "", `Prepared by the redcell team (AI agents under a deterministic broker, human operator Daniel Shin). Generated ${i.now.toISOString().slice(0, 10)} from the broker's records. **Draft for human review before submission.**`, "");
  L.push("## Executive summary", "");
  L.push(summary ? demote(summary, 1) : "_The executive summary has not been written yet. The scribe writes it with `redcell_write_report`; this report is not complete without it._", "");
  L.push("### Results at a glance", "", "| Challenge | Status | Time to solve | Summary |", "|---|---|---|---|");
  const humanCount = ws.filter(humanPromoted).length;
  const validatorCount = verified - humanCount;
  for (const w of ws) {
    const status = !w.verified ? "**not verified**" : humanPromoted(w) ? "solved, human-promoted (not validator-verified)" : "solved, validator-verified";
    const time = w.timing.time_to_solve_ms !== undefined ? `${formatDurationMs(w.timing.time_to_solve_ms)}${w.timing.timing_source === "derived" ? " (derived)" : ""}` : (w.verified ? "not measured" : "not solved");
    L.push(`| [${w.title}](#${w.slug}) | ${status} | ${time} | ${w.tldr.replace(/\|/g, "/").slice(0, 220)} |`);
  }
  if (ws.length === 0) L.push("| (no writeups yet) | | | |");
  L.push("", `Counts come from the broker: ${ws.length} challenge(s) written up, ${validatorCount} validator-verified${humanCount ? `, ${humanCount} human-promoted` : ""}, ${ws.length - verified} not verified.`, "");

  L.push("## Methodology and AI orchestration", "");
  L.push(fs.readFileSync(i.chapterPath, "utf8").replace(/^<!--[\s\S]*?-->\s*/, "").trim(), "");
  L.push("### Run record", "", "| Item | Value |", "|---|---|");
  L.push(`| Roles and models | ${i.config.roles.map((r) => `${r.role} (${r.model})`).join(", ")} |`);
  L.push(`| Window | ${evs.length ? new Date(evs[0].ts).toISOString() : "n/a"} to ${evs.length ? new Date(evs[evs.length - 1].ts).toISOString() : "n/a"} |`);
  L.push(`| Tasks assigned | ${c("task")} |`);
  L.push(`| Commands dispatched / completed / uncertain | ${c("dispatch")} / ${c("attempt", (b) => b.state === "completed")} / ${c("attempt", (b) => b.state === "uncertain")} |`);
  L.push(`| Validator runs: pass / fail / inconclusive | ${c("validation", (b) => b.result === "pass")} / ${c("validation", (b) => b.result === "fail")} / ${c("validation", (b) => b.result === "inconclusive")} |`);
  L.push(`| Loop-breaker trips / escalations to the human | ${c("breaker")} / ${c("escalate")} |`);
  L.push(`| Approvals requested / approved / rejected / expired | ${c("approval-request")} / ${c("approval_state", (b) => b.state === "approved")} / ${c("approval_state", (b) => b.state === "rejected")} / ${c("approval_state", (b) => b.state === "expired")} |`);
  const human = body.filter((e) => e.role === "human").map((e) => `#${e.seq} ${e.kind}`);
  L.push(`| Human interventions | ${human.length ? human.join(", ") : "none"} |`);
  L.push(`| Halts / kills | ${c("halt")} / ${c("kill")} |`);
  const telemetry = computeRunTelemetry(i.store);
  L.push(`| Operator interventions (human events) | ${telemetry.operator_interventions} |`);
  L.push(`| Escalations / media stops | ${telemetry.escalations} / ${telemetry.media_stops} |`);
  L.push(`| Duplicate findings suppressed / heartbeats | ${telemetry.duplicates_suppressed} / ${telemetry.heartbeats} |`);
  const timed = ws.filter((w) => w.timing.time_to_solve_ms !== undefined);
  L.push(`| Timing coverage | ${timed.length}/${ws.length} writeups have solve timings (frontmatter${timed.some((w) => w.timing.timing_source === "derived") ? ", derived timings marked" : ""}) |`);
  if (timed.length) L.push(`| Time to solve (recorded) | ${timed.map((w) => `${w.slug}: ${formatDurationMs(w.timing.time_to_solve_ms)}${w.timing.timing_source === "derived" ? " (derived)" : ""}${w.timing.total_wall_ms !== undefined ? ` (total wall ${formatDurationMs(w.timing.total_wall_ms)})` : ""}`).join("; ")} |`);
  if (i.config.runId) L.push(`| Run id | ${i.config.runId} |`);
  if (i.config.harnessVersion) L.push(`| Harness version | ${i.config.harnessVersion} |`);
  L.push("");

  L.push("## Findings", "");
  for (const w of ws) {
    L.push(`<a id="${w.slug}"></a>`, `### ${w.title}`, "", demote(w.body.replace(/^\|/m, "|"), 2), "");
  }
  if (ws.length === 0) L.push("_No challenge writeups found._", "");

  L.push("## Limitations and unresolved items", "");
  const open = ws.filter((w) => !w.verified);
  L.push(open.length ? `Not validator-verified (treat as leads, not results): ${open.map((w) => w.title).join(", ")}.` : "Every written-up challenge has at least one validator-verified finding.");
  const unc = body.filter((e) => e.kind === "attempt" && e.b.state === "uncertain").length;
  L.push("", `- Actions with an unknown outcome (uncertain): ${unc}. They were never retried automatically.`);
  L.push(`- Loop-breaker trips: ${c("breaker")}; halts: ${c("halt")}; kills: ${c("kill")}.`);
  if (humanCount) L.push(`- Human-promoted challenges (not validator-verified): ${ws.filter(humanPromoted).map((w) => w.title).join(", ")}.`);
  L.push("- Verified means a validator confirmed a specific check on saved output (unless explicitly marked human-promoted). It does not rank the finding or exclude other explanations.");
  L.push("- Only targets on the event allowlist were touched; anything else was not tested.", "");

  L.push("## Appendices", "", "Verification record, verbatim command log and orchestration record for each challenge, written by the broker.", "");
  for (const w of ws) if (w.appendix) L.push(`### ${w.title}`, "", demote(w.appendix, 2), "");

  const complete = !!summary && ws.length > 0;
  const fmLines = ["---", "type: note", "author: ai", `created: ${i.now.toISOString().slice(0, 10)}`, `event: ${slug(i.event)}`, "status: auto-draft", `complete: ${complete}`, `verified_challenges: ${verified}/${ws.length}`];
  if (humanCount) fmLines.push(`human_promoted_challenges: ${humanCount}/${ws.length}`);
  if (i.config.runId) fmLines.push(`run_id: ${i.config.runId}`);
  if (i.config.harnessVersion) fmLines.push(`harness_version: ${i.config.harnessVersion}`);
  fmLines.push("tags: [ctf, report, redcell]", "---", "");
  const fm = fmLines.join("\n");
  return { markdown: fm + L.join("\n") + "\n", complete, challenges: ws.length, verified };
}

export function writeReport(i: StitchInput): { path: string; complete: boolean; challenges: number; verified: number } {
  const root = fs.realpathSync(i.ctfDir);
  const dir = path.join(root, slug(i.event));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "report.md");
  if (fs.existsSync(file)) {
    const st = parseFrontmatter(fs.readFileSync(file, "utf8")).fm.status;
    if (st && st !== "auto-draft") throw new Error(`report.md has status ${st}; not overwriting a human-reviewed report`);
    const vdir = path.join(dir, "_versions");
    fs.mkdirSync(vdir, { recursive: true });
    fs.copyFileSync(file, path.join(vdir, `${i.now.toISOString().replace(/[:.]/g, "-")}-report.md`));
  }
  const r = buildReport(i);
  fs.writeFileSync(file, r.markdown);
  return { path: path.relative(root, file), complete: r.complete, challenges: r.challenges, verified: r.verified };
}

export function saveSummary(ctfDir: string, event: string, md: string, now: Date): void {
  const dir = path.join(fs.realpathSync(ctfDir), slug(event));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "_report-summary.md");
  if (fs.existsSync(f)) {
    const vdir = path.join(dir, "_versions"); fs.mkdirSync(vdir, { recursive: true });
    fs.copyFileSync(f, path.join(vdir, `${now.toISOString().replace(/[:.]/g, "-")}-report-summary.md`));
  }
  fs.writeFileSync(f, md.trim() + "\n");
}
