import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { goodWriteup, harness } from "./helpers";

async function twoChallenges() {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir, event: "hh-test", roles: [{ role: "captain", model: "m-cap" }, { role: "specialist-1", model: "m-sp" }, { role: "specialist-2", model: "m-sp" }, { role: "scribe", model: "m-sc" }] });
  const out: Record<string, string> = {};
  for (const [ch, solved] of [["web-1", true], ["crypto-2", false]] as const) {
    await h.assign("specialist-1", ch);
    const r = await h.call("specialist-1", "exec", { command: "echo " + ch });
    out[ch] = r.artifact;
    if (solved) {
      const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c " + ch, evidence: [r.artifact] } });
      await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: r.artifact, pattern: "out:echo" } });
    }
    await h.call("specialist-1", "complete_task", {});
    await h.call("scribe", "history", { challenge: ch, limit: 200 });
    await h.call("scribe", "write_writeup", { challenge: ch, markdown: goodWriteup(r.artifact, solved ? {} : { tldr: "Not solved: only unverified leads were found." }) });
  }
  return { h, dir, out };
}

const summary = `## Overview
The toy shop exposed a sensitive file and one cryptography task stayed open.

## Key findings
- A secret file was readable without logging in. [challenge:web-1]
- The crypto challenge is not solved; the leads there are unverified. [challenge:crypto-2]

## Recommendations
- Remove files from public paths and require authentication.
- Review the open crypto leads manually.
`;

test("summary lint: sections, no numbers in Overview, challenge references must exist and unverified ones must say so", async () => {
  const { h, dir } = await twoChallenges();
  const bad = async (md: string) => { try { await h.call("scribe", "write_report", { markdown: md }); return "ok"; } catch (e: any) { return e.code + ": " + e.message; } };
  expect(await bad(summary.replace("## Recommendations", "## Next steps"))).toContain("sections must be exactly");
  expect(await bad(summary.replace("one cryptography", "2 cryptography"))).toContain("Overview must not state numbers");
  expect(await bad(summary.replace("[challenge:web-1]", "[challenge:nope]"))).toContain("is not a challenge with a writeup");
  expect(await bad(summary.replace("is not solved; the leads there are unverified.", "was cracked."))).toContain("not validator-verified");
  expect(await bad(summary.replace("- A secret file was readable without logging in. [challenge:web-1]", "- A secret file was readable."))).toContain("needs a [challenge:<slug>] reference");
  expect(await h.code(h.call("specialist-1", "write_report", { markdown: summary }))).toBe("forbidden");
  fs.rmSync(dir, { recursive: true });
});

test("stitched report: summary + results table + methodology + per-challenge findings + appendices + limitations, all broker-checked", async () => {
  const { h, dir } = await twoChallenges();
  const r = await h.call("scribe", "write_report", { markdown: summary });
  expect(r.complete).toBe(true);
  expect(r.verified).toBe(1);
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${r.path}`, "utf8");
  expect(text).toContain("complete: true");
  expect(text).toContain("verified_challenges: 1/2");
  expect(text).toContain("## Executive summary");
  expect(text).toMatch(/\| \[web-1\]\(#web-1\) \| solved, validator-verified \|/);
  expect(text).toMatch(/\| \[crypto-2\]\(#crypto-2\) \| \*\*not verified\*\* \|/);
  expect(text).toContain("1 validator-verified, 1 not verified");
  expect(text).toContain("## Methodology and AI orchestration");
  expect(text).toContain("### Run record");
  expect(text).toContain("captain (m-cap)");
  expect(text).toContain("## Findings");
  expect(text).toContain("### web-1");
  expect(text).toContain("#### TL;DR"); // writeup headings demoted under the report hierarchy
  expect(text).toContain("Not validator-verified (treat as leads, not results): crypto-2.");
  expect(text).toContain("## Appendices");
  expect(text).toContain("#### Appendix B: Command log");
  expect(text.match(/^# /gm)?.length).toBe(1); // only the report title is an H1; writeup titles are dropped or demoted
  fs.rmSync(dir, { recursive: true });
});

test("without a summary the report is flagged incomplete; a reviewed report is never overwritten", async () => {
  const { h, dir } = await twoChallenges();
  const { writeReport } = await import("../src/stitch");
  const mk = () => writeReport({ ctfDir: dir, event: "hh-test", store: h.store, config: h.config, now: new Date(), chapterPath: h.config.chapterPath });
  const first = mk();
  expect(first.complete).toBe(false);
  const file = `${fs.realpathSync(dir)}/${first.path}`;
  expect(fs.readFileSync(file, "utf8")).toContain("has not been written yet");
  const second = mk(); // second build keeps the first under _versions
  expect(fs.readdirSync(`${fs.realpathSync(dir)}/hh-test/_versions`).some((f) => f.endsWith("-report.md"))).toBe(true);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("status: auto-draft", "status: reviewed"));
  expect(() => mk()).toThrow(/not overwriting/);
  void second;
  fs.rmSync(dir, { recursive: true });
});

test("human-promoted status survives report rebuilds from a different run store", async () => {
  const { h, dir } = await twoChallenges();
  const wf = `${dir}/hh-test/web-1/writeup.md`;
  const before = fs.readFileSync(wf, "utf8");
  const after = before.replace(/\| Status \| solved, validator-verified \|/, "| Status | solved, human-promoted (not validator-verified) |");
  expect(after).not.toBe(before);
  fs.writeFileSync(wf, after);
  const r = await h.call("scribe", "write_report", { markdown: summary });
  const text = fs.readFileSync(`${fs.realpathSync(dir)}/${r.path}`, "utf8");
  expect(text).toContain("human_promoted_challenges: 1/2");
  expect(text).toMatch(/\| \[web-1\]\(#web-1\) \| solved, human-promoted \(not validator-verified\) \|/);
  expect(text).toContain("0 validator-verified, 1 human-promoted, 1 not verified");
  fs.rmSync(dir, { recursive: true });
});
