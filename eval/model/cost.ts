// OpenRouter cost accounting from omp/Pi session JSONL (usage.cost.total) for model-backed eval.
import * as fs from "node:fs";
import * as path from "node:path";

export interface UsageCost {
  usd: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  tool_calls: number;
  parallel_tool_calls: number;
}
export interface CostSummary {
  total_usd: number;
  by_role: Record<string, UsageCost>;
  sessions: Record<string, string[]>;
}

export function emptyCost(): UsageCost {
  return { usd: 0, turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, reasoning_tokens: 0, tool_calls: 0, parallel_tool_calls: 0 };
}

function addUsage(dst: UsageCost, src: UsageCost): void {
  dst.usd += src.usd; dst.turns += src.turns; dst.input_tokens += src.input_tokens; dst.output_tokens += src.output_tokens;
  dst.cache_read_tokens += src.cache_read_tokens; dst.reasoning_tokens += src.reasoning_tokens;
  dst.tool_calls += src.tool_calls; dst.parallel_tool_calls += src.parallel_tool_calls;
}

export function parseSessionCostText(text: string): UsageCost {
  const out = emptyCost();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type !== "message" || e?.message?.role !== "assistant") continue;
    const u = e.message.usage ?? {};
    const c = u.cost ?? {};
    const usd = Number(c.total ?? c.totalFromProvider ?? 0) || 0;
    out.usd += usd;
    out.turns += 1;
    out.input_tokens += Number(u.input ?? 0) || 0;
    out.output_tokens += Number(u.output ?? 0) || 0;
    out.cache_read_tokens += Number(u.cacheRead ?? 0) || 0;
    out.reasoning_tokens += Number(u.reasoning ?? 0) || 0;
    const content = e.message.content;
    if (Array.isArray(content)) {
      const calls = content.filter((p: any) => p && p.type === "toolCall").length;
      out.tool_calls += calls;
      if (calls > 1) out.parallel_tool_calls += calls;
    }
  }
  out.usd = Math.round(out.usd * 1e8) / 1e8;
  return out;
}

export function parseSessionCost(file: string): UsageCost {
  try { return parseSessionCostText(fs.readFileSync(file, "utf8")); } catch { return emptyCost(); }
}

export function summarizeRunCost(sessionsRoot: string): CostSummary {
  const total = emptyCost();
  const byRole: Record<string, UsageCost> = {};
  const sessions: Record<string, string[]> = {};
  if (!fs.existsSync(sessionsRoot)) return { total_usd: 0, by_role: {}, sessions: {} };
  for (const ent of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const role = ent.name;
    const dir = path.join(sessionsRoot, role);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)).sort();
    if (files.length === 0) continue;
    const roleCost = emptyCost();
    for (const f of files) addUsage(roleCost, parseSessionCost(f));
    byRole[role] = roleCost;
    sessions[role] = files;
    addUsage(total, roleCost);
  }
  total.usd = Math.round(total.usd * 1e8) / 1e8;
  return { total_usd: total.usd, by_role: byRole, sessions };
}

export function costExceedsLimit(summary: CostSummary, maxUsd: number): boolean {
  return maxUsd > 0 && summary.total_usd > maxUsd;
}
