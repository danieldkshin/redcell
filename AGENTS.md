# redcell — Agent Rules

> **Boundary — redcell vs BrainLab vault.** This repo (`~/Documents/redcell`) owns everything redcell-specific: architecture, operator procedures, code, tests, and **all redcell lessons** (`docs/lessons.md`). The BrainLab vault (`~/Documents/BrainLab`) is a separate record store: event results, writeups, trackers, decisions. **Never write redcell-specific lessons, procedures or code decisions into vault `lessons.md` or `AGENTS.md`** — put them here in `docs/lessons.md`; the vault keeps at most a pointer plus the event outcome.
>
> **Hints are evidence.** Any hint, screenshot, flag or correction Daniel supplies during an event is recorded **immediately** (verbatim + our decode + point cost) in that event's vault README (`BrainLab/44-ctf/<event>/README.md`) and added to the retrospective seeds; then pushed to the run (`redcell-human <run> note ...`) and verified to have created a task.

## Map

- `docs/operator.md` — operator guide (team sessions, launching, monitoring, evidence rules §0.5).
- `docs/lessons.md` — durable redcell lessons (the only place for redcell learnings).
- `ARCHITECTURE.md` — broker/role design; `README.md` — quick commands.
- `eval/`, `test/` — evals and tests (`bun test`).

## Standing rules

- Never submit flags during an event unless Daniel says otherwise — hand them to Daniel and log the handoff.
- Every event gets a retrospective: stop/verify canonical record, discuss with all four roles, document in the vault project folder, apply concrete fixes with tests/baseline/commit before the next challenge.
- Never delete files/data; archive with a date prefix.
- Vault `me.md`, `_memory/`, `99-ai/systems/*`, `.git/`, `git push` need Daniel's approval; redcell-specific knowledge stays out of those.
