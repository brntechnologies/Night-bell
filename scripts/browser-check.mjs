// Headless Chrome end-to-end verification. Run with: node --disable-warning=ExperimentalWarning scripts/browser-check.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createServer } from "../src/server.ts";
import { pcmToWav } from "../src/tts.ts";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const realTts = process.env.REAL_TTS === "1";
const chromePath = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => fs.existsSync(p));
if (!chromePath) throw new Error("Chrome not found; set CHROME_PATH");

// Short real WAV files exercise the browser audio element without depending on an external voice service.
const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.35));
let ttsMode = "short";
const { server, clients } = createServer({
  providers: [],
  tts: realTts ? undefined : {
    env: {},
    edge: async (text) => {
      if (ttsMode === "hang") return new Promise(() => {});
      return Buffer.concat([shortAudio]);
    },
  },
});
await new Promise(r => server.listen(Number(process.env.TEST_PORT || 0), "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-chrome-"));
const chrome = spawn(chromePath, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--autoplay-policy=no-user-gesture-required", "--mute-audio",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });

let cdp;
async function until(fn, label, timeout = 10000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`Timed out: ${label}; last=${String(last)}`);
}

try {
  const portFile = path.join(profile, "DevToolsActivePort");
  await until(() => fs.existsSync(portFile), "Chrome startup");
  const debugPort = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
  const page = targets.find(t => t.type === "page");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { socket.once("open", r); socket.once("error", j); });
  let id = 0;
  const waiting = new Map();
  const errors = [];
  socket.on("message", raw => {
    const m = JSON.parse(raw.toString());
    if (m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      if (m.error) w.reject(new Error(JSON.stringify(m.error))); else w.resolve(m.result);
    } else if (m.method === "Runtime.exceptionThrown") {
      errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  });
  cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id; waiting.set(n, { resolve, reject }); socket.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const count = role => evaluate(`document.querySelectorAll('#transcript .msg.${role}').length`);
  const agents = () => evaluate(`[...document.querySelectorAll('#transcript .msg.agent .body')].map(e => e.textContent)`);
  const state = async () => {
    const sid = await evaluate("document.body.dataset.session || ''");
    return await (await fetch(base + "/api/state?session=" + encodeURIComponent(sid))).json();
  };
  const send = async (text) => {
    const before = await count("agent");
    await evaluate(`(() => { document.querySelector('#utterance').value = ${JSON.stringify(text)}; document.querySelector('#say').requestSubmit(); })()`);
    return before;
  };
  const reset = async () => {
    await click("#reset");
    await until(async () => {
      const s = await state();
      return s.tickets.length === 0 && await evaluate("!document.querySelector('#start').disabled && document.querySelector('#ticketCount').textContent === '0'");
    }, "reset");
    await sleep(150);
    assert.deepEqual(await evaluate(`({
      tickets: document.querySelectorAll('#tickets .ticket').length,
      messages: document.querySelectorAll('#transcript .msg').length,
      actions: document.querySelectorAll('#actions .action').length,
      escalations: document.querySelectorAll('#escalations .esc').length,
      banner: !document.querySelector('#emergencyBanner').hidden,
      start: !document.querySelector('#start').disabled,
      audio: [...document.querySelectorAll('audio')].some(a => !a.paused),
    })`), { tickets: 0, messages: 0, actions: 0, escalations: 0, banner: false, start: true, audio: false });
  };

  await cdp("Runtime.enable");
  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.__statuses = [];
    window.__sockets = [];
    const OriginalWS = window.WebSocket;
    window.WebSocket = class extends OriginalWS {
      constructor(...args) { super(...args); window.__sockets.push(this); }
    };
    const OriginalES = window.EventSource;
    window.EventSource = class extends OriginalES {
      constructor(...args) {
        super(...args);
        window.__es = this;
      }
      set onmessage(fn) {
        super.onmessage = (ev) => {
          if (sessionStorage.getItem("blockSSE") === "1") return;
          fn(ev);
          // Simulate duplicate delivery as well.
          if (sessionStorage.getItem("duplicateSSE") === "1") fn(ev);
        };
      }
    };
    document.addEventListener("DOMContentLoaded", () => {
      window.__marker = Math.random().toString(36);
      const el = document.getElementById("speaking");
      new MutationObserver(() => {
        window.__statuses.push(el.textContent);
        (window.__timeline ||= []).push({ ms: Math.round(performance.now()), state: el.dataset.state });
      }).observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
    });
  ` });

  async function load(mode) {
    await cdp("Page.navigate", { url: base });
    await until(() => evaluate("document.readyState === 'complete' && !!window.__marker"), "page load");
    await evaluate(`sessionStorage.setItem("blockSSE", "${mode === "blocked" ? "1" : "0"}"); sessionStorage.setItem("duplicateSSE", "${mode === "duplicate" ? "1" : "0"}");`);
    await cdp("Page.reload");
    await sleep(300);
    await until(() => evaluate("document.readyState === 'complete' && !!window.__marker"), "page reload");
  }

  for (const mode of ["blocked", "duplicate"]) {
    await load(mode);
    await reset();
    const marker = await evaluate("window.__marker");
    assert.equal(await evaluate("[...document.querySelectorAll('[data-digit]')].every(b => b.disabled)"), true);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#hangup')).opacity"), "0.4");

    const started = Date.now();
    await click("#scenario");
    await until(async () => (await count("agent")) >= 1, "live greeting");
    assert.equal(await count("agent"), 1);
    await until(async () => await evaluate("document.querySelectorAll('#tickets .ticket').length >= 1"), "live first ticket", realTts ? 60000 : 10000);
    await until(async () => await evaluate("!document.querySelector('#emergencyBanner').hidden"), "live emergency", realTts ? 60000 : 10000);
    assert.match(await evaluate("document.querySelector('#emergencyBanner').textContent"), /LIVE EMERGENCY ESCALATION/);

    if (mode === "blocked") {
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(os.tmpdir(), "nightbell-browser.png"), Buffer.from(shot.data, "base64"));
    }
    await until(async () => (await count("agent")) >= 5, "scripted demo completion", realTts ? 180000 : 30000);
    await until(() => evaluate("!document.querySelector('#scenario').disabled"), "demo finished");
    const snapshot = await evaluate(`({
      caller: [...document.querySelectorAll('#transcript .msg.caller .body')].map(e=>e.textContent),
      agent: [...document.querySelectorAll('#transcript .msg.agent .body')].map(e=>e.textContent),
      ids: [...document.querySelectorAll('#transcript .msg.agent')].map(e=>e.dataset.messageId),
      meta: [...document.querySelectorAll('#transcript .msg.agent .meta')].map(e=>e.textContent),
      tickets: document.querySelectorAll('#tickets .ticket').length,
      actions: document.querySelectorAll('#actions .action').length,
      escalations: document.querySelectorAll('#escalations .esc').length,
      latency: document.querySelector('#latency').textContent,
      statuses: [...new Set(window.__statuses)],
      voice: document.querySelector('#voiceNow').textContent,
      timeline: window.__timeline,
      marker: window.__marker,
    })`);
    assert.equal(snapshot.caller.length, 4);
    assert.equal(snapshot.agent.length, 5);
    assert.match(snapshot.agent[0], /NightBell/);
    assert.match(snapshot.agent[4], /Good night/);
    assert.equal(new Set(snapshot.ids).size, 5);
    assert.ok(snapshot.meta.every(m => /engine: .+ · (< 10|\d+) ms/.test(m)));
    assert.equal(snapshot.tickets, 2);
    assert.ok(snapshot.actions >= 4);
    assert.equal(snapshot.escalations, 1);
    assert.match(snapshot.latency, /^first response: (< 10|\d+) ms$/);
    assert.ok(snapshot.statuses.some(s => s.includes("Agent thinking")));
    assert.ok(snapshot.statuses.some(s => s.includes("Agent speaking")), JSON.stringify(snapshot.statuses));
    assert.equal(snapshot.marker, marker);
    console.log(JSON.stringify({ mode, demoSeconds: Number(((Date.now() - started) / 1000).toFixed(1)), ...snapshot, marker: undefined }));
    await reset();
    console.log("reset passed:", mode);
    if (realTts) break;
  }

  if (!realTts) {
    // Muted call, rapid messages, DTMF, Hindi and interruptions.
  // Live calls automatically enable spoken replies.
    await click("#start");
    await until(async () => (await count("agent")) === 1, "muted greeting");

    await send("Water is leaking from my kitchen ceiling.");
    await send("The bedroom door lock is jammed.");
    await send("power trip");
    await until(async () => (await count("agent")) === 4, "rapid replies");
    assert.equal((await state()).tickets.length, 3);

    for (const digit of ["1", "9"]) {
      const before = await count("agent");
      await click(`[data-digit="${digit}"]`);
      await until(async () => (await count("agent")) === before + 1, "DTMF " + digit);
    }
    let a = await agents();
    assert.equal(a.at(-1), a.at(-2));

    // Interrupt is disabled while the agent is merely listening.
    await until(() => evaluate("document.querySelector('#speaking').dataset.state === 'listening'"), "listening state");
  await until(() => evaluate("document.querySelector('#speaking').dataset.state === 'listening' && document.querySelector('#interrupt').disabled"), "interrupt disabled while listening", 5000);
  assert.equal(await evaluate("document.querySelector('#interrupt').disabled"), true, "interrupt disabled while listening");
    await click("#interrupt");
    assert.equal(await evaluate("[...document.querySelectorAll('#transcript .sys')].filter(e=>e.textContent.includes('Barge-in — listening')).length"), 0);
    await click('[data-digit="0"]');
    await until(async () => (await count("agent")) === 7, "DTMF 0");
    assert.match((await agents()).at(-1), /supervisor/);
    await reset();

    await click('[data-caller][data-say*="बाथरूम"]');
    await until(async () => (await count("agent")) === 2, "Hindi preset");
    assert.ok((await agents()).every(t => /[\u0900-\u097F]/.test(t)));
    await click('[data-say="Plumber kab tak aayega?"]');
    await until(async () => (await count("agent")) === 3, "Hinglish status");
    assert.match((await agents()).at(-1), /मंजुनाथ.*20 मिनट/);

    // Late messages from a previous socket must be ignored.
    await evaluate(`window.__oldHandler = window.__sockets.at(-1).onmessage`);
    // Capture a handler before hangup clears... the socket object remains available.
    await reset();
    await evaluate("document.querySelector('#caller').value = '+919800000001'");
    await click("#start");
    await until(async () => (await count("agent")) === 1, "new call");
    if (await evaluate("!!window.__oldHandler")) {
      await evaluate(`window.__oldHandler({data: JSON.stringify({type:"text",last:true,token:"stale",reply:"stale reply",messageId:"stale"})})`);
    }
    assert.equal((await agents()).some(t => t.includes("stale")), false);

    const long = "Water is leaking " + "W".repeat(1983);
    await send(long);
    await until(async () => (await count("agent")) === 2, "long input");
    await sleep(200);
    assert.ok((await state()).tickets[0].issue.length <= 180);
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(200);
    const overflow = await evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    if (overflow > 1) console.log(await evaluate("[...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map(e => e.tagName + '#' + e.id + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right) + ' ' + e.textContent.slice(0,60)).slice(0,30)"));
    assert.ok(overflow <= 1, "mobile overflow: " + overflow);
    await reset();

    await evaluate("window.SpeechRecognition = undefined; window.webkitSpeechRecognition = undefined");
    await click("#start");
    await until(() => evaluate("document.querySelector('#voiceBar').dataset.state === 'unavailable'"), "unsupported microphone fallback");
    assert.equal(await evaluate("document.querySelector('#micStatusText').textContent"), "Mic unavailable — type below or connect a mic");
    assert.equal(await evaluate("document.querySelector('#utterance').disabled"), false);
    await reset();

    await evaluate("window.SpeechRecognition = class { start() { setTimeout(() => this.onerror && this.onerror({error:'not-allowed'}), 10); } abort() {} }");
    await click("#start");
    await until(() => evaluate("document.querySelector('#micStatus').title.includes('permission was denied')"), "microphone denial");
    assert.equal(await evaluate("document.querySelector('#voiceBar').dataset.state"), "unavailable");
    assert.equal(await evaluate("document.querySelector('#start').disabled"), true);
    await reset();

    // Reset in the middle of a demo must stop it.
    await click("#scenario");
    await until(async () => (await count("agent")) >= 1, "demo before reset");
    await reset();
    await sleep(2300);
    assert.equal((await state()).tickets.length, 0);
    assert.equal(await count("agent"), 0);
    assert.equal(await evaluate("document.querySelector('#scenario').disabled"), false);
    console.log("muted, rapid, DTMF, Hindi, long input, microphone and mid-demo reset checks passed");
  }

  // ---- Final polish checks (re-audit 2)
  await load("normal");
  await reset();
  assert.equal(await evaluate("document.body.dataset.stage"), "idle");

  await evaluate(`(() => {
    window.__lag = [];
    const check = () => {
      const agents = [...document.querySelectorAll('#transcript .msg.agent .body')].map(e => e.textContent);
      const ids = new Set(agents.flatMap(t => [...t.matchAll(/NB-\\d+/g)].map(m => m[0])));
      const cards = [...document.querySelectorAll('#tickets .ticket .id')].map(e => e.textContent.split(' ')[0]);
      const count = Number(document.querySelector('#ticketCount').textContent);
      for (const id of ids) if (!cards.includes(id)) window.__lag.push(id + ' announced but card missing; cards=' + cards.join(','));
      if (count !== cards.length) window.__lag.push('count ' + count + ' vs cards ' + cards.length);
      const crew = document.querySelectorAll('#crew .tech').length;
      const log = document.querySelectorAll('#actions .action').length;
      if (Number(document.querySelector('#crewCount').textContent) !== crew) window.__lag.push('crew badge mismatch');
      if (Number(document.querySelector('#toolCount').textContent) !== log) window.__lag.push('tool badge mismatch');
    };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);
  await click("#scenario");
  await until(async () => (await count("agent")) >= 5, "polish demo completion", 30000);
  await until(() => evaluate("document.body.dataset.stage === 'ended'"), "ended stage after goodbye", 15000);
  await sleep(300);
  const lag = await evaluate("window.__lag");
  assert.deepEqual(lag, [], "ticket cards/counts lagged agent text: " + JSON.stringify(lag));
  const ended = await evaluate(`({
    stage: document.body.dataset.stage,
    label: document.querySelector('#callStateText').textContent,
    speaking: document.querySelector('#speaking').hidden ? '' : document.querySelector('#speaking').textContent,
    endedBar: !document.querySelector('#endedBar').hidden,
    startAgain: !document.querySelector('#startAgain').disabled,
    composer: document.querySelector('#utterance').disabled,
    keypad: [...document.querySelectorAll('[data-digit]')].every(b => b.disabled),
    banner: document.querySelector('#emergencyBanner').hidden ? '' : document.querySelector('#emergencyBanner strong').textContent,
    audio: [...document.querySelectorAll('audio')].some(a => !a.paused),
    order: [...document.querySelectorAll('#transcript .msg, #transcript .sys')].map(e => e.classList.contains('sys') ? 'sys:' + e.textContent.slice(0, 24) : e.dataset.role),
  })`);
  assert.equal(ended.stage, "ended");
  assert.equal(ended.label, "Call ended");
  assert.equal(ended.speaking, "");
  assert.equal(ended.endedBar, true);
  assert.equal(ended.startAgain, true);
  assert.equal(ended.composer, true);
  assert.equal(ended.keypad, true);
  assert.match(ended.banner, /Escalated \(call ended\)/);
  assert.equal(ended.audio, false);
  assert.match(ended.order[0], /^sys:📞 Call started/);
  console.log("ended state:", JSON.stringify({ ...ended, order: ended.order.slice(0, 3) }));

  await click("#startAgain");
  await until(() => evaluate("document.body.dataset.call === 'active' && !document.querySelector('#utterance').disabled"), "start new call from ended bar");
  await until(async () => (await count("agent")) >= 6, "greeting on new call");
  assert.equal(await evaluate("document.querySelector('#endedBar').hidden"), true);

  await send("Water is leaking from my kitchen ceiling.");
  await sleep(100);
  await reset();
  assert.equal(await evaluate("[...document.querySelectorAll('audio')].every(a => a.paused && !a.getAttribute('src'))"), true, "audio element not cleared by reset");
  await click('[data-caller][data-say*="बाथरूम"]');
  await until(async () => (await count("agent")) === 2, "Hindi call after reset");
  await sleep(1500);
  const order = await evaluate("[...document.querySelectorAll('#transcript .msg, #transcript .sys')].map(e => e.classList.contains('sys') ? 'sys:' + e.textContent.slice(0, 24) : e.dataset.role + ':' + e.textContent.slice(0, 20))");
  assert.match(order[0], /^sys:📞 Call started/, JSON.stringify(order));
  const hindiAgents = await agents();
  assert.ok(hindiAgents.every(t => /[\\u0900-\\u097F]/.test(t)), JSON.stringify(hindiAgents));
  console.log("hindi after reset order:", JSON.stringify(order));

  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "greeting before long input");
  await send("Water is leaking " + "W".repeat(1983));
  await until(async () => (await count("caller")) === 1, "long caller line");
  const callerLen = await evaluate("document.querySelector('#transcript .msg.caller .body').childNodes[0].textContent.length");
  assert.ok(callerLen <= 285, "long caller text not clamped: " + callerLen);
  assert.equal(await evaluate("!!document.querySelector('#transcript .msg.caller details.truncated')"), true);

  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "greeting before wiring");
  await send("I have a question about the wiring, it looks old.");
  await until(async () => (await count("agent")) === 2, "wiring reply");
  await sleep(300);
  assert.equal(await evaluate("document.querySelector('#emergencyBanner').hidden"), true);
  assert.equal((await state()).escalations.length, 0);

  await reset();
  await evaluate("document.querySelector('#caller').value = '+919700000099'");
  await click("#start");
  await until(async () => (await count("agent")) === 1, "unknown greeting");
  await send("Water is leaking from the kitchen tap.");
  await until(async () => (await count("agent")) === 2, "ask flat");
  await send("Block B flat 999");
  await until(async () => (await count("agent")) === 3, "flat accepted");
  assert.match((await agents()).at(-1), /B 999/);
  assert.match((await agents()).at(-1), /full name/i);
  assert.equal((await state()).tickets.length, 0);
  await send("My name is Anil Kumar");
  await until(async () => (await count("agent")) === 4, "name accepted");
  assert.equal((await state()).tickets[0].flat, "B-999");

  await send("I smell gas in the kitchen.");
  await until(() => evaluate("!document.querySelector('#emergencyBanner').hidden"), "gas banner");
  await cdp("Page.reload");
  await until(() => evaluate("document.readyState === 'complete' && !!window.__marker"), "reload with leftover");
  await sleep(1200);
  assert.equal(await evaluate("document.body.dataset.stage"), "idle");
  assert.equal(await evaluate("document.querySelector('#emergencyBanner').hidden"), true);
  await reset();

  const badges = await evaluate(`({
    crew: Number(document.querySelector('#crewCount').textContent), crewItems: document.querySelectorAll('#crew .tech').length,
    log: Number(document.querySelector('#toolCount').textContent), logItems: document.querySelectorAll('#actions .action').length,
  })`);
  assert.equal(badges.crew, badges.crewItems);
  assert.equal(badges.log, badges.logItems);
  console.log("final polish browser checks passed:", JSON.stringify(badges));

  // ---- Re-audit checks: keypad 0 ends the call, goodbye never restarts, reload is clean, interrupt, show-all, mobile layout
  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "handoff greeting");
  await send("Water is leaking from my kitchen ceiling.");
  await until(async () => (await count("agent")) === 2, "handoff ticket");
  await until(() => evaluate("document.querySelector('#speaking').dataset.state === 'listening'"), "listening after ticket", 8000);
  await sleep(100);
  assert.equal(await evaluate("document.querySelector('#interrupt').disabled"), true, "interrupt disabled while listening");
  assert.equal(await evaluate("[...document.querySelectorAll('[data-say]')].filter(b => /Goodbye|Status|kab/.test(b.textContent)).every(b => !b.disabled)"), true, "status/goodbye chips enabled in a live call");
  await click('[data-digit="0"]');
  await until(() => evaluate("document.body.dataset.stage === 'ended'"), "keypad 0 ends into ended stage", 5000);
  const handoffUi = await evaluate(`({
    stage: document.body.dataset.stage,
    label: document.querySelector('#callStateText').textContent,
    endedBar: !document.querySelector('#endedBar').hidden,
    composer: document.querySelector('#utterance').disabled,
    keypad: [...document.querySelectorAll('[data-digit]')].every(b => b.disabled),
    goodbyeDisabled: [...document.querySelectorAll('[data-say]')].filter(b => /Goodbye|Status|kab/.test(b.textContent)).every(b => b.disabled),
    speaking: document.querySelector('#speaking').textContent,
  })`);
  assert.equal(handoffUi.stage, "ended");
  assert.equal(handoffUi.label, "Transferred to night supervisor");
  assert.equal(handoffUi.endedBar, true);
  assert.equal(handoffUi.composer, true);
  assert.equal(handoffUi.keypad, true);
  assert.equal(handoffUi.goodbyeDisabled, true);
  assert.doesNotMatch(handoffUi.speaking, /Listening/);
  const agentsBeforeGoodbye = await count("agent");
  await evaluate("[...document.querySelectorAll('[data-say]')].find(b => /Goodbye/.test(b.textContent)).click()");
  await sleep(1500);
  assert.equal(await evaluate("document.body.dataset.stage"), "ended", "goodbye after handoff must not start a new call");
  assert.equal(await count("agent"), agentsBeforeGoodbye);
  assert.equal(await evaluate("[...document.querySelectorAll('#transcript .sys')].filter(e => /Call started/.test(e.textContent)).length"), 1);
  console.log("keypad 0 handoff + goodbye guard passed:", JSON.stringify(handoffUi));

  // Reload starts clean with 0 tickets even though the previous page created tickets.
  assert.ok((await state()).tickets.length >= 1);
  const oldSession = await evaluate("document.body.dataset.session");
  await cdp("Page.reload");
  await until(() => evaluate("document.readyState === 'complete' && !!window.__marker"), "reload clean");
  await sleep(1500);
  const reloaded = await evaluate(`({
    session: document.body.dataset.session,
    stage: document.body.dataset.stage,
    tickets: document.querySelectorAll('#tickets .ticket').length,
    count: document.querySelector('#ticketCount').textContent,
    actions: document.querySelectorAll('#actions .action').length,
    latency: document.querySelector('#latency').textContent,
  })`);
  assert.notEqual(reloaded.session, oldSession);
  assert.equal(reloaded.stage, "idle");
  assert.equal(reloaded.tickets, 0);
  assert.equal(reloaded.count, "0");
  assert.equal((await state()).tickets.length, 0);
  assert.ok((await (await fetch(base + "/api/state?session=" + encodeURIComponent(oldSession))).json()).tickets.length >= 1);
  console.log("reload starts clean passed:", JSON.stringify(reloaded));

  // Show all does not duplicate the preview text.
  await click("#start");
  await until(async () => (await count("agent")) === 1, "long greeting");
  const longText = "The kitchen tap is leaking. " + "It keeps dripping onto the floor and spreading everywhere near the cabinet. ".repeat(6);
  await send(longText.trim());
  await until(() => evaluate("!!document.querySelector('#transcript .msg.caller details.truncated')"), "long input clamp");
  await evaluate("document.querySelector('#transcript .msg.caller details.truncated').open = true");
  await sleep(200);
  const shown = await evaluate(`(() => {
    const body = document.querySelector('#transcript .msg.caller .body');
    const preview = body.querySelector('.preview');
    return { previewHidden: !preview || preview.hidden || getComputedStyle(preview).display === 'none', text: body.innerText };
  })()`);
  assert.equal(shown.previewHidden, true);
  const occurrences = shown.text.split("The kitchen tap is leaking.").length - 1;
  assert.equal(occurrences, 1, "expanded text must not repeat the preview: " + shown.text);
  assert.ok(shown.text.includes("spreading everywhere"));
  console.log("show-all no duplicate passed");

  // Narrow mobile width: composer does not cover the keypad, banner wraps.
  await send("I smell gas in the kitchen.");
  await until(() => evaluate("!document.querySelector('#emergencyBanner').hidden"), "gas banner for layout");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await evaluate("document.querySelector('#toolsPanel').open = true");
  await sleep(400);
  const layout = await evaluate(`(() => {
    const say = document.querySelector('#say').getBoundingClientRect();
    const keys = [...document.querySelectorAll('[data-digit]')].map(b => b.getBoundingClientRect());
    const overlap = keys.some(k => !(k.top >= say.bottom - 1 || k.bottom <= say.top + 1));
    const d = document.querySelector('#emergencyDetails');
    return { overlap, bannerOverflow: d.scrollWidth > d.clientWidth + 1, bannerText: d.textContent.length, keypadVisible: keys.every(k => k.width > 0 && k.height > 0), docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
  })()`);
  assert.equal(layout.overlap, false, "composer overlaps keypad at 390px");
  assert.equal(layout.bannerOverflow, false, "emergency banner truncates");
  assert.equal(layout.keypadVisible, true);
  assert.equal(layout.docOverflow, false, "horizontal overflow at 390px");
  const shot390 = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("/tmp/nbwork/nightbell-390.png", Buffer.from(shot390.data, "base64"));
  console.log("mobile 390px layout passed:", JSON.stringify(layout));
  // ---- Final audit browser checks ----
  const layoutProbe = `(() => {
    const rect = (el) => el.getBoundingClientRect();
    const hit = (a, b) => !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1);
    const brand = rect(document.querySelector('.topbar .brand'));
    const pills = [...document.querySelectorAll('.topbar .status > *')].filter(e => e.getBoundingClientRect().width > 0).map(rect);
    const headerOverlap = pills.some(p => hit(brand, p)) || pills.some((p, i) => pills.some((q, j) => j > i && hit(p, q)));
    const say = rect(document.querySelector('#say'));
    const keys = [...document.querySelectorAll('[data-digit]')].map(rect);
    const keypadOverlap = keys.some(k => hit(k, say));
    const tops = keys.map(k => Math.round(k.top));
    const keypadOneRow = Math.max(...tops) - Math.min(...tops) <= 2;
    const clipped = ['#caller', '#voiceSel'].map(sel => { const el = document.querySelector(sel); const r = rect(el); return { sel, w: Math.round(r.width), right: Math.round(r.right), clipped: el.scrollWidth > el.clientWidth + 1 }; });
    return { width: window.innerWidth, headerOverlap, keypadOverlap, keypadOneRow, keypadVisible: keys.every(k => k.width > 0 && k.height > 0), selects: clipped, docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
  })()`;

  // 4 rapid submits through #say: input clears every time, 4 caller bubbles, 4 replies, in order, with a visible queue badge.
  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "greeting before rapid submits");
  const rapid = ["Water is leaking from my kitchen ceiling.", "The bedroom door lock is jammed.", "The power trip left us with no electricity.", "What's the status of my ticket?"];
  const cleared = await evaluate(`(() => {
    const out = [];
    for (const text of ${JSON.stringify(rapid)}) {
      const input = document.querySelector('#utterance');
      input.value = text;
      document.querySelector('#say').requestSubmit();
      out.push(input.value === "");
    }
    const badge = document.querySelector('#queueBadge');
    return { out, badge: badge && !badge.hidden ? badge.textContent : "", callers: document.querySelectorAll('#transcript .msg.caller').length };
  })()`);
  assert.deepEqual(cleared.out, [true, true, true, true], "every rapid submit clears #utterance");
  assert.equal(cleared.callers, 4, "every rapid submit adds its caller bubble immediately");
  assert.match(cleared.badge, /^Queued \(\d\)$/, "queue badge visible while messages wait: " + cleared.badge);
  await until(async () => (await count("agent")) === 5, "4 rapid replies", 20000);
  await sleep(500);
  const rapidResult = await evaluate(`({
    callers: [...document.querySelectorAll('#transcript .msg.caller .body')].map(e => e.textContent),
    agents: document.querySelectorAll('#transcript .msg.agent').length,
    badgeHidden: document.querySelector('#queueBadge').hidden,
    input: document.querySelector('#utterance').value,
  })`);
  assert.equal(rapidResult.agents, 5);
  assert.deepEqual(rapidResult.callers.map(c => c.trim()), rapid, "caller bubbles stay in submission order");
  assert.equal(rapidResult.badgeHidden, true, "queue badge clears after draining");
  assert.equal(rapidResult.input, "");
  console.log("rapid FIFO queue passed:", JSON.stringify({ cleared, rapidResult }));

  // Quick phrase outside a call: greeting comes before the caller bubble.
  await reset();
  await click('[data-say^="Hi, water is leaking from my kitchen ceiling"]');
  await until(async () => (await count("agent")) >= 2, "quick phrase reply");
  const chipOrder = await evaluate("[...document.querySelectorAll('#transcript .msg')].map(e => e.classList.contains('agent') ? 'agent' : 'caller')");
  assert.equal(chipOrder[0], "agent", "greeting first: " + JSON.stringify(chipOrder));
  assert.equal(chipOrder[1], "caller");
  console.log("quick phrase greeting-first passed:", JSON.stringify(chipOrder));

  // Reset restores Priya.
  await evaluate("document.querySelector('#caller').value = '+919700000099'");
  await reset();
  assert.equal(await evaluate("document.querySelector('#caller').value"), "+919800000001", "Reset restores Priya");
  console.log("reset restores Priya passed");

  // Layout at 390x844 and 540x900, idle and live.
  for (const [w, h] of [[390, 844], [540, 900]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: true });
    await reset();
    await sleep(300);
    const idle = await evaluate(layoutProbe);
    const idleShot = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(`/tmp/nbwork/nightbell-final-${w}-idle.png`, Buffer.from(idleShot.data, "base64"));
    await click("#start");
    await until(async () => (await count("agent")) === 1, "greeting for layout " + w);
    await evaluate("document.querySelector('#toolsPanel').open = true");
    await sleep(300);
    const live = await evaluate(layoutProbe);
    for (const [name, l] of [["idle", idle], ["live", live]]) {
      assert.equal(l.headerOverlap, false, `header overlaps pills at ${w}px (${name}): ` + JSON.stringify(l));
      assert.equal(l.keypadOverlap, false, `composer overlaps keypad at ${w}px (${name})`);
      assert.equal(l.docOverflow, false, `horizontal overflow at ${w}px (${name})`);
      if (name === "live") {
        assert.equal(l.keypadOneRow, true, `keypad wraps at ${w}px`);
        assert.equal(l.keypadVisible, true);
      }
      for (const s of l.selects) assert.ok(s.right <= w + 1, `${s.sel} extends past viewport at ${w}px`);
    }
    const shot = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(`/tmp/nbwork/nightbell-final-${w}.png`, Buffer.from(shot.data, "base64"));
    console.log(`layout ${w}px passed:`, JSON.stringify({ idle, live }));
  }

  // v3: contrast, kinetic text and quick phrases across idle, live and emergency states.
  fs.mkdirSync("/workspace/nightbell-ui-previews", { recursive: true });
  const contrastProbe = (selectors) => evaluate("(" + function(selectors) {
    const parse = c => {
      const m = String(c).match(/[\d.]+/g);
      return m ? [Number(m[0]), Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])] : [0,0,0,0];
    };
    const over = (a,b) => {
      const alpha = a[3] + b[3]*(1-a[3]);
      if (!alpha) return [0,0,0,0];
      return [0,1,2].map(i => (a[i]*a[3]+b[i]*b[3]*(1-a[3]))/alpha).concat(alpha);
    };
    const lum = c => c.slice(0,3).map(v => { v/=255; return v<=0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055,2.4); }).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const out = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === "hidden") continue;
        const chain=[]; for(let n=el;n;n=n.parentElement) chain.unshift(n);
        // Worst case: assume a white canvas behind every surface.
        let bg=[255,255,255,1];
        for (const n of chain) {
          const cs=getComputedStyle(n);
          if (n === document.body || n === document.documentElement) continue;
          bg=over(parse(cs.backgroundColor),bg);
          if (n.matches(".emergency-banner")) bg=[100,21,28,1];
        }
        const cs=getComputedStyle(el);
        const fg=parse(cs.webkitTextFillColor || cs.color);
        const a=lum(over(fg,bg)), b=lum(bg);
        out.push({sel, ratio:Number(((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)).toFixed(2)), color:cs.color, fill:cs.webkitTextFillColor});
      }
    }
    const overlays=[];
    for (const sel of ["body",".stage",".idle-hero",".hero-main",".live-head",".topbar"]) {
      const el=document.querySelector(sel); if(!el) continue;
      for(const p of ["::before","::after"]) {
        const c=getComputedStyle(el,p);
        if(c.content!=="none" && c.content!=="normal" && c.display!=="none") overlays.push(sel+p);
      }
    }
    return {out,overlays,overflow:document.documentElement.scrollWidth>window.innerWidth+1};
  }.toString() + ")(" + JSON.stringify(selectors) + ")");

  const assertContrast = async (label, selectors, disabledOk=[]) => {
    const v=await contrastProbe(selectors);
    assert.deepEqual(v.overlays, [], label + ": overlay pseudo-elements");
    assert.equal(v.overflow,false,label+": horizontal overflow");
    assert.ok(v.out.length>0,label+": no visible text checked");
    for(const item of v.out) {
      // Gold is checked separately; white foreground text must meet 10:1.
      const minimum=(item.sel.includes("kin-phrase") || item.sel === "#hangup") ? 7 : 10;
      assert.ok(item.ratio>=minimum, label+": low contrast "+JSON.stringify(item));
    }
    return Math.min(...v.out.map(i=>i.ratio));
  };
  const saveShot = async (file, full=false) => {
    await evaluate("window.scrollTo(0,0)");
    const shot=await cdp("Page.captureScreenshot",{format:"png",captureBeyondViewport:full});
    fs.writeFileSync(file,Buffer.from(shot.data,"base64"));
  };

  for (const [w,h] of [[390,844],[540,900],[1440,1000]]) {
    await cdp("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:w<1000});
    await reset();
  // Live calls automatically enable spoken replies.
    await evaluate("document.querySelectorAll('.reveal-on-scroll').forEach(e=>e.classList.add('is-visible'))");
    await sleep(900);
    const idleRatio=await assertContrast(w+" idle",[".hero-title .kin-word",".kin-phrase.is-active",".bento-top strong"]);
    const gold=await evaluate("(() => { const c=getComputedStyle(document.querySelector('.kin-phrase.is-active')); return {color:c.color,image:c.backgroundImage}; })()");
    assert.deepEqual(gold,{color:"rgb(245, 201, 107)",image:"none"});
    if(w===540) await saveShot("/workspace/nightbell-ui-previews/v3-mobile-540.png");
    if(w===1440) {
      const overlap=await evaluate("(() => {const p=document.querySelector('.topbar .brand p').getBoundingClientRect();return [...document.querySelectorAll('.topbar .status > *')].some(e=>{const r=e.getBoundingClientRect();return p.right>r.left+1 && p.left<r.right-1 && p.bottom>r.top && p.top<r.bottom;});})()");
      assert.equal(overlap,false,"desktop brand overlaps status pills");
    }
    if(w===1440) await saveShot("/workspace/nightbell-ui-previews/v3-desktop-idle.png");

  // Live calls automatically enable spoken replies.
    await click("#start");
    await until(async()=> (await count("agent"))===1,"v3 greeting "+w);
    await sleep(700);
    const liveRatio=await assertContrast(w+" live",["#callerNow","#hangup","#transcript .msg .body"]);
    await evaluate("document.querySelector('#toolsPanel').open=true");
    const chips=await evaluate("[...document.querySelectorAll('.chips button, .quick-label')].map(e=>{const r=e.getBoundingClientRect(),p=e.parentElement.getBoundingClientRect(),c=getComputedStyle(e);return {text:e.textContent.trim(),fits:e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+2 && r.left>=p.left-1 && r.right<=p.right+1,wrap:c.whiteSpace};})");
    for(const chip of chips) { assert.equal(chip.fits,true,w+" clipped chip "+JSON.stringify(chip)); assert.equal(chip.wrap,"normal"); }
    if(w===540) {
      await evaluate("document.querySelector('#toolsPanel').scrollIntoView({block:'end'})");
      await sleep(200);
      const shot=await cdp("Page.captureScreenshot",{format:"png"});
      fs.writeFileSync("/workspace/nightbell-ui-previews/v3-mobile-540-live.png",Buffer.from(shot.data,"base64"));
    }

    const previous=(await agents()).at(-1);
    await click('[data-digit="9"]');
    await until(async()=> (await count("agent"))===2,"v3 repeat "+w);
    assert.equal((await agents()).at(-1),previous);

    await send("No smoke, but I smell gas in the kitchen.");
    await until(()=>evaluate("!document.querySelector('#emergencyBanner').hidden"),"v3 emergency "+w);
    await sleep(700);
    const emergencyRatio=await assertContrast(w+" emergency",["#callerNow","#hangup","#transcript .msg .body"]);
    if(w===540) await saveShot("/workspace/nightbell-ui-previews/v3-mobile-540-emergency.png");
    console.log("v3 contrast "+w+"px passed:",JSON.stringify({idleRatio,liveRatio,emergencyRatio}));
  }
  await cdp("Emulation.setDeviceMetricsOverride",{width:1440,height:1000,deviceScaleFactor:1,mobile:false});

  // v3: preparing-voice status clears on playback, completion, muting and failure.
  await reset();
  ttsMode="hang";
  // Bypass cached audio so the browser reliably waits for voice preparation.
  await evaluate("(() => { window.__baseFetch=window.fetch; window.fetch=(url,...args)=>String(url).includes('/api/tts') && window.__holdVoice ? new Promise(()=>{}) : window.__baseFetch(url,...args); window.__holdVoice=true; })()");
  await evaluate("(() => { window.__originalSynth=Object.getOwnPropertyDescriptor(window,'speechSynthesis'); Object.defineProperty(window,'speechSynthesis',{configurable:true,value:undefined}); window.__voiceEvents=[]; const p=document.querySelector('audio'); p.addEventListener('playing',()=>setTimeout(()=>window.__voiceEvents.push(document.querySelector('#speaking').textContent),0)); })()");
  await click("#start");
  await until(()=>evaluate("document.querySelector('#speaking').textContent.includes('Agent preparing voice')"),"preparing voice appears");
  await click('#interrupt');
  assert.equal(await evaluate("document.querySelector('#speaking').textContent.includes('Agent preparing voice')"),false,"muting clears preparing voice");

  ttsMode="short";
  await evaluate("window.__holdVoice=false");
  // Live calls automatically enable spoken replies.
  await send("Door hinge broken.");
  await until(()=>evaluate("window.__voiceEvents.length>0"),"audio starts");
  await until(()=>evaluate("document.querySelector('#speaking').dataset.state==='listening'"),"audio finishes and returns to listening");
  assert.ok((await evaluate("window.__voiceEvents")).every(s=>!s.includes("Agent preparing voice")));

  await evaluate("(() => { window.__originalFetch=window.fetch; window.fetch=(url,...args)=>String(url).includes('/api/tts') ? Promise.reject(new Error('test voice failure')) : window.__originalFetch(url,...args); })()");
  await send("The bedroom light is not working.");
  await until(async()=> (await count("agent"))===3,"reply after voice failure");
  await until(()=>evaluate("document.querySelector('#speaking').dataset.state==='listening'"),"voice failure clears preparing");
  await evaluate("window.fetch=window.__originalFetch");

  ttsMode="short";
  await evaluate("(() => { window.__originalPlay=HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play=function(){return Promise.reject(new DOMException('blocked','NotAllowedError'));}; })()");
  await send("Can I get a status update on my ticket?");
  await until(()=>evaluate("document.querySelector('#notice').classList.contains('audio-unlock') && !document.querySelector('#notice').hidden"),"autoplay blocked notice");
  await until(()=>evaluate("!document.querySelector('#speaking').textContent.includes('Agent preparing voice')"),"autoplay block clears preparing");
  await evaluate("(() => {HTMLMediaElement.prototype.play=window.__originalPlay;})()");
  await reset();
  console.log("v3 voice status checks passed");

  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  // ---- v4: kinetic headline rotation, Safety Guardrail · Why panel, compact header, glow, Send click
  fs.mkdirSync("/workspace/nightbell-ui-previews", { recursive: true });
  const visiblePhrase = `(() => [...document.querySelectorAll('.kin-phrase')].map(p => ({ t: p.textContent, o: Number(getComputedStyle(p).opacity), y: getComputedStyle(p).transform })).filter(p => p.o > 0.5).map(p => p.t))()`;
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await load("normal");
  await reset();
  await sleep(200);
  const kin0 = await evaluate(visiblePhrase);
  await sleep(3200);
  const kin32 = await evaluate(visiblePhrase);
  assert.equal(kin0.length, 1, "exactly one kinetic phrase visible at t=0: " + JSON.stringify(kin0));
  assert.equal(kin32.length, 1, "exactly one kinetic phrase visible at t=3.2s: " + JSON.stringify(kin32));
  assert.notEqual(kin0[0], kin32[0], "kinetic gold headline rotates between t=0 and t=3.2s");
  await sleep(2800);
  const kin6 = await evaluate(visiblePhrase);
  assert.equal(kin6.length, 1);
  assert.notEqual(kin6[0], kin32[0], "kinetic headline keeps rotating");
  console.log("v4 kinetic headline rotation passed:", JSON.stringify({ t0: kin0, t32: kin32, t6: kin6 }));

  // Solid obsidian background: no background glow overlay.
  const glow = await evaluate(`(() => { const cs = getComputedStyle(document.body); return { backgroundImage: cs.backgroundImage, color: cs.backgroundColor, before: getComputedStyle(document.body, '::before').display }; })()`);
  assert.equal(glow.backgroundImage, "none");
  assert.equal(glow.color, "rgb(11, 15, 23)");
  assert.equal(glow.before, "none");
  console.log("v6 solid background passed:", JSON.stringify(glow));

  // Why panel: negated-lift trap.
  await reset();
  assert.equal(await evaluate("document.querySelector('#safetyWhy').hidden"), true, "Why panel hidden before any utterance");
  await click("#start");
  await until(async () => (await count("agent")) === 1, "greeting before negated lift");
  await send("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
  await until(() => evaluate("!document.querySelector('#safetyWhy').hidden && document.querySelector('#safetyWhy').dataset.outcome === 'suppressed'"), "Why panel shows suppressed");
  await until(async () => (await state()).tickets.length === 1, "carpentry ticket");
  const whyLift = await evaluate(`(() => { const c = document.querySelector('#safetyWhy'); return { outcome: document.querySelector('#whyOutcome').textContent, negated: [...c.querySelectorAll('.why-clause.negated')].map(e => ({ text: e.querySelector('.why-text').textContent, deco: getComputedStyle(e.querySelector('.why-text')).textDecorationLine })), hazard: c.querySelectorAll('.why-clause.hazard').length, summary: document.querySelector('#whySummary').textContent, visible: c.getBoundingClientRect().height > 0 }; })()`);
  assert.equal(whyLift.negated.length, 2, "two struck-through negated clauses: " + JSON.stringify(whyLift));
  assert.ok(whyLift.negated.every(n => /line-through/.test(n.deco)), "negated clauses are struck through");
  assert.equal(whyLift.hazard, 0);
  assert.match(whyLift.outcome, /False alarm suppressed/);
  assert.equal((await state()).tickets[0].trade, "carpentry");
  await sleep(400);
  const whyShot = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("/workspace/nightbell-ui-previews/v4-desktop-why.png", Buffer.from(whyShot.data, "base64"));
  console.log("v4 Why panel negated-lift passed:", JSON.stringify(whyLift));

  // Why panel: gas emergency shows a crimson hazard pill.
  await send("There is no smoke, but I smell gas in the kitchen");
  await until(() => evaluate("document.querySelector('#safetyWhy').dataset.outcome === 'escalated'"), "Why panel shows escalated");
  const whyGas = await evaluate(`(() => { const h = document.querySelector('#whyClauses .why-clause.hazard'); return { outcome: document.querySelector('#whyOutcome').textContent, hazard: h ? h.textContent : null, bg: h ? getComputedStyle(h).backgroundColor : null, negated: document.querySelectorAll('#whyClauses .why-clause.negated').length, history: document.querySelector('#whyHistoryCount').textContent }; })()`);
  assert.match(whyGas.outcome, /Life-safety escalated/);
  assert.match(whyGas.hazard || "", /gas/);
  assert.equal(whyGas.negated, 1);
  console.log("v4 Why panel gas escalation passed:", JSON.stringify(whyGas));

  // Send button: a real mouse click on the very first try submits exactly once.
  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "greeting before Send click");
  for (let i = 0; i < 3; i++) {
    const before = await count("caller");
    await evaluate(`(() => { const u = document.querySelector('#utterance'); u.focus(); u.value = 'The bedroom light is not working.'; })()`);
    const pt = await evaluate(`(() => { const r = document.querySelector('#sendBtn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await until(async () => (await count("caller")) === before + 1, "first Send click submits (attempt " + i + ")", 4000);
    await sleep(300);
    assert.equal(await count("caller"), before + 1, "Send click submits exactly once");
    await until(async () => (await count("agent")) >= before + 2, "reply after Send click");
  }
  console.log("v4 Send first-click passed");

  // Layouts at 390, 540, 1440: header at most 2 rows, Why panel fits, no overlap or overflow.
  for (const [w, h] of [[390, 844], [540, 900], [1440, 1000]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 1000 });
    await reset();
    await sleep(300);
    const headerRows = async () => evaluate(`(() => { const els = [...document.querySelectorAll('.topbar .brand, .topbar .pill, #reset')].filter(e => e.getBoundingClientRect().height > 0); const tops = []; for (const e of els) { const t = e.getBoundingClientRect().top; if (!tops.some(x => Math.abs(x - t) < 14)) tops.push(t); } const tb = document.querySelector('.topbar').getBoundingClientRect(); const brand = document.querySelector('.topbar .brand').getBoundingClientRect(); const reset = document.querySelector('#reset').getBoundingClientRect(); const pills = [...document.querySelectorAll('.topbar .pill')].map(p => p.getBoundingClientRect()); const hit = (a, b) => !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1); return { rows: tops.length, height: Math.round(tb.height), overlap: pills.some(p => hit(p, brand) || hit(p, reset)) || pills.some((p, i) => pills.some((q, j) => j > i && hit(p, q))), overflow: document.documentElement.scrollWidth > window.innerWidth + 1, pillTextClipped: [...document.querySelectorAll('.topbar .pill')].filter(p => p.scrollWidth > p.clientWidth + 1).map(p => p.textContent) }; })()`);
    const idleHeader = await headerRows();
    assert.ok(idleHeader.rows <= 2, `header taller than 2 rows at ${w}px: ` + JSON.stringify(idleHeader));
    assert.equal(idleHeader.overlap, false, `header overlap at ${w}px`);
    assert.equal(idleHeader.overflow, false, `horizontal overflow at ${w}px idle`);
    if (w === 540) {
      const shot = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.writeFileSync("/workspace/nightbell-ui-previews/v4-mobile-540.png", Buffer.from(shot.data, "base64"));
    }
    await click("#start");
    await until(async () => (await count("agent")) === 1, "greeting for v4 layout " + w);
    await send("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
    await until(() => evaluate("!document.querySelector('#safetyWhy').hidden"), "Why panel at " + w);
    await sleep(400);
    const liveHeader = await headerRows();
    assert.ok(liveHeader.rows <= 2, `live header taller than 2 rows at ${w}px: ` + JSON.stringify(liveHeader));
    const panel = await evaluate(`(() => { const c = document.querySelector('#safetyWhy').getBoundingClientRect(); const pad = parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop); return { left: c.left, right: c.right, width: c.width, pad, overflow: document.documentElement.scrollWidth > window.innerWidth + 1 }; })()`);
    assert.ok(panel.left >= -1 && panel.right <= w + 1, `Why panel fits at ${w}px: ` + JSON.stringify(panel));
    assert.equal(panel.overflow, false, `horizontal overflow at ${w}px live`);
    assert.ok(panel.pad >= 18, `transcript top padding >= 18px at ${w}px`);
    console.log(`v4 layout ${w}px passed:`, JSON.stringify({ idleHeader, liveHeader, panel }));
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  // ---- v5: reduced-motion headline, mini guardrail, full history and clean resets
  await reset();
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp("Page.reload");
  await sleep(150);
  await until(() => evaluate("document.readyState === 'complete' && document.querySelector('#kinPhrase')?.textContent === 'live in seconds'"), "reduced-motion initial headline");
  assert.equal(await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"), true);
  assert.equal(await evaluate("document.querySelectorAll('.kin-phrase').length"), 1);
  const reducedStart = Date.now();
  await until(() => evaluate("document.querySelector('#kinPhrase').textContent === 'bilingual EN + HI'"), "reduced-motion headline rotates", 3500);
  const reducedPhrase = await evaluate(`(() => { const e=document.querySelector('#kinPhrase'); const c=getComputedStyle(e); return {text:e.textContent,opacity:c.opacity,transform:c.transform,transition:c.transitionDuration,color:c.color}; })()`);
  assert.ok(Date.now() - reducedStart <= 3500);
  assert.equal(reducedPhrase.opacity, "1");
  assert.equal(reducedPhrase.transform, "none");
  console.log("v5 reduced-motion headline passed:", JSON.stringify(reducedPhrase));

  const checkGlow = async (expectedStage) => {
    const g = await evaluate(`(() => {
      const roots=[document.documentElement,document.body];
      const surfaces=[...document.querySelectorAll('html,body,.stage,.hero,.idle-hero,.hero-main,.hero-copy-col')].map(e=>({
        element:e.className || e.tagName.toLowerCase(),
        backgroundImage:getComputedStyle(e).backgroundImage,
        color:getComputedStyle(e).backgroundColor
      }));
      const bad=[];
      for(const sel of ['html','body','.stage','.hero','.idle-hero','.hero-main','.hero-copy-col','.rail-card','.orb-scene','.layout','.topbar']) {
        for(const e of document.querySelectorAll(sel)) for(const pseudo of ['::before','::after']) {
          const p=getComputedStyle(e,pseudo);
          if(p.display!=='none' || (p.content!=='none' && p.content!=='normal')) bad.push(sel+pseudo);
        }
      }
      const stage=getComputedStyle(document.querySelector('.stage'));
      return {stage:document.body.dataset.stage,backgroundImage:getComputedStyle(document.body).backgroundImage,
        surfaces,rootColors:roots.map(e=>getComputedStyle(e).backgroundColor),
        overlays:document.querySelectorAll('.ambient,.aura').length,bad,
        border:stage.borderTopColor,borderWidth:stage.borderTopWidth,borderStyle:stage.borderTopStyle};
    })()`);
    assert.equal(g.stage, expectedStage);
    assert.equal(g.backgroundImage, "none");
    for (const surface of g.surfaces) assert.equal(surface.backgroundImage, "none", JSON.stringify(surface));
    assert.deepEqual(g.rootColors, ["rgb(11, 15, 23)", "rgb(11, 15, 23)"]);
    assert.equal(g.overlays, 0);
    assert.deepEqual(g.bad, []);
    assert.equal(g.borderWidth, "1px");
    assert.equal(g.borderStyle, "solid");
    const borders = {idle:"rgb(82, 96, 119)",live:"rgb(47, 143, 114)",emergency:"rgb(239, 68, 68)"};
    assert.equal(g.border, borders[expectedStage]);
    return g;
  };
  assert.equal(await evaluate("document.querySelector('.hero-title').getAttribute('aria-label') === 'After-hours voice dispatch, ' + document.querySelector('#kinPhrase').textContent"), true, "rotating heading aria-label matches visible phrase");

  const checkMini = async (expected, w, h) => {
    await until(() => evaluate("!document.querySelector('#whyMini').hidden && document.querySelector('#whyMini').dataset.outcome === " + JSON.stringify(expected)), "mini " + expected + " at " + w);
    await evaluate("window.scrollTo(0,0)");
    await sleep(100);
    const m = await evaluate(`(() => {
      const e=document.querySelector('#whyMini'), r=e.getBoundingClientRect(), c=getComputedStyle(e);
      const stage=document.querySelector('.stage').getBoundingClientRect();
      const transcript=document.querySelector('#transcript').getBoundingClientRect();
      const bad=[];
      const inspect=(el,outer,label)=>{
          if(getComputedStyle(el).display==='contents') { for(const child of el.children) inspect(child,outer,child.className); return; }
        const b=el.getBoundingClientRect(), st=getComputedStyle(el);
        if(b.left < outer.left-1 || b.right > outer.right+1 || b.top < outer.top-1 || b.bottom > outer.bottom+1 ||
           b.left < -1 || b.right > innerWidth+1 || el.scrollWidth > el.clientWidth+1) bad.push(label);
        for(const node of el.childNodes) {
          if(node.nodeType!==Node.TEXT_NODE || !node.textContent.trim()) continue;
          const range=document.createRange(); range.selectNodeContents(node);
          for(const t of range.getClientRects()) if(t.left < b.left-1 || t.right > b.right+1 || t.top < b.top-1 || t.bottom > b.bottom+1) bad.push(label+' text');
        }
        for(const child of el.children) inspect(child,b,child.className);
      };
      for(const child of e.children) inspect(child,r,child.className);
      const pills=[...e.querySelectorAll('.why-clause')].map(p=>{
        const st=getComputedStyle(p);
        return {text:p.textContent,whiteSpace:st.whiteSpace,wrap:st.overflowWrap,maxWidth:st.maxWidth,ellipsis:st.textOverflow};
      });
      return {outcome:e.dataset.outcome,text:e.innerText,display:c.display,wrap:c.flexWrap,align:c.alignItems,gap:c.gap,
        position:c.position,top:r.top,bottom:r.bottom,left:r.left,right:r.right,
        inStage:r.left>=stage.left && r.right<=stage.right+1,
        aboveTranscript:r.bottom<=transcript.top+1,bad,pills,
        adjacent:e.nextElementSibling?.classList.contains('transcript-wrap'),
        overflow:document.documentElement.scrollWidth>innerWidth+1};
    })()`);
    const info=expected+' at '+w+'px: '+JSON.stringify(m);
    assert.equal(m.display,'flex',info);
    assert.equal(m.wrap,'wrap',info);
    assert.equal(m.align,'center',info);
    assert.equal(m.gap,'6px',info);
    assert.equal(m.position,'static',info);
    assert.equal(m.adjacent,true,info);
    assert.equal(m.aboveTranscript,true,info);
    assert.equal(m.inStage,true,info);
    assert.ok(m.top>=0 && m.bottom<=h,info);
    assert.deepEqual(m.bad,[],info);
    assert.equal(m.overflow,false,info);
    for(const pill of m.pills) {
      assert.equal(pill.whiteSpace,'normal',info);
      assert.equal(pill.wrap,'anywhere',info);
      assert.equal(pill.maxWidth,'100%',info);
      assert.notEqual(pill.ellipsis,'ellipsis',info);
    }
    return m;
  };

  await checkGlow("idle");

  for (const [w, h] of [[540, 900], [390, 844], [1440, 1000]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 1000 });
    await reset();
    await evaluate("window.scrollTo(0,0)");
    assert.equal(await evaluate("document.querySelector('#whyMini').hidden"), true);
    await click("#start");
    await until(async () => (await count("agent")) === 1, "v5 greeting " + w);
    assert.equal(await evaluate("document.querySelector('#whyMini').hidden"), true);
    await send("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
    await until(async () => (await count("agent")) === 2, "v5 negated lift reply " + w);
    await until(() => evaluate("!document.querySelector('#whyMini').hidden"), "v5 mini guardrail " + w);
    await evaluate("window.scrollTo(0,0)");
    await sleep(350);
    const mini = await evaluate(`(() => {
      const e=document.querySelector('#whyMini'), r=e.getBoundingClientRect(), c=getComputedStyle(e);
      return {text:e.innerText,top:r.top,bottom:r.bottom,left:r.left,right:r.right,height:r.height,display:c.display,
        pills:[...e.querySelectorAll('.why-clause')].map(p=>({status:p.className,text:p.textContent,deco:getComputedStyle(p.querySelector('.why-text')).textDecorationLine})),
        beforeTranscript:Boolean(e.compareDocumentPosition(document.querySelector('#transcript')) & Node.DOCUMENT_POSITION_FOLLOWING),
        overflow:document.documentElement.scrollWidth>innerWidth+1};
    })()`);
    assert.match(mini.text, /False alarm suppressed/);
    assert.equal(mini.display, "flex");
    assert.ok(mini.top >= 0 && mini.bottom <= h, "mini guardrail above fold at " + w + ": " + JSON.stringify(mini));
    assert.ok(mini.left >= 0 && mini.right <= w);
    assert.equal(mini.beforeTranscript, true);
    assert.equal(mini.overflow, false);
    assert.equal(mini.pills.length, 2);
    assert.ok(mini.pills.every(p => p.status.includes("negated") && /line-through/.test(p.deco)));
    await checkMini("suppressed", w, h);
    await checkGlow("live");
    if (w === 540) {
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync("/workspace/nightbell-ui-previews/v5-mobile-540.png", Buffer.from(shot.data, "base64"));
    }
    console.log("v5 mini guardrail " + w + "px passed:", JSON.stringify(mini));
  }

  await send("There is no smoke, but I smell gas in the kitchen");
  await until(async () => (await count("agent")) === 3, "v5 gas reply");
  await until(() => evaluate("document.querySelector('#whyMini').dataset.outcome === 'escalated'"), "v5 mini escalation");
  assert.equal(await evaluate("document.querySelectorAll('#whyMini .why-clause.hazard').length"), 1);
  await checkGlow("emergency");
  await evaluate("document.querySelector('#whyHistory').open = true");
  const historyV5 = await evaluate(`(() => [...document.querySelectorAll('#whyHistoryList .why-clause')].map(p => ({
    status:p.className,text:p.querySelector('.why-text').textContent,deco:getComputedStyle(p.querySelector('.why-text')).textDecorationLine
  })))()`);
  assert.equal(historyV5.filter(p => p.status.includes("negated") && /line-through/.test(p.deco)).length, 2, JSON.stringify(historyV5));

  await send("I see sparks coming from the switchboard.");
  await until(async () => (await count("agent")) === 4, "v5 second emergency");
  await until(() => evaluate("document.querySelectorAll('#whyHistoryList .why-clause.hazard').length > 0"), "v5 hazard preserved in history");
  await send("Yes");
  await until(async () => (await count("agent")) === 5, "v5 acknowledgement");
  assert.equal(await evaluate("[...document.querySelectorAll('#safetyWhy .why-text')].some(e => /^yes$/i.test(e.textContent.trim()))"), false);
  await sleep(350);
  const desktopV5 = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("/workspace/nightbell-ui-previews/v5-desktop-why.png", Buffer.from(desktopV5.data, "base64"));

  // A new call after an emergency starts with a clean greeting and hides the previous call's banner.
  await click("#hangup");
  await until(() => evaluate("document.body.dataset.stage === 'ended'"), "v5 call ended");
  await click("#startAgain");
  await until(async () => (await count("agent")) >= 6, "v5 new call greeting");
  await sleep(300);
  const freshV5 = await evaluate(`({
    mini:document.querySelector('#whyMini').hidden,
    panel:document.querySelector('#safetyWhy').hidden,
    drawer:document.querySelector('#whyHistory').open,
    banner:document.querySelector('#emergencyBanner').hidden
  })`);
  assert.deepEqual(freshV5, {mini:true,panel:true,drawer:false,banner:true});

  await send("The bedroom door lock is jammed, I'm locked out.");
  await until(() => evaluate("document.querySelectorAll('#tickets .verify-note').length > 0"), "v6 known caller lockout note");
  assert.match((await agents()).at(-1), /photo ID/i);
  await until(() => evaluate("document.querySelector('#safetyWhy').dataset.outcome === 'clear'"), "v6 clear check");
  assert.equal(await evaluate("document.querySelector('#whyMini').hidden"), false, "clear check shows mini strip");

  let statusBefore = await count("agent");
  await send("What's the status?");
  await until(async () => (await count("agent")) === statusBefore + 1, "v6 lockout status");
  assert.doesNotMatch((await agents()).at(-1), /photo ID|पहचान पत्र/i);

  // Fresh sessions per viewport cover clear, suppressed and emergency strips, including long clauses.
  for (const [w, h] of [[540, 900], [390, 844], [1440, 1000]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 1000 });
    await reset();
    await checkGlow("idle");
    assert.equal(await evaluate("document.querySelector('#whyMini').hidden"), true);
    await click("#start");
    await until(async () => (await count("agent")) === 1, "v6 greeting " + w);
    const screenshot = async (name) => {
      const shot = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync("/workspace/nightbell-ui-previews/v6-" + w + "-" + name + ".png", Buffer.from(shot.data, "base64"));
    };
    const cases = [
      ["clear", "The bedroom door hinge is completely broken beside the main entrance and needs a carpenter to repair it today.", "live"],
      ["suppressed", "There is no smoke, no fire and no gas smell. Just a damp patch on the living room wall.", "live"],
      ["escalated", "There is no smoke, but I smell gas leaking from the kitchen cylinder beside the bedroom window and the hallway.", "emergency"],
    ];
    let n = 1;
    for (const [outcome, utterance, stage] of cases) {
      await send(utterance);
      n++;
      await until(async () => (await count("agent")) === n, "v6 " + outcome + " reply " + w);
      const m = await checkMini(outcome, w, h);
      assert.ok(m.pills.length > 0, JSON.stringify(m));
      await checkGlow(stage);
      await screenshot(outcome);
    }
    // An unbroken token must also wrap within its pill.
    const beforeSynthetic = await evaluate("document.querySelector('#whyMini').innerHTML");
    await evaluate("document.querySelector('#whyMini .why-clause .why-text').textContent = 'X'.repeat(180)");
    const geometry = await evaluate(`(() => {
      const e=document.querySelector('#whyMini'), r=e.getBoundingClientRect();
      return [...e.querySelectorAll('.why-clause,.why-text')].every(p=>{
        const b=p.getBoundingClientRect();
        return b.left>=r.left-1 && b.right<=r.right+1 && p.scrollWidth<=p.clientWidth+1;
      });
    })()`);
    assert.equal(geometry,true,"unbroken mini clause wraps at "+w);
    await evaluate("document.querySelector('#whyMini').innerHTML = " + JSON.stringify(beforeSynthetic));
    console.log("v6 clear, suppressed and emergency strips passed at " + w + "px");
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await reset();
  await click("#start");
  await until(async () => (await count("agent")) === 1, "v6 greeting before reset checks");
  await send("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
  await until(async () => (await count("agent")) === 2, "v6 history before reset checks");

  // Reintroduce an expandable history and an emergency, then reset.
  const v5Before = await count("agent");
  await send("I can smell gas in the kitchen.");
  await until(async () => (await count("agent")) === v5Before + 1, "v5 emergency before reset");
  await until(() => evaluate("!document.querySelector('#emergencyBanner').hidden"), "v5 recurring emergency shown");
  await evaluate("document.querySelector('#whyHistory').open = true");
  assert.equal(await evaluate("document.querySelector('#whyHistory').hidden"), false);
  await reset();
  const resetV5 = await evaluate(`({
    drawer:document.querySelector('#whyHistory').open,
    mini:document.querySelector('#whyMini').hidden,
    miniText:document.querySelector('#whyMini').textContent,
    panel:document.querySelector('#safetyWhy').hidden,
    clauses:document.querySelectorAll('#safetyWhy .why-clause').length,
    history:document.querySelector('#whyHistoryList').children.length,
    banner:document.querySelector('#emergencyBanner').hidden,
    stage:document.body.dataset.stage
  })`);
  assert.deepEqual(resetV5, {drawer:false,mini:true,miniText:"",panel:true,clauses:0,history:0,banner:true,stage:"idle"});
  console.log("v5 history, new call, lockout and reset passed:", JSON.stringify(resetV5));
  await cdp("Emulation.setEmulatedMedia", { features: [] });

  // ---- v7: automatic hands-free conversation
  await reset();
  await load("duplicate");
  await reset();
  assert.equal(await evaluate("!!document.querySelector('#speak')"), false, "manual speaker toggle removed");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('link[href*=styles_css],script[src],link[rel=stylesheet]')].map(e=>e.getAttribute('href')||e.getAttribute('src')).filter(x=>x && x.startsWith('/'))"), ["/styles.css?v=9","/app.js?v=9"]);

  // Native headless browser: a live call must degrade gracefully or begin listening.
  await click("#start");
  await until(async () => (await count("agent")) === 1, "native hands-free greeting");
  await until(() => evaluate("['listening','unavailable'].includes(document.querySelector('#voiceBar').dataset.state)"), "native hands-free mode", 15000);
  assert.equal(await evaluate("document.querySelector('#utterance').disabled"), false);
  await reset();

  await evaluate(`(() => {
    window.__recs = [];
    window.__overlaps = [];
    window.__audioPlays = 0;
    document.querySelector('audio').addEventListener('playing', e => {
      if (!e.target.src.startsWith('data:')) window.__audioPlays++;
    });
    class MockRecognition {
      constructor() { this.active=false; window.__recs.push(this); }
      start() {
        const a=document.querySelector('audio');
        if (a && !a.paused && !a.ended) window.__overlaps.push('audio');
        if (window.__recs.some(r => r !== this && r.active)) window.__overlaps.push('recognition');
        this.active=true;
        setTimeout(() => { if(this.active && this.onstart) this.onstart(); }, 0);
      }
      stop() {
        if (!this.active) return;
        this.active=false;
        setTimeout(() => this.onend && this.onend(), 0);
      }
      abort() {
        this.active=false;
        setTimeout(() => this.onend && this.onend(), 0);
      }
      say(text, isFinal=true) {
        const results=[{0:{transcript:text},isFinal,length:1}];
        this.onresult && this.onresult({resultIndex:0,results});
      }
    }
    window.SpeechRecognition=MockRecognition;
    window.webkitSpeechRecognition=MockRecognition;
  })()`);
  const listening = () => evaluate("document.querySelector('#voiceBar')?.dataset.state === 'listening' && !!window.__recs.at(-1)?.active");
  const activeRecs = () => evaluate("window.__recs.filter(r=>r.active).length");
  const voiceSay = (text) => evaluate('window.__recs.at(-1).say(' + JSON.stringify(text) + ')');

  // Hold the greeting audio to prove the microphone waits until playback completes.
  await evaluate("window.__v7Fetch=window.fetch; window.__v7Hold=true; window.__v7Release=[]; window.fetch=(url,...args)=>String(url).includes('/api/tts') && window.__v7Hold ? new Promise((resolve,reject)=>{window.__v7Release.push(()=>resolve(window.__v7Fetch(url,...args)));args[0]?.signal?.addEventListener('abort',()=>setTimeout(()=>reject(new DOMException('aborted','AbortError')),0),{once:true});}) : window.__v7Fetch(url,...args);");
  await click("#start");
  await until(async () => (await count("agent")) === 1, "v7 greeting");
  await sleep(800);
  assert.equal(await evaluate("window.__recs.length"), 0, "microphone must wait for greeting");
  await evaluate("window.__v7Hold=false; window.__v7Release.splice(0).forEach(f=>f())");
  await until(listening, "automatic listening after greeting");
  assert.equal(await evaluate("window.__recs.at(-1).lang"), "en-IN");
  assert.ok(await evaluate("window.__audioPlays > 0"), "live call automatically speaks greeting");

  // Silence automatically restarts recognition.
  let recCount = await evaluate("window.__recs.length");
  await evaluate("(() => {const r=window.__recs.at(-1);r.onerror({error:'no-speech'});r.stop();})()");
  await until(async () => await evaluate("window.__recs.length") > recCount && await listening(), "restart after silence");

  // Interim text is displayed but not sent; final speech is sent exactly once.
  await evaluate("window.__recs.at(-1).say('What are the quiet', false)");
  assert.match(await evaluate("document.querySelector('#micStatusText').textContent"), /What are the quiet/);
  assert.equal(await count("caller"), 0);
  await voiceSay("What are the quiet hours?");
  await until(async () => (await count("agent")) === 2, "voice FAQ reply");
  assert.equal(await count("caller"), 1);
  assert.match((await agents()).at(-1), /10 PM to 7 AM/);
  await until(listening, "automatic listening after reply");

  await voiceSay("DG backup kab start hota hai?");
  await until(async () => (await count("agent")) === 3, "Hinglish voice reply");
  await until(listening, "Hindi listening");
  assert.equal(await evaluate("window.__recs.at(-1).lang"), "hi-IN");

  await voiceSay("Can you tell me about the evening... what are the delivery rules?");
  await until(async () => (await count("agent")) === 4, "English voice reply");
  await until(listening, "English listening again");
  assert.equal(await evaluate("window.__recs.at(-1).lang"), "en-IN");

  // Mute keeps typed turns and spoken replies working, without reopening the microphone.
  await click("#mic");
  assert.equal(await evaluate("document.querySelector('#voiceBar').dataset.state"), "muted");
  assert.match(await evaluate("document.querySelector('#mic').textContent"), /Unmute mic/);
  assert.equal(await activeRecs(), 0);
  recCount = await evaluate("window.__recs.length");
  const playsBefore = await evaluate("window.__audioPlays");
  await send("What is the water tank schedule?");
  await until(async () => (await count("agent")) === 5, "typed message while muted");
  await until(async () => await evaluate("window.__audioPlays") > playsBefore, "audio continues while microphone muted");
  await sleep(900);
  assert.equal(await evaluate("window.__recs.length"), recCount, "muted microphone stays off");
  await click("#mic");
  await until(listening, "unmute resumes listening");
  assert.match(await evaluate("document.querySelector('#mic').textContent"), /Mute mic/);

  // Interrupt cancels actual playback and immediately returns to listening.
  await evaluate("document.querySelector('audio').loop=true");
  await send("What are the visitor gate rules?");
  await until(async () => (await count("agent")) === 6, "reply before interrupt");
  await until(() => evaluate("document.querySelector('#speaking').dataset.state === 'speaking'"), "audio playing before interrupt");
  assert.equal(await activeRecs(), 0);
  await click("#interrupt");
  await evaluate("document.querySelector('audio').loop=false");
  await until(listening, "interrupt resumes listening");
  await evaluate("window.__v7Hold=false; window.__v7Release.splice(0).forEach(f=>f()); window.fetch=window.__v7Fetch");

  for (const [w,h] of [[390,844],[540,900],[1440,1000]]) {
    await cdp("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:w<1000});
    await sleep(250);
    const l=await evaluate(`(() => {
      const rect=s=>{const e=document.querySelector(s);const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};};
      const hit=(a,b)=>a.left<b.right-1 && a.right>b.left+1 && a.top<b.bottom-1 && a.bottom>b.top+1;
      const bar=rect('#voiceBar'),status=rect('#micStatus'),mic=rect('#mic'),form=rect('#say'),input=rect('#utterance'),send=rect('#sendBtn');
      return {bar,overflow:document.documentElement.scrollWidth>window.innerWidth+1,
        overlap:hit(status,mic)||hit(bar,form)||hit(input,send),
        contained:status.left>=bar.left-1&&status.right<=bar.right+1&&mic.left>=bar.left-1&&mic.right<=bar.right+1};
    })()`);
    assert.equal(l.overflow,false,"v7 overflow at "+w);
    assert.equal(l.overlap,false,"v7 overlap at "+w+": "+JSON.stringify(l));
    assert.equal(l.contained,true,"v7 voice controls contained at "+w);
    assert.ok(l.bar.width>0 && l.bar.height>0);
    // Verify high-contrast End call button (#hangup) is visibly rendered above the fold and enabled at 390/540/1440px
    const endBtn = await evaluate(`(() => {
      window.scrollTo(0, 0);
      const e = document.querySelector('#hangup');
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return { text: e.textContent.trim(), disabled: e.disabled, bg: s.backgroundColor, color: s.color, width: r.width, height: r.height, top: r.top, bottom: r.bottom, vh: window.innerHeight };
    })()`);
    assert.match(endBtn.text, /End call/, "End call label at " + w);
    assert.equal(endBtn.disabled, false, "End call enabled at " + w);
    assert.ok(endBtn.width > 60 && endBtn.height >= 36, "End call size at " + w + ": " + JSON.stringify(endBtn));
    assert.ok(endBtn.top >= 0 && endBtn.bottom <= endBtn.vh, "End call above fold at " + w + ": " + JSON.stringify(endBtn));
    assert.equal(endBtn.bg, "rgb(158, 22, 32)", "End call red background at " + w);
    await evaluate("document.querySelector('#voiceBar').scrollIntoView({block:'center'})");
    const shot=await cdp("Page.captureScreenshot",{format:"png"});
    fs.writeFileSync("/tmp/nbwork/nightbell-v7-listening-"+w+".png",Buffer.from(shot.data,"base64"));
  }
  await cdp("Emulation.setDeviceMetricsOverride",{width:1440,height:1000,deviceScaleFactor:1,mobile:false});

  // Ending the call closes the microphone and ignores late recognition callbacks.
  await evaluate("window.__lateRec=window.__recs.at(-1)");
  await voiceSay("That's all, thank you, bye.");
  await until(() => evaluate("document.body.dataset.stage === 'ended'"), "v7 goodbye ends call");
  recCount=await evaluate("window.__recs.length");
  const endedCallers=await count("caller");
  await evaluate("window.__lateRec.onresult({resultIndex:0,results:[{0:{transcript:'Water is leaking'},isFinal:true}]}); window.__lateRec.onend()");
  await sleep(900);
  assert.equal(await activeRecs(),0);
  assert.equal(await evaluate("window.__recs.length"),recCount);
  assert.equal(await count("caller"),endedCallers);

  // Missing microphone degrades gracefully; retrying after connecting one works.
  await reset();
  await evaluate("window.__v7Mock=window.SpeechRecognition; window.SpeechRecognition=class {start(){setTimeout(()=>this.onerror&&this.onerror({error:'audio-capture'}),10)} abort(){}}");
  await click("#start");
  await until(() => evaluate("document.querySelector('#voiceBar').dataset.state==='unavailable'"),"missing microphone");
  const unavailablePlays=await evaluate("window.__audioPlays");
  await send("What are the quiet hours?");
  await until(async()=> (await count("agent"))===2,"typing without microphone");
  await until(async()=> await evaluate("window.__audioPlays")>unavailablePlays,"audio without microphone");
  await evaluate("window.SpeechRecognition=window.__v7Mock");
  await click("#mic");
  await until(listening,"retry microphone");

  // Reset and keypad transfer both release the microphone.
  await click('[data-digit="0"]');
  await until(() => evaluate("document.body.dataset.stage==='ended'"),"v7 transfer ends call");
  assert.equal(await activeRecs(),0);
  await reset();

  // Sunita starts in Hindi.
  await evaluate("document.querySelector('#caller').value='+919800000003'");
  await click("#start");
  await until(listening,"Sunita listening");
  assert.equal(await evaluate("window.__recs.at(-1).lang"),"hi-IN");
  await reset();
  assert.equal(await activeRecs(),0);

  // Scripted demo never opens the microphone.
  recCount=await evaluate("window.__recs.length");
  await click("#scenario");
  await until(async()=> (await count("agent"))>=1,"v7 demo greeting");
  await until(() => evaluate("document.querySelector('#voiceBar').dataset.state==='demo' || document.body.dataset.stage==='ended'"),"v7 demo state");
  await until(async()=> (await count("agent"))===5,"v7 demo completion",30000);
  await until(() => evaluate("!document.querySelector('#scenario').disabled"),"v7 demo finished");
  assert.equal(await evaluate("window.__recs.length"),recCount,"scripted demo must not open microphone");
  await reset();
  console.log("v7 hands-free voice, mute, language, fallback, demo and responsive checks passed");

  assert.deepEqual(await evaluate("window.__overlaps"), [], "microphone overlapped audio or another recognition session");
  assert.deepEqual(errors, []);
  console.log("Browser checks passed with no JavaScript exceptions.");
} finally {
  try { if (cdp) await cdp("Browser.close"); } catch {}
  chrome.kill("SIGTERM");
  for (const c of clients) c.terminate();
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  await sleep(200);
  fs.rmSync(profile, { recursive: true, force: true });
}
