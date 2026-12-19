#!/usr/bin/env bun
// Host-side helper: extract frames from a video via the sandbox image's ffmpeg and OCR them with tesseract.
// Usage: bun bin/redcell-video-ocr.ts <video> [fps=1]
// Runs locally in Docker; never sends data externally.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const [file, fpsArg] = process.argv.slice(2);
if (!file) { console.error("usage: redcell-video-ocr <video> [fps]"); process.exit(2); }
const abs = path.resolve(file);
if (!fs.existsSync(abs)) { console.error(`[redcell-video-ocr] missing file: ${file}`); process.exit(2); }
const fps = String(fpsArg && Number(fpsArg) > 0 ? fpsArg : "1");
const image = process.env.REDCELL_IMAGE ?? "redcell-sandbox:local";
const dir = path.dirname(abs), base = path.basename(abs);
const script = `set -e
mkdir -p /tmp/vframes
ffmpeg -v error -y -i "/data/$1" -vf "fps=$2" /tmp/vframes/frame-%03d.png
for f in /tmp/vframes/*.png; do
  echo "=== $(basename "$f") ==="
  tesseract "$f" stdout 2>/dev/null || true
done`;
const r = spawnSync("docker", ["run", "--rm", "--user", "65534:65534", "-v", `${dir}:/data:ro`, image, "sh", "-c", script, "sh", base, fps], { encoding: "utf8" });
if (r.status !== 0) { console.error(`[redcell-video-ocr] failed: ${(r.stderr ?? "").trim()}`); process.exit(1); }
process.stdout.write(r.stdout ?? "");
