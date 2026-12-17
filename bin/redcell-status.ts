#!/usr/bin/env bun
// One-shot status from the admin socket. Usage: bun bin/redcell-status.ts <event>
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { request } from "../src/server";

const event = process.argv[2];
if (!event) { console.error("usage: redcell-status <event>"); process.exit(2); }
const dir = path.join(process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell"), event);
const r = await request(path.join(dir, "admin.sock"), { token: fs.readFileSync(path.join(dir, "admin.token"), "utf8").trim(), op: "status" });
console.log(JSON.stringify(r.result ?? r, null, 2));
