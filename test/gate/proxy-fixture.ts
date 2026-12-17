// LOCAL GATE ONLY. Not copied into the production image.
import { createProxy } from "../../src/proxy";
const ip = process.env.DUMMY_IP;
if (!ip) throw new Error("dummy IP required");
if (process.env.FIXTURE === "upstream") {
  Bun.serve({ port: 8080, fetch(req) {
    return new URL(req.url).pathname === "/redirect" ? new Response(null, { status: 302, headers: { Location: "http://denied.example:8080/" } }) : new Response("DUMMY-TUNNEL-OK");
  } });
} else {
  createProxy({ allowlist: [{ host: "dummy", port: 8080 }], resolve: async () => [ip], addressAllowed: (a) => a === ip }).listen(3128, "0.0.0.0");
}
