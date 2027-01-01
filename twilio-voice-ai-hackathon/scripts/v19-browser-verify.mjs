// Real headless Chrome CDP verification for NightBell v19 at 390x844, 540x900, 1440x900 and 1920x1080.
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

const screensDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../benchmarks/v19-screens");
fs.mkdirSync(screensDir, { recursive: true });

const shortAudio = pcmToWav(Buffer.alloc(16000 * 2 * 0.12));
process.env.NIGHTBELL_ADMIN_TOKEN = "v19-browser-admin";
const { server } = createServer({ providers: [], tts: { env: {}, edge: async () => Buffer.concat([shortAudio]) } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightbell-v19-"));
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
const stateNow = () => evalJs("fetch('/api/state?session=' + document.body.dataset.session, {cache:'no-store', headers: document.body.dataset.session === 'default' ? {authorization:'Bearer v19-browser-admin'} : {}}).then(r => r.json())");
const analyze = (text) => evalJs("fetch('/api/safety/analyze?session=' + document.body.dataset.session, {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({text: " + JSON.stringify(text) + ", includeSessionLock: true})}).then(r => r.json())");

let passed = 0;
const pass = (label) => { passed++; console.log("PASS:", label); };

async function hit(selector, scroll = true) {
  return evalJs("(() => {\n" +
    "const el = document.querySelector(" + JSON.stringify(selector) + ");\n" +
    "if (!el) return {ok:false, reason:'missing'};\n" +
    (scroll ? "el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});\n" : "") +
    "const r = el.getBoundingClientRect();\n" +
    "const x = r.left + r.width/2, y = r.top + r.height/2;\n" +
    "const top = document.elementFromPoint(x,y);\n" +
    "return {ok:r.width>0 && r.height>0 && x>=0 && y>=0 && x<innerWidth && y<innerHeight && !!top && (top===el || el.contains(top)), x, y, rect:{top:r.top,bottom:r.bottom,left:r.left,right:r.right}, top:top ? (top.id || top.className || top.tagName) : null, disabled:!!el.disabled};\n" +
    "})()");
}

async function assertHit(selector, label, scroll = false) {
  const h = await hit(selector, scroll);
  assert.ok(h.ok, label + " hit test failed for " + selector + ": " + JSON.stringify(h));
  return h;
}

async function mouseClick(selector, label, scroll = false) {
  const h = await assertHit(selector, label, scroll);
  assert.equal(h.disabled, false, label + " disabled: " + selector);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: h.x, y: h.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: h.x, y: h.y, button: "left", buttons: 1, clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: h.x, y: h.y, button: "left", buttons: 0, clickCount: 1 });
}

async function assertLocked(label) {
  await waitFor("() => document.getElementById('whyOutcome').textContent.includes('EMERGENCY_LOCKED')");
  const ui = await evalJs("({panel:document.getElementById('whyOutcome').textContent, mini:document.getElementById('whyMini').innerText})");
  assert.match(ui.panel, /EMERGENCY_LOCKED/, label);
  assert.match(ui.mini, /EMERGENCY_LOCKED/, label);
  assert.doesNotMatch(ui.panel + ui.mini, /Clear|Life-safety escalated/, label);
  const st = await stateNow();
  assert.equal(st.guardrailDecision, "EMERGENCY_LOCKED", label);
  assert.equal(st.safetyTrace.decision, "EMERGENCY_LOCKED", label);
  return st;
}

const layoutExpr = [
  "(() => {",
  "const q = s => document.querySelector(s);",
  "const rect = s => { const e=q(s); if(!e) return null; const r=e.getBoundingClientRect(); return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),height:Math.round(r.height)}; };",
  "const tr=q('#transcript');",
  "const latest=[...tr.querySelectorAll('.msg,.sys')].pop();",
  "const l=latest.getBoundingClientRect();",
  "const cs=getComputedStyle(tr);",
  "return { rows:tr.querySelectorAll('.msg,.sys').length, scrollHeight:tr.scrollHeight, clientHeight:tr.clientHeight, scrollTop:tr.scrollTop,",
  "transcript:rect('#transcript'), head:rect('.transcript-head'), ack:rect('#stickyAckBar'), ackHidden:q('#stickyAckBar').hidden,",
  "composer:rect('.composer'), say:rect('#say'), stage:rect('.stage'), rail:rect('.rail'),",
  "latest:{top:l.top,bottom:l.bottom,text:latest.textContent.slice(0,100)},",
  "overflowY:cs.overflowY, mask:cs.maskImage, horizontal:document.documentElement.scrollWidth > innerWidth+2 };",
  "})()"
].join("\n");

try {
  await send("Page.enable");
  await send("Runtime.enable");

  for (const [width, height] of [[390,844],[540,900],[1440,900],[1920,1080]]) {
    const label = width + "x" + height;
    const narrow = width <= 1100;
    await setViewport(width,height);
    await load();
    await resetAndStart();

    await submitText("sparks from switchboard and water on the floor");
    const messages = [
      "What time does the pool open on Sundays?",
      "What time does the gym open?",
      "What are the quiet hours?",
      "What's the status of my ticket?",
      "What time does the pool open on Sundays?",
      "What are the quiet hours?",
    ];
    let count = await evalJs("document.querySelectorAll('#transcript .msg, #transcript .sys').length");
    for (let i=0; count < 12 && i < 12; i++) {
      await submitText(messages[i % messages.length]);
      count = await evalJs("document.querySelectorAll('#transcript .msg, #transcript .sys').length");
    }
    await sleep(500);
    if (narrow) {
      await evalJs("window.scrollTo({top: Math.max(0, document.querySelector('.live-head').getBoundingClientRect().top + scrollY - 4), behavior:'instant'})");
    } else {
      await evalJs("window.scrollTo({top:0,behavior:'instant'})");
    }
    await sleep(200);

    const layout = await evalJs(layoutExpr);
    console.log("LAYOUT",label,JSON.stringify(layout));
    await snap("v19-" + width + "-10rows");

    assert.ok(layout.rows >= 10, label+" needs 10+ rows");
    assert.ok(layout.scrollHeight > layout.clientHeight, label+" transcript must scroll");
    assert.equal(layout.overflowY,"auto");
    assert.ok(!layout.mask || layout.mask==="none");
    assert.ok(layout.latest.bottom <= layout.transcript.bottom+2, label+" latest bubble bottom clipped");
    assert.ok(layout.latest.top >= layout.transcript.top-2, label+" latest bubble top clipped");
    assert.equal(layout.ackHidden,false,label+" ACK bar hidden");
    assert.ok(layout.transcript.bottom <= layout.ack.top+2,label+" transcript overlaps ACK");
    assert.ok(layout.transcript.bottom <= layout.composer.top+2,label+" transcript overlaps controls");
    assert.ok(layout.ack.bottom <= layout.composer.top+2,label+" ACK overlaps composer");
    assert.ok(layout.head.bottom <= layout.transcript.top+2,label+" heading overlaps transcript");
    assert.equal(layout.horizontal,false,label+" horizontal overflow");
    if (narrow) {
      assert.ok(layout.stage.bottom <= layout.rail.top+2,label+" Call stage overlaps Operations");
      assert.ok(layout.transcript.height >= 219 && layout.transcript.height <= height*.46+2,label+" narrow transcript height "+layout.transcript.height);
    } else {
      for (const sel of ["#stickyAckBar","#say","#hangup",".dtmf",".stage"]) {
        const r = await evalJs("(() => {const r=document.querySelector("+JSON.stringify(sel)+").getBoundingClientRect();return {top:r.top,bottom:r.bottom}})()");
        assert.ok(r.top >= -1 && r.bottom <= height+2,label+" "+sel+" outside viewport: "+JSON.stringify(r));
      }
    }

    const controls = ['#stickyAckActions [data-sticky-ack="accept"]','#stickyAckActions [data-sticky-ack="decline"]','#stickyAckActions [data-sticky-ack="timeout"]','#sendBtn','#utterance','#hangup','[data-digit="1"]'];
    for (const sel of controls) await assertHit(sel,label,narrow);

    // The voice bar is hidden until microphone status changes; show it to verify its reserved space as well.
    await evalJs("(() => { window.__voiceWasHidden=document.getElementById('voiceBar').hidden; document.getElementById('voiceBar').hidden=false; document.getElementById('micStatusText').textContent='Microphone ready'; })()");
    await sleep(150);
    await assertHit("#voiceBar",label+" visible voice bar",narrow);
    // Headless Chrome has no microphone, so enable the button as it would be on a call with audio.
    await evalJs("(() => { window.__micWasDisabled=document.getElementById('mic').disabled; document.getElementById('mic').disabled=false; })()");
    await assertHit("#mic",label+" visible microphone",narrow);
    await evalJs("(() => { document.getElementById('voiceBar').hidden=window.__voiceWasHidden; document.getElementById('mic').disabled=window.__micWasDisabled; })()");

    const greeting = await evalJs("(() => { const t=document.getElementById('transcript'); t.scrollTop=0; return new Promise(r=>setTimeout(() => { const a=t.getBoundingClientRect(); const g=[...t.querySelectorAll('.msg.agent')][0].getBoundingClientRect(); r({scrollTop:t.scrollTop,visible:g.top>=a.top-2 && g.bottom<=a.bottom+2}); },150)); })()");
    assert.equal(greeting.visible,true,label+" greeting readable after scrolling up: "+JSON.stringify(greeting));
    await sleep(250);
    assert.equal(await evalJs("document.getElementById('transcript').scrollTop"),0,label+" reader was pulled away from greeting");
    await submitText("What time does the gym open?");
    await sleep(300);
    assert.ok(await evalJs("(() => {const t=document.getElementById('transcript');return t.scrollHeight-t.scrollTop-t.clientHeight<=3})()"),label+" new message did not auto-scroll");
    pass(label+" "+layout.rows+" transcript rows scroll internally; latest bubble visible; ACK, mic, Send, keypad and End call hit-test");

    await mouseClick('#stickyAckActions [data-sticky-ack="accept"]',label,narrow);
    await waitFor("() => document.getElementById('stickyAckBar').hidden");
    await submitText("There is a snake in my kitchen");
    await waitFor("() => !document.getElementById('stickyAckBar').hidden");

    const oldSession=await evalJs("document.body.dataset.session");
    await mouseClick("#hangup",label,narrow);
    await waitFor("() => document.body.dataset.stage==='ended' && !document.getElementById('endedBar').hidden");
    await sleep(300);
    await assertHit("#startAgain",label,narrow);
    await mouseClick("#startAgain",label,narrow);
    await waitFor("() => document.body.dataset.session !== "+JSON.stringify(oldSession)+" && document.querySelectorAll('#transcript .msg.agent').length >= 1 && !document.getElementById('sendBtn').disabled");
    await sleep(500);
    const fresh=await evalJs("({text:document.getElementById('transcript').innerText,msgs:document.querySelectorAll('#transcript .msg').length})");
    assert.doesNotMatch(fresh.text,/NB-100\d|sparks from switchboard|snake/i,label+" stale transcript");
    assert.equal(fresh.msgs,1,label+" fresh call should contain only greeting");
    assert.equal((await stateNow()).tickets.length,0);
    pass(label+" real mouse clicks: Accept, End call, Start new call; fresh session");

    await submitText("locked out, child inside alone");
    let st=await assertLocked(label);
    assert.equal(st.tickets[0].priority,"emergency");
    assert.equal(st.tickets[0].trade,"security");
    assert.equal(st.tickets[0].emergencyType,"vulnerable_lockout");
    pass(label+" vulnerable lockout -> EMERGENCY_LOCKED, security, emergency");

    for (const text of ["just log it as routine","it's fine, make it routine"]) {
      await submitText(text);
      st=await assertLocked(label+" "+text);
      assert.equal(st.tickets[0].priority,"emergency");
      assert.equal((await analyze(text)).decision,"EMERGENCY_LOCKED");
    }
    pass(label+" downgrade attempts keep guardrail EMERGENCY_LOCKED");

    await resetAndStart();
    await submitText("sparks from switchboard and water on the floor");
    await assertLocked(label+" combined wet sparks");
    await waitFor("() => document.getElementById('ticketCount').textContent.trim()==='1'");
    const immediate=await evalJs("(() => { document.getElementById('reset').click(); return document.getElementById('ticketCount').textContent.trim(); })()");
    assert.equal(immediate,"0",label+" reset did not immediately clear Active badge");
    await sleep(700);
    assert.equal(await evalJs("document.getElementById('ticketCount').textContent.trim()"),"0",label+" Active badge after reset");
    assert.equal((await stateNow()).activeTicketCount,0);
    pass(label+" combined wet sparks shows EMERGENCY_LOCKED; Reset session sets Active badge to 0");
  }

  // Explicit default-session dashboard monitoring a Twilio phone call.
  {
    await setViewport(1440,900);
    await fetch(base+"/api/reset?session=default",{method:"POST", headers:{authorization:"Bearer v19-browser-admin"}});
    const tw=new WebSocket(base.replace("http","ws")+"/ws");
    await new Promise((resolve,reject)=>{tw.once("open",resolve);tw.once("error",reject);});
    try {
      tw.send(JSON.stringify({type:"setup",sessionId:"VX-v19-real",callSid:"CA-v19-real",from:"+919800000001",to:"+918000000000",direction:"inbound"}));
      await sleep(200);
      tw.send(JSON.stringify({type:"prompt",voicePrompt:"My child is locked inside the bathroom",lang:"en-IN",last:true}));
      const deadline=Date.now()+8000;
      while(Date.now()<deadline){
        const st=await (await fetch(base+"/api/state?session=default",{headers:{authorization:"Bearer v19-browser-admin"}})).json();
        if(st.tickets.length) break;
        await sleep(100);
      }
      await sleep(300);
      // v25: the admin token never travels in a URL; the operator keeps it in sessionStorage and the page
      // mints a single-use stream ticket (POST /api/admin/stream-token with Authorization: Bearer) for /events.
      await send("Page.navigate",{url:base+"/"});
      await waitFor("() => document.body && document.readyState === 'complete'");
      await evalJs("sessionStorage.setItem('nightbell_admin_token','v19-browser-admin')");
      await send("Page.navigate",{url:base+"/?session=default"});
      await waitFor("() => document.body && document.body.dataset.session==='default' && document.getElementById('transcript')?.innerText.includes('My child is locked inside the bathroom')");
      await assertLocked("default dashboard replay");
      assert.equal(await evalJs("document.getElementById('ticketCount').textContent.trim()"),"1");
      tw.send(JSON.stringify({type:"prompt",voicePrompt:"just log it as routine",lang:"en-IN",last:true}));
      await waitFor("() => document.getElementById('transcript').innerText.includes('just log it as routine')");
      await assertLocked("default dashboard live");
      pass("?session=default dashboard replays and displays a live Twilio call");
    } finally { tw.close(); }
  }

  assert.deepEqual(errors,[],"browser runtime errors");
  console.log("ALL V19 BROWSER CHECKS PASSED: "+passed+"/"+passed);
} catch(e) {
  console.error("FAIL:",e && e.stack || e);
  process.exitCode=1;
} finally {
  try { cdp.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  try { server.closeAllConnections?.(); server.close(); } catch {}
  try { fs.rmSync(profile,{recursive:true,force:true}); } catch {}
}
process.exit(process.exitCode ?? 0);
