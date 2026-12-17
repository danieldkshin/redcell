---
status: active
current_step: allowlisted proxy built; read-only SQL challenge access verified
next_action: agree bounded SQL objective run; then start redcell roles
blocked_by: live solve scope approval
last_updated: 2026-12-17
---

# redcell tracker

Design decisions and execution history: BrainLab `99-ai/to-review/2026-12-15-brainlab-mail-team-channel-design.md`. Code structure: `ARCHITECTURE.md`.

## 2026-12-17 09:08 MST: SQL challenge proxy

- Production CONNECT proxy, curl/CA sandbox image and CLI integration built. Exact host/port allowlist and public IPv4-only resolution; no wildcard or TLS interception. Specialists have only the internal network; proxy alone also joins the outbound bridge.
- Tests: 44 unit tests, clean typecheck, original gate 10/10 and proxy gate 11/11. Proxy kill removes all event-labelled containers, including the proxy.
- Read-only check through a scripted broker specialist: initial login page HTTP 200; one session cookie; repeat GET with cookie jar succeeds. Direct sandbox bypass fails. No LLM roles launched, login attempted, reset, injection or completion.
- Cookie-count diagnostic initially had an awk quoting error; corrected with a count-only check. Docker cp into the read-only container failed; the private runtime URL was then streamed into sandbox tmpfs through docker exec. Neither failure changed the target.
- Evidence retained in private runtime `~/.redcell/sqli-access/`; all event containers/network removed. `.DS_Store` left untouched. No push.
