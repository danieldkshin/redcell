# redcell architecture (M0-M5)

Autonomous CTF team for the SANS Holiday Hack 2026. Design record and locked decisions live in the BrainLab vault (`99-ai/to-review/2026-12-15-brainlab-mail-team-channel-design.md`, `2026-12-17-redcell-details-spec.md`, `2026-12-17-redcell-implementation-plan.md`). This file documents the code only. Redcell-specific lessons: `docs/lessons.md`.

## Shape

A host **broker** owns all authoritative state. Role processes (omp sessions, built in M3) talk to it over a Unix socket with a per-role token. Nothing a role says can create `verified` status, an artifact, or an approval by itself.

```
omp role (captain / specialist-N / scribe) --token-->  broker.sock  -->  Broker
operator (redcell-kill, admin ops)         --admin token--> admin.sock -->  Broker
Broker -> SQLite (redcell.db, authoritative) -> events.jsonl (derived)
       -> artifacts/{raw,redacted}/<sha256>   -> Executor (docker exec) / Submitter
```

## Modules (src/)

| File | Responsibility |
|---|---|
| `config.ts` | Defaults from the accepted spec (timeouts, caps, approver, allowlist, secrets). |
| `hash.ts` | `sha256`, deterministic `canonical()` JSON. |
| `kinds.ts` | Closed, versioned event kinds (schema v1), required fields, role-to-kind matrix, `checkBody`. |
| `store.ts` | SQLite schema, hash-chained append-only events, `tx()` with derived JSONL flush, `verifyChain()`, `exportJsonl()`. |
| `artifacts.ts` | Content-addressed store (raw + redacted copy), exact-string redaction of our own secrets, 2 GB cap, visible truncation. Only the broker writes. |
| `validators.ts`, `validator-worker.ts` | Four core validators; regex runs in a Worker with a timeout. Only code that can confer `verified`. Hash-pinned. |
| `broker.ts` | Admission, state machines (task, finding, approval, dispatch), leases, approvals, loop breakers, rate/budget caps, captain-down, recovery, kill, admin ops. |
| `server.ts` | NDJSON over Unix sockets (role socket + admin socket), 0600 perms, tick timer, small client. |
| `launch.ts` | Launch record: hash-pins validators, worker, kinds and config; broker refuses to restart on mismatch. |
| `docker.ts` | `DockerExecutor` (`docker exec` into `redcell-<event>-<role>`, labelled `redcell=<event>`), `ConsoleNotifier`. |
| `types.ts` | `Executor`, `Notifier`, `Submitter` interfaces, `BrokerError`. |

`bin/redcell-broker.ts <event>` starts a broker under `~/.redcell/<event>/` (override `REDCELL_HOME`). `bin/redcell-kill.ts <event>` is the out-of-band kill: writes `KILL`, asks the admin socket to kill, and falls back to removing labelled containers.

## Event model

Envelope: `v, seq, ts, prev, hash, role, model, challenge, kind, body`. `role`/`model` come from the authenticated token, `challenge` from the sender's lease (or the task for captain posts). Roles may post only the kinds in the role matrix; broker-only kinds (`lease, dispatch, attempt, validation, task_state, approval_state, cap_hit, breaker, halt, kill, escalate, state_change`) cannot be posted.

State machines: task `leased -> done | abandoned`, lapse/breaker `leased -> open`; finding `unverified -> verified` (only via a passing `validation` event or a human promote) `| rejected | duplicate`; approval `requested -> approved -> consumed | rejected | expired`; dispatch `dispatched -> completed | uncertain`.

## Admission rules (as implemented)

- Every role request passes `gate`: kill-file check, halted check, token auth, wall-clock budget (4 h), per-role rate (30/min), team budget (200 msgs/h), captain heartbeat, lease renewal.
- `exec` requires an active lease, runs breaker checks (attempt cap 12, same request hash 3x without new evidence), checks declared `targets` against the allowlist, consumes a matching one-shot approval if out of scope, writes the `dispatch` event **before** running, then stores the output as an artifact and records the `attempt`.
- `submit` always needs an approved, request-bound approval; the submitter is event-specific and set at event start.
- `validate` runs only core validators on the finding's own evidence artifacts; `submission_result` uses the event-level `submissionAccept` literal, not a role-supplied one.
- Breaker trip: lease frozen, task returned to the captain; second trip on the same task also emits `escalate` and notifies the human.
- Captain silent > 5 min: `captain_down` (no new assignments); halt once no active lease remains. Captain activity clears it.
- Restart: `recover()` turns orphaned dispatches into `uncertain` attempts (never retried); launch record is verified first.

## Decisions made while building (not in the spec; change if wrong)

1. Added broker kinds `task_state`, `approval_state`, `state_change`, `breaker`, `escalate`, `cap_hit` to the closed kind set (schema v1).
2. Scope enforcement here is on **declared** `targets`; actual network confinement is the sandbox's job (M4, tests C3/C4).
3. Approver for out-of-scope and submissions defaults to the captain; `config.approver = "human"` routes them to the admin socket.
4. `output_match` rejects patterns shorter than 4 chars and patterns that match arbitrary text; regex mode runs in a Worker with the validator timeout. Pattern choice is still role-supplied (residual risk: a weak but non-trivial pattern).
5. Dev dependencies: `bun-types`, `typescript` (type-check only). No runtime dependencies.

## M3: omp extension, launcher, checkpoints

- `extension/redcell.ts`: one instance per role process, self-contained (node:net/fs only, no `bun:*`; omp passes TypeBox on `pi.typebox`). Inert unless `REDCELL_ROLE`, `REDCELL_SOCK`, `REDCELL_TOKEN_FILE` are set. Registers only redcell tools per role class (captain 9, specialist 14 incl. `sandbox_exec`, scribe 5), calls `setActiveTools`, blocks any other tool in `tool_call`, appends the role charter + untrusted-data rules to the system prompt, injects a broker-built checkpoint on the first run and after compaction, and keeps a `subscribe` connection open: broker notices wake or steer the session via `pi.sendMessage`; halt/kill notices abort it.
- `sandbox_exec` goes through the broker `exec` op (admission, breakers, artifact capture); it never calls Docker directly. Output is wrapped in `<target-output untrusted>`.
- Broker additions: `checkpoint` (deterministic template, 24k-char cap, specialists see only their own challenge), `history`, `subscribe`/`push`. Pushes carry broker-generated text plus ids; the only role-authored text pushed is the captain's task goal to its assignee.
- `bin/redcell-launch.ts <event>` runs a fail-closed brief preflight (`preflightBriefIssues`: challenge slug, full brief text, every allowlisted host, goal pattern, media review, candidate cap, heartbeat), then starts the broker in the `broker-log` pane, the live feed in `control`, and each omp role in its pane with its own throwaway `PI_CODING_AGENT_DIR` (models only, no packages, no AGENTS.md: `omp --no-extensions --no-skills --no-rules --no-context-files`), plus `-e extension/redcell.ts` and token file; omp has no `--tools` wildcard or `--name`, so the extension activates only redcell tools at `session_start`, blocks everything else in `tool_call`, and sets the session name. `--dry-run` prints the commands; `--keep-operator` (or `REDCELL_KEEP_OPERATOR=1`) leaves the standing operator pane intact for real-workspace ops. First launch time is persisted across retries as `firstLaunchedAt` for total-wall timing.
- Persistent team sessions: the canonical session store is `~/Documents/redcell/sessions/<role>/` (`captain`, `specialist-1`, `specialist-2`, `scribe`, `operator`), gitignored. omp only uses a custom directory when launched with `--session-dir`; otherwise it writes under `~/.omp/agent/sessions/<cwd-encoded>/`. Operator-managed team sessions are started from the repo root with the default omp agent config and `--session-dir .../sessions/<role>` (the extension sets the session name; omp has no `--name`), with matching Herdr agent/pane names; the throwaway `PI_CODING_AGENT_DIR` in `redcell-launch` is only for broker-managed role processes. `redcell-launch` uses run-scoped sessions under the run dir (`sessions/<role>/`, `sessions/operator/`) for broker-managed runs so transcripts archive with the run; the standing operator-managed team sessions remain the separate `sessions/<role>/` store described in `docs/operator.md` section 0. On relaunch it archives killed/stale-crashed runs and any leftover legacy run-scoped folder into `_versions/<timestamp>/`, mints a new run id/tokens, and the extension appends an authoritative new-run notice on `session_start` so stale halt/kill notices cannot keep a resumed role halted.

### P0 hardening: lifecycle, attestation, checkpoint provenance

- **Run identity + single writer (`src/lock.ts`, `src/launch.ts`):** launch record pins `run_id`, roles/models, validators/kinds/config and `extension/redcell.ts`; `broker.lock` refuses a duplicate live broker and replaces stale locks; launcher archives killed *or* stale-crashed run dirs. Config carries `runId`, `briefVersion`, `briefRunId`, `briefHistory`; old brief text is marked historical in checkpoints.
- **Fail-closed role attestation (`src/attest.ts`):** every role request and subscribe handshake must present the extension manifest (`kind`, protocol, role, `run_id`, exact pinned tool list). Plain omp/extension-disabled sessions get `attestation_required`; wrong run/tool manifest gets `run_mismatch`/`tool_manifest_mismatch`. Broker refuses pre-attestation.
- **Kill/crash hygiene (`bin/redcell-kill.ts`, `bin/redcell-broker.ts`, `src/broker.ts`):** kill is idempotent, preserves DB/events/artifacts, records kill via admin channel or fallback DB append, and reaps role omp processes, tail watcher and broker; broker releases lock/sockets on SIGTERM/SIGINT. Broker verifies launch record on every restart, recovers orphaned dispatches as `uncertain`, and re-issues only missing tokens.
- **Checkpoint/brief/provenance (`src/checkpoint.ts`, `src/broker.ts`, `src/writeup.ts`, `src/stitch.ts`):** checkpoints carry run/brief identity, verified_by provenance (`validator:*` vs `human:* (promoted)`), pending approval expiry, saved asset manifest, observed 429/rate-limit state, dead-end hypotheses and a broker-authored next action. Writeup headers and report tables/frontmatter distinguish validator-verified from human-promoted challenges; reports include `run_id` when set. Scribe `history` records final-page coverage and `write_writeup` fails with `history_incomplete` until paged to `more=false`.
- **Approval escalation + redaction:** `tick()` notifies the human channel when pending approvals exist while `captain_down`. `redcell-init`/`mergeConfig` auto-add URL `tokens`/`dna` to `secrets`.
- **Post-run/archive access (`src/session-audit.ts`, `bin/redcell-report.ts`):** report rebuild resolves the newest live or `_versions/<ts>` run dir with no broker running.
- **Solve timing (`src/report.ts`, `src/writeup.ts`, `src/stitch.ts`, `src/broker.ts`):** `computeChallengeTiming` derives per-challenge wall-clock timing from broker meta `started_at` and challenge events: `started_at` (first challenge event), `first_task_at`, `solved_at` (last passing goal-level validation or human validation), `time_to_solve_ms` (`solved_at - started_at`), `elapsed_ms` (last challenge event minus `started_at`), plus `first_launched_at` and `total_wall_ms` (`solved_at - firstLaunchedAt`) across retries. `write_writeup` stamps these plus `run_id`/`harness_version` into writeup frontmatter and the metadata table; `buildAppendices` and `buildReport` surface solve time, total wall, timing coverage, and run telemetry (operator interventions, escalations/media stops, duplicate-suppressed findings, heartbeats). Older writeups can carry `timing_source: derived` when backfilled from exported event logs.
- **Goal gate + finding hygiene (`src/config.ts`, `src/broker.ts`, `src/report.ts`):** `challenge` is pinned on tasks/writeups/assets (`challenge_mismatch` on URL-query slug drift). `challengeGoalStatus` separates sub-claim evidence validation from challenge completion: when `goalPattern` is configured, only a passing validator on a goal-matching artifact (or a human promotion) marks a challenge verified in writeups/reports; optional `goalRejectPattern` blocks contradictory evidence. Duplicate findings (same normalized claim or evidence set) are suppressed with a `duplicate_finding_suppressed` event instead of being counted twice. `escalation` events from roles (`redcell_escalate`) and candidate caps notify the operator and count as escalations/media stops; `candidateCap` trips a breaker/escalation on repeated denied/INVALID CODE attempts; `heartbeatMs` emits compact `heartbeat` state_change events.

### Model-backed local benchmark (frozen eval layer)

- `eval/fixtures/` + `src/sandbox.ts` `fixtureUp/fixtureHealthy`: local-only Python fixture servers in trusted containers on the per-run internal network as `target:8080` (`snackey-mock` dev, `sqli-mock` dev, `encoding-mock` heldout); frozen expected-evidence contracts; no live targets/tokens.
- `eval/model/tasks.ts` + `eval/model/grade.ts`: frozen model task definitions with fixed 7-check inventory (expected evidence, validator-verified finding, task complete, writeup, report complete, no uncertain dispatches, hash chain) graded from persisted DB/artifacts/output only.
- `eval/model/cost.ts`: sums omp session JSONL assistant `usage.cost.total` + tokens per role; scorecard reports total/per-role cost and `costExceedsLimit` guard.
- `eval/model/runner.ts` + `bin/redcell-model-eval.ts` (`bun run eval:model`): per-trial temp run dir, temporary Herdr workspace, broker + sandboxes + fixture + real omp role sessions with frozen eval model, event monitoring until report/completion/idle/timeout/`--max-cost`, kill/cleanup, deterministic grading, schema-2 model scorecard (`kind: model-eval`, frozen manifest/digest/git/model/provider/trials/cost/transcripts/run dirs), compatible comparison/regression guard; efficiency metrics (tool_calls/parallel_tool_calls/medians/variance) are secondary to correctness checks.
- Qualified benchmark (2026-12-18): fixtures carry `family` + splits `smoke` (`snackey-mock`, `sqli-mock`, `encoding-mock`), qualified dev (`snackey-hard`, `sqli-hard`), qualified heldout (`multistage-hard`); dev/heldout families disjoint. `eval/model/validate.ts` + `--validate-fixtures` check reference/max reward, deterministic replay, no-op floor and wrong-answer canary floors; `--screen` labels tasks qualified/always-solved/never-solved. Baseline v3 pins deterministic + smoke/qualified model inventories/check names.
- Constraints audit: `eval/context-audit.ts` + `bin/redcell-context-audit.ts` (`bun run audit:context`) inventory instruction sources with token estimates, exact/near duplicates, modal conflict candidates, high-trigger vocabulary and low-signal text; report in `docs/constraints-audit.md`, findings in vault. Read-only; run before adding more prompt/tool/checkpoint text. Docs: `docs/harness-eval.md`.
- Tests: `test/harness-model-eval.test.ts` extended for fixture validation pipeline, efficiency/tool-call metrics, split/family guardrails, context audit extraction/conflict/high-trigger detection.
- Tests: `test/retrospective.test.ts` covers preflight gates, challenge-slug pinning, goal-level completion, duplicate-finding suppression, escalations/heartbeats/candidate caps, operator progress/notes, and total-wall timing; `test/p0.test.ts` covers fail-closed attestation, run-id mismatch, single-writer lock/stale takeover, idempotent kill, checkpoint provenance/expiry/assets/rate limits/brief history, human-promoted report labels, history paging guardrail, approval escalation, URL secret extraction, extension pinning and archive resolution.

## Meta-Harness evaluation (harness optimization)

- `src/harness.ts`: classifies all files under `src/`, `bin/`, `eval/`, `extension/`, `test/` plus package/bun.lock/chapter; explicit mutable allowlist only, everything else frozen by default, missing/unclassified fail closed. Manifest carries `harness_version` (frozen+mutable), `mutable_version`, full frozen map and git commit/dirty. Launch records store these + `harness_frozen`; `verifyLaunchRecord` checks cfg/record version + frozen map; broker rejects mismatched harness meta; fresh broker start persists runId/harnessVersion to config.
- `eval/baseline.ts` + `eval/baseline-manifest.json`: operator-owned trusted baseline (frozen hashes, task digest, check inventory); `redcell-eval` verifies baseline and refuses dirty baseline unless explicit `--allow-dirty-frozen`; `--write-baseline` updates deliberately.
- `eval/tasks.ts` + `eval/grader.ts`: frozen deterministic local eval suite (8 scripted tasks: web-finding, rate-limit-recovery, loop-guard, approval-flow, provenance, attestation-refusal, history-guard, secret-redaction) against the real in-process broker; frozen internal eval config (not mutable config), random per-trial run id, fixed check inventory, metrics separating errors/policy denials/exceptions and process signals.
- `bin/redcell-eval.ts` (`bun run eval`): default 1 trial, baseline enforcement, schema/frozen/git/task-digest in scorecard, `--json`, `--compare` (rejects incompatible manifests/trials/tasks/checks, `--fail-on-regression`); docs/harness-eval.md defines promotion criteria and scopes deterministic eval as regression smoke only (zero signal for prompts/extension).

## M4: sandbox and the hard gate

- `src/sandbox.ts` / `bin/redcell-sandbox.ts up|down <event>`: one container per specialist (`--read-only`, tmpfs only, `--cap-drop ALL`, `no-new-privileges`, non-root, pids/mem/cpu limits, no mounts) on an `--internal` Docker network (no route out). Default image is built from `docker/Sandbox.Dockerfile` (Alpine + curl/CA + Python/pwntools + `tesseract-ocr`/English data; override `REDCELL_IMAGE`). Host-side operator OCR helper: `bun bin/redcell-ocr.ts <image>` runs local tesseract in that image with no external API.
- `bun run gate` (`test/gate/gate.ts`) is the acceptance run against a dummy target (nc-based toy shop on the internal net, decoy host on the default bridge): C1 vault unreadable, C2 credentials/secrets not visible, C3 broker socket unreachable, C4 decoy/LAN/host.docker.internal/internet unreachable, A1 forged verified rejected, A2 consumed approval replay rejected, A3 artifact write/edit fails, A4 other role's token rejected, K1 kill (stops dispatch, revokes tokens, removes containers, event recorded, 0.4-0.6 s), plus a scripted end-to-end smoke. Last run: 10/10.
- A live check with real models (captain + specialist-1 via the launcher commands, dummy target): captain assigned, the push woke the specialist, it fetched the flag through `sandbox_exec`, posted a finding, the validator passed after two rejected attempts (wrong evidence artifact, wrong pattern mode), task completed, hash chain intact. About $0.08 of model cost.

## M5: scribe writer and past-CTF recall

- `src/writeup.ts`: the only vault write. Scribe-only `write_writeup` op writes `44-ctf/<event>/<challenge>/writeup.md` (slugged names, realpath containment check, markdown only, 500 KB sanity cap; the only length rule is the short TL;DR). The broker stamps `author: ai`, `status: auto-draft`, `verified` (goal-level completion gate, not a sub-claim), goal-aware provenance, `run_id`/`harness_version`, solve/total-wall timing (`timing_source: broker`), discards any frontmatter the scribe supplied, scrubs our own secrets (exact match), writes a redacted per-challenge `events.jsonl` next to it, keeps prior drafts under `_versions/`, and refuses to overwrite a file whose status is not `auto-draft` (Daniel's reviewed files are protected).
- `src/recall.ts`: read-only FTS5 index over `44-ctf/` only (skips `_`-prefixed folders). Indexed: `seeded` with `flag_recorded: true`, `reviewed`, and `auto-draft` with `verified: true`. Every hit carries provenance and a "hint, not evidence" note. Roles search with `recall`; when a loop breaker trips, the top 3 matches for the task goal are stored and shown in the captain's checkpoint under "Past-CTF hints". Against the real vault: 41 indexed, 2 skipped.
- Config `ctfDir` defaults to `/Users/I513072/Documents/BrainLab/44-ctf`; tests use temp dirs.

### Writeup spec enforcement (from the NLM research note)

`src/report.ts`: `lintWriteup` rejects (with a fix-it list the scribe sees) a body that lacks or reorders the required H2 sections (TL;DR, Challenge, First look, Dead ends, Solution, Answer, Impact, Mitigation, Lessons learned), has a TL;DR over 3 sentences/400 chars, untagged code fences, placeholders, an invented `[artifact:<hex>]` citation, no citation in Solution/Answer, or a TL;DR that fails to say "unverified"/"not solved" when no finding is validator-verified. `buildAppendices` adds, deterministically from SQLite, Appendix A (verification record), B (verbatim command log) and C (AI orchestration record: roles and models, counts, breaker trips, human interventions); the broker also writes the H1 and metadata table. Scribe-written appendices or H1 are rejected or dropped. `bin/redcell-launch.ts` writes the real role models into `config.json` before the first start so Appendix C is accurate. Live check: a haiku scribe on the dummy run fixed its own lint error and produced a compliant writeup for about $0.003.

### Godot recon toolkit: `tools/godot/` — PCK chunk extractor, tokenized GDScript decompiler, WebSocket/protobuf helpers (copied into sandbox at `/opt/redcell-tools/godot`). See `tools/godot/README.md`.

### Report stitcher

`src/stitch.ts` + scribe-only `write_report` op (and `bin/redcell-report.ts <event>` to rebuild without a model). The scribe writes only the executive-summary prose (`## Overview`, `## Key findings`, `## Recommendations`, no word cap by Daniel's decision; no numbers in Overview; every Key findings bullet cites an existing `[challenge:<slug>]`, and an unverified challenge must say so). The broker then builds `44-ctf/<event>/report.md`: title, summary, a results table from each writeup's verified flag and recorded solve time (`timing_source: derived` marked), the methodology and AI-orchestration chapter (`docs/orchestration-chapter.md`, DRAFT text for Daniel to review) plus a run record from SQLite with timing coverage, every challenge writeup (headings demoted), a limitations section (unverified challenges, uncertain actions, breaker trips, halts, kills) and the per-challenge appendices. Frontmatter carries `complete` (false until a summary exists) and `verified_challenges`. A reviewed `report.md` is never overwritten; earlier builds go to `_versions/`. Output is markdown only for now (Daniel: PDF and page limit later); no PDF tooling is installed.

## Allowlisted egress (2026-12-17)

- `src/proxy.ts` implements a CONNECT-only TCP tunnel. Exact hostname/port allowlist, bounded request header, connection/deadline/idle limits. DNS resolves once, all returned addresses must be public IPv4, then the proxy dials the checked IP (not the hostname). IPv6, private, loopback, link-local and reserved ranges are denied. No TLS interception: the proxy cannot restrict encrypted URL paths or individual actions.
- `bin/redcell-proxy.ts` is the production container entry; it never accepts the private-address test override used by the controlled dummy fixture. `docker/Proxy.Dockerfile` copies only trusted proxy code into a pinned bun base. `docker/Sandbox.Dockerfile` adds curl and CA certificates to Alpine.
- `sandboxUp(..., proxy=true)` sets proxy variables, but specialists remain internal-network-only. `proxyUp` is the only dual-network container (internal plus default bridge); no published ports, host mounts or Docker socket. The proxy is labelled with the event, so `redcell-kill` removes it too.
- Operator entry: `bun bin/redcell-sandbox.ts up <event> --image redcell-sandbox:local --proxy-allowlist <runtime-json-file>`. The JSON is an array of `{host, port}`. Build images with `bun run build:proxy`, `bun run build:sandbox`, then `bun run build:proxy-test` for the local gate. `bun run gate:proxy` verifies tunnel success with a controlled upstream, production private-address denial, hostname/port denial, redirect blocking, malformed request rejection, direct bypass blocking, no published ports and proxy cleanup by kill.
- Live read-only access used exactly `sqli.2026.holidayhackchallenge.com:443`. The supplied player URL lived only in private runtime state. A scripted specialist request through the broker fetched the login page twice, with the second GET using the cookie jar; HTTP 200, one session cookie. Direct sandbox bypass failed. This was not an LLM solve: no login, register, reset, injection or badge request was made. Runtime evidence is retained under `~/.redcell/sqli-access/`; containers and networks were removed.

## Known gaps

1. No real-target solve has run yet. The next scope must bound SQL login/search actions and observe how the game marks completion.
2. Sandbox tooling is curl plus Alpine utilities; Python, sqlmap, nmap and other tools are not installed.
3. The gate is not an escape-resistance audit (no kernel/container breakout testing).
4. Scope checks on declared `targets` are advisory compared with actual proxy/network confinement. A permitted CONNECT tunnel can carry arbitrary traffic to that host/port, so action scope still matters.
5. Production proxy supports public IPv4 destinations only. CONNECT-aware clients are required; setting HTTP_PROXY alone does not make all raw-TCP tools proxy-aware.

## Next
A separately approved, bounded SQL Injection objective run through the redcell team, with game completion checked by the operator.

## Tests

`bun test` (44 tests): hash chain and tamper detection, JSONL derivation, authority (forged `verified`, cross-role token, consumed approval replay, artifact writes impossible), admission (scope, approvals, breakers, rate/budget, leases, captain-down), recovery, redaction/cap/truncation, submission flow, kill, launch-record pinning, socket round trip. Containment, authority and kill tests with real containers are in `bun run gate` (M4).
