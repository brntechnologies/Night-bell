// Real headless Chrome CDP verification for NightBell v18 at 390x844, 540x900, 1440x900 and 1920x1080.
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

const screensDir = "/workspace/twilio-voice-ai-hackathon/benchmarks/v18-screens";
fs.mkdirSync(screensDir, { recursive: true });

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v18-"));
const chrome = spawn(chromePath, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--autoplay-policy=no-user-gesture-required", "--mute-audio",
  "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { stdio: ["ignore", "pipe", "pipe"] });

const wsUrl = await new Promise((resolve, reject) => {
  let err = "";
  const timer = setTimeout(() => reject(new Error("Chrome CDP timeout: " + err)), 15000);
  chrome.stderr.on("data", (d) => {
    err += d.toString();
    const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const port = new URL(wsUrl).port;
const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
const cdp = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => cdp.once("open", r));

let seq = 0;
const pending = new Map();
const errors = [];
cdp.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    errors.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  cdp.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("JS error: " + JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const waitFor = async (fnExpr, timeoutMs = 12000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await evalJs("(" + fnExpr + ")()");
    if (v) return v;
    await sleep(100);
  }
  throw new Error("Timed out waiting for: " + fnExpr);
};
async function setViewport(width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 600 });
  await sleep(150);
}
async function snap(name) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const file = path.join(screensDir, name + ".png");
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return file;
}
async function load() {
  await send("Page.navigate", { url: base });
  await sleep(300);
  await waitFor("() => document.readyState==='complete' && document.getElementById('start')");
}
async function resetAndStart() {
  await evalJs("document.getElementById('reset')?.click()");
  await sleep(400);
  await evalJs("document.getElementById('start')?.click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
}
async function submitText(text) {
  const before = await evalJs("document.querySelectorAll('#transcript .msg.agent').length");
  await evalJs("(() => { const i = document.getElementById('utterance'); i.value = " + JSON.stringify(text) + "; document.getElementById('say').requestSubmit(); })()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before);
  await sleep(300);
  return evalJs("[...document.querySelectorAll('#transcript .msg.agent')].pop().textContent");
}
const stateNow = () => evalJs("fetch('/api/state?session=' + document.body.dataset.session, {cache:'no-store'}).then(r => r.json())");
const analyze = (text) => evalJs("fetch('/api/safety/analyze?session=' + document.body.dataset.session, {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({text: " + JSON.stringify(text) + ", includeSessionLock: true})}).then(r => r.json())");

const transcriptView = () => evalJs(`(() => {
  const tr = document.getElementById('transcript');
  const t = tr.getBoundingClientRect();
  const rows = [...tr.querySelectorAll('.msg, .sys')];
  const fully = rows.filter(e => { const r = e.getBoundingClientRect(); return r.top >= t.top - 1 && r.bottom <= t.bottom + 1 && r.height > 0; });
  const greet = rows.find(e => e.classList.contains('agent'));
  const g = greet ? greet.getBoundingClientRect() : null;
  const head = document.querySelector('.transcript-head').getBoundingClientRect();
  const cs = getComputedStyle(tr);
  return {
    height: Math.round(t.height), rows: rows.length, fullyVisible: fully.length,
    bubbles: fully.filter(e => e.classList.contains('msg')).length,
    greetingVisible: !!g && g.top >= t.top - 1 && g.bottom <= t.bottom + 1,
    greetingText: greet ? greet.textContent.slice(0, 80) : '',
    headingOverlap: head.bottom > t.top + 1,
    mask: cs.maskImage, webkitMask: cs.webkitMaskImage,
    scrollTop: tr.scrollTop, scrollHeight: tr.scrollHeight,
    text: tr.innerText,
    heights: rows.map(e => Math.round(e.getBoundingClientRect().height) + ':' + e.textContent.trim().slice(0, 30)),
  };
})()`);

let passed = 0;
const pass = (label) => { passed++; console.log("PASS:", label); };

try {
  await send("Page.enable");
  await send("Runtime.enable");

  for (const [width, height] of [[390, 844], [540, 900], [1440, 900], [1920, 1080]]) {
    const label = width + "x" + height;
    await setViewport(width, height);
    await load();

    // 1. Wet-context retention (Hinglish follow-up).
    await resetAndStart();
    const dry = await submitText("sparks from switchboard, no water anywhere");
    assert.match(dry, /NB-1001/);
    const wet = await submitText("Aur paas mein paani bhi hai zameen par");
    assert.match(wet, /गीले फर्श|wet floor/i, label + " wet advice: " + wet);
    assert.doesNotMatch(wet, /routine|रूटीन|plumbing|प्लंबिंग|सुबह तक/i, label + " downgraded: " + wet);
    let st = await stateNow();
    assert.equal(st.tickets.length, 1, label + " extra ticket created");
    assert.equal(st.tickets[0].priority, "emergency");
    assert.equal(st.tickets[0].trade, "electrical");
    assert.ok(st.tickets[0].notes.some((n) => /wet electrical hazard/i.test(n.text)), "wet note missing");
    assert.equal(st.safetyTrace.outcome, "escalated", label + " guardrail flipped: " + st.safetyTrace.outcome);
    const lab = await analyze("Aur paas mein paani bhi hai zameen par");
    assert.equal(lab.decision, "EMERGENCY_LOCKED", label + " analyze decision " + lab.decision);
    await sleep(300);
    await evalJs("document.getElementById('transcript').scrollIntoView({block:'center', behavior:'instant'})");
    await snap("v18-" + width + "-wet-followup");
    pass(label + " Hinglish wet follow-up keeps EMERGENCY_LOCKED, wet-electrical advice, NB-1001 updated, no plumbing ticket");

    // 1b. English follow-up.
    await resetAndStart();
    await submitText("sparks from switchboard, no water anywhere");
    const wetEn = await submitText("Actually there is water on the floor right next to it");
    assert.match(wetEn, /wet floor/i, wetEn);
    assert.doesNotMatch(wetEn, /routine|plumbing|wait until morning/i, wetEn);
    st = await stateNow();
    assert.equal(st.tickets.length, 1);
    assert.equal(st.safetyTrace.outcome, "escalated");
    pass(label + " English wet follow-up keeps emergency and gives wet-floor advice");

    // 2. End call -> Start new call is fresh.
    await resetAndStart();
    await submitText("sparks from switchboard, no water anywhere");
    const oldSession = await evalJs("document.body.dataset.session");
    const oldText = await evalJs("document.getElementById('transcript').innerText");
    assert.match(oldText, /NB-1001/);
    await evalJs("document.getElementById('hangup').click()");
    await sleep(500);
    const startSel = await evalJs("(() => { const a = document.getElementById('startAgain'); return a && a.offsetParent !== null ? '#startAgain' : '#start'; })()");
    await evalJs("document.querySelector('" + startSel + "').click()");
    await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
    await sleep(800);
    const fresh = await evalJs("(() => ({ session: document.body.dataset.session, text: document.getElementById('transcript').innerText, msgs: document.querySelectorAll('#transcript .msg').length, sys: [...document.querySelectorAll('#transcript .sys')].map(e => e.textContent) }))()");
    assert.notEqual(fresh.session, oldSession, label + " session id not rotated");
    assert.doesNotMatch(fresh.text, /NB-1001|sparks from switchboard|Call ended/i, label + " stale transcript: " + fresh.text);
    assert.match(fresh.text, /Call started/);
    assert.equal(fresh.msgs, 1, label + " fresh call should show only the greeting, got " + fresh.msgs);
    st = await stateNow();
    assert.equal(st.tickets.length, 0, label + " new call inherited tickets: " + JSON.stringify(st.tickets.map((t) => t.id)));
    const status = await submitText("What is my ticket status?");
    assert.doesNotMatch(status, /NB-1001/, label + " new call claims ended call's ticket: " + status);
    await snap("v18-" + width + "-fresh-call");
    pass(label + " End -> Start new call (" + startSel + ") clears transcript, rotates session " + oldSession.slice(0, 8) + " -> " + fresh.session.slice(0, 8) + ", no inherited ticket");

    // 3. Common-area attribution.
    await resetAndStart();
    const pool = await submitText("The swimming pool is leaking");
    st = await stateNow();
    assert.equal(st.tickets.length, 1, pool);
    assert.equal(st.tickets[0].flat, "Common Area — Swimming Pool", label + " pool flat " + st.tickets[0].flat);
    assert.doesNotMatch(pool, /B 1204|B-1204/);
    const ticketsText = await evalJs("(document.getElementById('tickets') || document.body).innerText");
    assert.match(ticketsText, /Common Area — Swimming Pool/, label + " operations ticket card: " + ticketsText.slice(0, 200));
    assert.doesNotMatch(ticketsText, /B-1204/);
    await snap("v18-" + width + "-pool-common-area");
    pass(label + " 'The swimming pool is leaking' -> Common Area — Swimming Pool (operations card agrees)");

    // 4. Transcript height: greeting + several turns.
    await resetAndStart();
    await submitText("What time does the pool open on Sundays?");
    await submitText("What time does the gym open?");
    await submitText("What are the quiet hours?");
    await sleep(500);
    await evalJs("document.getElementById('transcript').scrollIntoView({block:'center', behavior:'instant'})");
    await sleep(200);
    const view = await transcriptView();
    console.log("CSSDBG", label, JSON.stringify(await evalJs("(() => { const e=document.getElementById('transcript'); const c=getComputedStyle(e); return {h:c.height, minh:c.minHeight, maxh:c.maxHeight, flex:c.flex, stage: document.body.dataset.stage, sheets: document.styleSheets.length}; })()")));
    console.log("TRANSCRIPT", label, JSON.stringify({ height: view.height, rows: view.rows, fullyVisible: view.fullyVisible, bubbles: view.bubbles, greetingVisible: view.greetingVisible, scrollTop: view.scrollTop, scrollHeight: view.scrollHeight, heights: view.heights }));
    assert.ok(!view.mask || view.mask === "none", "mask-image applied");
    assert.ok(!view.webkitMask || view.webkitMask === "none", "webkit mask applied");
    assert.equal(view.headingOverlap, false, label + " heading overlaps transcript");
    assert.ok(view.fullyVisible >= 4, label + " fewer than 4 rows fully visible: " + view.fullyVisible);
    assert.equal(view.greetingVisible, true, label + " greeting clipped");
    if (width <= 1100) assert.ok(view.height >= 279, label + " transcript height " + view.height);
    else assert.ok(view.height >= 359, label + " transcript height " + view.height);
    const layout = await evalJs("(() => { const r = s => document.querySelector(s).getBoundingClientRect(); const tr = r('#transcript'), head = r('.transcript-head'), say = r('#say'); return { headOk: head.bottom <= tr.top + 1, sayOk: tr.bottom <= say.top + 1, overflow: document.documentElement.scrollWidth > innerWidth + 2 }; })()");
    assert.equal(layout.headOk, true);
    assert.equal(layout.overflow, false, label + " horizontal overflow");
    await snap(width === 540 ? "v18-540" : "v18-" + width);
    pass(label + " transcript " + view.height + "px shows " + view.fullyVisible + " rows fully (" + view.bubbles + " bubbles), greeting unclipped, no mask, no overlap");
  }
  assert.deepEqual(errors, [], "browser runtime errors");
  console.log("ALL V18 BROWSER CHECKS PASSED: " + passed + "/" + passed);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.exit(process.exitCode ?? 0);
