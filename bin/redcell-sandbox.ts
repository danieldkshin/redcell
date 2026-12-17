#!/usr/bin/env bun
// Usage: bun bin/redcell-sandbox.ts up|down <event> [--image alpine:3]
import { DEFAULT_IMAGE, sandboxDown, sandboxUp } from "../src/sandbox";

const [cmd, event] = process.argv.slice(2);
const img = process.argv.includes("--image") ? process.argv[process.argv.indexOf("--image") + 1] : DEFAULT_IMAGE;
if (!event || !["up", "down"].includes(cmd)) { console.error("usage: redcell-sandbox up|down <event> [--image IMG]"); process.exit(2); }
if (cmd === "up") { sandboxUp(event, ["specialist-1", "specialist-2"], img); console.log("sandboxes up:", event); }
else console.log(JSON.stringify(sandboxDown(event)));
