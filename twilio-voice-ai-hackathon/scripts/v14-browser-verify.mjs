// Real headless Chrome CDP verification for NightBell v14 at 390px, 540px, and 1440px.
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v14-"));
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
const OUT = "/workspace/twilio-voice-ai-hackathon/benchmarks/v14-screens";
const shot = async (name, full = false) => {
  const s = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: full });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(OUT + "/" + name + ".png", Buffer.from(s.data, "base64"));
};
const agentCount = () => evalJs('document.querySelectorAll("#transcript .msg.agent").length');

const layoutProbe = `(() => {
  const rect = (e) => { const r = e.getBoundingClientRect(); return { top: r.top + scrollY, bottom: r.bottom + scrollY, left: r.left, right: r.right }; };
  const stage = rect(document.querySelector(".stage"));
  const rail = rect(document.querySelector(".rail"));
  const ix = Math.max(0, Math.min(stage.right, rail.right) - Math.max(stage.left, rail.left));
  const iy = Math.max(0, Math.min(stage.bottom, rail.bottom) - Math.max(stage.top, rail.top));
  const hits = {};
  const targets = {
    banner: "#emergencyBanner", transcriptHead: ".transcript-head", micBar: "#micStatus", send: "#sendBtn",
    key1: '[data-digit="1"]', key9: '[data-digit="9"]', key0: '[data-digit="0"]',
    ackAccept: '#stickyAckActions [data-sticky-ack="accept"]', ackDecline: '#stickyAckActions [data-sticky-ack="decline"]', ackTimeout: '#stickyAckActions [data-sticky-ack="timeout"]',
  };
  for (const [k, sel] of Object.entries(targets)) {
    const e = document.querySelector(sel);
    if (!e || !e.getClientRects().length || getComputedStyle(e).visibility === "hidden" || e.closest("[hidden]")) { hits[k] = "not visible"; continue; }
    e.scrollIntoView({ block: "center" });
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    hits[k] = { ok: !!hit && (hit === e || e.contains(hit)), inRail: !!hit && !!hit.closest(".rail"), hit: hit ? (hit.id || String(hit.className) || hit.tagName) : null };
  }
  window.scrollTo(0, 0);
  const lay = getComputedStyle(document.querySelector(".layout"));
  return { vw: innerWidth, stageBottom: Math.round(stage.bottom), railTop: Math.round(rail.top), overlapArea: Math.round(ix * iy), stacked: stage.bottom <= rail.top + 0.5, hits, layoutDisplay: lay.display, layoutDir: lay.flexDirection };
})()`;

async function realClick(selector) {
  const pt = await evalJs('(() => { const e = document.querySelector(' + JSON.stringify(selector) + '); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: e.disabled }; })()');
  assert.equal(pt.disabled, false, selector + " disabled");
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await sleep(200);
}

function assertHits(probe, label, required) {
  for (const k of required) {
    const h = probe.hits[k];
    assert.ok(h && h !== "not visible", label + ": " + k + " should be visible, got " + JSON.stringify(h));
    assert.equal(h.ok, true, label + ": elementFromPoint on " + k + " hit " + JSON.stringify(h));
    assert.equal(h.inRail, false, label + ": " + k + " covered by Operations");
  }
}
const clean = (s) => String(s).replace(/\s+/g, " ");

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: 'window.webkitSpeechRecognition = window.SpeechRecognition = class { start() { setTimeout(() => this.onerror && this.onerror({ error: "not-allowed" }), 20); } abort() {} stop() {} };' });

await send("Page.addScriptToEvaluateOnNewDocument", { source: "(() => {\n  window.__ackFault = null;\n  window.__dispatchErrors = [];\n  const nativeFetch = window.fetch.bind(window);\n  window.fetch = async (url, options) => {\n    if (String(url).includes(\"/ack\") && window.__ackFault) {\n      const mode = window.__ackFault;\n      window.__ackFault = null;\n      if (mode === \"after\") await nativeFetch(url, options);\n      throw new TypeError(\"Failed to fetch\");\n    }\n    return nativeFetch(url, options);\n  };\n  document.addEventListener(\"DOMContentLoaded\", () => {\n    new MutationObserver(() => {\n      const text = document.body.innerText;\n      if (/Dispatch loop(?::)? could not reach the server/i.test(text)) window.__dispatchErrors.push(text);\n    }).observe(document.body, { childList: true, subtree: true, characterData: true });\n  });\n})()" });
  // Scenario 1: multi-ticket + in-place escalation, layout at 540 / 390 / 1440
  await setViewport(540, 900);
  await send("Page.navigate", { url: base });
  await waitFor(() => document.readyState === "complete" && !!document.getElementById("start"));
  await sleep(600);
  await shot("v14-idle-540x900");
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await sayAndWait("Yes, please log it");
  const preAck = await lastAgent();
  assert.match(preAck, /I've logged NB-1001 and alerted Manjunath — waiting for confirmation/);
  assert.doesNotMatch(preAck, /on the way/i);
  pass("Pre-ACK reply: " + clean(preAck).slice(0, 140));
  await sayAndWait("Bathroom flush overflowing, send plumber now");
  await sayAndWait("The kitchen sink is leaking");
  assert.equal((await ticketsNow()).tickets.length, 2, "manual sink leak asks consent first");
  await sayAndWait("Yes, please log it");
  await sayAndWait("Wait, water is reaching the electrical switchboard!");
  let st = await ticketsNow();
  const t3 = st.tickets.find((t) => t.id === "NB-1003");
  assert.ok(t3 && /emergency/i.test(t3.badge), JSON.stringify(st));
  assert.match([t3.tech, ...(t3.notes || [])].join(" "), /Imran/);
  const ackSub = await evalJs('document.getElementById("stickyAckBar").hidden ? "" : document.getElementById("stickyAckTitle").innerText + " | " + document.getElementById("stickyAckSub").innerText');
  const crew = await evalJs('[...document.querySelectorAll("#crew > *")].map(e => e.innerText.replace(/\\s+/g, " "))');
  const imranRow = crew.find((c) => /^Imran/.test(c)) || "";
  assert.doesNotMatch(imranRow, /available/, "Imran crew row: " + imranRow);
  assert.match(imranRow, /on a job|busy|assigned/);
  pass("In-place escalation NB-1003 -> " + t3.badge + "; ticket card: " + [t3.tech, ...(t3.notes || [])].join(" | ").slice(0, 200) + "; ACK bar: " + ackSub + "; crew Imran row: " + imranRow);

  for (const [w, h] of [[540, 900], [390, 844], [1440, 900]]) {
    await setViewport(w, h);
    await sleep(300);
    const probe = await evalJs(layoutProbe);
    if (w < 1100) {
      assert.equal(probe.stacked, true, w + "px: call stage bottom " + probe.stageBottom + " > ops top " + probe.railTop);
      assert.equal(probe.overlapArea, 0, w + "px overlap area");
      assert.equal(probe.layoutDisplay, "flex");
      assert.equal(probe.layoutDir, "column");
    }
    assertHits(probe, w + "x" + h, ["banner", "transcriptHead", "micBar", "send", "key1", "key9", "key0", "ackAccept", "ackDecline", "ackTimeout"]);
    pass(w + "x" + h + " layout: stage.bottom=" + probe.stageBottom + " ops.top=" + probe.railTop + " overlapArea=" + probe.overlapArea + "; hit-tests " + JSON.stringify(Object.fromEntries(Object.entries(probe.hits).map(([k, v]) => [k, v === "not visible" ? v : v.ok]))));
    await shot("v14-escalation-" + w + "x" + h);
    await shot("v14-escalation-full-" + w + "x" + h, true);
  }

  // Scenario 2: real clicks on keypad 1 / 9 / 0 and Send at 540x900
  await setViewport(540, 900);
  await resetAll();
  await startCall();
  await sayAndWait("Water is leaking from my kitchen ceiling and it's spreading.");
  let before = await agentCount();
  await realClick('[data-digit="1"]');
  await waitFor('() => document.querySelectorAll("#transcript .msg.agent").length > ' + before, 8000);
  await sleep(300);
  const k1 = clean(await evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop().innerText'));
  assert.match(k1, /NB-1001/);
  pass("Real click keypad 1 at 540x900 -> " + k1.slice(0, 120));
  before = await agentCount();
  await realClick('[data-digit="9"]');
  await waitFor('() => document.querySelectorAll("#transcript .msg.agent").length > ' + before, 8000);
  await sleep(300);
  const k9 = clean(await evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop().innerText'));
  assert.doesNotMatch(k9, /didn't catch/i);
  pass("Real click keypad 9 at 540x900 -> " + k9.slice(0, 120));
  before = await agentCount();
  const callerBefore = await evalJs('document.querySelectorAll("#transcript .msg.caller").length');
  await evalJs('document.getElementById("utterance").value = "What time does the pool open Sundays?"');
  await realClick("#sendBtn");
  await waitFor('() => document.querySelectorAll("#transcript .msg.agent").length > ' + before, 12000);
  await sleep(300);
  assert.ok((await evalJs('document.querySelectorAll("#transcript .msg.caller").length')) > callerBefore);
  pass("Real click Send at 540x900 -> " + clean(await lastAgent()).slice(0, 120));
  before = await agentCount();
  await realClick('[data-digit="0"]');
  await waitFor('() => document.querySelectorAll("#transcript .msg.agent").length > ' + before, 8000);
  await sleep(300);
  const k0 = clean(await evalJs('[...document.querySelectorAll("#transcript .msg.agent")].pop().innerText'));
  assert.match(k0, /supervisor/i);
  pass("Real click keypad 0 at 540x900 -> " + k0.slice(0, 120));
  await shot("v14-keypad-clicks-540x900", true);

  // Scenario 3: manual slow drip consent + No thanks
  await resetAll();
  await startCall();
  await sayAndWait("slow drip under kitchen sink");
  st = await ticketsNow();
  assert.equal(st.tickets.length, 0, JSON.stringify(st));
  const consentQ = await lastAgent();
  assert.match(consentQ, /would you like me to log a routine/i);
  pass("Manual 'slow drip under kitchen sink' -> 0 tickets; agent: " + clean(consentQ).slice(0, 140));
  await sayAndWait("No thanks");
  const declined = await lastAgent();
  assert.match(declined, /Okay, I won't log a ticket\. Is there anything else I can help with\?/);
  assert.equal((await ticketsNow()).tickets.length, 0);
  assert.notEqual(await evalJs("document.body.dataset.call"), "ended");
  pass("'No thanks' -> " + clean(declined).slice(0, 120) + " (call still active)");
  await shot("v14-consent-nothanks-540x900", true);

  await resetAll();
  await startCall();
  await sayAndWait("slow drip under kitchen sink");
  await sayAndWait("No thanks. What time does the pool open Sundays?");
  const pool = await lastAgent();
  assert.equal((await ticketsNow()).tickets.length, 0);
  assert.match(pool, /6 to 9 AM/);
  assert.notEqual(await evalJs("document.body.dataset.call"), "ended");
  pass("'No thanks. What time does the pool open Sundays?' -> " + clean(pool).slice(0, 170));

  // Scenario 4: routine drip Timeout x2 -> no 'emergency' label
  await resetAll();
  await startCall();
  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await sayAndWait("Yes, please log it");
  for (let i = 0; i < 2; i++) {
    await evalJs('document.querySelector(\'#stickyAckActions [data-sticky-ack="timeout"]\').click()');
    await sleep(1200);
  }
  await waitFor(() => [...document.querySelectorAll("#transcript .callback-msg")].some((e) => /Night Supervisor/.test(e.innerText)), 8000);
  await sleep(500);
  st = await ticketsNow();
  const label = await evalJs('document.getElementById("callStateText").textContent');
  const banner = await evalJs('(() => { const b = document.getElementById("emergencyBanner"); return { hidden: b.hidden, text: b.innerText.replace(/\\s+/g, " ") }; })()');
  const stageText = await evalJs('document.querySelector(".stage").innerText');
  assert.match(st.tickets[0].badge, /routine/i);
  assert.equal(banner.hidden, false);
  assert.doesNotMatch(label, /emergency/i, label);
  assert.match(label, /supervisor follow-up/);
  assert.doesNotMatch(banner.text, /emergency/i, banner.text);
  assert.doesNotMatch(stageText, /live call · emergency/i);
  assert.notEqual(await evalJs("document.body.dataset.stage"), "emergency");
  pass("Routine drip Timeout x2: stage status '" + label + "', banner '" + banner.text.slice(0, 110) + "', ticket " + st.tickets[0].badge + ", body stage=" + (await evalJs("document.body.dataset.stage")));
  for (const [w, h] of [[540, 900], [390, 844]]) {
    await setViewport(w, h);
    await sleep(300);
    const probe = await evalJs(layoutProbe);
    assert.equal(probe.stacked, true);
    assert.equal(probe.overlapArea, 0);
    assertHits(probe, "timeout " + w, ["banner", "transcriptHead", "micBar", "send", "key1", "key9", "key0"]);
    pass("Routine timeout layout " + w + "x" + h + ": stage.bottom=" + probe.stageBottom + " ops.top=" + probe.railTop + ", banner/transcript/mic/Send/keypad hit-tests OK");
    await shot("v14-routine-timeout-" + w + "x" + h);
  }

  // Scenario 5: Accept -> on the way
  await setViewport(540, 900);
  await resetAll();
  await startCall();
  await sayAndWait("slow drip under kitchen sink");
  await sayAndWait("Yes, please log it");
  const pre = await lastAgent();
  assert.match(pre, /alerted Manjunath — waiting for confirmation/);
  await evalJs('document.querySelector(\'#stickyAckActions [data-sticky-ack="accept"]\').click()');
  await waitFor(() => [...document.querySelectorAll("#transcript .callback-msg")].some((e) => /on the way/.test(e.innerText)), 8000);
  const cb = await evalJs('[...document.querySelectorAll("#transcript .callback-msg")].pop().innerText.replace(/\\s+/g, " ")');
  pass("Post-Accept callback: " + cb.slice(0, 140));
  await shot("v14-accepted-540x900", true);

  // Scenario 6: emergency cancel confirmation
  await resetAll();
  await startCall();
  await sayAndWait("I can smell gas in the kitchen.");
  await sayAndWait("cancel NB-1001");
  const askCancel = await lastAgent();
  assert.match(askCancel, /active emergency ticket — are you sure/);
  assert.notEqual((await ticketsNow()).count, "0");
  await sayAndWait("yes, cancel it");
  assert.equal((await ticketsNow()).count, "0");
  pass("Emergency cancel asks first: " + clean(askCancel).slice(0, 130) + " -> confirmed -> active " + (await ticketsNow()).count);


  // ---- v14 checks, repeated at every required viewport ----
  const premature = /will reach|will arrive|has been dispatched|on the way/i;
  const fresh = async () => { await resetAll(); await startCall(); };
  const ack = async (action, fault = null) => {
    const beforeCallbacks = await evalJs('document.querySelectorAll("#transcript .callback-msg").length');
    if (fault) await evalJs("window.__ackFault = " + JSON.stringify(fault));
    await realClick('#stickyAckActions [data-sticky-ack="' + action + '"]');
    await waitFor("() => document.querySelectorAll('#transcript .callback-msg').length > " + beforeCallbacks, 8000);
    await sleep(400);
  };
  const noDispatchError = async (label) => {
    const errors = await evalJs("window.__dispatchErrors || []");
    assert.deepEqual(errors, [], label + ": " + JSON.stringify(errors));
    assert.doesNotMatch(await evalJs("document.body.innerText"), /Dispatch loop(?::)? could not reach the server/i, label);
  };

  for (const [w, h] of [[390, 844], [540, 900], [1440, 900]]) {
    await setViewport(w, h);
    const vp = w + "x" + h;
    await fresh();
    const greeting = await lastAgent();
    assert.match(greeting, /B 1204\? How can I help tonight\?/);

    await sayAndWait("No fire/smoke, only asking pool Sundays");
    assert.equal((await ticketsNow()).tickets.length, 0);
    assert.match(await lastAgent(), /Sundays.*6 to 9 AM and 4 to 8 PM/);
    assert.doesNotMatch(await lastAgent(), /which block|flat number|your name/i);

    await sayAndWait("Cancel NB-9999, and what time does the pool open on Sundays?");
    assert.match(await lastAgent(), /NB-9999 was not found/);
    assert.match(await lastAgent(), /6 to 9 AM and 4 to 8 PM/);
    assert.equal((await ticketsNow()).tickets.length, 0);
    pass(vp + " greeting spacing, negated hazard + pool, and missing cancellation + pool");

    await sayAndWait("slow drip under kitchen sink");
    await sayAndWait("Yes, please log it");
    const first = await lastAgent();
    assert.match(first, /alerted Manjunath — waiting for confirmation/);
    assert.doesNotMatch(first, premature);
    await sayAndWait("What's the status of my ticket?");
    assert.doesNotMatch(await lastAgent(), premature);

    const messages = ["What are the gym timings?", "When is quiet hours?", "Are pets allowed?", "How do deliveries work through MyGate?"];
    for (const m of messages) await sayAndWait(m);
    await sleep(200);
    const scroll = await evalJs('(() => { const t=document.getElementById("transcript"); const a=document.getElementById("stickyAckBar"); const s=document.getElementById("sendBtn"); return { count:t.querySelectorAll(".msg").length, height:t.getBoundingClientRect().height, scrollHeight:t.scrollHeight, clientHeight:t.clientHeight, top:t.scrollTop, overflow:getComputedStyle(t).overflowY, maxHeight:parseFloat(getComputedStyle(t).maxHeight), ackGap:a.getBoundingClientRect().top-t.getBoundingClientRect().bottom, sendGap:s.getBoundingClientRect().bottom-a.getBoundingClientRect().top }; })()');
    assert.ok(scroll.count >= 12, JSON.stringify(scroll));
    assert.equal(scroll.overflow, "auto", JSON.stringify(scroll));
    assert.ok(scroll.scrollHeight > scroll.clientHeight + 1, JSON.stringify(scroll));
    assert.ok(scroll.scrollHeight - scroll.clientHeight - scroll.top <= 3, "transcript should auto-scroll: " + JSON.stringify(scroll));
    assert.ok(scroll.height <= scroll.maxHeight + 1, JSON.stringify(scroll));
    assert.ok(scroll.ackGap >= -1 && scroll.ackGap < 30, JSON.stringify(scroll));
    assert.ok(scroll.sendGap < 500, JSON.stringify(scroll));
    const currentProbe = await evalJs(layoutProbe);
    if (w <= 1100) assert.equal(currentProbe.stacked, true);
    assert.equal(currentProbe.overlapArea, 0, vp + " stage/operations overlap");
    assertHits(currentProbe, "long transcript " + vp, ["transcriptHead", "micBar", "send", "key1", "key9", "key0", "ackAccept", "ackDecline", "ackTimeout"]);
    const visibleOverlap = await evalJs('(() => { const t=document.getElementById("transcript").getBoundingClientRect(); const a=document.getElementById("stickyAckBar").getBoundingClientRect(); return Math.max(0, Math.min(t.bottom,a.bottom)-Math.max(t.top,a.top)); })()');
    assert.ok(visibleOverlap <= 1);
    await evalJs('document.getElementById("stickyAckBar").scrollIntoView({block:"center"})');
    await shot("v14-long-transcript-" + vp);
    pass(vp + " long transcript: " + scroll.count + " messages, height " + Math.round(scroll.height) + "px, internal scroll, ACK and controls reachable");

    await ack("accept", "before");
    const accepted = await evalJs('[...document.querySelectorAll("#transcript .callback-msg")].pop().innerText');
    assert.match(accepted, /Manjunath accepted ticket NB-1001 and is on the way, ETA 20 minutes\./);
    await noDispatchError(vp + " accept");

    await fresh();
    await sayAndWait("Please log a ticket for my kitchen drip");
    await ack("decline", "after");
    const declined = await evalJs('[...document.querySelectorAll("#transcript .callback-msg")].pop().innerText');
    assert.match(declined, /Farhan — waiting for confirmation/);
    assert.doesNotMatch(declined, premature);
    await noDispatchError(vp + " decline");

    await fresh();
    await sayAndWait("slow drip under kitchen sink");
    await sayAndWait("Yes, please log it");
    await ack("timeout", "after");
    await ack("timeout");
    await sayAndWait("मेरी टिकट का स्टेटस क्या है?");
    const hindi = await lastAgent();
    assert.match(hindi, /NB-1001 \(रूटीन, प्लंबिंग\)/);
    assert.ok(hindi.includes("पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है"), hindi);
    assert.doesNotMatch(hindi, /इमरजेंसी|आपातकालीन|emergency/i);
    await shot("v14-hindi-timeout-" + vp, true);
    await noDispatchError(vp + " timeout");

    await fresh();
    await sayAndWait("slow drip under kitchen sink");
    await sayAndWait("Yes, please log it");
    await sayAndWait("Wait, water is reaching the electrical switchboard!");
    const escalation = await lastAgent();
    assert.match(escalation, /Imran/);
    assert.doesNotMatch(escalation, premature);
    const em = (await ticketsNow()).tickets;
    assert.equal(em.length, 1);
    assert.match(em[0].badge, /emergency/i);
    await ack("accept");
    assert.match(await evalJs('[...document.querySelectorAll("#transcript .callback-msg")].pop().innerText'), /Imran accepted ticket NB-1001 and is on the way/);
    await noDispatchError(vp + " emergency escalation");
    pass(vp + " Accept / Decline / Timeout×2 / emergency escalation, transient fetch failures, pre/post-ACK wording and Hindi status");
  }

  console.log("\nALL V14 BROWSER CHECKS PASSED (390px, 540px, 1440px): " + results.length + " checks");
} catch (e) {
  console.error("FAIL", e);
  process.exitCode = 1;
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
}
