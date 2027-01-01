// Real headless Chrome CDP verification for NightBell v16 at 390px, 540px, and 1440px.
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

const screensDir = "/tmp/nightbell-v16-screens";
fs.mkdirSync(screensDir, { recursive: true });

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
const { server } = createServer({
  providers: [],
  tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) },
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v16-"));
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

try {
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {source:"window.__sources=[]; const OriginalEventSource=window.EventSource; window.EventSource=class extends OriginalEventSource { constructor(...args){super(...args); window.__sources.push(this);} };"});
  const errors=[];
  cdp.on("message",raw=>{const m=JSON.parse(raw.toString());if(m.method==="Runtime.exceptionThrown")errors.push(m.params.exceptionDetails.text+" "+(m.params.exceptionDetails.exception?.description||""));});

  for (const [width,height] of [[390,844],[540,900],[1440,900]]) {
    const label=width+"x"+height;
    await setViewport(width,height);
    await send("Page.navigate",{url:base});
    await sleep(300);
    await waitFor("() => document.readyState==='complete' && document.getElementById('start') && !document.getElementById('start').disabled");
    assert.equal(await evalJs("document.getElementById('emergencyBanner').hidden"),true,"banner hidden on load");

    // 1. Water accumulation versus swimming-pool questions.
    await resetAndStart();
    await submitText("The kitchen tap is dripping slowly, no flooding");
    const declined=await submitText("No thanks, there is still no pool of water");
    assert.match(declined,/won't log a ticket/i);
    assert.doesNotMatch(declined,/swimming pool|6 to 9 AM|4 to 8 PM/i);
    assert.equal((await stateNow()).tickets.length,0);
    const missing=await submitText("Cancel NB-9999, the pool of water is gone");
    assert.match(missing,/NB-9999 was not found/);
    assert.doesNotMatch(missing,/swimming pool|6 to 9 AM|4 to 8 PM/i);
    for (const q of ["Cancel NB-9999, and what time does the pool open on Sundays?"]) {
      assert.match(await submitText(q),/6 to 9 AM and 4 to 8 PM/);
    }
    await submitText("The kitchen tap is dripping slowly, no flooding");
    assert.match(await submitText("No thanks. What time does the pool open Sundays?"),/6 to 9 AM and 4 to 8 PM/);
    pass(label+" pool-of-water disambiguation and genuine pool questions");

    // Routine supervisor follow-up banner.
    await resetAndStart();
    await submitText("Please log a ticket for my kitchen drip");
    await waitFor("() => /Alert sent · awaiting ACK/.test(document.getElementById('transcript').innerText)");
    await ack("NB-1001","timeout");
    await sleep(150);
    if((await stateNow()).tickets[0].ackStatus==="pending_ack") await ack("NB-1001","timeout");
    await waitFor("() => !document.getElementById('emergencyBanner').hidden");
    const routine=await checkBanner("NB-1001");
    assert.match(routine.text,/^NB-1001 · Supervisor follow-up/);
    assert.doesNotMatch(routine.text,/emergency/i);
    pass(label+" routine banner: "+routine.text.replace(/\s+/g," "));

    // 3. Emergency pre-ACK pill and accepted transition.
    await resetAndStart();
    await submitText("The sparking hasn't stopped.");
    await waitFor("() => document.querySelector('#transcript .sys[data-ack-ticket]') && !document.getElementById('emergencyBanner').hidden");
    const pre=await evalJs("[...document.querySelectorAll('#transcript .sys[data-ack-ticket]')].map(e=>e.textContent).join(' | ')");
    assert.match(pre,/Emergency alert sent · awaiting ACK from Imran/);
    assert.doesNotMatch(pre,/dispatched|en route/i);
    assert.equal((await stateNow()).tickets[0].ackStatus,"pending_ack");
    const single=await checkBanner("NB-1001");
    assert.match(single.text,/^NB-1001 · Emergency · Night Supervisor/);
    await checkLayout(width);
    await snap(width+"-emergency-pre-ack");
    await realClick('#stickyAckActions button[data-sticky-ack="accept"]');
    await waitFor("() => /Emergency dispatched · Imran en route/.test(document.getElementById('transcript').innerText)");
    assert.equal((await stateNow()).tickets[0].ackStatus,"accepted");
    assert.doesNotMatch(await evalJs("document.getElementById('transcript').innerText"),/Emergency alert sent · awaiting ACK from Imran/);
    pass(label+" literal emergency pill before and after Accept");

    // 2 and 4. Four escalations and first-click toggle during real timeout rerenders.
    await resetAndStart();
    await submitText("The sparking hasn't stopped.");
    await submitText("I can smell gas in the kitchen");
    await submitText("Someone is trapped in the lift!");
    await submitText("My mother isn't breathing.");
    await waitFor("() => document.querySelector('.em-more-pill') && !document.querySelector('.em-more-pill').hidden && document.querySelector('.em-more-pill').textContent==='+3 more'");
    let st=await stateNow();
    const latest=st.escalations[st.escalations.length-1].ticketId;
    const multi=await checkBanner(latest);
    await snap(width+"-banner-collapsed");
    pass(label+" four-escalation banner: "+multi.text.replace(/\s+/g," "));

    for (const expectedExpanded of [true,false]) {
      const p=await checkHit(".em-more-pill");
      await rerenderDuringPress();
      await mouseDown(p);
      st=await stateNow();
      const pendingTicket=st.tickets.find(t=>t.ackStatus==="pending_ack");
      if(pendingTicket) await ack(pendingTicket.id,"timeout");
      else await evalJs("window.__sources.forEach(es=>es.onmessage && es.onmessage({data:JSON.stringify({type:'state'})}))");
      await waitFor("() => window.__renders>0");
      assert.equal(await evalJs("window.__toggle===document.querySelector('.em-more-pill') && window.__toggle.isConnected"),true,"toggle replaced during rerender");
      const after=await evalJs("(() => {const r=document.querySelector('.em-more-pill').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
      // Release at the same physical position used for pointer down.
      await send("Input.dispatchMouseEvent",{type:"mouseReleased",x:p.x,y:p.y,button:"left",clickCount:1});
      await sleep(150);
      const expanded=await evalJs("({expanded:document.getElementById('emergencyBanner').classList.contains('expanded'),aria:document.querySelector('.em-more-pill').getAttribute('aria-expanded'),text:document.getElementById('emergencyBanner').innerText})");
      assert.equal(expanded.expanded,expectedExpanded,"first click must toggle during rerender; moved to "+JSON.stringify(after));
      assert.equal(expanded.aria,String(expectedExpanded));
      if(expectedExpanded) {
        for(const t of (await stateNow()).tickets) assert.ok(expanded.text.includes(t.id),"expanded banner missing "+t.id);
        await snap(width+"-banner-expanded");
      }
    }
    pass(label+" first-click expand and collapse across timeout rerenders");

    // 3. Long transcript: soft top edge and hit testing.
    for(let i=0;i<8;i++) await submitText("What time does the pool open on Sundays?");
    const fade=await evalJs("(() => {const tr=document.getElementById('transcript');const cs=getComputedStyle(tr);const scrim=getComputedStyle(document.querySelector('.transcript-head'),'::after');return {padding:cs.paddingTop,mask:cs.maskImage,scrimPointer:scrim.pointerEvents,scrimBg:scrim.backgroundImage,scroll:tr.scrollTop};})()");
    assert.equal(fade.padding,"12px");
    assert.match(fade.mask,/linear-gradient/);
    assert.equal(fade.scrimPointer,"none");
    assert.match(fade.scrimBg,/linear-gradient/);
    assert.ok(fade.scroll>0);
    await checkLayout(width);
    await evalJs("document.querySelector('.transcript-head').scrollIntoView({block:'center',behavior:'instant'}); const tr=document.getElementById('transcript'); tr.scrollTop=Math.max(1,tr.scrollTop-35);");
    await snap(width+"-long-transcript");

    await realClick('[data-digit="9"]');
    pass(label+" transcript fade, zero overlap, hit-tested controls and keypad");

    // Reset retains the persistent toggle and clears the banner.
    await evalJs("window.__toggle=document.querySelector('.em-more-pill'); document.getElementById('reset').click()");
    await waitFor("() => document.getElementById('emergencyBanner').hidden");
    assert.equal(await evalJs("window.__toggle===document.querySelector('.em-more-pill')"),true);
  }
  assert.deepEqual(errors,[],"browser runtime errors");
  console.log("ALL V16 BROWSER CHECKS PASSED: "+passed+"/"+passed);
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profile,{recursive:true,force:true}); } catch {}
}
process.exit(0);
