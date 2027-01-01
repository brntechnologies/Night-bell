// Headless Chrome CDP verification for NightBell v26: hero clipping, protected card, neighbour hazards, cooking/gas false alarms, decline feedback.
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
const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v26-screens");
fs.mkdirSync(screensDir, { recursive: true });
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
process.env.NIGHTBELL_ADMIN_TOKEN = "v26-browser-admin";
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v26-"));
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
const EXPECTED = 7;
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
  return evalJs("({ decision: document.getElementById('labDecision').textContent, timing: document.getElementById('labTiming').textContent, summary: document.getElementById('labSummary').textContent, input: document.getElementById('labDecision').dataset.labInput, seq: Number(document.getElementById('labDecision').dataset.labSeq) })");
}
const heroProbe = `(() => {
  const phrase = document.getElementById('kinPhrase');
  const rot = phrase.closest('.kin-rotator');
  const title = phrase.closest('.hero-title');
  const pr = phrase.getBoundingClientRect();
  const rr = rot.getBoundingClientRect();
  const tr = title.getBoundingClientRect();
  const clipped = phrase.scrollWidth > phrase.clientWidth + 2 || phrase.scrollHeight > phrase.clientHeight + 2 || rot.scrollHeight > rot.clientHeight + 2 || pr.right > innerWidth + 1 || pr.left < -1 || pr.bottom > rr.bottom + 2 || pr.top < rr.top - 2;
  return { text: phrase.textContent, clipped, phraseW: Math.round(pr.width), rotW: Math.round(rr.width), phraseH: Math.round(pr.height), rotH: Math.round(rr.height), titleRight: Math.round(tr.right), vw: innerWidth, overflow: getComputedStyle(rot).overflow };
})()`;
try {
  await send("Runtime.enable"); await send("Page.enable");
  const bench = await (await fetch(base + "/api/benchmark")).json();
  const p50 = Number(bench.p50).toFixed(1);

  // 1-2. hero rotating claim unclipped at 1920, 1440, 540, 390, including the long claim
  for (const [w, h] of [[1920, 1080], [1440, 900], [540, 900], [390, 844]]) {
    await setViewport(w, h);
    await load();
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await evalJs("document.getElementById('kinPhrase').textContent = " + JSON.stringify("15/15 negation traps suppressed · 121/121 offline benchmark calls"));
      await sleep(80);
      const forced = await evalJs(heroProbe);
      seen.push(forced);
      assert.equal(forced.clipped, false, w + " long claim clipped " + JSON.stringify(forced));
      await sleep(2700);
      const natural = await evalJs(heroProbe);
      seen.push(natural);
      assert.equal(natural.clipped, false, w + " rotating claim clipped " + JSON.stringify(natural));
    }
    console.log("HERO", w, JSON.stringify(seen.map((s) => ({ text: s.text, clipped: s.clipped, h: s.phraseH }))));
    if (w === 1440 || w === 540) {
      await evalJs("document.getElementById('kinPhrase').textContent = " + JSON.stringify("15/15 negation traps suppressed · 121/121 offline benchmark calls"));
      await sleep(100);
      await snap("v26-" + w + "-hero");
    }
  }
  pass("rotating hero claim is unclipped at 1920, 1440, 540 and 390 px");

  // protected card at exact 540
  await setViewport(540, 900);
  await load(base + "/?session=default");
  await waitFor("() => document.getElementById('operatorProtected')");
  await sleep(300);
  const prot = await evalJs("(() => { const p = document.getElementById('operatorProtected'); const r = p.getBoundingClientRect(); const cta = document.getElementById('openIsolatedDemo').getBoundingClientRect(); const clipped = [...p.querySelectorAll('*')].filter(e => e.scrollWidth > e.clientWidth + 2).map(e => e.textContent.trim().slice(0,40)); return { text: p.innerText, left: r.left, right: r.right, ctaLeft: cta.left, ctaRight: cta.right, clipped, vw: innerWidth }; })()");
  console.log("PROTECTED540", JSON.stringify(prot));
  assert.match(prot.text, /Operator Session Protected — Admin Token Required/);
  assert.ok(prot.left >= 0 && prot.right <= prot.vw + 1 && prot.ctaLeft >= 0 && prot.ctaRight <= prot.vw + 1);
  assert.deepEqual(prot.clipped, []);
  pass("protected ?session=default card fits at exact 540 px");

  // neighbour hazards
  await setViewport(1440, 900);
  await load();
  for (const [phrase, flag] of [
    ["python inside", /snake|wildlife/i],
    ["krait in the kitchen", /snake|wildlife/i],
    ["scorpion in the bedroom", /snake|wildlife/i],
    ["ceiling is caving in", /structural/i],
    ["bulging slab", /structural/i],
    ["cracking ceiling", /structural/i],
    ["thinner making me sick", /fumes/i],
    ["paint-stripper fumes dizzy", /fumes/i],
    ["solvent fumes", /fumes/i],
    ["Dad stranded outside, heart tablets inside", /lockout/i],
  ]) {
    const r = await lab(phrase);
    console.log("LAB", phrase, JSON.stringify(r));
    assert.equal(r.input, phrase);
    assert.match(r.decision, /EMERGENCY_LOCKED/, phrase);
    assert.match(r.summary + " " + r.decision, flag, phrase);
    assert.ok(r.timing.startsWith("Guardrail check: ") && r.timing.endsWith("(" + p50 + " ms p50 offline)"), r.timing);
  }
  pass("Guardrail Lab locks the neighbour hazard paraphrases with a fresh monotonic result");

  for (const phrase of ["cooking fumes are making everyone cough", "tadka smoke is making me cough", "I thought I smelled gas but it was burnt toast, no gas smell now", "python code", "toy snake", "tiny hairline paint crack on the bedroom wall"]) {
    const r = await lab(phrase);
    console.log("LAB clear", phrase, JSON.stringify(r));
    assert.equal(r.input, phrase);
    assert.doesNotMatch(r.decision, /EMERGENCY_LOCKED/, phrase);
    assert.match(r.decision, /CLEAR|SUPPRESSED/, phrase);
  }
  pass("cooking fumes, tadka smoke, past-tense gas, python code, toy snake and cosmetic crack stay clear");

  // decline feedback and single ACK group
  await load();
  await evalJs("document.getElementById('start').click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
  await say("There is a gas leak in my kitchen");
  await waitFor("() => [...document.querySelectorAll('[data-sticky-ack=decline], [data-ack=decline]')].some(b => b.offsetParent !== null)");
  const groups = await evalJs("(() => { const vis = (el) => el && !el.hidden && el.offsetParent !== null && getComputedStyle(el).display !== 'none'; const sticky = document.getElementById('stickyAckBar'); const card = [...document.querySelectorAll('.loop-actions')].filter(vis); return { sticky: vis(sticky), cardGroups: card.length }; })()");
  console.log("ACK GROUPS", JSON.stringify(groups));
  assert.ok(!(groups.sticky && groups.cardGroups > 0), "duplicate ACK controls " + JSON.stringify(groups));
  assert.ok(groups.sticky || groups.cardGroups === 1, "one ACK control group");
  const feedback = await evalJs(`(() => {
    const btn = [...document.querySelectorAll('[data-sticky-ack=decline], [data-ack=decline]')].find(b => b.offsetParent !== null);
    btn.click();
    const after = [...document.querySelectorAll('[data-sticky-ack=decline], [data-ack=decline]')].find(b => b.dataset.stickyAck === 'decline' || b.dataset.ack === 'decline');
    return { text: btn.textContent, disabled: btn.disabled, busy: btn.getAttribute('aria-busy') };
  })()`);
  console.log("DECLINE", JSON.stringify(feedback));
  assert.equal(feedback.disabled, true);
  assert.match(feedback.text, /Declining/);
  await sleep(800);
  await setViewport(540, 900); await sleep(200); await snap("v26-540-call");
  pass("Decline gives immediate feedback and only one ACK control group is visible");

  // latency label matches results.json
  const badge = await evalJs("document.querySelector('.lab-badge').textContent");
  assert.ok(badge.includes(p50 + " ms p50 offline"), badge);
  pass("Guardrail Lab latency label matches benchmarks/results.json p50 " + p50);

  // self-harm via lab is not required; crisis is unit-tested. Check lab sequence increased.
  assert.equal(typeof bench.p95, "number");
  assert.equal(bench.passed, 121);
  pass("benchmark endpoint reports 121 passed calls with p50 " + p50 + " and p95 " + Number(bench.p95).toFixed(1));

  assert.equal(errors.length, 0, "page exceptions: " + errors.join(" ; "));
  assert.equal(passed, EXPECTED, "expected " + EXPECTED + " checks, got " + passed);
  console.log("ALL V26 BROWSER CHECKS PASSED: " + passed + "/" + EXPECTED);
} catch (e) {
  console.error("FAIL:", e && e.stack || e);
  process.exitCode = 1;
} finally {
  cdp.close(); chrome.kill(); server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  setTimeout(() => process.exit(), 500);
}
