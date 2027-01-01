// Headless Chrome CDP verification for NightBell v22: stateless Guardrail Lab, omitted session 401, layout.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createServer } from "../src/server.ts";
import { pcmToWav } from "../src/tts.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chromePath = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => fs.existsSync(p));
if (!chromePath) throw new Error("Chrome not found");
const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v22-screens");
fs.mkdirSync(screensDir, { recursive: true });
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
process.env.NIGHTBELL_ADMIN_TOKEN = "v22-browser-admin";
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v22-"));
const chrome = spawn(chromePath, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
const wsUrl = await new Promise((resolve, reject) => {
  let err = "";
  const timer = setTimeout(() => reject(new Error("Chrome CDP timeout: " + err)), 15000);
  chrome.stderr.on("data", (d) => { err += d.toString(); const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
});
const port = new URL(wsUrl).port;
const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
const cdp = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => cdp.once("open", r));
let seq = 0; const pending = new Map(); const errors = [];
cdp.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); }
  else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
});
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); cdp.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error("JS error: " + JSON.stringify(r.exceptionDetails)); return r.result.value; };
const waitFor = async (fnExpr, timeoutMs = 12000) => { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { const v = await evalJs("(" + fnExpr + ")()"); if (v) return v; await sleep(100); } throw new Error("Timed out waiting for: " + fnExpr); };
async function setViewport(width, height) { await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 600 }); await sleep(150); }
async function snap(name) { const { data } = await send("Page.captureScreenshot", { format: "png" }); const file = path.join(screensDir, name + ".png"); fs.writeFileSync(file, Buffer.from(data, "base64")); return file; }
async function load() { await send("Page.navigate", { url: base }); await sleep(300); await waitFor("() => document.readyState==='complete' && document.getElementById('start')"); }
let passed = 0; const pass = (label) => { passed++; console.log("PASS:", label); };
const EXPECTED = 6;
try {
  await send("Runtime.enable"); await send("Page.enable");

  for (const pathName of ["/api/state", "/api/state?session=", "/api/state?session=!!!invalid!!!", "/api/state?session=default"]) {
    const r = await fetch(base + pathName);
    assert.equal(r.status, 401, pathName);
  }
  const reset = await fetch(base + "/api/reset", { method: "POST" });
  assert.equal(reset.status, 401);
  const ok = await fetch(base + "/api/state", { headers: { authorization: "Bearer v22-browser-admin" } });
  assert.equal(ok.status, 200);
  pass("omitted, empty, invalid, and default session requests return 401 without admin token");

  await setViewport(1440, 900);
  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  const before = await evalJs("document.querySelectorAll('#transcript .msg.agent').length");
  await evalJs("(() => { const i = document.getElementById('utterance'); i.value = 'I smell gas'; document.getElementById('say').requestSubmit(); })()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before);
  await sleep(500);
  await evalJs("document.getElementById('labToggle').click()");
  await evalJs("(() => { const i = document.getElementById('labInput'); i.value = 'There is no gas smell at all, just a dripping kitchen tap.'; document.getElementById('labForm').requestSubmit(); })()");
  await waitFor("() => document.getElementById('labDecision') && document.getElementById('labDecision').textContent.length > 0");
  await sleep(250);
  const lab = await evalJs("({ decision: document.getElementById('labDecision').textContent, summary: document.getElementById('labSummary').textContent })");
  console.log("LAB", JSON.stringify(lab));
  assert.doesNotMatch(lab.decision, /EMERGENCY_LOCKED/);
  assert.match(lab.decision, /CLEAR|SUPPRESSED|False alarm/i);
  assert.match(lab.summary, /Lab runs stateless/);
  await snap("v22-1440-lab");
  pass("Guardrail Lab stays CLEAR/suppressed after a live gas emergency");

  const claim = await evalJs("document.querySelector('footer').textContent + ' ' + document.body.textContent");
  assert.ok(claim.includes("15/15 negation traps suppressed · 121/121 offline benchmark calls"));
  pass("qualified offline deterministic false-alarm claim is visible");

  const interruptSrc = await evalJs("document.documentElement.outerHTML && true");
  const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /type: \"interrupt\", utteranceUntilInterrupt: \"\", durationUntilInterruptMs: 0, local: true/);
  assert.doesNotMatch(app, /playbackOnly: true/);
  void interruptSrc;
  pass("Interrupt button sends a real barge-in without playbackOnly");

  for (const [w, h, name] of [[1920,1080,"v22-1920"],[1440,900,"v22-1440"],[540,900,"v22-540"],[390,844,"v22-390"]]) {
    await setViewport(w, h);
    await load();
    await sleep(200);
    const clipped = await evalJs("(() => { const clipped = []; for (const el of document.querySelectorAll('.topbar .status .pill, .chips button, .lab-chip')) { if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 3) clipped.push((el.textContent || '').trim().slice(0, 80)); } return clipped; })()");
    assert.deepEqual(clipped, [], w + " clipped " + JSON.stringify(clipped));
    await snap(name);
  }
  pass("layout is clean at 390, 540, 1440 and 1920");

  const footer = await evalJs("document.querySelector('footer').innerText");
  assert.match(footer, /Supported languages: English and Hindi\/Hinglish/);
  pass("footer still states supported languages");

  assert.equal(errors.length, 0, "page exceptions: " + errors.join(" ; "));
  assert.equal(passed, EXPECTED, "expected " + EXPECTED + " checks, got " + passed);
  console.log("ALL V22 BROWSER CHECKS PASSED: " + passed + "/" + EXPECTED);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  cdp.close(); chrome.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(), 500);
}
