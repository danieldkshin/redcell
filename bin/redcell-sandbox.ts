#!/usr/bin/env bun
// Usage: bun bin/redcell-sandbox.ts up|down <event> [--image IMG] [--proxy-allowlist FILE]
import * as fs from "node:fs";
import { DEFAULT_IMAGE, proxyUp, sandboxDown, sandboxUp } from "../src/sandbox";

const [cmd, event] = process.argv.slice(2);
const img = process.argv.includes("--image") ? process.argv[process.argv.indexOf("--image") + 1] : DEFAULT_IMAGE;
if (!event || !/^[a-z0-9][a-z0-9-]{1,100}$/.test(event) || !["up", "down"].includes(cmd)) { console.error("usage: redcell-sandbox up|down <event> [--image IMG] [--proxy-allowlist FILE]"); process.exit(2); }
const proxyFile = process.argv.includes("--proxy-allowlist") ? process.argv[process.argv.indexOf("--proxy-allowlist") + 1] : undefined;
if (cmd === "up") {
  sandboxUp(event, ["specialist-1", "specialist-2"], img, !!proxyFile);
  if (proxyFile) proxyUp(event, JSON.parse(fs.readFileSync(proxyFile, "utf8")));
  console.log("sandboxes up:", event);
}
else console.log(JSON.stringify(sandboxDown(event)));
