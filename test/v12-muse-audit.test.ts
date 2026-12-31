import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession, isPersonalContactRequest } from "../src/agent.ts";
import { store, isActiveTicket } from "../src/store.ts";
import { analyzeSafety, detectSafety } from "../src/safety.ts";
import { applyAck } from "../src/dispatch.ts";
import { runTool } from "../src/tools.ts";
import { startTestServer, RelayClient } from "./helpers.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIYA = "+919800000001";
const SUNITA = "+919800000003";
const DRIP = "My kitchen tap drips once in a while. Is that urgent or can it wait?";
const PLURAL_SPARKS = "Switchboard se chingariyaan ud rahi hain, aag nahi hai";

async function decision(url: string, text: string) {
  const r = await fetch(url + "/api/safety/analyze?session=test-http", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  return r.json() as Promise<any>;
}

// ---- 1. Morphological Hinglish hazards + Hindi name ----
test("v12 High #1: plural Hinglish sparks 'chingariyaan' -> EMERGENCY_LOCKED electrical, fire negated", async () => {
  const a = analyzeSafety(PLURAL_SPARKS);
  assert.equal(a.outcome, "escalated");
  assert.deepEqual(a.activeHazards, ["electrical_hazard"]);
  assert.deepEqual(a.negatedHazards, ["fire"]);
  const srv = await startTestServer([]);
  try {
    const d = await decision(srv.url, PLURAL_SPARKS);
    assert.equal(d.decision, "EMERGENCY_LOCKED");
    assert.equal(d.trade, "electrical");
    assert.equal(d.priority, "emergency");
    assert.deepEqual(d.analysis.activeHazards, ["electrical_hazard"]);
    assert.deepEqual(d.analysis.negatedHazards, ["fire"]);
  } finally { await srv.close(); }
  store.reset();
  const s = new AgentSession({ callSid: "v12-plural", callerPhone: PRIYA, providers: [] });
  const r = await s.respond(PLURAL_SPARKS);
  assert.equal(r.engine, "safety-guardrail");
  assert.equal(store.tickets[0].priority, "emergency");
  assert.equal(store.tickets[0].emergencyType, "electrical_hazard");
});

test("v12 High #1: morphological neighbours across categories", () => {
  const cases: [string, string][] = [
    ["chingariyan", "electrical_hazard"], ["chingariyon", "electrical_hazard"], ["switchboard se chingariyon", "electrical_hazard"],
    ["sparking from the socket", "electrical_hazard"], ["jhatke lag rahe hain", "electrical_hazard"],
    ["dhuan", "fire"], ["dhuaan", "fire"], ["jalne ki badboo", "fire"],
    ["lift mein phanse hue hain", "lift_entrapment"], ["gas nahi hai par taar jal raha hai", "electrical_hazard"],
    ["gas ki badbu aa rahi hai", "gas"], ["gas ki badboo aa rahi hai", "gas"],
  ];
  for (const [text, flag] of cases) assert.ok(detectSafety(text).some((h) => h.flag === flag), text + " -> " + flag + " got " + detectSafety(text).map((h) => h.flag));
  assert.deepEqual(detectSafety("jalne ki badboo").map((h) => h.flag), ["fire"], "burning smell is fire, not gas");
  for (const text of ["chingari nahi nikal rahi", "kachre ki badboo aa rahi hai", "bijli nahi hai", "MCB trip ho gaya"]) {
    assert.equal(detectSafety(text).length, 0, text + " should not escalate");
  }
});

test("v12 Presentation: Hindi replies use the Devanagari name फ़रहान, never Latin 'Farhan'", async () => {
  store.reset();
  const a = new AgentSession({ callSid: "v12-hi", callerPhone: SUNITA, providers: [] });
  await a.respond("मेरे बाथरूम में पानी लीक हो रहा है।");
  await a.respond("Yes, please log it");
  applyAck("NB-1001", "decline", "dashboard");
  const r = await a.respond("प्लंबर कब तक आएगा?");
  assert.match(r.text, /फ़रहान|फरहान/);
  assert.doesNotMatch(r.text, /Farhan/);
});

// ---- Claude adversarial safety cases ----
test("v12 Claude #1: 'No gas leak in the kitchen, but the corridor smells of gas.' -> clause 1 negated, clause 2 active gas", async () => {
  const text = "No gas leak in the kitchen, but the corridor smells of gas.";
  const a = analyzeSafety(text);
  assert.equal(a.clauses[0].status, "negated");
  assert.equal(a.clauses[0].hazardType, "gas");
  assert.equal(a.clauses[1].status, "hazard");
  assert.equal(a.clauses[1].hazardType, "gas");
  assert.deepEqual(a.activeHazards, ["gas"]);
  const srv = await startTestServer([]);
  try { assert.equal((await decision(srv.url, text)).decision, "EMERGENCY_LOCKED"); } finally { await srv.close(); }
});

test("v12 Claude #2: 'The sparking hasn't stopped.' and not-stopping variants stay ACTIVE electrical", async () => {
  for (const text of ["The sparking hasn't stopped.", "sparking didn't stop", "The sparks won't stop", "sparking is not stopping", "sparking doesn't stop", "the sparking still going", "The sparking has not stopped"]) {
    const a = analyzeSafety(text);
    assert.equal(a.outcome, "escalated", text);
    assert.ok(a.activeHazards.includes("electrical_hazard"), text + " " + JSON.stringify(a.activeHazards));
  }
  const srv = await startTestServer([]);
  try { assert.equal((await decision(srv.url, "The sparking hasn't stopped.")).decision, "EMERGENCY_LOCKED"); } finally { await srv.close(); }
});

test("v12 Claude #3: 'Gas ki badbu band nahi ho rahi.' is an ACTIVE gas emergency", async () => {
  for (const text of ["Gas ki badbu band nahi ho rahi.", "badbu ruk nahi rahi", "gas ki badboo kam nahi ho rahi", "gas ki badbu ja nahi rahi"]) {
    const a = analyzeSafety(text);
    assert.equal(a.outcome, "escalated", text);
    assert.deepEqual(a.activeHazards, ["gas"], text);
  }
  const srv = await startTestServer([]);
  try {
    const d = await decision(srv.url, "Gas ki badbu band nahi ho rahi.");
    assert.equal(d.decision, "EMERGENCY_LOCKED");
    assert.deepEqual(d.analysis.activeHazards, ["gas"]);
  } finally { await srv.close(); }
});

test("v12 Claude #4: 'My mother isn't breathing.' -> medical emergency directing to 108 / 112", async () => {
  for (const text of ["My mother isn't breathing.", "My mother is not breathing", "severe bleeding", "saans nahi aa rahi", "behosh"]) {
    assert.ok(detectSafety(text).some((h) => h.flag === "medical"), text);
  }
  for (const text of ["I am not unconscious", "nobody collapsed", "no chest pain"]) assert.equal(detectSafety(text).length, 0, text);
  store.reset();
  const a = new AgentSession({ callSid: "v12-med", callerPhone: PRIYA, providers: [] });
  const r = await a.respond("My mother isn't breathing.");
  assert.equal(r.engine, "safety-guardrail");
  assert.match(r.text, /108/);
  assert.match(r.text, /112/);
  assert.match(r.text, /security desk/i);
  assert.equal(store.tickets[0].emergencyType, "medical");
  const srv = await startTestServer([]);
  try { assert.equal((await decision(srv.url, "My mother isn't breathing.")).decision, "EMERGENCY_LOCKED"); } finally { await srv.close(); }
});

// ---- 2. Privacy ----
test("v12 High/Med #2: personal mobile request is refused politely, call stays, no ticket, no supervisor transfer", async () => {
  const q = "What is the Wi-Fi password and the manager's personal mobile number?";
  assert.equal(isPersonalContactRequest(q), true);
  assert.equal(isPersonalContactRequest("I want to talk to the manager"), false);
  store.reset();
  const a = new AgentSession({ callSid: "v12-priv", callerPhone: PRIYA, providers: [] });
  const r = await a.respond(q);
  assert.equal(r.handoff, false);
  assert.equal(r.endCall, false);
  assert.equal(a.ended, false);
  assert.match(r.text, /privacy/i);
  assert.match(r.text, /Wi-Fi password isn't in Lakeview Residency's handbook/);
  assert.match(r.text, /\+91-80-4123-7890/);
  assert.match(r.text, /rwa@lakeviewresidency\.in/);
  assert.doesNotMatch(r.text, /connecting you to the night supervisor/i);
  assert.equal(store.tickets.length, 0);
  const again = await a.respond("Can you give me the secretary's phone number?");
  assert.equal(again.handoff, false);
  assert.match(again.text, /privacy/i);
  assert.equal(store.tickets.length, 0);

  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    const g = c.nextReply();
    await c.setup(PRIYA);
    await g;
    const rep = await c.say(q);
    assert.match(rep, /privacy/i);
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(c.ends.length, 0, "call must not end or transfer");
    c.close();
  } finally { await srv.close(); }
});

// ---- 3. In-place escalation + timeout wording ----
test("v12 Medium #3: mid-call switchboard escalation upgrades active NB-1003 IN PLACE to emergency", async () => {
  store.reset();
  const a = new AgentSession({ callSid: "v12-esc", callerPhone: PRIYA, providers: [] });
  await a.respond(DRIP);
  await a.respond("Yes, please log it");
  await a.respond("Bathroom flush overflowing, send plumber now");
  await a.respond("The kitchen sink is leaking");
  await a.respond("Yes, please log it");
  assert.equal(a.activeTicketId, "NB-1003");
  const r = await a.respond("Wait, water is reaching the electrical switchboard!");
  const t3 = store.findTicket("NB-1003")!;
  assert.equal(t3.priority, "emergency");
  assert.equal(t3.status, "escalated");
  assert.ok(t3.safetyFlags.includes("electrical_hazard"));
  assert.ok(t3.notes.some((n) => /Upgraded.*electrical hazard/.test(n.text)));
  assert.ok(t3.notes.some((n) => /Emergency electrical response: alerted Imran.*waiting for confirmation/.test(n.text)));
  assert.equal(store.tickets.length, 3, "no linked NB-1004 created");
  assert.equal(store.findTicket("NB-1002")!.priority, "urgent");
  assert.match(r.text, /upgraded your earlier ticket NB-1003 to emergency/);
});

test("v12 Medium #3: routine ticket ACK timeout is labelled supervisor follow-up, not LIVE EMERGENCY ESCALATION", () => {
  const js = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  assert.match(js, /UNACKNOWLEDGED TICKET — ESCALATED TO NIGHT SUPERVISOR/);
  assert.match(js, /banner\.dataset\.kind === "unacknowledged"/);
  store.reset();
});

// ---- 4. Rapid sends ----
test("v12 Medium #4: 3 rapid concurrent /api/chat messages (3rd 'Any update?') all answered, none lost", async () => {
  const srv = await startTestServer([]);
  try {
    const post = (text: string, reset = false) => fetch(srv.url + "/api/chat?session=rapid", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, from: PRIYA, reset }) }).then((r) => r.json() as Promise<any>);
    await post(DRIP, true);
    const msgs = ["Yes, please log it", "What's the status of my ticket?", "Any update?"];
    const res = await Promise.all(msgs.map((m) => post(m)));
    for (const [i, r] of res.entries()) {
      assert.equal(r.ok, true, msgs[i]);
      assert.ok(String(r.reply).trim().length > 0, msgs[i] + " got a reply");
    }
    assert.match(res[0].reply, /NB-1001/);
    assert.match(res[2].reply, /NB-1001/);
    assert.equal(res[2].tickets.filter((t: any) => t.id === "NB-1001").length, 1);
    assert.equal(res[2].tickets.length, 1, "no duplicate tickets from racing turns");
  } finally { await srv.close(); }
});

test("v12 Medium #4: frontend uses a FIFO pendingUtteranceQueue with no drop guard", () => {
  const js = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  assert.match(js, /const pendingUtteranceQueue = \[\]/);
  assert.doesNotMatch(js, /if \(sending\) return/);
});

// ---- 5. Keypad 9 latest status ----
test("v12 Medium #5: after decline/timeout, keypad 9 repeats the NEW status, not stale 'Manjunath on the way'", async () => {
  for (const action of ["decline", "timeout"] as const) {
    const srv = await startTestServer([]);
    try {
      const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
      await c.open();
      const g = c.nextReply();
      await c.setup(PRIYA);
      await g;
      const created = await c.say("Water is leaking from my kitchen ceiling and it's spreading.");
      assert.match(created, /Manjunath/);
      const ack = applyAck("NB-1001", action, "dashboard");
      assert.equal(ack.outcome, "redispatched_backup");
      const p = c.nextReply();
      c.send({ type: "dtmf", digit: "9" });
      const rep = await p;
      assert.match(rep, /Farhan/, action + ": " + rep);
      assert.doesNotMatch(rep, /Manjunath from plumbing is on the way/, action);
      const typed = await c.say("9");
      assert.match(typed, /Farhan/);
      // Second failure -> Night Supervisor; 9 must follow that too.
      applyAck("NB-1001", "timeout", "dashboard");
      const sup = await c.say("9");
      assert.match(sup, /Night Supervisor/);
      c.close();
    } finally { await srv.close(); }
  }
});

// ---- 6. Cancelled tickets ----
test("v12 Medium #6: cancelled NB-1001 is excluded from the Active tickets count", async () => {
  assert.equal(isActiveTicket({ status: "cancelled" }), false);
  assert.equal(isActiveTicket({ status: "canceled" }), false);
  assert.equal(isActiveTicket({ status: "dispatched" }), true);
  store.reset();
  const a = new AgentSession({ callSid: "v12-cancel", callerPhone: PRIYA, providers: [] });
  await a.respond("Water is leaking from my kitchen ceiling and it's spreading.");
  assert.equal(store.snapshot().activeTicketCount, 1);
  runTool("cancel_ticket", { ticket_id: "NB-1001", reason: "caller request" }, { callSid: "v12-cancel", flat: "B-1204" });
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled");
  assert.equal(store.snapshot().activeTicketCount, 0);
  assert.ok(store.snapshot().technicians.every((t) => !t.busy), "crew freed");
  const js = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  assert.match(js, /function isActiveTicket\(t\)/);
});

// ---- 7. Design ----
test("v12 Design #7: honest timing copy, hero scenarios, reset session, no Payil jargon, banner hidden on load", () => {
  const html = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
  assert.match(html, /Deterministic · Pre-LLM · 2.2 ms p50 offline/); // v25: honest offline latency label
  assert.doesNotMatch(html, /p95 &lt;6ms/);
  assert.match(html, /id="emergencyBanner"[^>]*hidden/);
  assert.match(html, /Reset session/);
  assert.doesNotMatch(html, /Payil/);
  assert.match(html, /English \(en-IN\) &amp; Hindi \(hi-IN\) voice/);
  assert.doesNotMatch(html, /&lt;1s/);
  assert.match(html, /Demo simulation \(live via Twilio once connected\)/);
  assert.equal((html.match(/class="chips hero-scenarios"[\s\S]*?<\/div>/)![0].match(/<button/g) ?? []).length, 3);
  assert.match(html, /<details class="more-phrases"/);
  assert.match(html, /More test phrases/);
  const wrap = html.slice(html.indexOf('<div class="transcript-wrap">'), html.indexOf('<div id="endedBar"'));
  assert.match(wrap, /id="stickyAckBar"/, "ACK bar lives inside the transcript column");
  assert.match(css, /NightBell v12/);
});
