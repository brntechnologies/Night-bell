import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("audit 10: interface includes accessible controls, Hindi presets and emergency banner", () => {
  const html = read("public/index.html");
  const css = read("public/styles.css");
  const js = read("public/app.js");
  assert.match(css, /button:disabled\s*\{\s*opacity:\s*0\.4;\s*cursor:\s*not-allowed;\s*pointer-events:\s*none;/);
  assert.match(css, /--muted:\s*#b8c2dc/);
  assert.match(html, /id="mic"[^>]*>🎙️ Mute mic<\/button>/);
  assert.doesNotMatch(html, /Speak replies|id="speak"/);
  assert.match(html, /LIVE EMERGENCY ESCALATION/);
  assert.match(html, /data-caller="\+919800000003"/);
  assert.match(html, /Quick phrases/);
  for (const button of html.match(/<button data-digit="[^>]*>/g) ?? []) assert.match(button, /disabled/);
  assert.equal((html.match(/<button data-digit=/g) ?? []).length, 3);
  assert.match(js, /Microphone permission was denied/);
  assert.match(js, /Speech recognition isn't supported/);
  assert.match(js, /Barge-in — listening…/);
  const parsed = spawnSync(process.execPath, ["--check", fileURLToPath(new URL("../public/app.js", import.meta.url))], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
});
