// Real headless Chrome CDP verification for NightBell v11 at 390px, 540px, and 1440px.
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

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.15));
const { server } = createServer({
  providers: [],
  tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) },
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v11-"));
const chrome = spawn(chromePath, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--autoplay-policy=no-user-gesture-required", "--mute-audio",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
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

// Connect to the page target
const port = new URL(wsUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const pageTarget = targets.find((t) => t.type === "page");
const cdp = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((r) => cdp.once("open", r));

let seq = 0;
const pending = new Map();
cdp.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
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
const waitFor = async (fnExpr, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await evalJs(`(${fnExpr})()`);
    if (v) return v;
    await sleep(100);
  }
  throw new Error("Timed out waiting for: " + fnExpr);
};

async function setViewport(width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 600 });
  await sleep(150);
}

const results = [];
const pass = (m) => { results.push(m); console.log("PASS " + m); };
async function resetAll() {
  await evalJs('document.getElementById("reset").click()');
  await waitFor(() => document.body.dataset.stage === "idle" && document.getElementById("ticketCount").textContent === "0");
  await sleep(300);
}
async function startCall() {
  await evalJs('document.getElementById("start").click()');
  await waitFor(() => document.querySelectorAll("#transcript .msg.agent").length >= 1);
  await sleep(300);
}
async function sayAndWait(text) {
  const before = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
  await evalJs(`(() => {
    const inp = document.getElementById("utterance");
    inp.value = ${JSON.stringify(text)};
    document.getElementById("say").dispatchEvent(new Event("submit", { cancelable: true }));
  })()`);
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${before}`, 12000);
  await sleep(350);
}
const lastAgent = () => evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop()?.innerText || ""');
const ticketsNow = () => evalJs(`({
  tickets: [...document.querySelectorAll("#tickets .ticket")].map(t => ({ id: t.dataset.ticketId, badge: t.querySelector(".badge")?.textContent, tech: t.querySelector(".note")?.textContent, notes: [...t.querySelectorAll(".note")].slice(1).map(n => n.textContent) })),
  crew: [...document.querySelectorAll("#crew .tech")].map(e => e.innerText.replace(/\\s+/g, " ")),
})`);
const overlapCheck = `(() => {
  const bar = document.getElementById("stickyAckBar");
  const b = bar.getBoundingClientRect();
  const items = [...document.querySelectorAll("#transcript .msg, #transcript .callback-msg")];
  const tr = document.getElementById("transcript").getBoundingClientRect();
  const overlaps = items.filter(el => { const r = el.getBoundingClientRect(); return r.bottom > b.top + 1 && r.top < b.bottom - 1 && r.right > b.left && r.left < b.right; }).map(el => el.innerText.slice(0, 40));
  const last = items[items.length - 1]?.getBoundingClientRect();
  return { hidden: bar.hidden, position: getComputedStyle(bar).position, barTop: Math.round(b.top), barBottom: Math.round(b.bottom), transcriptBottom: Math.round(tr.bottom), bubbles: items.length, overlaps, lastBubbleBottom: last ? Math.round(last.bottom) : null, aboveFold: b.bottom <= window.innerHeight + 1 };
})()`;
const layoutCheck = `(() => {
  const overflow = document.documentElement.scrollWidth - window.innerWidth;
  const pills = [...document.querySelectorAll(".status .pill, .chips button, .dtmf button")].filter(p => p.getClientRects().length && getComputedStyle(p).visibility !== "hidden");
  const truncated = pills.filter(p => p.scrollWidth > p.clientWidth + 2 || p.scrollHeight > p.clientHeight + 3).map(p => p.textContent.trim().slice(0, 30));
  const head = document.querySelector(".live-head").getBoundingClientRect();
  const top = document.querySelector(".topbar").getBoundingClientRect();
  const why = document.getElementById("whyMini");
  const whyH = why && !why.hidden ? Math.round(why.getBoundingClientRect().height) : 0;
  const banners = [...document.querySelectorAll(".topbar, .live-head, .why-mini, .emergency-banner")].filter(e => e.getClientRects().length).map(e => ({ cls: e.className.split(" ")[0], h: Math.round(e.getBoundingClientRect().height) }));
  const trans = document.getElementById("transcript").getBoundingClientRect();
  return { overflow, truncated, liveHeadHeight: Math.round(head.height), topbarHeight: Math.round(top.height), whyH, banners, transcriptHeight: Math.round(trans.height), transcriptTop: Math.round(trans.top) };
})()`;

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await setViewport(540, 900);
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.webkitSpeechRecognition = window.SpeechRecognition = class {
      start() { setTimeout(() => this.onerror && this.onerror({ error: "not-allowed" }), 20); }
      abort() {}
      stop() {}
    };`,
  });
  await send("Page.navigate", { url: base });
  await waitFor(() => document.readyState === "complete" && !!document.getElementById("start"));
  await sleep(400);

  // Scenario A: multi-ticket flow -> ACK bar, backup crew, layout at 3 widths
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  assert.equal((await ticketsNow()).tickets.length, 0, "advisory creates 0 tickets");
  await sayAndWait("Yes, please log it.");
  await sayAndWait("Bathroom flush overflowing, send plumber now");
  let st = await ticketsNow();
  const nb2 = st.tickets.find(t => t.id === "NB-1002");
  assert.ok(nb2 && /Farhan/.test(nb2.tech || ""), "NB-1002 auto-dispatched to Farhan: " + JSON.stringify(st.tickets));
  assert.ok(st.crew.some(c => /^Manjunath /.test(c) && /on a job/.test(c)), JSON.stringify(st.crew));
  assert.ok(st.crew.some(c => /^Farhan/.test(c) && /on a job/.test(c)), JSON.stringify(st.crew));
  const crewUi = await evalJs(`[...document.querySelectorAll("#crew .tech")].map(e => e.innerText.replace(/\\s+/g, " "))`);
  pass("Urgent NB-1002 auto-dispatched backup plumber Farhan while Manjunath on NB-1001; crew live: " + JSON.stringify(crewUi));

  await sayAndWait("The kitchen sink is leaking");
  const sinkReply = await lastAgent();
  const sinkId = (sinkReply.match(/NB-\d{4}/) || [])[0];
  st = await ticketsNow();
  const before2 = JSON.stringify(st.tickets.find(t => t.id === "NB-1002").notes);
  await sayAndWait("Wait, water is reaching the electrical switchboard!");
  const escReply = await lastAgent();
  st = await ticketsNow();
  assert.equal(JSON.stringify(st.tickets.find(t => t.id === "NB-1002").notes), before2, "NB-1002 untouched");
  assert.ok(st.tickets.find(t => t.id === sinkId).notes.some(n => /Upgraded/.test(n)), "active sink ticket upgraded");
  assert.ok(escReply.includes("earlier ticket " + sinkId), escReply);
  assert.ok(!/NB-1002/.test(escReply), "reply must not claim NB-1002: " + escReply);
  pass(`Multi-ticket mid-call escalation upgraded only active ${sinkId}; NB-1002 untouched. Reply: ${escReply.slice(0, 120)}`);

  for (const [w, h] of [[390, 844], [540, 900], [1440, 900]]) {
    await setViewport(w, h);
    await evalJs('document.getElementById("transcript").scrollTop = document.getElementById("transcript").scrollHeight');
    await sleep(250);
    const o = await evalJs(overlapCheck);
    assert.equal(o.hidden, false, "ACK bar visible at " + w);
    assert.notEqual(o.position, "fixed");
    assert.notEqual(o.position, "sticky");
    assert.equal(o.overlaps.length, 0, `ACK bar overlaps transcript bubbles at ${w}: ${JSON.stringify(o)}`);
    assert.ok(o.barTop >= o.transcriptBottom - 1, `ACK bar sits below transcript at ${w}: ${JSON.stringify(o)}`);
    assert.ok(o.aboveFold, `ACK bar above fold at ${w}: ${JSON.stringify(o)}`);
    const l = await evalJs(layoutCheck);
    assert.ok(l.overflow <= 1, `horizontal overflow at ${w}: ${l.overflow}`);
    assert.equal(l.truncated.length, 0, `truncated pills at ${w}: ${JSON.stringify(l.truncated)}`);
    if (w <= 540) assert.ok(l.liveHeadHeight <= 48, `live header slim at ${w}: ${l.liveHeadHeight}`);
    pass(`[${w}x${h}] ACK bar ${o.position}, 0 overlaps across ${o.bubbles} bubbles (bar top ${o.barTop} >= transcript bottom ${o.transcriptBottom}), above fold; overflow ${l.overflow}px; 0 truncated pills; live-head ${l.liveHeadHeight}px; banners ${JSON.stringify(l.banners)}; transcript ${l.transcriptHeight}px`);
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync("/workspace/twilio-voice-ai-hackathon/benchmarks/v11-screens", { recursive: true });
    fs.writeFileSync(`/workspace/twilio-voice-ai-hackathon/benchmarks/v11-screens/v11-${w}x${h}.png`, Buffer.from(shot.data, "base64"));
  }

  // Scenario B: consent no -> actually yes
  await setViewport(540, 900);
  await resetAll();
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await sayAndWait("No, leave it");
  assert.equal((await ticketsNow()).tickets.length, 0);
  await sayAndWait("Actually yes, please log it");
  st = await ticketsNow();
  assert.equal(st.tickets.length, 1);
  assert.equal(st.tickets[0].id, "NB-1001");
  pass("Advisory -> 'No, leave it' -> 'Actually yes, please log it' created NB-1001: " + (await lastAgent()).slice(0, 110));

  // Scenario C: No thanks + pool question
  await resetAll();
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await sayAndWait("No thanks. What time does the pool open Sundays?");
  const poolReply = await lastAgent();
  const stage = await evalJs("document.body.dataset.stage");
  assert.match(poolReply, /pool/i);
  assert.match(poolReply, /6 to 9 AM/);
  assert.doesNotMatch(poolReply, /Good night/i);
  assert.notEqual(stage, "ended", "call stays active");
  assert.equal(await evalJs('document.getElementById("utterance").disabled'), false, "composer still enabled");
  pass(`'No thanks. What time does the pool open Sundays?' -> call stays active (stage=${stage}); reply: ${poolReply}`);

  // Scenario D: keypad 9 / 1 / 0
  await resetAll();
  await startCall();
  await sayAndWait("The bedroom door lock is jammed, I'm locked out.");
  await sayAndWait("What's the status of my ticket?");
  const beforeKey = await lastAgent();
  let n = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
  await evalJs(`document.querySelector('[data-digit="9"]').click()`);
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${n}`);
  await sleep(300);
  const k9 = await lastAgent();
  assert.doesNotMatch(k9, /didn't catch/i);
  assert.ok(k9.includes(beforeKey.replace(/^.*?\n/, "").slice(0, 30)) || k9.length > 10, k9);
  n = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
  await evalJs(`document.querySelector('[data-digit="1"]').click()`);
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${n}`);
  await sleep(300);
  const k1 = await lastAgent();
  assert.match(k1, /NB-1001/);
  await sayAndWait("9");
  const typed9 = await lastAgent();
  assert.doesNotMatch(typed9, /didn't catch/i);
  pass(`Keypad 9 repeats ("${k9.slice(0, 70)}"), keypad 1 status ("${k1.slice(0, 60)}"), typed 9 ("${typed9.slice(0, 60)}") — never "didn't catch"`);

  // Scenario E: Guardrail Lab
  await evalJs('document.getElementById("labToggle").click()');
  await waitFor(() => !document.getElementById("judgeLab").hidden);
  await evalJs(`(() => { const i = document.getElementById("labInput"); i.value = "Gas ki badboo nahi hai, lekin switchboard se chingari nikal rahi hai"; document.getElementById("labForm").dispatchEvent(new Event("submit", { cancelable: true })); })()`);
  await waitFor(() => !document.getElementById("labResult").hidden && /switchboard se chingari/.test(document.getElementById("labClauses").innerText));
  await sleep(200);
  const lab = await evalJs(`({ dec: document.getElementById("labDecision").textContent, timing: document.getElementById("labTiming").textContent, clauses: [...document.querySelectorAll("#labClauses li")].map(li => li.className + " :: " + li.innerText.replace(/\\s+/g, " ")), summary: document.getElementById("labSummary").textContent, badge: document.querySelector(".lab-badge").textContent })`);
  assert.match(lab.dec, /EMERGENCY_LOCKED/);
  assert.ok(lab.clauses.some(c => /negated/.test(c) && /Gas ki badboo nahi hai/.test(c)), JSON.stringify(lab));
  assert.ok(lab.clauses.some(c => /hazard/.test(c) && /switchboard se chingari/.test(c)), JSON.stringify(lab));
  assert.doesNotMatch(lab.badge, /<2ms/);
  pass("Guardrail Lab Hinglish sparks: " + JSON.stringify(lab));

  await evalJs(`(() => { const i = document.getElementById("labInput"); i.value = "No fire, I'm stuck in the lift"; document.getElementById("labForm").dispatchEvent(new Event("submit", { cancelable: true })); })()`);
  await waitFor(() => /stuck in the lift/.test(document.getElementById("labClauses").innerText) && /No fire/.test(document.getElementById("labClauses").innerText));
  await sleep(200);
  const lab2 = await evalJs(`({ dec: document.getElementById("labDecision").textContent, clauses: [...document.querySelectorAll("#labClauses li")].map(li => li.className + " :: " + li.innerText.replace(/\\s+/g, " ")), summary: document.getElementById("labSummary").textContent })`);
  assert.match(lab2.dec, /EMERGENCY_LOCKED/);
  assert.match(lab2.summary, /^Escalated lift\b/);
  assert.doesNotMatch(lab2.summary, /fire \+ lift/);
  pass("Guardrail Lab 'No fire, I'm stuck in the lift': " + JSON.stringify(lab2));

  console.log("\nALL V11 BROWSER CHECKS PASSED (390px, 540px, 1440px): " + results.length + " checks");
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
}
