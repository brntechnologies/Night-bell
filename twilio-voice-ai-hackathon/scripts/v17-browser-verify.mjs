// Real headless Chrome CDP verification for NightBell v17 at 390px, 540px, and 1440px.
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

const screensDir = "/workspace/twilio-voice-ai-hackathon/benchmarks/v17-screens";
fs.mkdirSync(screensDir, { recursive: true });

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
const { server } = createServer({
  providers: [],
  tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) },
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v17-"));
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

const stateNow = () => evalJs("fetch('/api/state?session=' + document.body.dataset.session, {cache:'no-store'}).then(r => r.json())");
async function ack(id, action) {
  const sid = await evalJs("document.body.dataset.session");
  const r = await fetch(base + "/api/tickets/" + id + "/ack?session=" + sid, {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({action})
  });
  assert.equal(r.ok, true, "ack request " + id + " " + action);
  return r.json();
}

async function point(selector) {
  return evalJs("(() => { const el = document.querySelector(" + JSON.stringify(selector) + "); if (!el) return null; el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'}); const r = el.getBoundingClientRect(); const x=r.left+r.width/2, y=r.top+r.height/2; const hit=document.elementFromPoint(x,y); const disabledParentHit=el.disabled && getComputedStyle(el).pointerEvents==='none' && hit===el.parentElement; return {x,y,visible:r.width>0&&r.height>0, hit:!!hit&&(hit===el||el.contains(hit)||disabledParentHit), hitDesc:hit ? (hit.id || hit.className || hit.tagName) : ''}; })()");
}
async function checkHit(selector) {
  const p = await point(selector);
  assert.ok(p && p.visible, selector + " must be visible");
  assert.equal(p.hit, true, selector + " obscured by " + p.hitDesc);
  return p;
}
async function mouseDown(p) {
  await send("Input.dispatchMouseEvent", {type:"mouseMoved",x:p.x,y:p.y});
  await send("Input.dispatchMouseEvent", {type:"mousePressed",x:p.x,y:p.y,button:"left",clickCount:1});
}
async function mouseUp(p) {
  await send("Input.dispatchMouseEvent", {type:"mouseReleased",x:p.x,y:p.y,button:"left",clickCount:1});
  await sleep(120);
}
async function realClick(selector) {
  const p = await checkHit(selector);
  await mouseDown(p);
  await mouseUp(p);
}

async function checkBanner(expectedId) {
  await evalJs("document.getElementById('emergencyBanner').scrollIntoView({block:'center',behavior:'instant'})");
  await sleep(350);
  const b = await evalJs("(() => { const b=document.getElementById('emergencyBanner'); const id=document.querySelector('#emergencyDetails .em-ticket-id'); if(!id) return {missing:true}; const range=document.createRange(); range.selectNodeContents(id); const r=range.getBoundingClientRect(); const idRect=id.getBoundingClientRect(); const br=b.getBoundingClientRect(); const containers=[id,id.parentElement,document.getElementById('emergencyDetails'),b.querySelector('.em-body'),b]; const clipped=containers.some(el=>{const c=el.getBoundingClientRect(); return r.left<c.left-0.5||r.right>c.right+0.5||idRect.top<c.top-0.5||idRect.bottom>c.bottom+0.5;}); return {hidden:b.hidden,text:b.innerText.trim(),id:id.textContent,clipped,height:br.height,left:r.left,right:r.right,width:window.innerWidth}; })()");
  assert.equal(Boolean(b.missing),false);
  assert.equal(b.hidden,false);
  assert.equal(b.id,expectedId);
  assert.ok(b.text.startsWith(expectedId), "banner must start with full ticket ID: " + b.text);
  assert.equal(b.clipped,false,"ticket ID clipped: " + JSON.stringify(b));
  assert.ok(b.left>=0 && b.right<=b.width,"ticket ID outside viewport");
  assert.ok(b.height<=60,"collapsed banner too tall: " + b.height);
  return b;
}

async function checkLayout(width) {
  const selectors = [
    "#emergencyBanner", ".transcript-head", "#transcript", "#sendBtn", "#mic",
    '[data-digit="1"]', '[data-digit="9"]', '[data-digit="0"]'
  ];
  for (const s of selectors) await checkHit(s);
  const ackVisible = await evalJs("!document.getElementById('stickyAckBar').hidden");
  if (ackVisible) {
    const count = await evalJs("document.querySelectorAll('#stickyAckActions button').length");
    assert.ok(count>0);
    for (let i=1;i<=count;i++) await checkHit("#stickyAckActions button:nth-child("+i+")");
  }
  const l = await evalJs("(() => { const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};}; return {head:rect('.transcript-head'),tr:rect('#transcript'),ack:rect('#stickyAckBar'),ackHidden:document.getElementById('stickyAckBar').hidden,banner:rect('#emergencyBanner'),stage:rect('.stage'),rail:rect('.rail'),say:rect('#say'),overflow:document.documentElement.scrollWidth>innerWidth+2}; })()");
  assert.ok(l.head.bottom<=l.tr.top+1,"transcript heading overlaps transcript");
  assert.ok(l.banner.bottom<=l.head.top+1,"banner overlaps transcript heading");
  assert.ok(l.tr.bottom<=l.say.top+1,"transcript overlaps composer");
  if(!l.ackHidden) {
    assert.ok(l.tr.bottom<=l.ack.top+1,"transcript overlaps ACK bar");
    assert.ok(l.ack.bottom<=l.say.top+1,"ACK bar overlaps composer");
  }
  if(width<=1100) assert.ok(l.stage.bottom<=l.rail.top+1,"stage overlaps operations");
  else assert.ok(l.stage.right<=l.rail.left+1,"desktop stage overlaps operations");
  assert.equal(l.overflow,false,"horizontal overflow");
}

async function rerenderDuringPress() {
  await evalJs("(() => { window.__toggle=document.querySelector('.em-more-pill'); window.__renders=0; window.__observer?.disconnect(); window.__observer=new MutationObserver(()=>window.__renders++); window.__observer.observe(document.getElementById('escalations'),{childList:true}); })()");
}


import { execFileSync } from "node:child_process";

const pixelScript = `
import sys, json
from PIL import Image
img = Image.open(sys.argv[1]).convert("RGB")
x, y, w, h = [int(round(float(v))) for v in sys.argv[2:6]]
crop = img.crop((max(0,x+2), max(0,y+2), min(img.width, x+w-2), min(img.height, y+h-2)))
px = list(crop.getdata())
n = len(px)
colors = {}
for p in px:
    colors[p] = colors.get(p, 0) + 1
dominant = max(colors.values()) / n
bright = sum(1 for r, g, b in px if max(r, g, b) >= 120) / n
lum = [0.2126*r + 0.7152*g + 0.0722*b for r, g, b in px]
mean = sum(lum) / n
var = sum((l-mean)**2 for l in lum) / n
print(json.dumps({"pixels": n, "distinctColors": len(colors), "dominantShare": round(dominant, 4), "brightShare": round(bright, 4), "lumStd": round(var ** 0.5, 2), "size": crop.size}))
`;
function pixelStats(file, rect) {
  return JSON.parse(execFileSync("python3", ["-c", pixelScript, file, rect.x, rect.y, rect.w, rect.h]).toString());
}
async function transcriptRect() {
  await evalJs("document.querySelector('.transcript-head').scrollIntoView({block:'start',behavior:'instant'}); document.getElementById('transcript').scrollTop = 0; window.scrollBy(0,-60)");
  await sleep(300);
  return evalJs("(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return {x:r.left, y:r.top, w:r.width, h:r.height}; })()");
}
async function bannerFit() {
  await evalJs("document.getElementById('emergencyBanner').scrollIntoView({block:'center',behavior:'instant'})");
  await sleep(250);
  return evalJs(`(() => {
    const latest = document.querySelector('#emergencyDetails .em-latest');
    const status = latest.querySelector('.em-status');
    const id = latest.querySelector('.em-ticket-id');
    const details = document.getElementById('emergencyDetails');
    const pill = document.querySelector('.em-more-pill');
    const range = document.createRange(); range.selectNodeContents(latest);
    const textRect = range.getBoundingClientRect();
    const lr = latest.getBoundingClientRect();
    return {
      text: latest.textContent.trim(),
      banner: document.getElementById('emergencyBanner').innerText.replace(/\\s+/g,' ').trim(),
      latestScroll: latest.scrollWidth, latestClient: latest.clientWidth,
      statusScroll: status.scrollWidth, statusClient: status.clientWidth,
      idScroll: id.scrollWidth, idClient: id.clientWidth,
      detailsScroll: details.scrollWidth, detailsClient: details.clientWidth,
      textRight: textRect.right, latestRight: lr.right,
      pill: pill && !pill.hidden ? pill.textContent : null,
      expanded: document.getElementById('emergencyBanner').classList.contains('expanded'),
    };
  })()`);
}
function assertFits(f, label) {
  assert.ok(f.latestScroll <= f.latestClient, label + " banner text truncated: " + JSON.stringify(f));
  assert.ok(f.statusScroll <= f.statusClient + 1, label + " banner status truncated: " + JSON.stringify(f));
  assert.ok(f.idScroll <= f.idClient + 1, label + " banner ticket ID truncated: " + JSON.stringify(f));
  assert.ok(f.detailsScroll <= f.detailsClient + 1, label + " banner details overflow: " + JSON.stringify(f));
  assert.ok(f.textRight <= f.latestRight + 0.5, label + " banner text extends past container: " + JSON.stringify(f));
  assert.doesNotMatch(f.banner, /…/);
}
async function timeoutAllPending() {
  for (let i = 0; i < 8; i++) {
    const st = await stateNow();
    const t = st.tickets.find((k) => k.ackStatus === "pending_ack");
    if (!t) break;
    await ack(t.id, "timeout");
    await sleep(200);
  }
  await sleep(400);
}

try {
  await send("Page.enable");
  await send("Runtime.enable");
  const errors = [];
  cdp.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || "")); });

  for (const [width, height] of [[390, 844], [540, 900], [1440, 900]]) {
    const label = width + "x" + height;
    await setViewport(width, height);
    await send("Page.navigate", { url: base });
    await sleep(300);
    await waitFor("() => document.readyState==='complete' && document.getElementById('start') && !document.getElementById('start').disabled");

    // 1 + 2. Dry sparks: visible transcript with conversation bubbles and emergency pill, dry advice, no timeout notice.
    await resetAndStart();
    const dry = await submitText("sparks from switchboard, no water anywhere");
    assert.doesNotMatch(dry, /wet area|गीली जगह/i, dry);
    assert.match(dry, /switchboard/i, dry);
    await waitFor("() => document.querySelector('#transcript .sys[data-ack-ticket]') && !document.getElementById('emergencyBanner').hidden");
    await sleep(400);
    const css = await evalJs("(() => { const cs = getComputedStyle(document.getElementById('transcript')); return {mask: cs.maskImage, webkitMask: cs.webkitMaskImage, contain: cs.contain, overflowY: cs.overflowY}; })()");
    assert.ok(!css.mask || css.mask === "none", "mask-image still applied: " + css.mask);
    assert.ok(!css.webkitMask || css.webkitMask === "none", "webkit mask still applied");
    assert.ok(!/paint/.test(css.contain), "contain paint still applied");
    const rect = await transcriptRect();
    const shot = screensDir + "/" + (width === 540 ? "v17-540-transcript.png" : "v17-" + width + "-transcript.png");
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(shot, Buffer.from(data, "base64"));
    const stats = pixelStats(shot, rect);
    console.log("PIXELS", label, JSON.stringify(stats));
    assert.ok(stats.distinctColors >= 20, label + " transcript looks like a solid rectangle: " + JSON.stringify(stats));
    assert.ok(stats.dominantShare < 0.97, label + " transcript dominated by one colour: " + JSON.stringify(stats));
    assert.ok(stats.brightShare > 0.01, label + " transcript has no bright text/bubble pixels: " + JSON.stringify(stats));
    assert.ok(stats.lumStd > 8, label + " transcript luminance variance too low: " + JSON.stringify(stats));
    const visible = await evalJs("[...document.querySelectorAll('#transcript .msg, #transcript .sys')].filter(e => { const r = e.getBoundingClientRect(); const t = document.getElementById('transcript').getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom && Number(getComputedStyle(e).opacity) > 0.9; }).length");
    assert.ok(visible >= 1, label + " too few visible transcript rows: " + visible);
    const pill = await evalJs("[...document.querySelectorAll('#transcript .sys[data-ack-ticket]')].map(e=>e.textContent).join(' | ')");
    assert.match(pill, /Emergency alert sent · awaiting ACK/);
    const eb = await bannerFit();
    assert.match(eb.text, /^NB-1001 · Emergency · Supervisor$/);
    assertFits(eb, label + " emergency");
    await checkLayout(width);
    pass(label + " dry sparks transcript visible (pixel variance ok), dry advice, emergency banner fits: " + eb.banner);

    if (width === 540) {
      await sleep(26500);
      const note = await evalJs("(() => { const n = document.getElementById('notice'); return {text: n.textContent, hidden: n.hidden}; })()");
      assert.ok(note.hidden || !/didn't respond in time/.test(note.text), "spurious timeout notice: " + JSON.stringify(note));
      pass(label + " no spurious 'agent didn't respond in time' notice 26s after dry-sparks reply");
    }

    // Accept still transitions the pill.
    await realClick('#stickyAckActions button[data-sticky-ack="accept"]');
    await waitFor("() => /Emergency dispatched · Imran en route/.test(document.getElementById('transcript').innerText)");
    pass(label + " emergency pill transitions after Accept");

    // 3 + 4. Two tickets escalate (with duplicate rows) -> one line + '+1 more', compact text fits.
    await resetAndStart();
    await submitText("Please log a ticket for my kitchen drip");
    await submitText("I can smell gas in the kitchen");
    await timeoutAllPending();
    await waitFor("() => !document.getElementById('emergencyBanner').hidden");
    const st = await stateNow();
    const rows = st.escalations.length;
    const unique = new Set(st.escalations.map((e) => e.ticketId)).size;
    console.log("ESCALATIONS", label, "rows=" + rows, "uniqueTickets=" + unique, JSON.stringify(st.escalations.map((e) => [e.id, e.ticketId, e.reason])));
    assert.equal(unique, 2, "expected 2 escalated tickets");
    assert.ok(rows > unique, "expected duplicate escalation rows in state to exercise dedupe");
    const two = await bannerFit();
    assert.equal(two.pill, "+1 more", label + " two escalated tickets must show +1 more, got " + two.pill + " / " + two.banner);
    assert.match(two.text, /^NB-\d{4} · (Emergency · Supervisor|Supervisor follow-up)$/);
    assertFits(two, label + " two-ticket");
    await snap(width + "-two-ticket-banner");
    await realClick(".em-more-pill");
    await sleep(200);
    const exp = await evalJs("({expanded: document.getElementById('emergencyBanner').classList.contains('expanded'), rows: document.querySelectorAll('#emergencyDetails .em-all-row').length, text: document.getElementById('emergencyBanner').innerText})");
    assert.equal(exp.expanded, true);
    assert.equal(exp.rows, 2, "expanded banner should list 2 deduplicated tickets: " + exp.text);
    assert.ok(exp.text.includes("NB-1001") && exp.text.includes("NB-1002"));
    await snap(width + "-two-ticket-banner-expanded");
    await realClick(".em-more-pill");
    await sleep(200);
    assert.equal(await evalJs("document.getElementById('emergencyBanner').classList.contains('expanded')"), false);
    await checkLayout(width);
    pass(label + " two escalated tickets (" + rows + " raw rows) show deduplicated '+1 more': " + two.banner);

    // Routine timeout banner compact text.
    await resetAndStart();
    await submitText("Please log a ticket for my kitchen drip");
    await timeoutAllPending();
    await waitFor("() => !document.getElementById('emergencyBanner').hidden");
    const routine = await bannerFit();
    assert.match(routine.text, /^NB-1001 · Supervisor follow-up$/);
    assert.doesNotMatch(routine.banner, /emergency/i);
    assertFits(routine, label + " routine");
    await snap(width + "-routine-banner");
    pass(label + " routine banner fits: " + routine.banner);

    // Regression: four distinct emergency tickets still show +3 more, toggle works.
    await resetAndStart();
    await submitText("The sparking hasn't stopped.");
    await submitText("I can smell gas in the kitchen");
    await submitText("Someone is trapped in the lift!");
    await submitText("My mother isn't breathing.");
    await waitFor("() => document.querySelector('.em-more-pill') && !document.querySelector('.em-more-pill').hidden");
    const four = await bannerFit();
    assert.equal(four.pill, "+3 more", label + " four distinct tickets: " + four.banner);
    assertFits(four, label + " four-ticket");
    await realClick(".em-more-pill");
    await sleep(200);
    assert.equal(await evalJs("document.getElementById('emergencyBanner').classList.contains('expanded')"), true);
    await realClick(".em-more-pill");
    await sleep(200);
    await checkLayout(width);
    await realClick('[data-digit="9"]');
    pass(label + " four distinct tickets keep '+3 more', toggle and hit-testing ok: " + four.banner);
  }
  assert.deepEqual(errors, [], "browser runtime errors");
  console.log("ALL V17 BROWSER CHECKS PASSED: " + passed + "/" + passed);
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.exit(0);
