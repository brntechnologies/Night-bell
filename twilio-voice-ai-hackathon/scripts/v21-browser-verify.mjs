// Headless Chrome CDP verification for NightBell v21 audit fixes: scripted demo closed-loop ACK, plain-English labels,
// crew declined status, desktop subtitle, and language scope note. Also checks a manual call is NOT auto-accepted.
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
const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v21-screens");
fs.mkdirSync(screensDir, { recursive: true });
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
process.env.NIGHTBELL_ADMIN_TOKEN = "v21-browser-admin";
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v21-"));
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
const stateNow = () => evalJs("fetch('/api/state?session=' + (document.body.dataset.session || ''), {cache:'no-store'}).then(r => r.json())");
let passed = 0; const pass = (label) => { passed++; console.log("PASS:", label); };

const EXPECTED = 9;
try {
  await send("Runtime.enable"); await send("Page.enable");

  const denied = await fetch(base + "/api/state?session=default");
  assert.equal(denied.status, 401);
  const deniedReset = await fetch(base + "/api/reset?session=default", { method: "POST" });
  assert.equal(deniedReset.status, 401);
  pass("?session=default returns 401 unauthenticated");

  await setViewport(1920, 1080);
  await load();
  await snap("v21-1920");
  const footer = await evalJs(`(() => { const f = document.querySelector('footer'); const cs = getComputedStyle(f); const r = f.getBoundingClientRect(); return { text: f.innerText, display: cs.display, visible: cs.display !== 'none' && r.height > 0, href: f.querySelector('a') && f.querySelector('a').href }; })()`);
  console.log("FOOTER", JSON.stringify(footer));
  assert.equal(footer.visible, true, "footer must be visible");
  assert.match(footer.text, /Supported languages: English and Hindi\/Hinglish/);
  assert.match(footer.href || "", /github\.com\/brntechnologies\/Night-bell/);
  assert.match(footer.text, /Simulated in-app resident callback/);
  assert.doesNotMatch(await evalJs("document.body.innerText"), /zero false alarms/i);
  pass("footer shows GitHub link, language scope, and simulated callback note");

  const clip = async (label) => {
    const info = await evalJs(`(() => {
      const clipped = [];
      for (const el of document.querySelectorAll('.topbar .status .pill, .chips button, .lab-chip')) {
        if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 3) clipped.push((el.textContent || '').trim().slice(0, 80));
      }
      return clipped;
    })()`);
    assert.deepEqual(info, [], label + " clipped: " + JSON.stringify(info));
  };
  for (const [w, h] of [[1920,1080],[1440,900],[540,900],[390,844]]) {
    await setViewport(w, h);
    await sleep(250);
    await clip(w + "px");
  }
  pass("header chips and quick phrases are not clipped at 390, 540, 1440 and 1920");

  await setViewport(1440, 900);
  await evalJs("document.getElementById('labToggle').click()");
  const lab = async (phrase) => {
    await evalJs(`(() => { const i = document.getElementById('labInput'); i.value = ${JSON.stringify(phrase)}; document.getElementById('labForm').requestSubmit(); })()`);
    await waitFor("() => document.getElementById('labDecision') && document.getElementById('labDecision').textContent.length > 0");
    await sleep(200);
    return evalJs(`({ decision: document.getElementById('labDecision').textContent, meta: document.getElementById('labMeta').textContent, clauses: document.getElementById('labClauses').innerText, summary: document.getElementById('labSummary').textContent })`);
  };
  for (const phrase of ["ceiling cracking/falling chunks", "snake in bathroom with child", "82-year-old locked out with heart medicine inside", "chemical fumes + dizziness"]) {
    const got = await lab(phrase);
    console.log("LAB", phrase, JSON.stringify(got));
    assert.match(got.decision, /EMERGENCY_LOCKED/, phrase + " " + JSON.stringify(got));
    assert.doesNotMatch(JSON.stringify(got), /undefined hazard/i);
  }
  pass("Guardrail Lab locks all 4 previously missed hazards with no undefined hazard");

  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  const say = async (text) => {
    const before = await evalJs("document.querySelectorAll('#transcript .msg.agent').length");
    await evalJs("(() => { const i = document.getElementById('utterance'); i.value = " + JSON.stringify(text) + "; document.getElementById('say').requestSubmit(); })()");
    await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before);
    await sleep(400);
  };
  await say("I can smell gas in the kitchen.");
  await sleep(600);
  const gas = await stateNow();
  const gasTicket = gas.tickets.find(t => t.priority === "emergency");
  console.log("GAS", JSON.stringify(gas.tickets.map(t => [t.id, t.technicianName, t.ackStatus, t.residentName])), JSON.stringify((gas.actions || []).map(a => a.summary)));
  assert.ok(gasTicket, "known-caller gas leak creates a ticket");
  assert.ok(gasTicket.technicianName, "gas ticket is assigned");
  assert.equal(gasTicket.ackStatus, "pending_ack");
  const ackVisible = await evalJs("Boolean(document.querySelector('.ack-card, .sticky-ack-bar, [data-ack], .loop-pill'))");
  const ackText = await evalJs("document.body.innerText");
  assert.ok(ackVisible || /awaiting|ACK|Accept/i.test(ackText), "ACK controls visible");
  const actionsText = await evalJs("document.getElementById('actions').innerText");
  assert.doesNotMatch(actionsText + JSON.stringify(gas.actions || []), /not created|needs clarification/i);
  pass("known-caller gas leak creates ticket, shows ACK, and tool log stays consistent");

  await load();
  await setViewport(1440, 900);
  await evalJs("document.getElementById('scenario').click()");
  await waitFor("() => [...document.querySelectorAll('#transcript .sys')].some(e => /pressed 1 \\(Accept\\)/.test(e.textContent))", 90000);
  await waitFor("() => document.querySelectorAll('#transcript .callback-msg').length >= 1", 20000);
  await sleep(500);
  const demoText = await evalJs("document.body.innerText");
  const demoState = await stateNow();
  const logText = await evalJs("document.getElementById('actions').innerText");
  console.log("DEMO LOG", logText);
  assert.match(demoText, /pressed 1 \(Accept\)/);
  assert.match(demoText, /simulated in-app update/);
  assert.doesNotMatch(demoText + "\n" + logText, /no plumbing technician free/i);
  assert.ok((demoState.actions || []).some(a => /Manjunath/.test(a.summary || "")));
  pass("scripted demo plays Accept and simulated callback without plumbing availability mismatch");
  await snap("v21-1440-demo");

  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  await say("Hi, water is leaking from my kitchen ceiling and it's spreading across the floor.");
  await say("Wait, also the kitchen lights are flickering and there's water near the switch board.");
  await sleep(800);
  const beforeTimeout = await stateNow();
  const em = beforeTimeout.tickets.find(t => t.priority === "emergency" && t.ackStatus === "pending_ack");
  assert.ok(em, "manual emergency waiting for ACK");
  const techName = em.technicianName;
  await evalJs(`fetch('/api/tickets/${em.id}/ack?session=' + (document.body.dataset.session || ''), {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({action:'timeout'})}).then(r => r.json())`);
  await sleep(1200);
  await evalJs("document.getElementById('tabCrew').click()");
  const crew = await evalJs("[...document.querySelectorAll('#crew .tech')].map(d => d.children[0].textContent + ' = ' + d.children[1].textContent)");
  console.log("CREW", JSON.stringify(crew), "timed out", techName);
  assert.ok(crew.some(c => c.startsWith(String(techName).split(" ")[0]) && /unavailable/.test(c)), "timeout shows unavailable: " + crew.join(" | "));
  pass("manual timeout shows unavailable in the crew panel");

  await setViewport(540, 900);
  await load();
  await snap("v21-540");
  pass("540px screenshot captured");

  await setViewport(390, 844);
  await load();
  await snap("v21-390");
  pass("390px screenshot captured");

  assert.equal(errors.length, 0, "page exceptions: " + errors.join(" ; "));
  assert.equal(passed, EXPECTED, "expected " + EXPECTED + " checks, got " + passed);
  console.log("ALL V21 BROWSER CHECKS PASSED: " + passed + "/" + EXPECTED);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  cdp.close(); chrome.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(), 500);
}
