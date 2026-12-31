import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AgentSession, isRoutineConsentIssue } from "../src/agent.ts";
import { detectSafety, hasWetContext } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";
import { bus } from "../src/events.ts";

const PRIYA = "+919800000001";
const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

function session(phone: string | undefined = PRIYA) {
  store.reset();
  return new AgentSession({ callSid: "v15", callerPhone: phone, providers: [] });
}

test("v15 #1: negation-stripped consent gate holds calm routine statements with negated urgency", async () => {
  for (const phrase of [
    "The kitchen tap is dripping slowly, no flooding",
    "My balcony tap is dripping a bit, no water pooling",
    "slow drip under kitchen sink",
    "My kitchen tap drips once in a while. Is that urgent or can it wait?",
    "Kitchen tap is dripping slowly, not urgent",
  ]) {
    assert.equal(isRoutineConsentIssue(phrase), true, "expected consent gate for: " + phrase);
    const s = session();
    const r = await s.respond(phrase);
    assert.equal(store.tickets.length, 0, "expected 0 tickets before consent for: " + phrase);
    assert.match(r.text, /log a routine|would you like/i, phrase);
  }

  for (const urgent of [
    "Bathroom flush overflowing, send plumber now",
    "Kitchen pipe burst and flooding",
  ]) {
    assert.equal(isRoutineConsentIssue(urgent), false, "expected immediate dispatch for: " + urgent);
    const s = session();
    await s.respond(urgent);
    assert.equal(store.tickets.length, 1, "expected immediate ticket for: " + urgent);
  }
});

test("v15 #2: pre-ACK dispatch events and UI labels are 100% truthful before and after Accept", async () => {
  const events: { type: string; event?: string; message?: string }[] = [];
  const off = bus.on((e: any) => {
    if (e.type === "ticket_ack") events.push(e);
  });
  try {
    const s = session();
    await s.respond("Please log a ticket for my kitchen drip");
    const req = events.find((e) => e.event === "dispatch_requested");
    assert.ok(req, "expected dispatch_requested event");
    assert.match(req!.message ?? "", /Alert sent · awaiting ACK from/i);
    assert.doesNotMatch(req!.message ?? "", /Dispatch sent/i);

    const acc = applyAck("NB-1001", "accept", "dashboard");
    assert.equal(acc.ok, true);
    const accEv = events.find((e) => e.event === "accepted");
    assert.ok(accEv, "expected accepted event");
    assert.match(accEv!.message ?? "", /Dispatched · en route/i);
  } finally {
    off();
  }

  const appJs = read("public/app.js");
  assert.match(appJs, /Est\. " \+ pendingTicket\.etaMin \+ "m once accepted/);
  assert.match(appJs, /k\.status === "dispatched" && k\.ackStatus === "pending_ack"[\s\S]*?"awaiting ACK"/);
  assert.match(appJs, /k\.ackStatus === "accepted" \? " · ETA " \+ k\.etaMin \+ " min" : k\.ackStatus === "pending_ack" \? " · Est\. " \+ k\.etaMin \+ "m once accepted"/);
});

test("v15 #3: End call hides Call-stage stickyAckBar while Operations remains intact", () => {
  const appJs = read("public/app.js");
  assert.match(appJs, /if \(!callActive \|\| callEnded \|\| !pendingTicket\)/);
  const hangupMatch = appJs.match(/function hangup[\s\S]*?setCallUi\(false\);/);
  assert.ok(hangupMatch && /renderStickyAck\(\[\]\);/.test(hangupMatch[0]), "hangup() must clear stickyAckBar");
  const endCallMatch = appJs.match(/function endCallNow[\s\S]*?setCallUi\(false\);/);
  assert.ok(endCallMatch && /renderStickyAck\(\[\]\);/.test(endCallMatch[0]), "endCallNow() must clear stickyAckBar");
});

test("v15 #4: escalation banner caps to latest single line with +N more toggle", () => {
  const appJs = read("public/app.js");
  const css = read("public/styles.css");
  assert.match(appJs, /em-more-pill/);
  assert.match(appJs, /"\+" \+ \(active\.length - 1\) \+ " more"/);
  assert.match(css, /\.emergency-banner:not\(\.expanded\)\s*\{[^}]*max-height:\s*54px/);
});

test("v15 #5: Live transcript heading stays strictly above and never overlaps #transcript", () => {
  const html = read("public/index.html");
  const css = read("public/styles.css");
  const headIdx = html.indexOf('<div class="transcript-head">');
  const scrollIdx = html.indexOf('<div id="transcript"');
  assert.ok(headIdx > 0 && scrollIdx > headIdx, "transcript-head must precede #transcript");
  assert.match(css, /\.transcript-head\s*\{[^}]*z-index:\s*2/);
  // v17: contain: paint and mask-image were removed from #transcript (they blacked out the transcript).
  assert.doesNotMatch(css, /mask-image/);
});

test("v15 #6a: dry-sparks advice omits wet area; wet electrical keeps wet area", async () => {
  for (const dry of [
    "Switchboard se chingariyaan ud rahi hain, aag nahi hai",
    "The sparking hasn't stopped.",
    "Sparks are coming out of my bedroom switchboard",
  ]) {
    assert.equal(hasWetContext(dry), false, "expected dry context: " + dry);
    const hits = detectSafety(dry);
    const elec = hits.find((h) => h.flag === "electrical_hazard");
    assert.ok(elec, "expected electrical_hazard for: " + dry);
    assert.doesNotMatch(elec!.advice, /wet area/i, dry);
    assert.match(elec!.advice, /switchboard/i, dry);

    const s = session();
    const r = await s.respond(dry);
    assert.doesNotMatch(r.text, /wet area|गीली जगह/i, dry);
  }

  const wet = "Water is leaking onto the electrical switchboard!";
  assert.equal(hasWetContext(wet), true);
  const wetHit = detectSafety(wet).find((h) => h.flag === "electrical_hazard");
  assert.ok(wetHit);
  assert.match(wetHit!.advice, /wet area/i);
});

test("v15 #6b: Send button pointerup never drops submit on callback layout shift", () => {
  const appJs = read("public/app.js");
  const block = appJs.match(/btn\.addEventListener\("pointerup"[\s\S]*?\}\);/);
  assert.ok(block, "pointerup handler must exist");
  assert.doesNotMatch(block![0], /getBoundingClientRect/, "pointerup must not drop submit if callback shifts button rect");
});

test("v15 #6c: default known-caller greeting is crisp and hyphenated", () => {
  const s = session(PRIYA);
  const g = s.greeting();
  assert.match(g, /Hello Priya, Flat B-1204 — how can I help you tonight\?/);
  assert.doesNotMatch(g, /Priya from B 1204/);
});
