#!/usr/bin/env bun
// Read-only constraints/context audit of redcell prompt, tool, checkpoint and doc instructions.
import * as fs from "node:fs";
import * as path from "node:path";
import { analyzeContext, renderContextAuditMarkdown } from "../eval/context-audit";
import { defaultRepoRoot } from "../src/harness";

const args = process.argv.slice(2);
const js = args.includes("--json");
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const out = val("--out");
const audit = analyzeContext({ repoRoot: defaultRepoRoot() });
if (out) {
  const text = js ? JSON.stringify(audit, null, 2) + "\n" : renderContextAuditMarkdown(audit);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  console.error(`context audit written to ${out}`);
}
if (js) console.log(JSON.stringify(audit, null, 2));
else process.stdout.write(renderContextAuditMarkdown(audit));
