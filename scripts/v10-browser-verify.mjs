// Real headless Chrome CDP verification for NightBell v10 at 390px, 540px, and 1440px.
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v10-"));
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
  await sleep(300);

  // 1. Start live call at 540px and check honest voice states (mic denied/unavailable in headless Chrome)
  await evalJs('document.getElementById("start").click()');
  await waitFor(() => document.querySelectorAll("#transcript .msg.agent").length >= 1);
  await waitFor(() => document.getElementById("speaking")?.textContent === "Mic off — type or retry", 4000);

  const voiceState = await evalJs(`({
    speaking: document.getElementById("speaking")?.textContent,
    micStatus: document.getElementById("micStatusText")?.textContent,
    micHidden: document.getElementById("mic")?.hidden,
    micDisabled: document.getElementById("mic")?.disabled,
    micTitle: document.getElementById("mic")?.title,
    micRect: document.getElementById("mic")?.getBoundingClientRect().toJSON(),
    retryHidden: document.getElementById("retryMic")?.hidden,
  })`);
  assert.equal(voiceState.speaking, "Mic off — type or retry", "header must be honest: " + JSON.stringify(voiceState));
  assert.equal(voiceState.micStatus, "Mic off — type or retry");
  assert.equal(voiceState.micHidden, false, "Mute button must stay visible");
  assert.equal(voiceState.micDisabled, true, "Mute button disabled when mic unavailable");
  assert.equal(voiceState.micTitle, "Mic unavailable");
  assert.ok(voiceState.micRect.width > 40, "Mute button has non-zero width");
  assert.equal(voiceState.retryHidden, false, "Retry mic button visible");
  console.log("PASS [540px] Honest voice state + visible Mute + Retry Mic:", voiceState.speaking);

  // 2. Exact drip consent sentence -> ZERO tickets
  async function sayAndWait(text) {
    const before = await evalJs('document.querySelectorAll("#transcript .msg.agent").length');
    await evalJs(`(() => {
      const inp = document.getElementById("utterance");
      inp.value = ${JSON.stringify(text)};
      document.getElementById("say").dispatchEvent(new Event("submit", { cancelable: true }));
    })()`);
    await waitFor(`() => document.querySelectorAll("#transcript .msg.agent").length > ${before}`);
    await sleep(250);
  }

  await sayAndWait("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  const afterDrip = await evalJs('({ count: document.getElementById("ticketCount").textContent, last: [...document.querySelectorAll("#transcript .msg.agent")].pop()?.textContent })');
  assert.equal(afterDrip.count, "0", "drip advisory must create 0 tickets");
  assert.match(afterDrip.last, /routine|log|ticket|wait/i);
  console.log("PASS Consent gate: 0 tickets on drip question");

  // 3. Explicit consent -> NB-1001 created
  await sayAndWait("Yes, please log it.");
  await waitFor(() => document.getElementById("ticketCount").textContent === "1");
  console.log("PASS Consent confirmed: NB-1001 created");

  // 4. Distinct second issue -> NB-1002 created with urgent priority + sticky ACK bar above fold
  await sayAndWait("Bathroom flush overflowing, send plumber now");
  await waitFor(() => document.getElementById("ticketCount").textContent === "2");
  const multiInfo = await evalJs(`({
    ticketCount: document.getElementById("ticketCount").textContent,
    toolCount: document.getElementById("toolCount").textContent,
    actionItems: document.querySelectorAll("#actions .action").length,
    tickets: [...document.querySelectorAll("#tickets .ticket")].map(el => ({
      id: el.dataset.ticketId,
      badge: el.querySelector(".badge")?.textContent,
      notes: [...el.querySelectorAll(".note")].map(n => n.textContent),
    })),
    stickyVisible: !document.getElementById("stickyAckBar").hidden,
    stickyRect: document.getElementById("stickyAckBar").getBoundingClientRect().toJSON(),
  })`);
  assert.equal(multiInfo.ticketCount, "2");
  assert.equal(Number(multiInfo.toolCount), multiInfo.actionItems, "toolCount must match rendered actions");
  const nb1002 = multiInfo.tickets.find((t) => t.id === "NB-1002");
  assert.ok(nb1002, "NB-1002 rendered");
  assert.match(nb1002.badge, /urgent/i);
  assert.equal(multiInfo.stickyVisible, true, "sticky ACK bar visible");
  assert.ok(multiInfo.stickyRect.bottom <= 900 + 2, "sticky ACK bar above fold at 540x900: " + JSON.stringify(multiInfo.stickyRect));
  console.log("PASS Multi-ticket NB-1001 + NB-1002 (urgent) + Sticky ACK bar above fold + toolCount parity:", multiInfo.toolCount);

  // 5. Layout checks at 390px, 540px, and 1440px (overflow, transcript overlap, pill truncation)
  for (const [w, h] of [[390, 844], [540, 900], [1440, 900]]) {
    await setViewport(w, h);
    const geom = await evalJs(`(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const head = document.querySelector(".live-head").getBoundingClientRect();
      const trans = document.querySelector(".transcript-wrap").getBoundingClientRect();
      const comp = document.querySelector(".composer").getBoundingClientRect();
      const pills = [...document.querySelectorAll(".status .pill")].filter(p => getComputedStyle(p).display !== "none");
      const truncatedPills = pills.filter(p => p.scrollWidth > p.clientWidth + 2).map(p => p.textContent);
      const voiceNowHidden = getComputedStyle(document.getElementById("voiceNow")).display === "none";
      return {
        overflow,
        headBottom: Math.round(head.bottom),
        transTop: Math.round(trans.top),
        transBottom: Math.round(trans.bottom),
        compTop: Math.round(comp.top),
        truncatedPills,
        voiceNowHidden,
      };
    })()`);
    assert.ok(geom.overflow <= 2, `Horizontal overflow at ${w}px: ${geom.overflow}`);
    assert.ok(geom.headBottom <= geom.transTop + 2, `live-head overlaps transcript at ${w}px: ${JSON.stringify(geom)}`);
    assert.ok(geom.transBottom <= geom.compTop + 2, `transcript overlaps composer at ${w}px: ${JSON.stringify(geom)}`);
    assert.equal(geom.truncatedPills.length, 0, `Truncated pills at ${w}px: ${JSON.stringify(geom.truncatedPills)}`);
    if (w <= 540) assert.equal(geom.voiceNowHidden, true, `Banner wall collapsed at ${w}px`);
    console.log(`PASS [${w}x${h}] Zero overflow (${geom.overflow}px), zero overlap, zero pill truncation`);
  }

  // 6. Sticky ACK Decline + Accept -> Spoken resident callback bubbles + TTS hook
  await setViewport(540, 900);
  await evalJs('document.querySelector("#stickyAckActions button[data-sticky-ack=decline]").click()');
  await waitFor(() => document.querySelectorAll("#transcript .callback-msg").length >= 1);
  const cb1 = await evalJs('({ text: [...document.querySelectorAll("#transcript .callback-msg .text")].pop()?.textContent, spoken: window.__lastResidentCallbackSpoken })');
  assert.match(cb1.text, /Backup technician Farhan/i);
  assert.equal(cb1.spoken, cb1.text);
  console.log("PASS Spoken resident callback on Decline:", cb1.text);

  await waitFor(() => { const b = document.querySelector("#stickyAckActions button[data-sticky-ack=accept]"); return b && !b.disabled; });
  await evalJs('document.querySelector("#stickyAckActions button[data-sticky-ack=accept]").click()');
  await waitFor(() => document.querySelectorAll("#transcript .callback-msg").length >= 2);
  const cb2 = await evalJs('({ text: [...document.querySelectorAll("#transcript .callback-msg .text")].pop()?.textContent, spoken: window.__lastResidentCallbackSpoken })');
  assert.match(cb2.text, /accepted ticket/i);
  console.log("PASS Spoken resident callback on Accept:", cb2.text);

  // 7. Reset during live call + draft text hygiene
  await evalJs('document.getElementById("utterance").value = "unsent draft text that must not leak"');
  await evalJs('document.getElementById("reset").click()');
  await waitFor(() => document.getElementById("ticketCount").textContent === "0" && document.body.dataset.stage === "idle");
  await sleep(250);
  const afterReset = await evalJs('({ draft: document.getElementById("utterance").value, tickets: document.getElementById("ticketCount").textContent, tools: document.getElementById("toolCount").textContent, stage: document.body.dataset.stage, stickyHidden: document.getElementById("stickyAckBar").hidden })');
  assert.equal(afterReset.draft, "", "draft text cleared on reset");
  assert.equal(afterReset.tickets, "0");
  assert.equal(afterReset.tools, "0");
  assert.equal(afterReset.stage, "idle");
  assert.equal(afterReset.stickyHidden, true);
  console.log("PASS Reset during live call: clean idle state, draft cleared, 0 tickets, 0 tools");

  // 8. "Try to fool it" Judge Mode interactive test
  await evalJs('document.getElementById("labToggle").click()');
  await waitFor(() => !document.getElementById("judgeLab").hidden);
  await evalJs('document.querySelector(\'button.lab-chip[data-lab*="Gas ki badboo"]\').click()');
  await waitFor(() => !document.getElementById("labResult").hidden && /SUPPRESSED/.test(document.getElementById("labDecision").textContent));
  const lab1 = await evalJs('({ dec: document.getElementById("labDecision").textContent, timing: document.getElementById("labTiming").textContent })');
  console.log("PASS Judge Mode (Hindi negation):", lab1.dec, "|", lab1.timing);

  await evalJs('document.querySelector(\'button.lab-chip[data-lab*="smell gas"]\').click()');
  await waitFor(() => /EMERGENCY_LOCKED/.test(document.getElementById("labDecision").textContent));
  const lab2 = await evalJs('({ dec: document.getElementById("labDecision").textContent, timing: document.getElementById("labTiming").textContent })');
  console.log("PASS Judge Mode (Mixed clause):", lab2.dec, "|", lab2.timing);

  console.log("\nALL V10 BROWSER CHECKS PASSED (390px, 540px, 1440px)!");
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
}
