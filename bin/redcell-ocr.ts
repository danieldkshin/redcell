#!/usr/bin/env bun
// Host-side OCR helper for operator screenshots/images using the sandbox image's tesseract.
// Usage: bun bin/redcell-ocr.ts <image-path> [more-images...]
// Prints plain text to stdout. This never sends data externally; it runs tesseract locally in Docker.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!files.length) { console.error("usage: redcell-ocr <image-path> [more-images...]"); process.exit(2); }
const image = process.env.REDCELL_IMAGE ?? "redcell-sandbox:local";
for (const file of files) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) { console.error(`[redcell-ocr] missing file: ${file}`); process.exit(2); }
  const r = spawnSync("docker", ["run", "--rm", "--user", "65534:65534", "-v", `${abs}:/tmp/ocr-input:ro`, image, "tesseract", "/tmp/ocr-input", "stdout"], { encoding: "utf8" });
  if (r.status !== 0) { console.error(`[redcell-ocr] OCR failed for ${file}: ${(r.stderr ?? "").trim()}`); process.exit(1); }
  if (files.length > 1) process.stdout.write(`=== ${file} ===\n`);
  process.stdout.write((r.stdout ?? "").trim() + "\n");
}
