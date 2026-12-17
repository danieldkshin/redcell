import { test, expect } from "bun:test";
import { Store } from "../src/store";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));

test("hash chain verifies and detects tampering", () => {
  const d = tmp();
  const s = new Store(path.join(d, "t.db"), () => 1000);
  for (let i = 0; i < 3; i++) s.tx(() => s.append({ role: "captain", model: "m", challenge: "c", kind: "note", body: { text: "n" + i } }));
  expect(s.verifyChain()).toEqual({ ok: true });
  s.db.query("UPDATE events SET body=? WHERE seq=2").run('{"text":"forged"}');
  const r = s.verifyChain();
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.seq).toBe(2);
});

test("JSONL export is derived from the DB", () => {
  const d = tmp();
  const s = new Store(path.join(d, "t.db"), () => 1, path.join(d, "log.jsonl"));
  s.tx(() => s.append({ role: "captain", model: "m", challenge: "c", kind: "note", body: { text: "a" } }));
  expect(fs.readFileSync(path.join(d, "log.jsonl"), "utf8").trim().split("\n").length).toBe(1);
  const out = path.join(d, "re.jsonl");
  expect(s.exportJsonl(out)).toBe(1);
  expect(JSON.parse(fs.readFileSync(out, "utf8").trim()).body.text).toBe("a");
});

test("rolled-back transaction leaves no event", () => {
  const d = tmp();
  const s = new Store(path.join(d, "t.db"));
  expect(() => s.tx(() => { s.append({ role: "captain", model: "m", challenge: "c", kind: "note", body: { text: "x" } }); throw new Error("boom"); })).toThrow();
  expect(s.lastSeq()).toBe(0);
});
