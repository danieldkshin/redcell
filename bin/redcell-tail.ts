#!/usr/bin/env bun
// Live, human-readable feed of events.jsonl. Usage: bun bin/redcell-tail.ts <event>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const event = process.argv[2];
if (!event) { console.error("usage: redcell-tail <event>"); process.exit(2); }
const file = path.join(process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell"), event, "events.jsonl");
const color: Record<string, string> = { captain: "36", "specialist-1": "32", "specialist-2": "33", scribe: "35", broker: "90", human: "31" };
const clip = (s: string, n = 150) => (s.length > n ? s.slice(0, n) + "…" : s);
function fmt(line: string): string {
  try {
    const e = JSON.parse(line);
    const b = e.body ?? {};
    const main = b.text ?? b.claim ?? b.goal ?? b.command ?? b.reason ?? b.state ?? b.result ?? b.what ?? "";
    const t = new Date(e.ts).toTimeString().slice(0, 8);
    return `\x1b[90m${t} #${e.seq}\x1b[0m \x1b[${color[e.role] ?? "0"}m${String(e.role).padEnd(12)}\x1b[0m ${String(e.kind).padEnd(15)} [${e.challenge}] ${clip(String(main))}`;
  } catch { return line; }
}
console.log(`redcell events for ${event}. KILL: bun ${path.join(import.meta.dir, "redcell-kill.ts")} ${event}`);
let pos = 0;
while (true) {
  if (fs.existsSync(file)) {
    const size = fs.statSync(file).size;
    if (size > pos) {
      const fd = fs.openSync(file, "r"); const buf = Buffer.alloc(size - pos); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd);
      pos = size;
      for (const l of buf.toString().split("\n").filter(Boolean)) console.log(fmt(l));
    }
  }
  await Bun.sleep(500);
}
