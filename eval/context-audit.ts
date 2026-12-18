// Constraints audit: inventory prompt/tool/checkpoint instruction sources, token estimates,
// duplicates/near-duplicates, directive conflicts, drift and high-trigger vocabulary.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Store } from "../src/store";
import { buildCheckpoint } from "../src/checkpoint";
import { FIXTURES } from "./fixtures/fixtures";

export const HIGH_TRIGGER_WORDS = [
  "plan", "verify", "safe", "production", "compatible", "robust", "standard", "architecture",
  "comprehensive", "careful", "ensure", "always", "never", "must", "critical", "important",
  "strict", "properly", "validate", "confirm", "secure", "reliable", "thorough", "best practice", "should",
];

export interface InstructionSource {
  name: string;
  label: string;
  text: string;
  chars: number;
  approx_tokens: number;
  instructions: string[];
}
export interface ContextAudit {
  sources: InstructionSource[];
  total_chars: number;
  total_approx_tokens: number;
  total_instructions: number;
  duplicates: { text: string; sources: string[]; count: number }[];
  near_duplicates: { a: string; b: string; aSource: string; bSource: string; similarity: number }[];
  directives: { source: string; text: string; kind: "always" | "never" | "must" | "should" | "do-not" }[];
  conflict_candidates: { a: string; aSource: string; b: string; bSource: string; shared: string[] }[];
  high_trigger: { word: string; count: number; by_source: Record<string, number>; examples: { source: string; context: string }[] }[];
  low_signal_candidates: { source: string; text: string; reason: string }[];
}

const approxTokens = (s: string) => Math.ceil(s.length / 4);

function templateAt(src: string, startAfterBacktick: number): string {
  let out = "";
  for (let i = startAfterBacktick; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      const n = src[i + 1] ?? "";
      if (n === "`" || n === "\\" || n === "$") out += n; else if (n === "n") out += "\n"; else out += "\\" + n;
      i++;
      continue;
    }
    if (c === "`") break;
    out += c;
  }
  return out;
}

function extractTemplateAssignments(fileText: string, roleKeys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const role of roleKeys) {
    const re = new RegExp(`\\n\\s*${role}:\\s*\``);
    const m = re.exec(fileText);
    if (m) out[role] = templateAt(fileText, m.index + m[0].length);
  }
  const cm = /\nconst COMMON_RULES\s*=\s*`/.exec(fileText);
  if (cm) out["COMMON_RULES"] = templateAt(fileText, cm.index + cm[0].length);
  return out;
}

function unquote(s: string): string {
  try { return JSON.parse(`"${s.replace(/\n/g, "\\n")}"`); } catch { return s; }
}

function extractStrings(repoRoot: string): Omit<InstructionSource, "instructions" | "chars" | "approx_tokens">[] {
  const srcs: Omit<InstructionSource, "instructions" | "chars" | "approx_tokens">[] = [];
  const extPath = path.join(repoRoot, "extension", "redcell.ts");
  const ext = fs.existsSync(extPath) ? fs.readFileSync(extPath, "utf8") : "";
  const roles = extractTemplateAssignments(ext, ["captain", "specialist", "scribe"]);
  for (const [role, text] of Object.entries(roles)) {
    if (!text) continue;
    srcs.push({ name: `extension:${role}`, label: `extension/redcell.ts ${role} charter + common rules`, text });
  }
  const toolDesc: string[] = [];
  for (const m of ext.matchAll(/simple\("([^"]+)",\s*"((?:\\.|[^"\\])*)"/g)) toolDesc.push(`${m[1]}: ${unquote(m[2])}`);
  const sandboxDesc = /name:\s*"sandbox_exec"[\s\S]{0,300}?description:\s*"((?:\\.|[^"\\])*)"/.exec(ext);
  if (sandboxDesc) toolDesc.unshift(`sandbox_exec: ${unquote(sandboxDesc[1])}`);
  const paramDescs = [...ext.matchAll(/S\("((?:\\.|[^"\\])*)"\)/g)].map((m) => unquote(m[1]));
  if (toolDesc.length) srcs.push({ name: "tool-descriptions", label: "redcell tool descriptions", text: toolDesc.join("\n") });
  if (paramDescs.length) srcs.push({ name: "tool-param-descriptions", label: "redcell tool parameter descriptions", text: [...new Set(paramDescs)].join("\n") });

  // Actual checkpoint templates built from empty state (captain + specialist views).
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-audit-"));
    const store = new Store(path.join(dir, "a.db"));
    const cpOpts = { taskDescription: "Challenge: sample\nTarget: http://target:8080/\nGoal: solve it.", hasProxy: true, allowlist: ["target:8080"], runId: "audit-run", harnessVersion: "audit-harness", briefVersion: 1, briefRunId: "audit-run" };
    const captainCp = buildCheckpoint(store, "captain", 1_000_000, cpOpts);
    const specCp = buildCheckpoint(store, "specialist-1", 1_000_000, cpOpts);
    store.close(); fs.rmSync(dir, { recursive: true, force: true });
    srcs.push({ name: "checkpoint:captain", label: "broker checkpoint template (captain)", text: captainCp });
    srcs.push({ name: "checkpoint:specialist", label: "broker checkpoint template (specialist)", text: specCp });
  } catch { /* checkpoint audit optional */ }

  const opDoc = path.join(repoRoot, "docs", "operator.md");
  if (fs.existsSync(opDoc)) srcs.push({ name: "docs:operator", label: "docs/operator.md (appended to operator prompt)", text: fs.readFileSync(opDoc, "utf8") });
  srcs.push({ name: "task-briefs", label: "eval fixture task briefs (operator-style brief templates)", text: FIXTURES.map((f) => f.brief).join("\n\n") });

  // Optional base Pi system prompt from an actual session JSONL.
  const candidates = [
    process.env.REDCELL_AUDIT_SESSION,
    ...safeGlobModelSessions(),
  ].filter(Boolean) as string[];
  for (const f of candidates) {
    try {
      for (const line of fs.readFileSync(f, "utf8").split("\n")) {
        const e = JSON.parse(line);
        if (e?.type === "message" && e.message?.role === "system") {
          const sections = e.message.sections ?? {};
          const txt = Object.entries(sections).map(([k, v]) => `<${k}>\n${v}\n</${k}>`).join("\n");
          if (txt.trim()) srcs.push({ name: "pi:base-system", label: `Pi base system prompt sections (from ${path.basename(f)})`, text: txt });
          break;
        }
      }
      if (srcs.some((s) => s.name === "pi:base-system")) break;
    } catch { /* ignore */ }
  }
  return srcs;
}

function safeGlobModelSessions(): string[] {
  const root = path.join(os.homedir(), ".redcell", "evals", "model-runs");
  if (!fs.existsSync(root)) return [];
  const runs = fs.readdirSync(root).sort().reverse().slice(0, 5);
  const out: string[] = [];
  for (const r of runs) {
    const dir = path.join(root, r, "sessions", "captain");
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".jsonl")) out.push(path.join(dir, f));
  }
  return out;
}

function splitInstructions(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[\s>*\-–—]+/, "").replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 8 && !/^[#<\[{|`]/.test(s));
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[`*_#>\[\](){}"']/g, "").replace(/\s+/g, " ").replace(/[.!?;:]+$/g, "").trim();
}

const STOPWORDS = new Set([
  "every","full","with","from","that","this","your","have","must","should","always","never","when","then","than",
  "into","over","only","each","some","more","most","less","also","will","would","could","about","after","before",
  "under","between","within","without","using","used","use","make","made","take","give","does","don't","not",
  "are","was","were","been","being","for","and","the","an","to","of","in","on","or","if","it","is","as","by","at",
  "task","tasks","goal","goals","work","workflow","write","first","same","them","they","these","those","you",
]);
function words(s: string): string[] {
  return norm(s).split(/[^a-z0-9'-]+/).filter((w) => w.length >= 2);
}

function shingles(ws: string[], n = 3): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= ws.length; i++) out.add(ws.slice(i, i + n).join(" "));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function analyzeContext(opts: { repoRoot: string }): ContextAudit {
  const raw = extractStrings(opts.repoRoot);
  const sources: InstructionSource[] = raw.map((r) => {
    const instructions = splitInstructions(r.text);
    return { ...r, instructions, chars: r.text.length, approx_tokens: approxTokens(r.text) };
  });

  // Exact duplicates across/within sources.
  const dupMap = new Map<string, { raw: string; sources: Set<string>; count: number; texts: Set<string> }>();
  for (const s of sources) for (const ins of s.instructions) {
    const k = norm(ins);
    if (k.length < 12) continue;
    const cur = dupMap.get(k) ?? { raw: ins, sources: new Set(), count: 0, texts: new Set() };
    cur.sources.add(s.name); cur.count++; cur.texts.add(ins.trim()); dupMap.set(k, cur);
  }
  const duplicates = [...dupMap.values()].filter((d) => d.count > 1).map((d) => ({
    text: [...d.texts][0], sources: [...d.sources], count: d.count,
  }));

  // Near-duplicate instructions from different sources.
  const flat: { source: string; text: string; sh: Set<string> }[] = [];
  for (const s of sources) for (const ins of s.instructions) {
    const ws = words(ins);
    if (ws.length < 4) continue;
    flat.push({ source: s.name, text: ins, sh: shingles(ws) });
  }
  const near: ContextAudit["near_duplicates"] = [];
  for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) {
    if (flat[i].source === flat[j].source) continue;
    if (norm(flat[i].text) === norm(flat[j].text)) continue;
    const sim = jaccard(flat[i].sh, flat[j].sh);
    if (sim >= 0.72) near.push({ a: flat[i].text, b: flat[j].text, aSource: flat[i].source, bSource: flat[j].source, similarity: Math.round(sim * 100) / 100 });
  }
  near.sort((a, b) => b.similarity - a.similarity);
  const nearLimited = near.slice(0, 80);

  // Modal directives.
  const directives: ContextAudit["directives"] = [];
  for (const s of sources) for (const ins of s.instructions) {
    const low = ins.toLowerCase();
    let kind: ContextAudit["directives"][number]["kind"] | null = null;
    if (/\bdo not\b|\bnever\b|\bdon't\b/.test(low)) kind = "never";
    else if (/\balways\b/.test(low)) kind = "always";
    else if (/\bmust\b|\brequired\b|\bmandatory\b/.test(low)) kind = "must";
    else if (/\bshould\b|\bprefer\b/.test(low)) kind = "should";
    if (kind && kind !== "should") directives.push({ source: s.name, text: ins, kind });
  }

  // Conflict candidates: positive vs negative directives sharing >=2 content words.
  const conflicts: ContextAudit["conflict_candidates"] = [];
  for (const a of directives) for (const b of directives) {
    if (a.source === b.source) continue;
    const aPos = a.kind !== "never", bNeg = b.kind === "never";
    if (!(aPos && bNeg)) continue;
    const meaningful = (w: string) => w.length > 3 && !STOPWORDS.has(w);
    const aw = new Set(words(a.text).filter(meaningful)), bw = new Set(words(b.text).filter(meaningful));
    const shared = [...aw].filter((w) => bw.has(w));
    const hasSpecificPair = shared.some((w) => w === "proxy") && shared.length >= 2;
    if (shared.length >= 2 && (shared.length >= 3 || hasSpecificPair || !a.text.toLowerCase().match(/always|must/) )) conflicts.push({ a: a.text, aSource: a.source, b: b.text, bSource: b.source, shared: shared.slice(0, 6) });
  }
  const conflictLimited = conflicts.slice(0, 80);

  // High-trigger vocabulary.
  const high_trigger: ContextAudit["high_trigger"] = [];
  for (const word of HIGH_TRIGGER_WORDS) {
    const re = new RegExp(`\\b${word.replace(/\s+/g, "\\s+")}\\b`, "gi");
    let count = 0; const by: Record<string, number> = {}; const examples: { source: string; context: string }[] = [];
    for (const s of sources) {
      const ms = [...s.text.matchAll(re)];
      if (!ms.length) continue;
      by[s.name] = ms.length; count += ms.length;
      if (examples.length < 4) {
        const first = ms[0];
        const i = first.index ?? 0;
        examples.push({ source: s.name, context: s.text.slice(Math.max(0, i - 45), i + first[0].length + 65).replace(/\s+/g, " ").trim() });
      }
    }
    if (count) high_trigger.push({ word, count, by_source: by, examples });
  }
  high_trigger.sort((a, b) => b.count - a.count);

  // Low-signal candidates: long sentences in docs/charters with low directive density, or duplicate/boilerplate.
  const low_signal: ContextAudit["low_signal_candidates"] = [];
  for (const s of sources) {
    if (!/extension|docs:operator|checkpoint|tool-descriptions/.test(s.name)) continue;
    for (const ins of s.instructions) {
      const ws = words(ins);
      if (ins.length > 220 && ws.length < 35) low_signal.push({ source: s.name, text: ins.slice(0, 200) + "…", reason: "long/low-density" });
      if (/for example|e\.g\.|note that|in other words|as a reminder/i.test(ins) && ins.length > 80) low_signal.push({ source: s.name, text: ins.slice(0, 200) + "…", reason: "example/reminder boilerplate" });
    }
  }

  const total_chars = sources.reduce((a, s) => a + s.chars, 0);
  const total_approx_tokens = sources.reduce((a, s) => a + s.approx_tokens, 0);
  const total_instructions = sources.reduce((a, s) => a + s.instructions.length, 0);
  return {
    sources, total_chars, total_approx_tokens, total_instructions,
    duplicates: duplicates.slice(0, 120),
    near_duplicates: nearLimited,
    directives: directives.slice(0, 200),
    conflict_candidates: conflictLimited,
    high_trigger,
    low_signal_candidates: low_signal.slice(0, 60),
  };
}

export function renderContextAuditMarkdown(a: ContextAudit): string {
  const L: string[] = [];
  L.push("# Redcell context / constraints audit");
  L.push("");
  L.push(`Totals: **${a.total_approx_tokens} approx tokens** across audited sources (${a.total_chars} chars, ${a.total_instructions} instruction-like lines). Token estimates are chars/4; tool schema JSON overhead is not included.`);
  L.push("");
  L.push("## Source inventory");
  L.push("");
  L.push("| Source | What | Chars | Approx tokens | Instructions |");
  L.push("|---|---|---:|---:|---:|");
  for (const s of a.sources) L.push(`| \`${s.name}\` | ${s.label} | ${s.chars} | ${s.approx_tokens} | ${s.instructions.length} |`);
  L.push("");
  L.push("## Exact duplicate instructions (cross/within source)");
  L.push("");
  L.push("| Count | Sources | Instruction |");
  L.push("|---:|---|---|");
  for (const d of a.duplicates.slice(0, 30)) L.push(`| ${d.count} | ${d.sources.join(", ")} | ${d.text.replace(/\|/g, "/").slice(0, 180)} |`);
  if (!a.duplicates.length) L.push("| 1 | none | (no exact duplicates found) |");
  L.push("");
  L.push("## Near-duplicate overlaps (Jaccard ≥ 0.72, different sources)");
  L.push("");
  L.push("| Sim | Source A | Instruction A | Source B | Instruction B |");
  L.push("|---:|---|---|---|---|");
  for (const n of a.near_duplicates.slice(0, 40)) L.push(`| ${n.similarity} | ${n.aSource} | ${n.a.slice(0, 130).replace(/\|/g, "/")} | ${n.bSource} | ${n.b.slice(0, 130).replace(/\|/g, "/")} |`);
  if (!a.near_duplicates.length) L.push("| — | — | (none) | — | — |");
  L.push("");
  L.push("## Conflict / drift candidates (positive vs never/do-not directives with shared terms)");
  L.push("");
  L.push("| Shared terms | Source A | Directive A | Source B | Directive B |");
  L.push("|---|---|---|---|---|");
  for (const c of a.conflict_candidates.slice(0, 30)) L.push(`| ${c.shared.join(", ")} | ${c.aSource} | ${c.a.slice(0, 150).replace(/\|/g, "/")} | ${c.bSource} | ${c.b.slice(0, 150).replace(/\|/g, "/")} |`);
  if (!a.conflict_candidates.length) L.push("| — | — | (none detected by heuristic) | — | — |");
  L.push("");
  L.push("## High-trigger vocabulary");
  L.push("");
  L.push("| Word | Count | By source | Example context |");
  L.push("|---|---:|---|---|");
  for (const h of a.high_trigger.slice(0, 30)) L.push(`| ${h.word} | ${h.count} | ${Object.entries(h.by_source).map(([k, v]) => `${k}:${v}`).join(", ")} | ${(h.examples[0]?.context ?? "").slice(0, 160).replace(/\|/g, "/")} |`);
  L.push("");
  L.push("## Low-signal candidates");
  L.push("");
  L.push("| Source | Reason | Text |");
  L.push("|---|---|---|");
  for (const s of a.low_signal_candidates.slice(0, 30)) L.push(`| ${s.source} | ${s.reason} | ${s.text.replace(/\|/g, "/")} |`);
  if (!a.low_signal_candidates.length) L.push("| — | — | (none) |");
  L.push("");
  return L.join("\n") + "\n";
}
