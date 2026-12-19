# Redcell lessons

> **Scope:** redcell-specific lessons only (architecture, harness/eval, live run ops, reporting). Redcell is a mature separate project; its operational learnings live here, not in the vault-wide general lessons file (`BrainLab 99-ai/workspace/tracking/lessons.md`).
> **Format:** `- [YYYY-MM-DD] <what happened> → <what to do instead>`
> **Background:** BrainLab `99-ai/to-review/2026-12-18-redcell-improvements.md`, `2026-12-18-redcell-5n4ck3y-team-retrospective.md`, `2026-12-18-redcell-constraints-audit.md`; code/docs `ARCHITECTURE.md`, `docs/operator.md`, `docs/harness-eval.md`.

## Architecture and session lifecycle

- [2026-12-18] A persistent role session that received a broker kill/halt notice is not safe as live authority → separate standing operator-managed team sessions (`sessions/<role>/`) from fresh run-scoped broker sessions; never resume a halted session as live authority.
- [2026-12-18] Pi session storage is not repo-local automatically, and `.json` checks miss Pi `.jsonl` files → always pass `--session-dir`, check `.jsonl`, launch standing sessions from the repo root, and archive legacy layouts during migrations.
- [2026-12-18] Team audits caught self-referential/oracle/hardcoding holes quickly → enforce frozen core in the runtime path and verify with fault-injection tests, not just happy-path tests; keep candidate changes on the explicit mutable allowlist and operator-owned baseline.
- [2026-12-18] Constraints audit found bulky/low-signal prompt text and duplicate trigger vocabulary → audit context (`bun run audit:context`) before adding more prompt/tool/checkpoint text; tighten mutable prompts rather than adding rules.
- [2026-12-18] Scribe/writeup safety needs deterministic structure and evidence checks → lint required sections/TL;DR/citations/placeholders; broker stamps metadata, appendices, redaction, and protects reviewed files.

## Harness and evaluation

- [2026-12-18] Deterministic scripted eval is cheap regression/safety smoke only; it cannot measure prompt/charter quality → use model-backed local eval for real signal; correctness/evidence checks are a hard gate, efficiency scoring (cost/tokens/tool calls/turns) is secondary only.
- [2026-12-18] After the qualified suite saturated (dev/heldout 1.0), adding synthetic mocks (`snackey-ratelimit`, `encoding-chain`, blind-SQLi dev/heldout) produced 3/3 always-solved screens and ~$0.32 spend → screen base-model difficulty first; keep only sometimes-solved tasks; prefer fixtures derived from real observed failures; bound eval spend and use `--max-cost`.
- [2026-12-18] Model fixtures need validation before use → verify reference reaches max reward, deterministic replay, no-op floor, wrong-answer canary floor, disjoint dev/heldout families, pre-registered splits; heldout stays locked until dev improves; never hit live CTF targets/tokens in evals.
- [2026-12-18] Second-model transfer on the same DeepSeek family was mixed/weak (3-trial noise; heldout regression) → do not overclaim transfer; test a genuinely different model family or more trials only after a real failure corpus.
- [2026-12-18] Model eval cost is real OpenRouter spend → report actual cost per role/total from session JSONL, cap with `--max-cost`, and record scorecards/results in the vault and repo.
- [2026-12-18] Eval runner idle cutoff stopped while scribe was still writing → completion predicate must verify terminal tasks + agents idle + no recent session/event activity, not just elapsed inactivity.

## Live CTF run operations (5n4ck3y)

- [2026-12-18] Text-only roles received screenshots they could not read; they did not stop and spent minutes on PNG/JPEG/ASCII OCR and blind Morse-derived code guesses → hard-stop on unreadable media or missing context; call `redcell_escalate`, ask the operator/user for text/transcription/vision-OCR tool before probing or guessing; do not OCR-hack or brute-force.
- [2026-12-18] Brief omitted the full challenge description (“maintenance terminal beside it”) and the second host (`snackey-console...`), and launch proceeded anyway → preflight must include full challenge description/ticket/item text, every terminal URL/host in allowlist AND brief, screenshot transcription, exact configured challenge slug, `goalPattern`, `mediaReviewed: true`, `candidateCap`, `heartbeatMs`; `redcell-launch` fails closed.
- [2026-12-18] Operator stayed silent for long stretches, initially launched into a separate Herdr workspace, and drifted into steering/solving alongside the team → operator owns a ~30s progress cadence (elapsed, run state, tasks/attempts, findings, blockers, next action), stays in the real `Redcell` workspace with `--keep-operator`, relays missing intel/escalates, does not solve for roles; log interventions with `redcell-human note`.
- [2026-12-18] Captain used URL query `challenge=termSnackey` instead of configured slug `5n4ck3y`, creating duplicate `termsnackey` vault folder/report section → pin configured challenge slug on tasks/writeups/assets; broker rejects `challenge_mismatch`; URL query values are read-only context.
- [2026-12-18] Offline Morse-analysis finding passed `output_match` and scribe marked challenge solved before `action:vend`; duplicate findings were posted twice; one cited `token:null`/`completion:"failed"` → separate sub-claim validation from goal completion; only a `goalPattern`-matching artifact (or human promotion) marks verified; dedupe findings; `goalRejectPattern` blocks contradictory evidence.
- [2026-12-18] Blind candidate testing (~100 dispatches, ~20 failed POSTs with 15–16s spacing) never tripped a breaker or escalation → `candidateCap` bounds denied/INVALID-CODE/403 attempts and trips a breaker/escalation; broker `heartbeatMs` emits progress heartbeats; escalate missing clue instead of guessing.
- [2026-12-18] Timing/provenance hid the failure modes: 24.5s measured only the lucky post-console window, total ~16m across attempts; operator interventions/escalations/media stops not recorded → persist `firstLaunchedAt` across retries, report `total_wall_ms` plus operator/escalation/media/duplicate/heartbeat telemetry, label timing scope.
- [2026-12-18] We wrote “maintenance console” while the challenge said “maintenance terminal”; hostname guided us but terminology drifted → use the challenge’s own wording in briefs/writeups; note hostnames separately.
- [2026-12-18] Once the missing console URL/context arrived the chain solved in **24.5 s / 15 commands** (`1337` → flag `y0ur4h4ck3rh4rry` → console `/api/unlock` guest → `/api/config` `__proto__` admin → `/api/vault` vendCode `8675309` → machine `action:"vend"`) → context, escalation, and verification discipline were the bottleneck, not model capability.

## Reporting, provenance, and cleanup

- [2026-12-18] Provenance wording conflicted (scribe draft vs broker-stamped metadata/appendices; auto-draft + verified) and old claims retained transient `termSnackey` labels → use single-source provenance wording; fix stale labels during cleanup; keep historical evidence/citations intact rather than silently rewriting raw evidence.
- [2026-12-18] Retrospective cleanup of solved records should not destroy canonical evidence → keep `44-ctf/<event>/<challenge>/writeup.md` canonical regardless of solved/partial/unverified; archive only superseded drafts/old reports/old sessions/runtime; final status cleanup after all objectives are solved.
- [2026-12-18] Archive, never delete: superseded drafts/trackers go under `_archive/YYYY-MM-DD-*`; generated report/summary revisions go under `_versions/`; raw broker DB/artifacts stay outside the vault.

## Tooling decision (OCR/vision)

- [2026-12-18] Screenshots/images blocked text-only roles and operator; no OCR tool was installed → added `tesseract` (`tesseract-ocr`, English data) to `docker/Sandbox.Dockerfile`, host operator helper `bun bin/redcell-ocr.ts <image>` (local Docker tesseract, no external API), and role rule to try `tesseract <file> stdout` inside sandbox before escalating `unreadable_media`; operator transcribes screenshot text into the brief and sets `mediaReviewed: true`. Defer adding a paid VLM provider until local OCR proves insufficient.
- [2026-12-18] Archived Holiday Portal notes claimed WebRTC/SDP relay; current client uses raw protobuf GamePacket over WebSocket (fields 1–18), and chunked PCK + tokenized GDScript decompilation recovered the exact WorldSync/LevelCompleteRequest seals → verify archived protocol assumptions against the current extracted client before building an exploit; PCK chunk extraction + GDScript token decompilation is a viable path.
- [2026-12-18] Holiday Portal solved solo by forging host WorldSync level-state/seals + LevelCompleteRequest for levels 0–8; server returned final_complete=true and signed progress token; goal gate accepted only that completion evidence (5.7 min solve / 5.9 min total wall).
- [2026-12-18] Godot target tooling was rebuilt ad hoc → reusable scripts now live in `tools/godot/` (PCK chunk extractor, tokenized GDScript parser/decompiler, WS/protobuf helpers); sandbox image copies them to `/opt/redcell-tools/godot`; check them before rebuilding Godot tooling from scratch.
- [2026-12-18] Post-challenge retrospective is mandatory: stop/verify canonical record, discuss with all four roles, document consensus/disagreements in vault to-review + event tracker, and apply concrete fixes in repo before next challenge (see `docs/operator.md` §7).
