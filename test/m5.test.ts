import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Recall } from "../src/recall";
import { goodWriteup, harness } from "./helpers";

function seedCtf(root: string) {
  const w = (rel: string, fm: string, body: string) => {
    const f = path.join(root, rel, "writeup.md"); fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `---\n${fm}\n---\n\n${body}\n`);
  };
  w("2026-10-bootup-ctf/xor-zip", 'type: note\nevent: 2026-10-bootup-ctf\nchallenge: "XOR zip"\nstatus: seeded\nflag_recorded: true\ntags: [ctf]', "Appended zip after GIF trailer, XOR key 0x8a by frequency analysis, carve PK header.");
  w("2026-10-bootup-ctf/parked", 'type: note\nevent: 2026-10-bootup-ctf\nchallenge: "Parked"\nstatus: seeded\nflag_recorded: false', "XOR zip parked idea never solved.");
  w("2026-10-bootup-ctf/_archive/old", 'status: reviewed\nchallenge: "Archived"', "xor zip archived");
  w("2026-11-live/sqli", 'type: note\nevent: 2026-11-live\nchallenge: "SQLi"\nstatus: auto-draft\nverified: false', "unverified draft about xor zip");
  w("2026-11-live/jwt", 'type: note\nevent: 2026-11-live\nchallenge: "JWT"\nstatus: auto-draft\nverified: true', "Forge a JWT with alg none to bypass signature check.");
}

test("recall indexes only solved/reviewed/verified writeups under 44-ctf and labels provenance", () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  seedCtf(dir);
  const r = new Recall(dir);
  expect(r.reindex()).toEqual({ indexed: 2, skipped: 2 });
  const hits = r.search("zip xor appended gif");
  expect(hits.length).toBe(1);
  expect(hits[0].provenance).toContain("seeded");
  expect(hits[0].note).toContain("not evidence");
  const jwt = r.search("jwt signature bypass");
  expect(jwt[0].provenance).toContain("validator-verified");
  expect(r.search("")).toEqual([]);
  expect(r.search("zzzz-nothing-here")).toEqual([]);
  fs.rmSync(dir, { recursive: true });
});

test("recall is read through a broker op and logged; breaker trip attaches hints to the captain checkpoint", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  seedCtf(dir);
  const h = harness({ ctfDir: dir, repeatCap: 1 });
  const recall = new Recall(dir); recall.reindex();
  (h.broker as any).d.recall = recall;
  const t = await h.assign("specialist-1", "stego-1");
  await h.store.tx(() => h.store.db.query("UPDATE tasks SET goal=? WHERE task_id=?").run("find the hidden zip appended to the gif using xor", t));
  const r = await h.call("specialist-1", "recall", { query: "xor zip gif" });
  expect(r.hits.length).toBe(1);
  h.executor.respond = () => ({ stdout: "same", stderr: "", exit: 0, timedOut: false });
  await h.call("specialist-1", "exec", { command: "binwalk x" });
  await h.call("specialist-1", "exec", { command: "binwalk x" });
  expect(await h.code(h.call("specialist-1", "exec", { command: "binwalk x" }))).toBe("breaker_tripped");
  const cp = (await h.call("captain", "checkpoint")).text as string;
  expect(cp).toContain("Past-CTF hints from 44-ctf");
  expect(cp).toContain("not evidence");
  expect(cp).toContain("XOR zip");
  fs.rmSync(dir, { recursive: true });
});

test("scribe writer: broker stamps frontmatter, redacts our secrets, keeps drafts, refuses reviewed files, stays inside 44-ctf", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir, secrets: ["SECRET-TOKEN-123"], event: "holiday-test" });
  const recall = new Recall(dir); (h.broker as any).d.recall = recall;
  await h.assign("specialist-1", "web-1");
  const a = h.artifacts.put("evidence text here", { task_id: "T1", challenge: "web-1", role: "specialist-1" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c", evidence: [a] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: a, pattern: "evidence text" } });

  expect(await h.code(h.call("specialist-1", "write_writeup", { challenge: "web-1", markdown: "x" }))).toBe("forbidden");
  expect(await h.code(h.call("scribe", "write_writeup", { challenge: "no-such", markdown: "x" }))).toBe("bad_ref");

  await h.call("scribe", "history", { challenge: "web-1", limit: 200 });
  const md = "---\nstatus: reviewed\nverified: false\n---\n" + goodWriteup(a, { extra: "\nThe key was SECRET-TOKEN-123 in the config.\n" });
  const r = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: md });
  expect(r.path).toBe("holiday-test/web-1/writeup.md");
  const text = fs.readFileSync(path.join(dir, r.path), "utf8");
  expect(text).toContain("status: auto-draft"); // scribe-supplied frontmatter ignored
  expect(text).toContain("verified: true"); // computed by the broker from the DB
  expect(text).toContain("author: ai");
  expect(text).not.toContain("SECRET-TOKEN-123");
  expect(text).toContain("flag{kept}"); // challenge data is not redacted
  expect(fs.existsSync(path.join(dir, "holiday-test/web-1/events.jsonl"))).toBe(true);
  expect(recall.search("kept flag").length).toBe(1); // verified auto-draft becomes recallable, labelled

  // second draft overwrites the first directly (no _versions)
  const r2 = await h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(a) });
  expect(r2.path).toBe("holiday-test/web-1/writeup.md");

  // once Daniel marks it reviewed, the scribe cannot overwrite
  const file = path.join(dir, r.path);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("status: auto-draft", "status: reviewed"));
  expect(await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: goodWriteup(a) }))).toBe("protected");
  expect(fs.readFileSync(file, "utf8")).toContain("status: reviewed");

  // oversized
  expect(await h.code(h.call("scribe", "write_writeup", { challenge: "web-1", markdown: "x".repeat(600_000) }))).toBe("too_large");
  expect(h.store.events().some((e) => e.kind === "state_change" && e.body.includes("writeup_written"))).toBe(true);
  fs.rmSync(dir, { recursive: true });
});

test("path traversal in challenge names cannot escape 44-ctf", async () => {
  const dir = fs.mkdtempSync("/tmp/rc-ctf-");
  const h = harness({ ctfDir: dir });
  await h.assign("specialist-1", "../../etc/evil");
  const a = h.artifacts.put("evidence for traversal", { task_id: "T1", challenge: "../../etc/evil", role: "specialist-1" });
  const f = await h.call("specialist-1", "post", { kind: "finding", body: { claim: "c", evidence: [a] } });
  await h.call("captain", "validate", { finding_id: f.finding_id, validator: "output_match", params: { artifact: a, pattern: "evidence for" } });
  await h.call("scribe", "history", { challenge: "../../etc/evil", limit: 200 });
  const r = await h.call("scribe", "write_writeup", { challenge: "../../etc/evil", markdown: goodWriteup(a) });
  expect(path.resolve(fs.realpathSync(dir), r.path).startsWith(fs.realpathSync(dir) + path.sep)).toBe(true);
  expect(r.path).not.toContain("..");
  fs.rmSync(dir, { recursive: true });
});
