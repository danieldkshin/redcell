#!/usr/bin/env bun
// Container entry. No test-only policy injection here.
import { createProxy, type Destination } from "../src/proxy";

const allowlist = JSON.parse(process.env.REDCELL_PROXY_ALLOWLIST ?? "[]") as Destination[];
if (!Array.isArray(allowlist) || allowlist.length === 0 || allowlist.some((d) => !d || typeof d.host !== "string" || !Number.isInteger(d.port) || d.port < 1 || d.port > 65535)) {
  throw new Error("REDCELL_PROXY_ALLOWLIST must contain exact host/port pairs");
}
const server = createProxy({ allowlist });
server.listen(3128, "0.0.0.0", () => console.log("redcell CONNECT proxy ready; exact host/port allowlist only"));
