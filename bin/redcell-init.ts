#!/usr/bin/env bun
// Initialize a redcell run dir for a new challenge.
// Usage: redcell-init <event> <challenge-slug> <challenge-url> [description]
//
// Examples:
//   redcell-init 2026-11-holiday-hack-challenge 5n4ck3y "https://snackey.2026.../?&challenge=termSnackey&..."
//   redcell-init 2026-11-holiday-hack-challenge 5n4ck3y "https://..." "Vending machine — get the ticket code and vend a badge"
//
// The host and port are extracted from the URL automatically.
// config.json is written to $REDCELL_HOME/<event>-<challenge>/config.json.
// Existing config is merged (not overwritten), so re-running is safe.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.length < 3) {
  console.error("usage: redcell-init <event> <challenge-slug> <challenge-url> [description]");
  console.error("  event:          e.g. 2026-11-holiday-hack-challenge");
  console.error("  challenge-slug: e.g. 5n4ck3y  (lowercase, hyphens ok)");
  console.error("  challenge-url:  full URL from the game page");
  console.error("  description:    optional one-liner goal (default: auto-generated from URL params)");
  process.exit(2);
}

const [event, challenge, rawUrl, description] = args;

if (!/^[a-z0-9][a-z0-9-]{1,100}$/.test(event)) { console.error("event must be lowercase alphanumeric + hyphens"); process.exit(2); }
if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(challenge)) { console.error("challenge must be lowercase alphanumeric + hyphens"); process.exit(2); }

let parsed: URL;
try { parsed = new URL(rawUrl); }
catch { console.error("invalid URL:", rawUrl); process.exit(2); }

const host = parsed.hostname;
const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);

// Auto-generate a taskDescription from the URL params if none given.
const params = Object.fromEntries(parsed.searchParams.entries());
const username = params.username ?? "";
const id = params.id ?? "";
const urlSecrets = [...new Set([params.tokens, params.dna].filter((v): v is string => typeof v === "string" && v.length >= 4))];
const autoDesc = description ??
  `Challenge: ${challenge}\n` +
  `URL: ${rawUrl}\n` +
  `Goal: Complete the ${challenge} challenge for user ${username} (id: ${id}). ` +
  `Retrieve any required items or codes from the challenge page, then interact with the target to achieve the win condition. ` +
  `Record the success response as the evidence artifact.`;

const home = process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell");
const runDir = path.join(home, `${event}-${challenge}`);
const cfgFile = path.join(runDir, "config.json");

fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

// Merge with existing config so manual edits (submissionAccept, secrets) are preserved.
const existing = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};

const cfg = {
  ...existing,
  event,
  challenge,
  allowlist: [...(existing.allowlist ?? []), { host, port }].filter((x: any, i: number, arr: any[]) => i === arr.findIndex((y: any) => (typeof y === "string" ? y : y?.host) === (typeof x === "string" ? x : x?.host) && (typeof y === "string" ? 0 : y?.port) === (typeof x === "string" ? 0 : x?.port))),
  taskDescription: autoDesc,
  goalPattern: existing.goalPattern ?? "",
  goalPatternMode: existing.goalPatternMode ?? "substring",
  goalRejectPattern: existing.goalRejectPattern ?? "",
  mediaReviewed: existing.mediaReviewed ?? false,
  candidateCap: existing.candidateCap ?? 5,
  heartbeatMs: existing.heartbeatMs ?? 30000,
  submissionAccept: existing.submissionAccept ?? "",
  secrets: [...new Set([...(existing.secrets ?? []), ...urlSecrets])],
};

fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });

console.log(`wrote ${cfgFile}`);
console.log(`  allowlist: ${host}:${port}`);
console.log(`  taskDescription: ${autoDesc.split("\n")[0]}...`);
if (!cfg.submissionAccept) {
  console.log(`  submissionAccept: (empty) — set this to the server's success string if you know it:`);
  console.log(`    edit ${cfgFile}`);
}
console.log(`  preflight: set goalPattern (win response/flag substring), transcribe any screenshots/media into taskDescription and set mediaReviewed=true; add every target host to allowlist/taskDescription before launch.`);
console.log(`\nReady. Launch with:`);
console.log(`  redcell-launch ${event} ${challenge} --keep-operator`);
