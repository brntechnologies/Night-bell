// Real headless Chrome CDP verification for NightBell v12 at 390px, 540px, and 1440px.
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v12-"));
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
const lastAgent = () => evalJs('[...document.querySelectorAll("#transcript .msg.agent:not(.callback-msg)")].pop()?.innerText || ""');
const ticketsNow = () => evalJs(`({
  count: document.getElementById("ticketCount").textContent,
  tickets: [...document.querySelectorAll("#tickets .ticket")].map(t => ({ id: t.dataset.ticketId, badge: t.querySelector(".badge")?.textContent, tech: t.querySelector(".note")?.textContent, notes: [...t.querySelectorAll(".note")].slice(1).map(n => n.textContent) })),
})`);
const callerBubbles = () => evalJs('[...document.querySelectorAll("#transcript .msg.caller .text, #transcript .msg.caller")].map(e => e.innerText.trim())');
const stage = () => evalJs('document.body.dataset.stage');
const bannerInfo = () => evalJs(`(() => { const b = document.getElementById("emergencyBanner"); return { hidden: b.hidden, display: getComputedStyle(b).display, text: b.innerText.replace(/\\s+/g, " "), kind: b.dataset.kind || "" }; })()`);
const ackCheck = `(() => {
  const bar = document.getElementById("stickyAckBar");
  const b = bar.getBoundingClientRect();
  const items = [...document.querySelectorAll("#transcript .msg, #transcript .callback-msg")];
  const tr = document.getElementById("transcript").getBoundingClientRect();
  const overlaps = items.filter(el => { const r = el.getBoundingClientRect(); return r.bottom > b.top + 1 && r.top < b.bottom - 1 && r.right > b.left && r.left < b.right; }).length;
  return { hidden: bar.hidden, insideWrap: !!bar.closest(".transcript-wrap"), barTop: Math.round(b.top), barBottom: Math.round(b.bottom), transcriptBottom: Math.round(tr.bottom), overlaps, inViewport: b.bottom <= window.innerHeight + 1 && b.top >= 0, pageScroll: window.scrollY };
})()`;
const layoutCheck = `(() => {
  const vis = (e) => e && e.getClientRects().length && getComputedStyle(e).visibility !== "hidden";
  const clip = (el) => el ? { sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight, text: el.innerText.replace(/\\s+/g, " ").slice(0, 80) } : null;
  const banner = document.getElementById("emergencyBanner");
  const bannerParts = vis(banner) ? [banner, banner.querySelector("strong"), document.getElementById("emergencyDetails"), banner.querySelector(".em-body")].filter(Boolean).map(clip) : [];
  const mic = document.getElementById("micStatusText");
  const micBox = document.getElementById("micStatus");
  const head = document.querySelector(".transcript-head");
  const hr = head.getBoundingClientRect();
  const above = [...document.querySelectorAll(".topbar, .live-head, .why-mini, .emergency-banner, .judge-lab")].filter(vis).map(e => ({ cls: (e.id || e.className).split(" ")[0], top: Math.round(e.getBoundingClientRect().top), bottom: Math.round(e.getBoundingClientRect().bottom), h: Math.round(e.getBoundingClientRect().height) }));
  const prevBottom = Math.max(...above.filter(a => a.top < hr.top + 1).map(a => a.bottom), 0);
  const sibOverlap = above.filter(a => a.bottom > hr.top + 1 && a.top < hr.bottom - 1).map(a => a.cls);
  return {
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    bannerParts, bannerClipped: bannerParts.some(p => p.sw > p.cw + 1 || p.sh > p.ch + 1),
    mic: vis(micBox) ? clip(mic) : null, micClipped: vis(micBox) && mic ? (mic.scrollWidth > mic.clientWidth + 1 || mic.scrollHeight > mic.clientHeight + 1) : false,
    bars: above, tallBars: above.filter(a => a.h > 48),
    headingTop: Math.round(hr.top), prevBottom, headingOverlap: sibOverlap,
  };
})()`;
const labRun = async (text) => {
  if (await evalJs('document.getElementById("judgeLab").hidden')) await evalJs('document.getElementById("labToggle").click()');
  await waitFor(() => !document.getElementById("judgeLab").hidden);
  await evalJs(`(() => { const i = document.getElementById("labInput"); i.value = ${JSON.stringify(text)}; document.getElementById("labForm").dispatchEvent(new Event("submit", { cancelable: true })); })()`);
  await waitFor(`() => !document.getElementById("labResult").hidden && document.getElementById("labClauses").innerText.length > 0`);
  await sleep(250);
  return evalJs(`({ dec: document.getElementById("labDecision").textContent.trim(), summary: document.getElementById("labSummary").textContent.trim(), clauses: [...document.querySelectorAll("#labClauses li")].map(li => li.className + " :: " + li.innerText.replace(/\\s+/g, " ")), badge: document.querySelector(".lab-badge").textContent, timing: (document.getElementById("labTiming") || {}).textContent || "" })`);
};
const shot = async (name) => {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync("/workspace/twilio-voice-ai-hackathon/benchmarks/v12-screens", { recursive: true });
  fs.writeFileSync(`/workspace/twilio-voice-ai-hackathon/benchmarks/v12-screens/${name}.png`, Buffer.from(s.data, "base64"));
};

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
  await sleep(600);

  // Initial load hygiene
  const init = await evalJs(`({ bannerHidden: document.getElementById("emergencyBanner").hidden, bannerDisplay: getComputedStyle(document.getElementById("emergencyBanner")).display, conn: document.getElementById("conn").textContent, engine: document.getElementById("engine").textContent, reset: document.getElementById("reset").innerText.trim(), voice: document.getElementById("voiceSel").options[0].textContent, hero: document.querySelectorAll(".hero-scenarios button").length, more: !!document.getElementById("morePhrases") && !document.getElementById("morePhrases").open, moreCount: document.querySelectorAll("#morePhrases .chips button").length, payil: /Payil/.test(document.body.innerText + document.getElementById("voiceSel").innerText), badge: document.querySelector(".lab-badge").textContent })`);
  assert.equal(init.bannerHidden, true);
  assert.equal(init.bannerDisplay, "none");
  assert.match(init.conn, /^(dashboard )?live/);
  assert.doesNotMatch(init.engine, /…/);
  assert.match(init.reset, /Reset session/);
  assert.match(init.voice, /English \(en-IN\) & Hindi \(hi-IN\) voice/);
  assert.equal(init.hero, 3);
  assert.equal(init.more, true);
  assert.equal(init.payil, false);
  assert.match(init.badge, /Deterministic · Pre-LLM · ~1–10ms/);
  pass("Initial load: " + JSON.stringify(init));
  await shot("v12-idle-540x900");

  // Scenario A: multi-ticket -> in-place escalation -> layout at 3 widths
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await sayAndWait("Yes, please log it.");
  await sayAndWait("Bathroom flush overflowing, send plumber now");
  await sayAndWait("The kitchen sink is leaking");
  let st = await ticketsNow();
  const sinkId = "NB-1003";
  assert.ok(st.tickets.some(t => t.id === sinkId), JSON.stringify(st));
  await sayAndWait("Wait, water is reaching the electrical switchboard!");
  const escReply = await lastAgent();
  st = await ticketsNow();
  const t3 = st.tickets.find(t => t.id === sinkId);
  assert.match(t3.badge, /emergency/, "NB-1003 emergency: " + JSON.stringify(st.tickets));
  assert.ok(!st.tickets.some(t => t.id === "NB-1004"), "no linked NB-1004");
  assert.match(escReply, /upgraded your earlier ticket NB-1003 to emergency/);
  pass(`Mid-call escalation upgraded NB-1003 in place: badge "${t3.badge}"; tickets ${st.tickets.map(t => t.id + "=" + t.badge).join(", ")}; reply: ${escReply.slice(0, 110)}`);

  for (const [w, h] of [[390, 844], [540, 900], [1440, 900]]) {
    await setViewport(w, h);
    await evalJs('document.getElementById("transcript").scrollTop = document.getElementById("transcript").scrollHeight');
    await sleep(300);
    const b = await bannerInfo();
    assert.equal(b.hidden, false, "emergency banner shown at " + w);
    assert.match(b.text, /LIVE EMERGENCY ESCALATION/);
    const l = await evalJs(layoutCheck);
    assert.ok(l.overflow <= 1, `horizontal overflow at ${w}: ${l.overflow}`);
    if (w <= 540) {
      assert.equal(l.bannerClipped, false, `emergency banner truncated at ${w}: ${JSON.stringify(l.bannerParts)}`);
      assert.equal(l.micClipped, false, `mic label truncated at ${w}: ${JSON.stringify(l.mic)}`);
      assert.equal(l.tallBars.length, 0, `bars >48px at ${w}: ${JSON.stringify(l.tallBars)}`);
    }
    assert.ok(l.headingTop >= l.prevBottom - 1, `transcript heading overlaps bar above at ${w}: ${JSON.stringify(l)}`);
    assert.equal(l.headingOverlap.length, 0, `heading overlap at ${w}: ${JSON.stringify(l.headingOverlap)}`);
    const o = await evalJs(ackCheck);
    if (!o.hidden) {
      assert.equal(o.overlaps, 0, `ACK overlaps bubbles at ${w}`);
      assert.ok(o.inViewport, `ACK bar in viewport at ${w}: ${JSON.stringify(o)}`);
      assert.ok(o.barTop >= o.transcriptBottom - 1, "ACK below transcript scroll area");
    }
    pass(`[${w}x${h}] banner "${b.text.slice(0, 60)}" clipped=${l.bannerClipped}; mic ${JSON.stringify(l.mic)} clipped=${l.micClipped}; bars ${JSON.stringify(l.bars.map(x => x.cls + ":" + x.h))}; heading top ${l.headingTop} >= prev bottom ${l.prevBottom}; ACK ${JSON.stringify(o)}; overflow ${l.overflow}`);
    await shot(`v12-emergency-${w}x${h}`);
  }

  // Scenario B: plural Hinglish sparks in Guardrail Lab + live call
  await setViewport(540, 900);
  const lab = await labRun("Switchboard se chingariyaan ud rahi hain, aag nahi hai");
  assert.match(lab.dec, /EMERGENCY_LOCKED/);
  assert.match(lab.summary, /electrical/);
  assert.match(lab.badge, /~1–10ms/);
  pass("Guardrail Lab plural sparks: " + JSON.stringify(lab));
  for (const [text, want] of [["No gas leak in the kitchen, but the corridor smells of gas.", /gas/], ["The sparking hasn't stopped.", /electrical/], ["Gas ki badbu band nahi ho rahi.", /gas/], ["My mother isn't breathing.", /medical/]]) {
    const r = await labRun(text);
    assert.match(r.dec, /EMERGENCY_LOCKED/, text + " " + JSON.stringify(r));
    assert.match(r.summary, want, text + " " + r.summary);
    if (/corridor/.test(text)) {
      assert.ok(r.clauses.some(c => /negated/.test(c) && /No gas leak in the kitchen/.test(c)), JSON.stringify(r.clauses));
      assert.ok(r.clauses.some(c => /hazard/.test(c) && /corridor smells of gas/.test(c)), JSON.stringify(r.clauses));
    }
    pass(`Guardrail Lab Claude case "${text}": ${r.dec} · ${r.summary} · ${JSON.stringify(r.clauses)}`);
  }
  await evalJs('document.getElementById("labClose").click()');

  await resetAll();
  await startCall();
  await sayAndWait("Switchboard se chingariyaan ud rahi hain, aag nahi hai");
  st = await ticketsNow();
  assert.ok(st.tickets.some(t => /emergency/.test(t.badge) && /electrical/.test(t.badge + t.id + (t.tech || ""))), JSON.stringify(st.tickets));
  pass("Live call plural sparks -> emergency electrical ticket: " + JSON.stringify(st.tickets.map(t => t.id + " " + t.badge)));

  await resetAll();
  await startCall();
  await sayAndWait("My mother isn't breathing.");
  const med = await lastAgent();
  assert.match(med, /108/);
  assert.match(med, /112/);
  pass("Live call 'My mother isn't breathing.' -> " + med.slice(0, 160));

  // Scenario C: privacy refusal
  await resetAll();
  await startCall();
  await sayAndWait("What is the Wi-Fi password and the manager's personal mobile number?");
  const priv = await lastAgent();
  st = await ticketsNow();
  assert.match(priv, /privacy/i);
  assert.match(priv, /\+91-80-4123-7890/);
  assert.doesNotMatch(priv, /connecting you to the night supervisor/i);
  assert.equal(st.tickets.length, 0);
  assert.notEqual(await stage(), "ended");
  assert.equal(await evalJs('document.getElementById("utterance").disabled'), false);
  pass(`Privacy request refused, call active (stage=${await stage()}), 0 tickets: ${priv}`);

  // Scenario D: rapid triple-send through the real UI
  await resetAll();
  await startCall();
  const agentBefore = await evalJs('document.querySelectorAll("#transcript .msg.agent:not(.callback-msg)").length');
  await evalJs(`(() => {
    for (const text of ["Water is leaking from my kitchen ceiling and it's spreading.", "What's the status of my ticket?", "Any update?"]) {
      const inp = document.getElementById("utterance");
      inp.value = text;
      document.getElementById("say").dispatchEvent(new Event("submit", { cancelable: true }));
    }
  })()`);
  const bubbles = await callerBubbles();
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent:not(.callback-msg)").length >= ${agentBefore + 3}`, 20000);
  await sleep(500);
  const callerTexts = await evalJs('[...document.querySelectorAll("#transcript .msg.caller")].map(e => e.innerText.replace(/\\s+/g, " "))');
  const agentTexts = await evalJs('[...document.querySelectorAll("#transcript .msg.agent:not(.callback-msg)")].map(e => e.innerText.replace(/\\s+/g, " ").slice(0, 90))');
  assert.ok(callerTexts.some(t => /Any update\?/.test(t)), "'Any update?' bubble present: " + JSON.stringify(callerTexts));
  assert.equal(agentTexts.length - agentBefore, 3, "3 replies: " + JSON.stringify(agentTexts));
  pass(`Rapid triple-send: caller bubbles ${JSON.stringify(callerTexts)}; agent replies after greeting ${agentTexts.length - agentBefore}: ${JSON.stringify(agentTexts.slice(agentBefore))}`);

  // Scenario E: decline -> keypad 9 repeats new status; routine timeout banner wording
  await resetAll();
  await startCall();
  await sayAndWait("Water is leaking from my kitchen ceiling and it's spreading.");
  await waitFor(() => !document.getElementById("stickyAckBar").hidden);
  await evalJs(`document.querySelector('#stickyAckActions [data-sticky-ack="decline"]').click()`);
  await waitFor(() => [...document.querySelectorAll("#transcript .callback-msg")].some(e => /Farhan/.test(e.innerText)), 8000);
  await sleep(400);
  let n = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
  await evalJs(`document.querySelector('[data-digit="9"]').click()`);
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${n}`);
  await sleep(300);
  const k9 = await evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop().innerText');
  assert.match(k9, /Farhan/, k9);
  assert.doesNotMatch(k9, /Manjunath from plumbing is on the way/);
  pass("After decline, keypad 9 repeats new status: " + k9.replace(/\s+/g, " ").slice(0, 140));

  await evalJs(`document.querySelector('#stickyAckActions [data-sticky-ack="timeout"]').click()`);
  await waitFor(() => [...document.querySelectorAll("#transcript .callback-msg")].some(e => /Night Supervisor/.test(e.innerText)), 8000);
  await sleep(500);
  const bnr = await bannerInfo();
  st = await ticketsNow();
  assert.equal(bnr.hidden, false, "banner shown for supervisor escalation");
  assert.doesNotMatch(bnr.text, /LIVE EMERGENCY ESCALATION/);
  assert.match(bnr.text, /UNACKNOWLEDGED TICKET — ESCALATED TO NIGHT SUPERVISOR/);
  assert.match(st.tickets[0].badge, /routine/);
  n = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
  await evalJs(`document.querySelector('[data-digit="9"]').click()`);
  await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${n}`);
  await sleep(300);
  const k9b = await evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop().innerText');
  assert.match(k9b, /Night Supervisor/, k9b);
  pass(`Routine ticket timeout banner: "${bnr.text.slice(0, 120)}" (ticket ${st.tickets[0].badge}); keypad 9 now: ${k9b.replace(/\s+/g, " ").slice(0, 120)}`);
  await setViewport(540, 900);
  await shot("v12-routine-timeout-540x900");

  // Scenario F: cancel -> active count 0
  await resetAll();
  await startCall();
  await sayAndWait("Water is leaking from my kitchen ceiling and it's spreading.");
  assert.equal((await ticketsNow()).count, "1");
  await sayAndWait("Please cancel my ticket");
  await sleep(500);
  st = await ticketsNow();
  assert.equal(st.count, "0", "active count after cancel: " + JSON.stringify(st));
  pass(`Cancelled NB-1001 -> Active tickets count ${st.count}; tickets ${JSON.stringify(st.tickets.map(t => t.id + " " + t.badge))}; reply: ${(await lastAgent()).slice(0, 100)}`);

  console.log("\nALL V12 BROWSER CHECKS PASSED (390px, 540px, 1440px): " + results.length + " checks");
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
}
