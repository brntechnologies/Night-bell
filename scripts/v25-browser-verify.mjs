// Headless Chrome CDP verification for NightBell v25: paraphrase hazards, Hinglish dry denial, unknown-caller flow, stream tickets, protected default session.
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
const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v25-screens");
fs.mkdirSync(screensDir, { recursive: true });
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
process.env.NIGHTBELL_ADMIN_TOKEN = "v25-browser-admin";
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v25-"));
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
async function load(url = base) { await send("Page.navigate", { url }); await sleep(300); await waitFor("() => document.readyState==='complete' && document.getElementById('start')"); }
let passed = 0; const pass = (label) => { passed++; console.log("PASS:", label); };
const EXPECTED = 8;
const agentCount = () => evalJs("document.querySelectorAll('#transcript .msg.agent').length");
async function say(text) {
  const before = await agentCount();
  await evalJs("(() => { const i = document.getElementById('utterance'); i.value = " + JSON.stringify(text) + "; document.getElementById('say').requestSubmit(); })()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before + " && !document.getElementById('sendBtn').disabled");
  await sleep(300);
  return evalJs("(() => { const m = [...document.querySelectorAll('#transcript .msg.agent')]; return m.length ? m[m.length-1].innerText : ''; })()");
}
async function lab(text) {
  const prevSeq = await evalJs("Number((document.getElementById('labDecision') || {}).dataset?.labSeq || 0)");
  await evalJs("(() => { const p = document.getElementById('judgeLab'); if (p.hidden) document.getElementById('labToggle').click(); const i = document.getElementById('labInput'); i.value = " + JSON.stringify(text) + "; document.getElementById('labForm').requestSubmit(); })()");
  await waitFor("() => { const el = document.getElementById('labDecision'); return el && Number(el.dataset.labSeq || 0) > " + prevSeq + " && el.dataset.labInput === " + JSON.stringify(text) + "; }");
  const echoed = await evalJs("document.getElementById('labDecision').dataset.labInput");
  if (echoed !== text) throw new Error("stale lab result: " + echoed);
  return evalJs("({ decision: document.getElementById('labDecision').textContent, timing: document.getElementById('labTiming').textContent, summary: document.getElementById('labSummary').textContent })");
}
try {
  await send("Runtime.enable"); await send("Page.enable");

  // 1. query-string admin tokens rejected everywhere; stream tickets single-use
  for (const p of ["/events?session=default&admin_token=v25-browser-admin", "/api/state?session=default&admin_token=v25-browser-admin"]) {
    const r = await fetch(base + p, { signal: AbortSignal.timeout(3000) });
    assert.equal(r.status, 401, p); await r.body?.cancel();
  }
  assert.equal((await fetch(base + "/api/admin/stream-token", { method: "POST" })).status, 401);
  const minted = await fetch(base + "/api/admin/stream-token", { method: "POST", headers: { authorization: "Bearer v25-browser-admin" } });
  assert.equal(minted.status, 200);
  const ticket = await minted.json();
  assert.equal(ticket.expiresInSec, 30); assert.equal(ticket.scope, "events");
  const first = await fetch(base + "/events?session=default&stream_token=" + encodeURIComponent(ticket.token), { signal: AbortSignal.timeout(3000) });
  assert.equal(first.status, 200); await first.body?.cancel();
  const reuse = await fetch(base + "/events?session=default&stream_token=" + encodeURIComponent(ticket.token), { signal: AbortSignal.timeout(3000) });
  assert.equal(reuse.status, 401); await reuse.body?.cancel();
  pass("?admin_token= rejected; single-use 30s stream ticket opens /events once and fails on reuse");

  // 2. four paraphrase hazards in Guardrail Lab
  await setViewport(1440, 900);
  await load();
  for (const [phrase, flag] of [
    ["The ceiling is sagging with cracks and falling bits", /structural/i],
    ["There's a python in the bedroom where the baby is sleeping", /snake|wildlife/i],
    ["My 80-year-old father is locked outside and his insulin is inside", /lockout/i],
    ["Bleach and paint thinner fumes are making everyone cough and feel sick", /fumes/i],
  ]) {
    const r = await lab(phrase);
    console.log("LAB", phrase, JSON.stringify(r));
    assert.match(r.decision, /EMERGENCY_LOCKED/, phrase);
    assert.match(r.summary + " " + r.decision, flag, phrase);
    assert.match(r.timing, /^Guardrail check: [\d.]+ ms \([\d.]+ ms p50 offline\)$/, r.timing);
  }
  await snap("v25-1440-lab-paraphrases");
  pass("Guardrail Lab locks all four paraphrase hazards with an honest timing label");

  // 3. Hinglish dry denial
  {
    const r = await lab("paani nahi hai, wiring bilkul dry hai, sirf damp patch hai");
    console.log("LAB hinglish", JSON.stringify(r));
    assert.doesNotMatch(r.decision, /EMERGENCY_LOCKED/);
    assert.match(r.decision, /CLEAR|SUPPRESSED/);
  }
  pass("Hinglish 'paani nahi hai, wiring bilkul dry hai, sirf damp patch hai' is CLEAR in Guardrail Lab");

  // 4. unknown-caller multi-turn ticket
  await load();
  await evalJs("(() => { const c = document.getElementById('caller'); c.value = '+919700000099'; c.dispatchEvent(new Event('change')); })()");
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  const replies = [];
  for (const t of ["There is a leak under my kitchen sink", "yes", "B-1204", "Rohan"]) replies.push(await say(t));
  console.log("UNKNOWN", JSON.stringify(replies));
  assert.match(replies[3], /NB-\d{4}/);
  assert.doesNotMatch(replies[3], /full name|didn.t catch/i);
  await sleep(500);
  const tickets = await evalJs("fetch('/api/state?session=' + document.body.dataset.session, {cache:'no-store'}).then(r => r.json()).then(s => s.tickets.map(t => ({id:t.id, flat:t.flat, trade:t.trade, name:t.residentName, issue:t.issue})))");
  console.log("TICKETS", JSON.stringify(tickets));
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].flat, "B-1204");
  assert.equal(tickets[0].trade, "plumbing");
  assert.equal(tickets[0].name, "Rohan");
  await snap("v25-1440-unknown-caller");
  pass("unknown caller leak -> yes -> B-1204 -> Rohan creates one plumbing ticket for Rohan");

  // 5 & 6. protected default session at 1440 and 540
  for (const [w, h] of [[1440, 900], [540, 900]]) {
    await setViewport(w, h);
    await load(base + "/?session=default");
    await waitFor("() => document.getElementById('operatorProtected')");
    await sleep(300);
    const info = await evalJs("(() => { const p = document.getElementById('operatorProtected'); const r = p.getBoundingClientRect(); const cta = document.getElementById('openIsolatedDemo').getBoundingClientRect(); const clipped = [...p.querySelectorAll('*')].filter(e => e.scrollWidth > e.clientWidth + 2).map(e => e.textContent.trim().slice(0,40)); return { text: p.innerText, conn: document.getElementById('conn').textContent, left: r.left, right: r.right, ctaLeft: cta.left, ctaRight: cta.right, clipped, vw: innerWidth, href: document.getElementById('openIsolatedDemo').getAttribute('href') }; })()");
    console.log("PROTECTED", w, JSON.stringify(info));
    assert.match(info.text, /Operator Session Protected — Admin Token Required/);
    assert.match(info.text, /NIGHTBELL_ADMIN_TOKEN/);
    assert.doesNotMatch(info.conn, /offline/);
    assert.ok(info.left >= 0 && info.right <= info.vw + 1 && info.ctaLeft >= 0 && info.ctaRight <= info.vw + 1, "panel within viewport");
    assert.deepEqual(info.clipped, []);
    assert.equal(info.href, "/");
    await snap("v25-" + w + "-protected");
    await evalJs("document.getElementById('openIsolatedDemo').click()");
    await waitFor("() => document.readyState==='complete' && document.body.dataset.session && document.body.dataset.session !== 'default' && !document.getElementById('operatorProtected')");
    await waitFor("() => /live/.test(document.getElementById('conn').textContent)");
    pass("?session=default without admin shows protected notice and opens isolated demo at " + w + "px");
  }

  // 7. authorised default session via sessionStorage + stream ticket
  await setViewport(1440, 900);
  await load();
  await evalJs("sessionStorage.setItem('nightbell_admin_token','v25-browser-admin')");
  await load(base + "/?session=default");
  await waitFor("() => /live/.test(document.getElementById('conn').textContent)");
  assert.equal(await evalJs("Boolean(document.getElementById('operatorProtected'))"), false);
  assert.equal(await evalJs("location.search.includes('admin_token')"), false);
  await evalJs("sessionStorage.removeItem('nightbell_admin_token')");
  pass("authorised operator sees the live default session without any token in the URL");

  // 8. header pills and claims
  for (const [w, h] of [[1920,1080],[1440,900],[540,900],[390,844]]) {
    await setViewport(w, h);
    await load();
    await sleep(300);
    const clipped = await evalJs("(() => { const clipped = []; for (const el of document.querySelectorAll('.topbar .status .pill, .topbar button, .chips button, .lab-chip')) { const r = el.getBoundingClientRect(); if (!r.width) continue; if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 3 || r.right > innerWidth + 1 || r.left < -1) clipped.push((el.textContent || '').trim().slice(0, 80)); } return clipped; })()");
    assert.deepEqual(clipped, [], w + " clipped " + JSON.stringify(clipped));
    const text = await evalJs("document.body.innerText + ' ' + document.querySelector('footer').textContent");
    assert.ok(text.includes("15/15 negation traps suppressed · 121/121 offline benchmark calls"));
    assert.doesNotMatch(text, /0 false alarms|zero false alarms/i);
    await snap("v25-" + w + "-idle");
  }
  pass("no header pill clipping at 390, 540, 1440, 1920 and honest footer claim");

  assert.equal(errors.length, 0, "page exceptions: " + errors.join(" ; "));
  assert.equal(passed, EXPECTED, "expected " + EXPECTED + " checks, got " + passed);
  console.log("ALL V25 BROWSER CHECKS PASSED: " + passed + "/" + EXPECTED);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  cdp.close(); chrome.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(), 500);
}
