// Past-CTF recall: read-only FTS5 index over 44-ctf/ writeups only. Results are hints, never evidence.
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

export interface RecallHit { path: string; event: string; challenge: string; provenance: string; snippet: string; score: number; note: string }

export function parseFrontmatter(md: string): { fm: Record<string, string>; body: string } {
  if (!md.startsWith("---\n")) return { fm: {}, body: md };
  const end = md.indexOf("\n---", 4);
  if (end < 0) return { fm: {}, body: md };
  const fm: Record<string, string> = {};
  for (const line of md.slice(4, end).split("\n")) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) fm[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return { fm, body: md.slice(end + 4).replace(/^\n/, "") };
}

/** Which writeups may be recalled, and how they are labelled. Returns null when excluded. */
export function provenanceOf(fm: Record<string, string>): string | null {
  const status = fm.status ?? "";
  if (status === "reviewed") return "reviewed";
  if (status === "seeded" && fm.flag_recorded === "true") return "seeded (solver-recorded, not validator-verified)";
  if (status === "auto-draft" && fm.verified === "true") return "auto-draft (validator-verified solve, unreviewed)";
  return null;
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith("_") || e.name.startsWith(".")) continue; // _versions, _archive, dotfiles
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name === "writeup.md") out.push(p);
  }
  return out;
}

export class Recall {
  private db: Database;
  constructor(private ctfDir: string, dbPath = ":memory:") {
    this.db = new Database(dbPath, { create: true });
    this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS w USING fts5(challenge, body, tags, event UNINDEXED, path UNINDEXED, provenance UNINDEXED)");
  }

  /** Rebuild from disk. Only `44-ctf/`; skips anything under an underscore folder. */
  reindex(): { indexed: number; skipped: number } {
    this.db.exec("DELETE FROM w");
    let indexed = 0, skipped = 0;
    const ins = this.db.query("INSERT INTO w(challenge, body, tags, event, path, provenance) VALUES(?,?,?,?,?,?)");
    for (const file of walk(this.ctfDir)) {
      const real = fs.realpathSync(file);
      if (!real.startsWith(fs.realpathSync(this.ctfDir) + path.sep)) { skipped++; continue; }
      const { fm, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
      const prov = provenanceOf(fm);
      if (!prov) { skipped++; continue; }
      ins.run(fm.challenge ?? path.basename(path.dirname(file)), body.slice(0, 40_000), fm.tags ?? "", fm.event ?? "", path.relative(this.ctfDir, file), prov);
      indexed++;
    }
    return { indexed, skipped };
  }

  search(query: string, k = 5, snippetChars = 400): RecallHit[] {
    const terms = (query.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).slice(0, 24);
    if (terms.length === 0) return [];
    const match = [...new Set(terms)].map((t) => `"${t}"`).join(" OR ");
    const rows = this.db.query(
      "SELECT challenge, event, path, provenance, snippet(w, 1, '[', ']', ' … ', 24) AS snip, bm25(w) AS score FROM w WHERE w MATCH ? ORDER BY bm25(w) LIMIT ?",
    ).all(match, Math.min(Math.max(k, 1), 10)) as any[];
    return rows.map((r) => ({
      path: r.path, event: r.event, challenge: r.challenge, provenance: r.provenance,
      snippet: String(r.snip).slice(0, snippetChars), score: r.score,
      note: "HINT from a past writeup, not evidence for this challenge. Verify before relying on it.",
    }));
  }
}
