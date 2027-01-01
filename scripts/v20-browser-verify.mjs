// Headless Chrome CDP verification for NightBell v20 polish: scripted demo closed-loop ACK, plain-English labels,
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
const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v20-screens");
fs.mkdirSync(screensDir, { recursive: true });
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v20-"));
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

try {
  await send("Runtime.enable"); await send("Page.enable");
  // ---- 1440 desktop: scripted demo closed loop ----
  await setViewport(1440, 900);
  await load();
  const sub = await evalJs(`(() => { const p = document.querySelector('.brand p'); return { text: p.textContent, scroll: p.scrollWidth, client: p.clientWidth, display: getComputedStyle(p).display }; })()`);
  console.log("SUBTITLE", JSON.stringify(sub));
  const subBox = await evalJs(`(() => { const p = document.querySelector('.brand p'); const r = p.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(p); const t = range.getBoundingClientRect(); let clip = null; for (let el = p.parentElement; el; el = el.parentElement) { const cs = getComputedStyle(el); if (cs.overflowX !== 'visible' || cs.overflow !== 'visible') { const er = el.getBoundingClientRect(); if (t.right > er.right + 1 || t.left < er.left - 1) { clip = el.className || el.tagName; break; } } } const statusEl = document.querySelector('.topbar .status'); const status = statusEl.getBoundingClientRect(); const sr = status; const sameRow = !(sr.top >= r.bottom - 1 || sr.bottom <= r.top + 1); return { textRight: t.right, boxRight: r.right, clip, sameRow, statusLeft: status.left, statusTop: status.top, subBottom: r.bottom, overflow: getComputedStyle(p).overflow }; })()`);
  console.log("SUBTITLE BOX", JSON.stringify(subBox));
  console.log("TOPBAR", JSON.stringify(await evalJs(`(() => { const q = (s) => { const e = document.querySelector(s); const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.width)]; }; return { vw: innerWidth, topbar: q('.topbar'), brand: q('.brand'), bt: q('.brand-text'), status: q('.topbar .status'), pills: [...document.querySelectorAll('.topbar .status .pill')].map(e => e.textContent), reset: q('#reset'), actions: q('.top-actions') }; })()`)));
  assert.ok(!subBox.clip && (!subBox.sameRow || subBox.textRight <= subBox.statusLeft), "desktop subtitle clipped: " + JSON.stringify(subBox));
  pass("1440x900 desktop header subtitle fully visible");
  assert.match(await evalJs("document.querySelector('footer').textContent"), /Supported languages: English and Hindi\/Hinglish/);
  for (const w of [1440, 1920]) {
    await setViewport(w, 900);
    await sleep(300);
    const pills = await evalJs(`[...document.querySelectorAll('.topbar .status .pill')].map(e => [e.textContent, e.scrollWidth, e.clientWidth])`);
    const subOk = await evalJs(`(() => { const p = document.querySelector('.brand p'); return p.scrollWidth <= p.clientWidth + 1; })()`);
    console.log("PILLS", w, JSON.stringify(pills), "subtitleFits", subOk);
  }
  await setViewport(1440, 900);
  pass("footer states English and Hindi/Hinglish support");

  await evalJs("document.getElementById('scenario').click()");
  await waitFor("() => [...document.querySelectorAll('#transcript .sys')].some(e => /pressed 1 \\(Accept\\)/.test(e.textContent))", 90000);
  try { await waitFor("() => document.querySelectorAll('#transcript .callback-msg').length >= 1", 15000); } catch (e) {
    console.log("DEBUG transcript", await evalJs("document.getElementById('transcript').innerText"));
    console.log("DEBUG state", JSON.stringify((await stateNow()).tickets.map(t => [t.id, t.priority, t.ackStatus, t.technicianName, t.callbackStatus, t.callbackMessage])));
    await snap("v20-debug");
    throw e;
  }
  await sleep(800);
  const demo = await evalJs(`({
    sys: [...document.querySelectorAll('#transcript .sys')].map(e => e.textContent).filter(t => /pressed 1/.test(t)),
    callbacks: [...document.querySelectorAll('#transcript .callback-msg')].map(e => e.textContent),
    tickets: [...document.querySelectorAll('#tickets .ticket .id')].map(e => e.textContent),
    pills: [...document.querySelectorAll('#tickets .loop-pill')].map(e => e.textContent),
    engine: document.getElementById('engine').textContent,
    notes: [...document.querySelectorAll('#tickets .ticket .note')].map(e => e.textContent),
    body: document.body.innerText,
  })`);
  const st = await stateNow();
  console.log("DEMO", JSON.stringify({ sys: demo.sys, callbacks: demo.callbacks, tickets: demo.tickets, pills: demo.pills, engine: demo.engine, notes: demo.notes }));
  console.log("STATE", JSON.stringify(st.tickets.map(t => [t.id, t.trade, t.priority, t.ackStatus, t.technicianName, t.callbackMessage])));
  assert.match(demo.sys.join(" "), /Technician Imran pressed 1 \(Accept\)/);
  assert.match(demo.callbacks.join(" "), /Imran accepted ticket NB-\d+ and is on the way, ETA \d+ minutes/);
  const em = st.tickets.find(t => t.priority === "emergency");
  assert.equal(em.ackStatus, "accepted");
  assert.equal(em.trade, "electrical");
  assert.ok(demo.tickets.some(t => /electrical/.test(t)), "ticket header shows electrical: " + demo.tickets.join(" | "));
  assert.doesNotMatch(demo.body, /electrical_hazard|vulnerable_lockout|lift_entrapment|undefined hazard/);
  assert.doesNotMatch(demo.engine, /engine: rules|^rules/);
  assert.match(demo.engine, /Deterministic safety rules/);
  pass("scripted demo auto-plays technician Accept (1) + resident callback; upgraded ticket header shows electrical; plain-English labels");
  await snap("v20-1440-demo");

  // ---- manual call must NOT auto-accept ----
  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  const say = async (text) => {
    const before = await evalJs("document.querySelectorAll('#transcript .msg.agent').length");
    await evalJs("(() => { const i = document.getElementById('utterance'); i.value = " + JSON.stringify(text) + "; document.getElementById('say').requestSubmit(); })()");
    await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before);
    await sleep(300);
  };
  await say("Hi, water is leaking from my kitchen ceiling and it's spreading across the floor.");
  await say("Wait, also the kitchen lights are flickering and there's water near the switch board.");
  await sleep(4000);
  let s2 = await stateNow();
  let em2 = s2.tickets.find(t => t.priority === "emergency");
  assert.equal(em2.ackStatus, "pending_ack", "manual call must keep waiting for technician ACK");
  assert.equal(await evalJs("[...document.querySelectorAll('#transcript .sys')].some(e => /pressed 1/.test(e.textContent))"), false);
  pass("manual call still waits for a real Accept/Decline/Timeout (no auto-accept)");

  // labels in guardrail why panel
  await say("sparks from switchboard, no water anywhere");
  const why = await evalJs("[...document.querySelectorAll('.why-tag')].map(e => e.textContent).join(' | ') + ' || ' + [...document.querySelectorAll('.why-clause')].map(e => e.title).join(' | ')");
  console.log("WHY", why);
  assert.doesNotMatch(why, /electrical_hazard|undefined/);
  assert.match(why, /Electrical hazard/);
  pass("guardrail Why panel shows 'Electrical hazard', never raw tokens or 'undefined'");

  // decline -> crew shows declined
  const declineId = em2.id;
  await evalJs(`fetch('/api/tickets/${declineId}/ack?session=' + (document.body.dataset.session || ''), {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({action:'decline'})}).then(r => r.json())`);
  await sleep(1200);
  const crew = await evalJs("[...document.querySelectorAll('#crew .tech')].map(d => d.children[0].textContent + ' = ' + d.children[1].textContent)");
  console.log("CREW", JSON.stringify(crew));
  assert.ok(crew.some(c => /^Imran/.test(c) && /declined/.test(c)), "Imran should show declined: " + crew.join(" | "));
  pass("declined technician shows 'declined' in crew panel, not 'available'");

  // ---- 540 mobile screenshot ----
  await setViewport(540, 900);
  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  await say("I can smell gas in the kitchen.");
  await say("What's the status?");
  const t540 = await evalJs("document.getElementById('transcript').innerText");
  assert.match(t540, /1906/);
  assert.match(t540, /NB-1001 is open/);
  assert.doesNotMatch(await evalJs("document.body.innerText"), /electrical_hazard|vulnerable_lockout|lift_entrapment|undefined hazard/);
  await snap("v20-540");
  pass("540x900 gas advice includes 1906 and status reads live state");

  assert.equal(errors.length, 0, "page exceptions: " + errors.join(" ; "));
  console.log("ALL V20 BROWSER CHECKS PASSED: " + passed + "/" + passed);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  cdp.close(); chrome.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(), 500);
}
