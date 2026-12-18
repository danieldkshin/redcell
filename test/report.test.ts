import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { goodWriteup, harness } from "./helpers";

async function solved() {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir, event: "hh-test", secrets: ["SECRET-TOKEN-123"] });
  await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "exec", { command: "wget -qO- http://target/secret/flag.txt SECRET-TOKEN-123" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "flag exposed", evidence: [r.artifact] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "out:wget" } });
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  return { h, dir, art: r.artifact as string };
}
const bad = async (h: any, md: string) => { try { await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: md }); return "ok"; } catch (e: any) { return e.code + ": " + e.message; } };

test("a spec-compliant writeup is accepted and gets broker-built appendices A, B and C", async () => {
  const { h, dir, art } = await solved();
  const r = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(art) });
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${r.path}`, "utf8");
  expect(text).toContain("# web-1\n");
  expect(text).toContain("| Status | solved, validator-verified |");
  expect(text.match(/^# /gm)?.length).toBe(1); // one broker-written title
  expect(text).toContain("## Appendix A: Verification record");
  expect(text).toMatch(/\| #\d+ \| verified \| flag exposed \| output_match: pass/);
  expect(text).toContain("## Appendix B: Command log");
  expect(text).toContain("$ wget -qO- http://target/secret/flag.txt [REDACTED]"); // verbatim command, our secret scrubbed
  expect(text).toContain("## Appendix C: AI orchestration record");
  expect(text).toContain("captain (unset)");
  expect(text).toMatch(/Validator runs: pass \/ fail \/ inconclusive \| 1 \/ 0 \/ 0/);
  expect(text).not.toContain("SECRET-TOKEN-123");
  fs.rmSync(dir, { recursive: true });
});

test("lint rejects missing, duplicate and out-of-order sections with a fixable message", async () => {
  const { h, dir, art } = await solved();
  const good = goodWriteup(art);
  expect(await bad(h, good.replace(/## Mitigation[\s\S]*?(?=## Lessons)/, ""))).toContain('missing section "## Mitigation"');
  expect(await bad(h, good.replace(/## Impact[\s\S]*?(?=## Mitigation)/, ""))).toContain('missing section "## Impact"');
  expect(await bad(h, good + "\n## Solution\nagain [artifact:" + art.slice(0, 12) + "]\n")).toContain('duplicate section "Solution"');
  const swapped = good.replace("## Dead ends", "## TEMP").replace("## Solution", "## Dead ends").replace("## TEMP", "## Solution");
  expect(await bad(h, swapped)).toContain("out of order");
  expect(await bad(h, good + "\n## Random thoughts\nhi\n")).toContain('unknown section "Random thoughts"');
  fs.rmSync(dir, { recursive: true });
});

test("lint rejects invented citations, uncited solution, untagged code, placeholders and long TL;DR", async () => {
  const { h, dir, art } = await solved();
  const good = goodWriteup(art);
  expect(await bad(h, good.replace(art.slice(0, 12), "deadbeefcafe"))).toContain("does not match exactly one artifact");
  expect(await bad(h, good.replace(/\[artifact:[0-9a-f]{12}\]/g, ""))).toContain('"Solution" must cite at least one artifact');
  expect(await bad(h, good.replace("```bash", "```"))).toContain("no language tag");
  expect(await bad(h, good + "\nTODO fill in later\n")).toContain("placeholder");
  expect(await bad(h, good.replace("The toy shop serves", "{Challenge name} The toy shop serves"))).toContain("placeholder");
  // HTML/attribute text (placeholder="...") must not be misclassified as leftover placeholder prose.
  expect(await bad(h, good + '\n<input placeholder="username">\n')).toBe("ok");
  expect(await bad(h, goodWriteup(art, { tldr: "One. Two. Three. Four sentences is too many for a summary line." }))).toContain("TL;DR must be 1-3 sentences");
  fs.rmSync(dir, { recursive: true });
});

test("scribe cannot write the broker's appendices; an unverified challenge must say so", async () => {
  const h = harness({ ctfDir: fs.mkdtempSync("/tmp/rc-ctf-") });
  await h.assign("specialist-1", "web-1");
  const r = await h.call("specialist-1", "exec", { command: "id" });
  const art = r.artifact as string;
  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  expect(await bad(h, goodWriteup(art) + "\n## Appendix A: Verification record\nall verified\n")).toContain("built by the broker");
  // no verified finding: TL;DR must flag it
  expect(await bad(h, goodWriteup(art))).toContain('must say "unverified" or "not solved"');
  const ok = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(art, { tldr: "Not solved: only unverified leads on the login form." }) });
  expect(ok.verified).toBe(false);
  fs.rmSync(h.config.ctfDir, { recursive: true });
});
