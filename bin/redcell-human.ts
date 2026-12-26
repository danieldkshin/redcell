#!/usr/bin/env bun
// Operator commands over the admin socket (never expose to a model).
//   bun bin/redcell-human.ts <event> status
//   bun bin/redcell-human.ts <event> progress       (compact ~30s operator status snapshot)
//   bun bin/redcell-human.ts <event> note <text>    (log an operator intervention/steering note)
//   bun bin/redcell-human.ts <event> confirm-goal <reason>  (first-class human confirmation when regex misses sentinel)
//   bun bin/redcell-human.ts <event> unverify-goal <reason> (clear a false goal_verified latch, e.g. placeholder match)
//   bun bin/redcell-human.ts <event> approve <approval-seq> [reason]
//   bun bin/redcell-human.ts <event> reject <approval-seq> [reason]
//   bun bin/redcell-human.ts <event> promote <finding-id> <reason>   (you checked it by hand, e.g. the game accepted the answer)
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { request } from "../src/server";

const [event, cmd, a, ...rest] = process.argv.slice(2);
if (!event || !["status", "progress", "note", "confirm-goal", "unverify-goal", "approve", "reject", "promote"].includes(cmd)) {
  console.error("usage: redcell-human <event> status | progress | note <text> | confirm-goal <reason> | unverify-goal <reason> | approve <seq> [reason] | reject <seq> [reason] | promote <finding-id> <reason>"); process.exit(2);
}
const dir = path.join(process.env.REDCELL_HOME ?? path.join(os.homedir(), ".redcell"), event);
const token = fs.readFileSync(path.join(dir, "admin.token"), "utf8").trim();
const call = (op: string, args: any = {}) => request(path.join(dir, "admin.sock"), { token, op, args });
const reason = rest.join(" ") || "operator";
let r: any;
if (cmd === "status") r = await call("status");
else if (cmd === "progress") r = await call("progress");
else if (cmd === "note") {
  if (!rest.length && !a) { console.error("note needs text"); process.exit(2); }
  r = await call("note", { text: [a, ...rest].filter(Boolean).join(" ") });
}
else if (cmd === "confirm-goal") {
  r = await call("confirm_goal", { reason: [a, ...rest].filter(Boolean).join(" ") || "human confirmed goal" });
}
else if (cmd === "unverify-goal") {
  r = await call("unverify_goal", { reason: [a, ...rest].filter(Boolean).join(" ") || "operator rollback" });
}
else if (cmd === "approve" || cmd === "reject") r = await call("decide_approval", { seq: Number(a), approve: cmd === "approve", reason });
else {
  if (!rest.length) { console.error("promote needs a reason"); process.exit(2); }
  r = await call("promote", { finding_id: Number(a), reason });
}
console.log(JSON.stringify(r.result ?? r, null, 2));
process.exit(r.ok ? 0 : 1);
