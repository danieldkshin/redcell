# Godot web-export recon toolkit

Reusable, non-target-specific helpers recovered from the Holiday Portal 2026 solve. They are copied into the sandbox image at `/opt/redcell-tools/godot/` and also live in this repo.

## What is here

- `pck_extract.py` — extract files from a Godot PCK chunk directory (requires a directory-entry JSON and raw chunk files; supports `--base 0x70`, 16 MiB chunks, prefix filters).
- `parse_gdc.py` — decompress a Godot 4 `GDSC` file (`zstd` frame at offset 12) and parse its identifier/constant/token tables.
- `decompile_gdc.py` — turn a tree of `*.gdc` files into readable pseudo-GDScript (`python3 decompile_gdc.py extracted decomp`).
- `ws_protobuf.py` — Python-stdlib WebSocket-over-HTTP-CONNECT client with frame handling, varint/field helpers, and protobuf field parsing. Configure with `REDCELL_WS_HOST`, `REDCELL_WS_PORT` (default 443), `REDCELL_PROXY_HOST`/`REDCELL_PROXY_PORT` (default `proxy:3128`).

## Typical Godot web challenge workflow

1. Fetch the page + `index.js` + any `*.pck.manifest.json`; inspect `index.pck` chunk metadata.
2. Download the needed PCK chunks through the proxy; gunzip `.gz` parts to `part-XXX.bin`.
3. Parse the PCK directory entries (`path`, `offset`, `size`), apply any base adjustment (e.g. `0x70`), extract `scripts/`, `addons/`, `project.binary`, and relevant `.scn` files with `pck_extract.py`.
4. Decompile scripts: `python3 parse_gdc.py <file.gdc>` for raw tokens, or `python3 decompile_gdc.py <extracted-dir> <decomp-dir>` for readable pseudo-GDScript. Inspect `scripts/net/proto/*` and `scripts/game/world_sync_manager.*` for packet schemas and completion checks.
5. If the game uses WebSocket signaling/protocol, use `ws_protobuf.py` helpers to speak frames directly and verify claims against server responses; never assume an archived protocol theory (e.g. old WebRTC/SDP notes) without checking the current client.

Scripts require Python 3; the sandbox image includes `zstandard` (via the existing Python image) and the toolkit is mounted at `/opt/redcell-tools/godot`.
