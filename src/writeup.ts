// Scoped write path into 44-ctf/: the only place the system writes into the vault.
import * as fs from "node:fs";
import * as path from "node:path";
import { redact } from "./artifacts";
import { parseFrontmatter } from "./recall";
import { formatDurationMs, isoTime, type ChallengeTiming } from "./report";

export const MAX_WRITEUP_BYTES = 500_000; // sanity cap only; detail is preferred, shorten later if the contest needs it
export const MAX_REPLAY_BYTES = 100_000;
export const MAX_ASSET_BYTES = 50_000_000; // 50 MB per asset

export class WriteupError extends Error { constructor(public code: string, m: string) { super(m); } }

export function slug(s: string): string {
  const x = s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!x || x.length > 60) throw new WriteupError("bad_name", "name must be 1-60 chars of letters/digits");
  return x;
}

export interface WriteupInput {
  ctfDir: string; event: string; challenge: string; markdown: string; secrets: string[];
  verified: boolean; verifiedByValidator?: boolean; now: Date; eventsJsonl?: string;
  appendices?: string; timing?: ChallengeTiming; runId?: string; harnessVersion?: string;
}

/** Writes 44-ctf/<event>/<challenge>/writeup.md as auto-draft. Never overwrites a human-reviewed file. */
export function writeWriteup(i: WriteupInput): { path: string } {
  if (Buffer.byteLength(i.markdown) > MAX_WRITEUP_BYTES) throw new WriteupError("too_large", `writeup over ${MAX_WRITEUP_BYTES} bytes`);
  const root = fs.realpathSync(i.ctfDir);
  const dir = path.join(root, slug(i.event), slug(i.challenge));
  if (!dir.startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.realpathSync(dir).startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  const file = path.join(dir, "writeup.md");
  if (fs.existsSync(file)) {
    const prev = fs.readFileSync(file, "utf8");
    const st = parseFrontmatter(prev).fm.status;
    if (st && st !== "auto-draft") throw new WriteupError("protected", `existing writeup has status ${st}; not overwriting a human-reviewed file`);
  }
  // The scribe's own frontmatter is discarded: status/author/verified are stamped by the broker.
  // The broker writes the title and metadata table; a scribe-supplied H1 is dropped.
  const body = redact(parseFrontmatter(i.markdown).body, i.secrets).replace(/^\s*# [^\n]*\n+/, "").trim();
  const fmLines = [
    "---", "type: note", "author: ai", `created: ${i.now.toISOString().slice(0, 10)}`, `event: ${slug(i.event)}`,
    `challenge: "${i.challenge.replace(/"/g, "'")}"`, "status: auto-draft", `verified: ${i.verified}`,
  ];
  if (i.runId) fmLines.push(`run_id: ${i.runId}`);
  if (i.harnessVersion) fmLines.push(`harness_version: ${i.harnessVersion}`);
  if (i.timing) {
    const t = i.timing;
    if (t.run_started_at !== undefined) fmLines.push(`run_started_at: "${isoTime(t.run_started_at)}"`);
    if (t.first_launched_at !== undefined) fmLines.push(`first_launched_at: "${isoTime(t.first_launched_at)}"`);
    if (t.started_at !== undefined) fmLines.push(`started_at: "${isoTime(t.started_at)}"`);
    if (t.first_task_at !== undefined) fmLines.push(`first_task_at: "${isoTime(t.first_task_at)}"`);
    if (t.solved_at !== undefined) fmLines.push(`solved_at: "${isoTime(t.solved_at)}"`);
    if (t.time_to_solve_ms !== undefined) fmLines.push(`time_to_solve_ms: ${t.time_to_solve_ms}`);
    if (t.elapsed_ms !== undefined) fmLines.push(`elapsed_ms: ${t.elapsed_ms}`);
    if (t.total_wall_ms !== undefined) fmLines.push(`total_wall_ms: ${t.total_wall_ms}`);
    fmLines.push(`timing_source: ${t.timing_source}`);
  }
  fmLines.push("provenance: \"broker-stamped auto-draft from scribe prose; validator-verified status; review before relying on it\"", "tags: [ctf, redcell]", "---", "");
  const fm = fmLines.join("\n");
  const timingRows: string[] = [];
  if (i.timing) {
    const t = i.timing;
    const source = t.timing_source === "derived" ? " (derived)" : "";
    timingRows.push(`| Started | ${t.started_at !== undefined ? isoTime(t.started_at) : "not recorded"} |`);
    timingRows.push(`| Solved | ${t.solved_at !== undefined ? isoTime(t.solved_at) : "not solved"} |`);
    timingRows.push(`| Time to solve | ${t.time_to_solve_ms !== undefined ? `${formatDurationMs(t.time_to_solve_ms)}${source}` : "not solved"} |`);
    if (t.total_wall_ms !== undefined) timingRows.push(`| Total wall (first launch) | ${formatDurationMs(t.total_wall_ms)}${source} |`);
  }
  const head = [`# ${i.challenge.replace(/\n/g, " ")}`, "", "| Field | Value |", "|---|---|", `| Event | ${slug(i.event)} |`, `| Challenge | ${i.challenge.replace(/\|/g, "/")} |`,
    `| Status | ${i.verified ? (i.verifiedByValidator === false ? "solved, human-promoted (not validator-verified)" : "solved, validator-verified") : "NOT verified (see Appendix A)"} |`, ...timingRows, `| Provenance | redcell scribe draft from broker history; broker-stamped metadata/appendices (auto-draft, unreviewed) |`, "", ""].join("\n");
  const appx = i.appendices ? "\n" + redact(i.appendices, i.secrets).trim() + "\n" : "";
  fs.writeFileSync(file, fm + head + body + "\n" + appx);
  if (i.eventsJsonl !== undefined) fs.writeFileSync(path.join(dir, "events.jsonl"), redact(i.eventsJsonl, i.secrets));
  return { path: path.relative(root, file) };
}

/** Writes 44-ctf/<event>/<challenge>/replay.sh — a standalone script to replay the solve. Never overwrites a human-reviewed copy. */
export function writeReplay(ctfDir: string, event: string, challenge: string, script: string, secrets: string[]): { path: string } {
  if (Buffer.byteLength(script) > MAX_REPLAY_BYTES) throw new WriteupError("too_large", `replay script over ${MAX_REPLAY_BYTES} bytes`);
  if (!script.startsWith("#!/")) throw new WriteupError("bad_replay", "replay script must start with a shebang (#!/usr/bin/env bash or similar)");
  const root = fs.realpathSync(ctfDir);
  const dir = path.join(root, slug(event), slug(challenge));
  if (!dir.startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "replay.sh");
  if (fs.existsSync(file)) {
    // Allow overwriting only if the existing script has the auto-generated marker
    const existing = fs.readFileSync(file, "utf8");
    if (!existing.includes("# redcell:auto-generated")) throw new WriteupError("protected", "existing replay.sh was manually edited; not overwriting");
  }
  const header = `#!/usr/bin/env bash\n# redcell:auto-generated — replay script for ${slug(challenge)} (${slug(event)})\n# Usage: HOST=<target> ID=<resource_id> ./replay.sh\n# To download challenge assets: ./replay.sh --assets\n`;
  const body = redact(script.replace(/^#!\/[^\n]*\n/, ""), secrets);
  fs.writeFileSync(file, header + body, { mode: 0o755 });
  return { path: path.relative(root, file) };
}

/** Writes 44-ctf/<event>/<challenge>/assets/<filename> — raw challenge files for offline study/replay. */
export function saveAsset(ctfDir: string, event: string, challenge: string, filename: string, data: Buffer | string, secrets: string[]): { path: string } {
  if (!filename || /[\/\\\0]/.test(filename) || filename.startsWith(".")) throw new WriteupError("bad_name", "invalid asset filename");
  const root = fs.realpathSync(ctfDir);
  const assetDir = path.join(root, slug(event), slug(challenge), "assets");
  if (!assetDir.startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  fs.mkdirSync(assetDir, { recursive: true });
  const file = path.join(assetDir, filename);
  if (!file.startsWith(assetDir + path.sep) && file !== assetDir) throw new WriteupError("bad_path", "filename traversal");
  const bytes = typeof data === "string" ? Buffer.from(redact(data, secrets)) : data;
  if (bytes.length > MAX_ASSET_BYTES) throw new WriteupError("too_large", `asset over ${MAX_ASSET_BYTES} bytes`);
  fs.writeFileSync(file, bytes);
  return { path: path.relative(root, file) };
}
