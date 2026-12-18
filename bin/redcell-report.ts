#!/usr/bin/env bun
// Rebuild the stitched report from existing writeups and the saved summary (no model involved).
// Usage: bun bin/redcell-report.ts <event>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig, mergeConfig } from "../src/config";
import { Store } from "../src/store";
import { resolveLatestRunDir } from "../src/session-audit";
import { writeReport } from "../src/stitch";

const event = process.argv[2];
if (!event) { console.error("usage: redcell-report <event>"); process.exit(2); }
const baseRunDir = path.join(process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell"), event);
const cfgPath = path.join(baseRunDir, "config.json");
const cfg = mergeConfig(defaultConfig(event), fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {});
if (process.env.REDCELL_CTF_DIR) cfg.ctfDir = process.env.REDCELL_CTF_DIR;
// Post-run report rebuild works without a live broker, including from the newest archived run.
const { dir: runDir, archive } = resolveLatestRunDir(baseRunDir);
const store = new Store(path.join(runDir, "redcell.db"));
const r = writeReport({ ctfDir: cfg.ctfDir, event: cfg.event === "test" ? event : cfg.event, store, config: cfg, now: new Date(), chapterPath: cfg.chapterPath });
console.log(JSON.stringify({ ...r, file: path.join(cfg.ctfDir, r.path), archive: archive ?? null }, null, 2));
