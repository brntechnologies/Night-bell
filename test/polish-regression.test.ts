import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { detectSafety } from "../src/safety.ts";
import { normalizeFlat, store } from "../src/store.ts";
import { extractFlat } from "../src/agent.ts";
import { startTestServer, RelayClient, sleep } from "./helpers.ts";

const flags = (s: string) => detectSafety(s).map((h) => h.flag);

test("polish 4: benign 'wiring' is not a life-safety emergency, genuine hazards still are", async () => {
  for (const s of ["I have a question about the wiring", "wiring looks old", "The wiring in my flat is old, can someone check it?"]) {
    assert.deepEqual(flags(s), [], s);
  }
  for (const s of ["sparking wiring", "water near switchboard", "exposed wiring", "there is a live wire", "the wiring is melting", "the socket gave me an electric shock", "short circuit in the bedroom"]) {
    assert.ok(flags(s).includes("electrical_hazard"), s);
  }
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919800000001");
    await c.nextReply();
    const r = await c.say("I have a question about the wiring, it looks old.");
    assert.doesNotMatch(r, /emergency|hazard/i);
    assert.equal(store.escalations.length, 0);
    assert.ok(store.tickets.every((t) => t.status !== "escalated"));
    c.close();
  } finally { await srv.close(); }
});

test("polish 5: natural flat parsing keeps 3-digit flats and understands block/tower phrasing", async () => {
  assert.equal(extractFlat("Block B flat 999"), "B-999");
  assert.equal(extractFlat("Tower A 402"), "A-402");
  assert.equal(extractFlat("Block C, apartment 108"), "C-108");
  assert.equal(extractFlat("B-999"), "B-999");
  assert.equal(extractFlat("B block flat 999"), "B-999");
  assert.equal(normalizeFlat("Block B flat 999"), "B-999");
  // Registered flats with a leading zero still resolve.
  assert.equal(extractFlat("It's flat A 0302."), "A-0302");
  assert.equal(extractFlat("A 302"), "A-0302");
  assert.equal(extractFlat("flat B1204"), "B-1204");

  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919700000099");
    await c.nextReply();
    await c.say("Water is leaking from the kitchen tap.");
    assert.match(await c.say("Yes, please log it"), /block and flat/i);
    const r = await c.say("Block B flat 999");
    assert.doesNotMatch(r, /which block and flat/i);
    assert.match(r, /B 999|full name/);
    assert.equal(store.tickets.length, 0, "unknown caller must give a full name before dispatch");
    const named = await c.say("My name is Anil Kumar");
    assert.match(named, /B 999|NB-1001/);
    assert.equal(store.tickets.length, 1);
    assert.equal(store.tickets[0].flat, "B-999");
    c.close();
  } finally { await srv.close(); }
});

test("polish 5: status summarises ALL open tickets for the flat (text, Hinglish and keypad 1)", async () => {
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919800000001");
    await c.nextReply();
    await c.say("Water is leaking from the kitchen ceiling.");
    await c.say("Yes, please log it");
    await c.say("The bedroom door lock is jammed.");
    assert.equal(store.tickets.length, 2);
    const s1 = await c.say("What's the status?");
    assert.match(s1, /2 open tickets/);
    assert.match(s1, /NB-1001/);
    assert.match(s1, /NB-1002/);
    const s2 = await c.say("Plumber kab tak aayega?");
    assert.match(s2, /NB-1001/);
    assert.match(s2, /NB-1002/);
    const p = c.nextReply();
    c.send({ type: "dtmf", digit: "1" });
    const s3 = await p;
    assert.match(s3, /NB-1001/);
    assert.match(s3, /NB-1002/);
    c.close();
  } finally { await srv.close(); }
});

test("polish 3: simulator socket sends a state snapshot right before every final text frame", async () => {
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919800000001");
    await c.nextReply();
    await c.say("Water is leaking from the kitchen ceiling.");
    await c.say("Wait, also the kitchen lights are flickering and there's water near the switch board.");
    await sleep(50);
    let finals = 0;
    c.frames.forEach((f, i) => {
      if (f.type === "text" && f.last === true) {
        finals++;
        const prev = c.frames[i - 1];
        assert.equal(prev?.type, "state", "final text frame not preceded by state: " + JSON.stringify(c.frames.map((x) => x.type)));
        const st = prev!.state as any;
        assert.ok(Array.isArray(st.tickets) && Array.isArray(st.actions) && Array.isArray(st.escalations) && Array.isArray(st.technicians));
        assert.ok((f as any).state, "final text frame carries the snapshot");
      }
    });
    assert.ok(finals >= 3);
    // After the leak turn, the snapshot right before the reply already contains NB-1001.
    const idx = c.frames.findIndex((f) => f.type === "text" && f.last === true && /NB-1001/.test(String(f.reply)));
    assert.ok(idx > 0);
    assert.ok(((c.frames[idx - 1].state as any).tickets as any[]).some((t) => t.id === "NB-1001"));
    // Tool events are followed by a state frame on the same socket.
    const toolIdx = c.frames.findIndex((f) => f.type === "dashboard_event" && (f.event as any)?.type === "tool");
    assert.ok(toolIdx >= 0);
    assert.equal(c.frames[toolIdx + 1].type, "state");
    c.close();

    // Real Twilio channel never receives simulator state frames.
    const tw = new RelayClient(srv.url.replace("http", "ws") + "/ws");
    await tw.open();
    tw.setup("+919800000001");
    await sleep(100); // Twilio speaks the greeting from TwiML, so no greeting frame arrives here.
    await tw.say("Water is leaking from the kitchen ceiling.");
    assert.equal(tw.frames.some((f) => f.type === "state"), false);
    tw.close();
  } finally { await srv.close(); }
});

test("polish 1/2/5/6: client source has TTS flush, ended state, clamp, ordering and latency guards", () => {
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(js, /let ttsGen = 0/);
  const stop = js.slice(js.indexOf("function stopSpeaking()"), js.indexOf("async function loadVoices"));
  for (const needle of ["ttsGen++", "c.abort()", 'player.src = ""', "speechSynthesis.cancel()", "audioQueue = Promise.resolve()", 'audioState = "idle"']) assert.ok(stop.includes(needle), needle);
  assert.match(js, /NotAllowedError/);
  assert.match(js, /Audio paused by browser — click anywhere to enable/);
  assert.match(html, /id="endedBar"/);
  assert.match(html, /id="startAgain"[^>]*>Start new call/);
  assert.match(html, /id="scenarioAgain"/);
  assert.match(js, /"ended"/);
  assert.match(js, /Escalated \(call ended\)/);
  assert.match(js, /chars\.length > 280/);
  assert.match(js, /< 10 ms/);
  assert.match(css, /\.transcript \{ padding-top: 14px; \}/);
  assert.match(css, /data-stage="ended"/);
});
