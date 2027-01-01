// Real headless Chrome CDP verification for NightBell v15 at 390px, 540px, and 1440px.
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

const screensDir = path.resolve("benchmarks/v15-screens");
fs.mkdirSync(screensDir, { recursive: true });

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
const { server } = createServer({
  providers: [],
  tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) },
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v15-"));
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
const waitFor = async (fnExpr, timeoutMs = 10000) => {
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
  fs.writeFileSync(path.join(screensDir, name + ".png"), Buffer.from(data, "base64"));
}
async function resetAndStart() {
  await evalJs("document.getElementById('reset')?.click()");
  await sleep(300);
  await evalJs("document.getElementById('start')?.click()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
}
async function submitText(text) {
  const before = await evalJs("document.querySelectorAll('#transcript .msg.agent').length");
  await evalJs("(() => { const i = document.getElementById('utterance'); i.value = " + JSON.stringify(text) + "; document.getElementById('say').requestSubmit(); })()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.agent').length > " + before);
  await sleep(200);
  return evalJs("[...document.querySelectorAll('#transcript .msg.agent')].pop().textContent");
}

let passed = 0;
const pass = (label) => { passed++; console.log("PASS:", label); };

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await setViewport(540, 900);
  await send("Page.navigate", { url: base });
  await waitFor("() => document.getElementById('start') && !document.getElementById('start').disabled");

  // 1. Greeting polish & negation-stripped consent gate at 540px
  await resetAndStart();
  const greeting = await evalJs("document.querySelector('#transcript .msg.agent')?.textContent || ''");
  assert.match(greeting, /Hello Priya, Flat B-1204 — how can I help you tonight\?/);
  assert.doesNotMatch(greeting, /Priya from B 1204/);
  pass("1. Greeting crisp & hyphenated (Hello Priya, Flat B-1204)");

  const consentReply = await submitText("The kitchen tap is dripping slowly, no flooding");
  const ticketsAfterDrip = await evalJs("document.querySelectorAll('#tickets .ticket').length");
  assert.equal(ticketsAfterDrip, 0, "statement drip with negated flooding must create 0 tickets");
  assert.match(consentReply, /log a routine|would you like/i);
  pass("2. Statement routine drip with 'no flooding' -> 0 tickets, asks consent");

  // 2. Pre-ACK literal UI truth before and after Accept
  await submitText("Yes, please log it");
  await waitFor("() => document.querySelectorAll('#tickets .ticket').length === 1 && !document.getElementById('stickyAckBar').hidden");
  await sleep(250);
  const preAck = await evalJs("(() => ({ transcriptText: document.getElementById('transcript').innerText, badgeText: document.querySelector('#tickets .ticket .badge')?.textContent || '', noteText: document.querySelector('#tickets .ticket .note')?.textContent || '', stickySub: document.getElementById('stickyAckSub')?.textContent || '' }))()");
  assert.doesNotMatch(preAck.transcriptText, /Dispatch sent/i, "no Dispatch sent before Accept");
  assert.match(preAck.transcriptText, /Alert sent · awaiting ACK/i, "transcript pill says Alert sent · awaiting ACK");
  assert.match(preAck.badgeText, /awaiting ACK/i, "ops badge says awaiting ACK");
  assert.doesNotMatch(preAck.badgeText, /dispatched/i, "ops badge must not say dispatched before Accept");
  assert.match(preAck.noteText, /Est\. \d+m once accepted/i, "ops note says Est. Xm once accepted");
  assert.match(preAck.stickySub, /Est\. \d+m once accepted/i, "sticky ACK bar says Est. Xm once accepted");
  assert.doesNotMatch(preAck.stickySub, /· ETA \d+m\b/i, "no bare ETA Xm before Accept");
  await snap("540-pre-ack");
  pass("3. Pre-ACK literal UI truth (transcript pill, ops badge, ops note, sticky ACK bar)");

  // 3. Send-during-callback race: trigger Accept (fires callback) AND simultaneously click Send via pointerdown/pointerup!
  const beforeMsgs = await evalJs("document.querySelectorAll('#transcript .msg.caller').length");
  await evalJs("(() => { const inp = document.getElementById('utterance'); inp.value = 'When does the gym open?'; const accBtn = document.querySelector('#stickyAckActions button[data-sticky-ack=\"accept\"]'); const sendBtn = document.getElementById('sendBtn'); sendBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 })); accBtn.click(); sendBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, clientX: 0, clientY: 0 })); })()");
  await waitFor("() => document.querySelectorAll('#transcript .msg.caller').length > " + beforeMsgs);
  await waitFor("() => /gym is open/i.test(document.getElementById('transcript').innerText)");
  const postAck = await evalJs("(() => ({ transcriptText: document.getElementById('transcript').innerText, badgeText: document.querySelector('#tickets .ticket .badge')?.textContent || '', noteText: document.querySelector('#tickets .ticket .note')?.textContent || '' }))()");
  assert.match(postAck.transcriptText, /Dispatched · en route/i);
  assert.match(postAck.badgeText, /en route/i);
  assert.match(postAck.noteText, /ETA \d+ min/i);
  pass("4. Send-during-callback race never dropped + post-Accept en route & ETA verified");

  // 4. End call hides Call-stage stickyAckBar
  await submitText("Please send a carpenter to fix my broken bedroom door");
  await waitFor("() => !document.getElementById('stickyAckBar').hidden");
  await evalJs("document.getElementById('hangup').click()");
  await sleep(350);
  const ackHiddenAfterEnd = await evalJs("document.getElementById('stickyAckBar').hidden");
  assert.equal(ackHiddenAfterEnd, true, "stickyAckBar must be hidden after End call");
  pass("5. End call immediately hides Call-stage stickyAckBar");

  // 5. Dry sparks advice (no wet area) + 4 escalations capped single-line banner at 540px
  await resetAndStart();
  const sparksReply = await submitText("The sparking hasn't stopped.");
  assert.doesNotMatch(sparksReply, /wet area/i, "dry sparks must not mention wet area");
  assert.match(sparksReply, /switchboard/i);
  pass("6. Dry sparks advice omits 'wet area' and mentions switchboard");

  // Trigger 3 more distinct escalations (total 4 active escalations)
  await submitText("I can smell gas in the kitchen");
  await submitText("Someone is trapped in the lift!");
  await submitText("My mother isn't breathing.");
  await sleep(400);

  const bannerStats = await evalJs("(() => { const b = document.getElementById('emergencyBanner'); const r = b.getBoundingClientRect(); const pill = b.querySelector('.em-more-pill'); return { hidden: b.hidden, height: Math.round(r.height), pillText: pill ? pill.textContent : '' }; })()");
  assert.equal(bannerStats.hidden, false);
  assert.ok(bannerStats.height <= 60, "4-escalation banner must stay compact <=60px at 540px, got " + bannerStats.height);
  assert.match(bannerStats.pillText, /\+3 more/, "banner must show +3 more pill, got " + bannerStats.pillText);
  await snap("540-banner-4-escalations");
  pass("7. 4 active escalations capped to single line (" + bannerStats.height + "px tall) with '" + bannerStats.pillText + "'");

  // Click +3 more to expand, then Show less to collapse
  await evalJs("document.querySelector('.em-more-pill').click()");
  await sleep(150);
  const expandedText = await evalJs("document.querySelector('.em-more-pill')?.textContent || ''");
  assert.equal(expandedText, "Show less");
  await evalJs("document.querySelector('.em-more-pill').click()");
  await sleep(150);
  pass("8. Escalation banner +3 more / Show less toggle works");

  // 6. Auto-scrolled long transcript (15+ bubbles): "Live transcript" heading bottom <= #transcript top & ZERO overlap
  for (let i = 1; i <= 8; i++) {
    await submitText("What time does the pool open on Sundays?");
  }
  await sleep(250);
  const scrollCheck = await evalJs("(() => { const head = document.querySelector('.transcript-head').getBoundingClientRect(); const h2 = document.querySelector('.transcript-head h2').getBoundingClientRect(); const tr = document.getElementById('transcript'); const trRect = tr.getBoundingClientRect(); const msgs = tr.querySelectorAll('.msg').length; const stage = document.querySelector('.stage').getBoundingClientRect(); const rail = document.querySelector('.rail').getBoundingClientRect(); const sendRect = document.getElementById('sendBtn').getBoundingClientRect(); const hit = document.elementFromPoint(sendRect.left + sendRect.width / 2, sendRect.top + sendRect.height / 2); return { msgs, scrollTop: tr.scrollTop, headBottom: Math.round(head.bottom), h2Bottom: Math.round(h2.bottom), trTop: Math.round(trRect.top), stageBottom: Math.round(stage.bottom), railTop: Math.round(rail.top), sendClickable: hit === document.getElementById('sendBtn') || document.getElementById('sendBtn').contains(hit) }; })()");
  assert.ok(scrollCheck.msgs >= 16, "expected 16+ bubbles, got " + scrollCheck.msgs);
  assert.ok(scrollCheck.scrollTop > 0, "expected #transcript to be scrolled, scrollTop=" + scrollCheck.scrollTop);
  assert.ok(scrollCheck.headBottom <= scrollCheck.trTop + 1, "heading bottom " + scrollCheck.headBottom + " > transcript top " + scrollCheck.trTop);
  assert.ok(scrollCheck.h2Bottom <= scrollCheck.trTop + 1, "h2 bottom " + scrollCheck.h2Bottom + " > transcript top " + scrollCheck.trTop);
  assert.ok(scrollCheck.stageBottom <= scrollCheck.railTop + 1, "540px overlap: stage bottom " + scrollCheck.stageBottom + " > rail top " + scrollCheck.railTop);
  assert.equal(scrollCheck.sendClickable, true, "Send button must be uncovered & clickable at 540px");
  await snap("540-long-transcript");
  pass("9. Long auto-scrolled transcript (" + scrollCheck.msgs + " bubbles): Live transcript heading strictly above #transcript (0 overlap), 540px 0-overlap stacking & Send clickable");

  // 7. Verify 390px and 1440px layouts & screenshots
  for (const [w, h] of [[390, 844], [1440, 900]]) {
    await setViewport(w, h);
    await sleep(200);
    const vp = await evalJs("(() => { const head = document.querySelector('.transcript-head').getBoundingClientRect(); const tr = document.getElementById('transcript').getBoundingClientRect(); const b = document.getElementById('emergencyBanner').getBoundingClientRect(); const stage = document.querySelector('.stage').getBoundingClientRect(); const rail = document.querySelector('.rail').getBoundingClientRect(); return { headBottom: Math.round(head.bottom), trTop: Math.round(tr.top), bannerH: Math.round(b.height), noOverlap: " + w + " <= 1100 ? stage.bottom <= rail.top + 1 : stage.right <= rail.left + 1, overflowX: document.documentElement.scrollWidth > window.innerWidth + 2 }; })()");
    assert.ok(vp.headBottom <= vp.trTop + 1, w + "px heading overlap");
    assert.ok(vp.bannerH <= 60, w + "px banner too tall: " + vp.bannerH);
    assert.equal(vp.noOverlap, true, w + "px stage/rail overlap");
    assert.equal(vp.overflowX, false, w + "px horizontal overflow");
    await snap(w + "-verified");
    pass("10. " + w + "x" + h + " layout verified (banner " + vp.bannerH + "px, 0 overlap, 0 horizontal overflow)");
  }

  console.log("ALL V15 BROWSER CHECKS PASSED:", passed + "/" + passed);
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
