# Redcell Operator Guide

The operator is the human (or model) supervising a redcell run. The roles — captain, specialists, scribe — work autonomously; the operator monitors, steers, and writes the challenge brief. This doc covers everything needed to run a challenge from scratch.

---

## 0. Team sessions (persistent)

The redcell team is a set of long-lived Pi sessions — `captain`, `specialist-1`, `specialist-2`, `scribe`, and `operator` — used across all redcell activities going forward. Keep them named, resumable, and intact; they are the team's accumulated memory.

- **Launch directory:** always the repo root, `~/Documents/redcell`. Do not launch team sessions from a per-run `~/.redcell/.../work/<role>` directory.
- **Session storage:** each role's session data lives in `~/Documents/redcell/sessions/<role>/` (for example `sessions/captain/`, `sessions/specialist-1/`, `sessions/specialist-2/`, `sessions/scribe/`, `sessions/operator/`). `sessions/` is gitignored.
- **Pi needs `--session-dir` explicitly:** cwd alone does not put sessions in `redcell/sessions/`. Without `--session-dir` Pi stores them under `~/.pi/agent/sessions/--home-buingmon-Documents-redcell--/`. Always pass `--session-dir ~/Documents/redcell/sessions/<role>` and `--name <role>`.
- **Use the default Pi agent config for team sessions:** do not point them at a throwaway `PI_CODING_AGENT_DIR` or `--agent-dir` such as `~/.redcell/idle/pi`. (`redcell-launch` deliberately uses throwaway agent dirs for its broker-managed role processes; that is separate from these operator-managed team sessions.)
- **Resuming:**

  ```bash
  cd ~/Documents/redcell
  pi --model openrouter/deepseek/deepseek-v4.1-flash-1214 \
    --session-dir ~/Documents/redcell/sessions/<role> \
    -c \
    --name <role>
  ```

  `-c` continues the most recent session in that role's directory **for the current cwd**. Launch from `~/Documents/redcell` so it picks the repo-root team session and not an older per-run session whose stored cwd was a `work/<role>` directory. To choose a specific session or to be immune to cwd filtering, pass `--session <id>` instead of `-c`.
- **Naming:** set the Pi session display name with `--name <role>`, and use the matching Herdr agent name and pane label (`captain`, `specialist-1`, `specialist-2`, `scribe`). The operator pane is the `operator` session.
- **Herdr `Redcell` workspace layout:**
  - Left column: `captain` (top), `scribe` (bottom)
  - Middle column: `specialist-1` (top), `operator` (bottom)
  - Right column: `specialist-2` (top), `control` (middle), `broker-log` (bottom)

These are the **standing operator-managed team sessions** (used for planning, audits, retrospectives and operator work). They are separate from broker-driven challenge runs: `redcell-launch` starts **fresh, run-scoped** role sessions under `~/.redcell/<event>-<challenge>/sessions/<role>/` (and `sessions/operator/`), so their transcripts archive with the run and never carry stale authority/context into a new engagement. Durable knowledge for runs comes from the broker SQLite/events/artifacts/recall plus the reconstructed checkpoint.

**Archive standing session transcripts at challenge boundaries:** before starting a new event/challenge with the standing team, move the old transcripts under `sessions/<role>/_archive/<date>/` (operator session can wait until `/clear`). Keep the active role directory empty so the next resumed/new session starts from clean context; durable findings live in the vault and redcell docs.

---

## 1. Starting a challenge

### Get the challenge URL
Open the challenge in the HHC world and click **Open Terminal**. Copy the full URL from the new tab — it contains your player `id`, `tokens`, and `dna`. Example:
```
https://snackey.2026.holidayhackchallenge.com/?&challenge=termSnackey&username=Buingmon&id=54b8166a-...&tokens=...&dna=...
```
Make sure `tokens=` is populated if the challenge requires a picked-up item first (e.g. the 5n4ck3y ticket).

### Init the config
```bash
redcell-init <event> <challenge-slug> "<full-url>" ["one-line description"]
```
Example:
```bash
redcell-init 2026-11-holiday-hack-challenge 5n4ck3y "https://snackey.2026.../?..." "Vending machine — get the ticket code and vend a badge"
```
This writes `~/.redcell/<event>-<challenge>/config.json` with the allowlist (host extracted from URL) and a `taskDescription`. Re-running is safe — it merges with an existing config.

### Write a good taskDescription
This is the most important operator input. The captain and all specialists see it in every checkpoint. A weak brief = wasted attempts.

**Always include:**
- Full challenge URL with all query params
- Proxy line: `Proxy: http://proxy:3128 (use -x http://proxy:3128 in every curl)`
- The win condition in one sentence ("server returns `{action:'vend'}` → badge drops")
- Any known codes, tokens, or secrets (e.g. "ticket code is 1337")
- The step-by-step flow if you know it

**Example of a good brief:**
```
Challenge: 5n4ck3y (Web App, 2/5)
URL: https://snackey.2026.holidayhackchallenge.com/?&challenge=termSnackey&username=Buingmon&id=54b8166a-...
Proxy: http://proxy:3128 (HTTP_PROXY is set; always -x http://proxy:3128 in curl)
RID: 54b8166a-6108-48b1-b7c8-e2fc2d0ee943

TWO-STEP FLOW (do not brute-force):
Step 1: POST {"code":"1337","rid":"<RID>"} to /api/panel/code → {"action":"flag","flag":"y0ur4h4ck3rh4rry"}
Step 2: Wait 5s, then POST {"code":"y0ur4h4ck3rh4rry","rid":"<RID>"} → {"action":"vend"} = WIN
Save both full responses (-i) as artifacts. Post finding with both hashes.
```

**What makes a brief bad:**
- Missing the full URL (specialists can't find the target)
- No proxy line (specialists scan the internal Docker network instead)
- No known codes (specialists brute-force instead of using the ticket)
- Vague win condition ("complete the challenge")

### Launch
```bash
redcell-launch <event> <challenge-slug>
```
When launching from an operator pane that must stay alive (for example the standing operator session in the `Redcell` workspace), pass `--keep-operator` (or set `REDCELL_KEEP_OPERATOR=1`): the broker, control tail, and four role sessions start in their panes, while the operator pane is left untouched. `redcell-launch` expects the role/broker/control panes to be available shell panes; exit idle standing Pi panes first if they are occupying those slots.

If a previous run was killed or left a stale crash lock, the dir is archived to `_versions/<timestamp>` and config is preserved; the new run gets a fresh run id and tokens. The captain gets a nudge 1 second after session start and self-starts. Broker-managed roles use fresh run-scoped sessions under the run dir; standing team sessions in `sessions/<role>/` are not mixed into runs. See section 0 for the manual team-session resume procedure.

### Meta-Harness evaluation (before promoting harness changes)
- `bun run eval --trials N` runs the deterministic local eval suite (`eval/tasks.ts`) through the real broker/harness; scorecards write to `~/.redcell/evals/`.
- `bun run eval --compare a.json b.json` compares candidate vs baseline per task and metric.
- Harness versions are hashed over frozen+mutable surfaces (`src/harness.ts`); everything except the explicit mutable allowlist is frozen and `eval/baseline-manifest.json` is the operator-owned trust anchor. Launch records/checkpoints/reports record `harness_version`, frozen map and git provenance.
- `bun run eval --write-baseline` deliberately updates the baseline; promotion requires matched frozen/task inventory, green `bun test` + `bun run gate`, no eval/regression, and operator approval. The deterministic suite is regression smoke only (zero signal on prompts/extension).
- Model-backed local eval: `bun run eval:model --tasks dev --trials 1 --max-cost 1.00 --out <file>` runs local fixtures (`snackey-mock`, `sqli-mock`, heldout `encoding-mock`) with real frozen model role sessions in a temp Herdr workspace/internal Docker network; never live CTF targets. Cost is summed from session JSONL `usage.cost.total` and shown per role/overall; `--max-cost` aborts high-cost trials. Heldout tasks are operator acceptance only.
- Qualified/harder benchmark + validation: `bun run eval:model --validate-fixtures`; screen tasks with `--tasks all --trials N --screen`; keep only sometimes-solved tasks in dev/heldout. Efficiency metrics (`tool_calls`, `parallel_tool_calls`, medians/variance) are secondary to correctness gates.
- Constraints audit: `bun run audit:context --out docs/constraints-audit.md` (report in repo; findings in vault `2026-12-18-redcell-constraints-audit.md`). Run audit before adding instruction material; tighten mutable prompts as candidate #2.
- Full loop, frozen/mutable rules, baseline, model benchmark and promotion criteria: `docs/harness-eval.md`.

### P0 hardening behavior (operator checklist)
- **Fail closed:** the broker refuses role ops without a valid token + run id + the pinned extension/tool-manifest handshake (`src/attest.ts`); a plain Pi session cannot act as a role. The extension verifies the handshake on `session_start`.
- **Single writer:** `broker.lock` prevents a duplicate broker for the same run; stale locks are replaced, and `redcell-launch` archives stale/crashed run dirs before starting fresh.
- **Kill:** `redcell-kill` records the kill (and a fallback DB kill event if the admin socket is unreachable), revokes tokens, stops containers, then reaps role Pi processes, the tail watcher and the broker. DB/events/artifacts are never deleted; `broker.sock`/`admin.sock` are cleaned by the broker on exit.
- **Brief versioning:** fresh launches increment `briefVersion`, record `briefRunId`, and archive older `taskDescription` text under `briefHistory` (shown as historical in checkpoints).
- **Provenance/checkpoint:** checkpoints include run id, brief version, validator vs human-promoted provenance, pending approval expiry, saved assets, observed target rate-limit/backoff state, dead-end hypotheses and a broker-authored next action.
- **Post-run access:** `REDCELL_CTF_DIR=<vault>/44-ctf bun bin/redcell-report.ts <event>-<challenge>` rebuilds from the newest live or `_versions/<ts>` run dir with no broker running (the env override beats a stale `ctfDir` saved in old run configs); `src/session-audit.ts` resolves archived runs.
- **Solve timing:** writeups carry `run_id`, `harness_version`, `started_at`, `first_task_at`, `solved_at`, `time_to_solve_ms`, `elapsed_ms`, and `timing_source` (`broker` or `derived` for backfilled records); report results table and Appendix C show the recorded solve time and timing coverage.
- **Scribe guardrail:** `redcell_write_writeup` fails with `history_incomplete` until the scribe has paged `redcell_history` to its final page (`more=false`).
- **Redaction minimum:** `redcell-init` adds URL `tokens`/`dna` values to config `secrets`; config merging also auto-extracts them from the brief.

---

## 2. Monitoring a run

### Quick status
```bash
redcell-status <event>-<challenge>
# e.g.: redcell-status 2026-11-holiday-hack-challenge-5n4ck3y
```
Shows: halted/killed/captain_down flags, all tasks (state/attempts/trips), active leases, findings (verified vs unverified), pending approvals.

### Watch the event feed
The **control** pane in herdr shows the live event stream. Key things to watch:
- `captain task` — what the captain assigned and to whom
- `specialist-N note/observation` — what the specialist found
- `broker breaker` — a specialist repeated the same request 3× without new evidence (stuck loop)
- `broker cap_hit` — a budget or rate limit was hit
- `specialist-N finding` — a claimed result (unverified until a validator passes)
- `broker validation pass` — finding is now verified

### Read artifacts
Artifacts live at `~/.redcell/<run>/artifacts/raw/<hash>`. Find the hash from the event log:
```bash
python3 - <<PYEOF
import json, pathlib
run = pathlib.Path.home() / ".redcell/2026-11-holiday-hack-challenge-5n4ck3y"
arts = run / "artifacts/raw"
events = [json.loads(l) for l in (run/"events.jsonl").read_text().splitlines() if l.strip()]
for e in events[-10:]:
    b = json.loads(e["body"]) if isinstance(e["body"], str) else e["body"]
    art = b.get("result_artifact","")
    if art:
        print("seq", e["seq"], art[:12], "|", str(b.get("command",""))[:100])
        afile = arts / art
        if afile.exists(): print(afile.read_text(errors="replace")[:300])
PYEOF
```

---

## 3. Operator actions

### Approve / reject a specialist's out-of-scope request
When a specialist tries a command outside the allowlist, they post an `approval-request`. The captain usually handles these; escalations come to you.
```bash
# In the operator pane:
bun bin/redcell-human.ts <run> approve <seq> "reason"
bun bin/redcell-human.ts <run> reject <seq> "reason"
```

### Promote a finding manually
If you verified the result yourself (e.g. the game accepted the flag) but the validator didn't pass:
```bash
bun bin/redcell-human.ts <run> promote <finding-id> "verified manually — game accepted the answer"
```

### Kill the run
```bash
redcell-kill <event>-<challenge>
# e.g.: redcell-kill 2026-11-holiday-hack-challenge-5n4ck3y
```
Stops all Pi sessions, removes sandbox containers, records a kill event. The next `redcell-launch` auto-cleans and starts fresh.

---

## 4. When to intervene

| What you see | What to do |
|---|---|
| Captain wrote task goals without the target URL | Kill, update `taskDescription` with the URL, relaunch |
| Specialists scanning internal Docker network | Same — they're missing the proxy line in the brief |
| Specialist brute-forcing without a known code | Kill, add the code to `taskDescription`, relaunch |
| `broker breaker` on the same command 3× | Captain should reassign; if captain_down, kill and relaunch |
| 403 on a known-correct code | May be rate-limited; kill, wait, relaunch with a cookie-jar step and a 5–30s delay between steps |
| `artifact_bytes` growing fast with no findings | Specialists are looping — read recent artifacts, then kill and add specific guidance to the brief |
| Scribe blocked (`ENOENT /Users/...`) | Known issue — `REDCELL_CTF_DIR` doesn't reach the scribe's Pi session; writeup is saved to wrong path. Workaround: set it correctly in config or ignore and copy the writeup manually after the run |

---

## 5. Diagnosing a stuck run

```bash
# How many events? Any findings?
redcell-status 2026-11-holiday-hack-challenge-5n4ck3y

# What are the last 20 events?
python3 - <<PYEOF
import json, pathlib
run = pathlib.Path.home() / ".redcell/2026-11-holiday-hack-challenge-5n4ck3y"
events = [json.loads(l) for l in (run/"events.jsonl").read_text().splitlines() if l.strip()]
for e in events[-20:]:
    b = json.loads(e["body"]) if isinstance(e["body"], str) else e["body"]
    text = str(b.get("goal") or b.get("text") or b.get("command") or b.get("claim") or "")[:160]
    print(e["seq"], e["role"][:10], e["kind"][:16], "|", text)
PYEOF
```

Common patterns:
- **Orientation loop** (`pwd; ls; env` with no curl to the target): brief is missing the URL
- **Brute-force loop** (same endpoint, incrementing codes): brief is missing a known code
- **Internal network scan** (172.18.0.x): brief is missing the proxy line
- **403 on correct code**: rate-limited or session expired; wait and retry with cookie jar

---

## 6. What the proxy and sandbox do

- Each specialist runs in an isolated Alpine container (`redcell-sandbox:local`) with no direct internet
- Outbound traffic is routed through `proxy:3128` (HTTP CONNECT proxy, `redcell-proxy:local`)
- Only hosts in `config.json → allowlist` are permitted through the proxy
- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` are set automatically in the sandbox — wget and Python requests use them without `-x`; curl needs `-x http://proxy:3128` explicitly
- The broker runs `docker exec` to get into the sandbox containers — this requires the Docker group on the launching shell

---

## 7. After a solve

1. Check `redcell-status` for verified findings
2. If the scribe produced a writeup (`~/redcell-out/44-ctf/<event>/<challenge>/`), copy it to the Mac vault at `44-ctf/<event>/<challenge>/`
3. If the game needs a manual action to record the win (e.g. a browser-side `postMessage`), do it in the browser
4. `redcell-kill <run>` to clean up containers

---

## 8. Config reference

`~/.redcell/<event>-<challenge>/config.json` fields that matter to the operator:

| Field | Purpose |
|---|---|
| `allowlist` | `[{host, port}]` — hosts the proxy permits. Auto-set by `redcell-init` from the URL |
| `taskDescription` | Free-text brief shown to all roles in every checkpoint. The most important operator input |
| `submissionAccept` | String the server returns on a correct flag submission — used by the validator. Leave empty if unknown |
| `secrets` | Strings redacted from writeups (API keys, passwords). Add anything sensitive the specialists discover |
