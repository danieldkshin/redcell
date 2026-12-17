// Scoped write path into 44-ctf/: the only place the system writes into the vault.
import * as fs from "node:fs";
import * as path from "node:path";
import { redact } from "./artifacts";
import { parseFrontmatter } from "./recall";

export const MAX_WRITEUP_BYTES = 500_000; // sanity cap only; detail is preferred, shorten later if the contest needs it

export class WriteupError extends Error { constructor(public code: string, m: string) { super(m); } }

export function slug(s: string): string {
  const x = s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!x || x.length > 60) throw new WriteupError("bad_name", "name must be 1-60 chars of letters/digits");
  return x;
}

export interface WriteupInput {
  ctfDir: string; event: string; challenge: string; markdown: string; secrets: string[];
  verified: boolean; now: Date; eventsJsonl?: string; // redacted per-challenge export (already filtered)
  appendices?: string; // broker-built, appended after the scribe's body
}

/** Writes 44-ctf/<event>/<challenge>/writeup.md as auto-draft. Never overwrites a reviewed file; keeps prior drafts under _versions/. */
export function writeWriteup(i: WriteupInput): { path: string; versioned: string | null } {
  if (Buffer.byteLength(i.markdown) > MAX_WRITEUP_BYTES) throw new WriteupError("too_large", `writeup over ${MAX_WRITEUP_BYTES} bytes`);
  const root = fs.realpathSync(i.ctfDir);
  const dir = path.join(root, slug(i.event), slug(i.challenge));
  if (!dir.startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.realpathSync(dir).startsWith(root + path.sep)) throw new WriteupError("bad_path", "path escapes 44-ctf");
  const file = path.join(dir, "writeup.md");
  let versioned: string | null = null;
  if (fs.existsSync(file)) {
    const prev = fs.readFileSync(file, "utf8");
    const st = parseFrontmatter(prev).fm.status;
    if (st && st !== "auto-draft") throw new WriteupError("protected", `existing writeup has status ${st}; not overwriting a human-reviewed file`);
    const vdir = path.join(dir, "_versions");
    fs.mkdirSync(vdir, { recursive: true });
    const stamp = i.now.toISOString().replace(/[:.]/g, "-");
    versioned = path.join(vdir, `${stamp}-writeup.md`);
    fs.copyFileSync(file, versioned);
  }
  // The scribe's own frontmatter is discarded: status/author/verified are stamped by the broker.
  // The broker writes the title and metadata table; a scribe-supplied H1 is dropped.
  const body = redact(parseFrontmatter(i.markdown).body, i.secrets).replace(/^\s*# [^\n]*\n+/, "").trim();
  const fm = [
    "---", "type: note", "author: ai", `created: ${i.now.toISOString().slice(0, 10)}`, `event: ${slug(i.event)}`,
    `challenge: "${i.challenge.replace(/"/g, "'")}"`, "status: auto-draft", `verified: ${i.verified}`,
    "provenance: \"written by the redcell scribe from the broker history; review before relying on it\"", "tags: [ctf, redcell]", "---", "",
  ].join("\n");
  const head = [`# ${i.challenge.replace(/\n/g, " ")}`, "", "| Field | Value |", "|---|---|", `| Event | ${slug(i.event)} |`, `| Challenge | ${i.challenge.replace(/\|/g, "/")} |`,
    `| Status | ${i.verified ? "solved, validator-verified" : "NOT verified (see Appendix A)"} |`, `| Written by | redcell scribe, from the broker history (auto-draft, unreviewed) |`, "", ""].join("\n");
  const appx = i.appendices ? "\n" + redact(i.appendices, i.secrets).trim() + "\n" : "";
  fs.writeFileSync(file, fm + head + body + "\n" + appx);
  if (i.eventsJsonl !== undefined) fs.writeFileSync(path.join(dir, "events.jsonl"), redact(i.eventsJsonl, i.secrets));
  return { path: path.relative(root, file), versioned: versioned ? path.relative(root, versioned) : null };
}
