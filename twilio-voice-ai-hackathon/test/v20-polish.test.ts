import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AgentSession } from "../src/agent.ts";
import { analyzeSafety, detectTrade } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";
import { FakeLLM } from "./helpers.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919700000099";
const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

function session(id: string, phone = PRIYA, providers: FakeLLM[] = []) {
  store.reset();
  return new AgentSession({ callSid: id, callerPhone: phone, providers });
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

test("v20 emergency replies lead with the safety action (<20 words) and never repeat 'I've logged'", async () => {
  const cases: [string, RegExp][] = [
    ["I can smell gas in the kitchen.", /step outside the flat/i],
    ["There is smoke and fire in the kitchen", /out of the flat/i],
    ["sparks from switchboard, no water anywhere", /stay away from the switchboard/i],
    ["Someone is stuck in the lift", /stay calm/i],
  ];
  for (const [phrase, action] of cases) {
    const s = session("v20-em");
    const r = await s.respond(phrase);
    const first = r.text.split(/(?<=[.!?])\s+/)[0];
    assert.match(first, action, phrase + " -> " + r.text);
    assert.ok(words(first) < 20, phrase + " first sentence has " + words(first) + " words: " + first);
    assert.doesNotMatch(r.text, /I've logged/i, r.text);
    assert.equal((r.text.match(/alerted/gi) ?? []).length <= 2, true, r.text);
    assert.match(r.text, /NB-1001/);
    assert.match(r.text, /waiting for confirmation/);
  }
});

test("v20 gas advice gives 112 / 1906 right after 'step outside the flat'", async () => {
  const s = session("v20-gas");
  const r = await s.respond("I can smell gas in the kitchen.");
  assert.match(r.text, /step outside the flat\. Then call 112 or 1906/i, r.text);
  const hi = session("v20-gas-hi", "+919800000003");
  const h = await hi.respond("मेरी रसोई में गैस की smell आ रही है");
  assert.match(h.text, /बाहर निकल जाएँ। फिर 112 या 1906/, h.text);
});

test("v20 'What's the status?' reads live status and never starts with 'I've logged'", async () => {
  let s = session("v20-status");
  await s.respond("Water is leaking under my sink, please send a plumber");
  let r = await s.respond("What's the status?");
  assert.doesNotMatch(r.text, /^\s*I've logged/i, r.text);
  assert.match(r.text, /NB-1001 is open — Manjunath has been alerted — waiting for confirmation\./, r.text);
  applyAck("NB-1001", "accept", "dashboard");
  r = await s.respond("What's the status?");
  assert.match(r.text, /NB-1001 is active — Manjunath accepted and is on the way, ETA \d+ minutes\./, r.text);

  s = session("v20-status-em");
  await s.respond("I can smell gas in the kitchen.");
  r = await s.respond("What's the status?");
  assert.doesNotMatch(r.text, /I've logged/i, r.text);
  assert.match(r.text, /NB-1001 is open/);
});

test("v20 'it was a false alarm' asks confirmation, then 'yes' closes the emergency ticket", async () => {
  const s = session("v20-fa");
  await s.respond("I can smell gas in the kitchen.");
  const ask = await s.respond("it was a false alarm");
  assert.match(ask.text, /Are you sure the hazard is completely clear and you want me to close NB-1001 as a false alarm\?/, ask.text);
  assert.notEqual(store.findTicket("NB-1001")!.status, "cancelled");
  const done = await s.respond("yes");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled", done.text);
  assert.match(done.text, /NB-1001 has been cancelled/, done.text);
  const again = await s.respond("yes");
  assert.doesNotMatch(again.text, /are you sure/i, again.text);
});

test("v20 false alarm confirmation also works when an LLM is configured", async () => {
  const llm = new FakeLLM([() => ({ text: "Sure, happy to help.", toolCalls: [] })]);
  const s = session("v20-fa-llm", PRIYA, [llm]);
  await s.respond("I can smell gas in the kitchen.");
  const ask = await s.respond("It was a false alarm.");
  assert.match(ask.text, /close NB-1001 as a false alarm\?/, ask.text);
  const done = await s.respond("yes, close it");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled", done.text);
});

test("v20 confirmed emergency cancellation exits the loop: 'cancel NB-1001' -> 'yes, cancel it'", async () => {
  const s = session("v20-cancel");
  await s.respond("I can smell gas in the kitchen.");
  const ask = await s.respond("cancel NB-1001");
  assert.match(ask.text, /are you sure/i, ask.text);
  const done = await s.respond("yes, cancel it");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled", done.text);
  assert.match(done.text, /NB-1001 has been cancelled/, done.text);
  assert.doesNotMatch(done.text, /are you sure/i, done.text);
});

test("v20 unknown caller reporting gas immediately logs an emergency ticket under 'Unknown — urgent callback'", async () => {
  const s = session("v20-unknown", UNKNOWN);
  const r = await s.respond("I can smell gas in the kitchen.");
  assert.equal(store.tickets.length, 1, r.text);
  const t = store.tickets[0];
  assert.equal(t.flat, "Unknown — urgent callback");
  assert.equal(t.priority, "emergency");
  assert.equal(t.emergencyType, "gas");
  assert.ok(store.escalations.some(e => e.ticketId === t.id), "escalation linked to the ticket");
  assert.match(r.text, /Which block and flat are you calling from\?/);
  await s.respond("Block B flat 1204");
  assert.equal(store.tickets.length, 1, "no duplicate ticket after the flat is given");
  assert.equal(store.findTicket(t.id)!.flat, "B-1204");
});

test("v20 unknown caller in a crisis still creates no maintenance ticket", async () => {
  const s = session("v20-unknown-crisis", UNKNOWN);
  await s.respond("I want to hurt myself");
  assert.equal(store.tickets.length, 0);
});

test("v20 in-place upgrade switches the ticket trade to electrical and notes the original trade", async () => {
  const s = session("v20-trade");
  for (const line of [
    "Hi, water is leaking from my kitchen ceiling and it's spreading across the floor.",
    "Wait, also the kitchen lights are flickering and there's water near the switch board.",
  ]) await s.respond(line);
  const t = store.tickets.find(k => k.priority === "emergency")!;
  assert.equal(t.trade, "electrical");
  assert.equal(t.technicianName, "Imran");
  assert.ok(t.notes.some(n => /upgraded from plumbing/i.test(n.text)), JSON.stringify(t.notes));
});

test("v20 gas geyser with no hot water routes to plumbing", async () => {
  assert.equal(detectTrade("gas geyser is not giving hot water"), "plumbing");
  const s = session("v20-geyser");
  await s.respond("The gas geyser is not giving hot water");
  assert.equal(store.tickets[0]?.trade, "plumbing");
});

test("v20 guardrail clause reasons never contain 'undefined' and UI shows plain-English hazard labels", () => {
  for (const u of ["I'm locked out and my child is inside alone", "sparks from the switchboard", "someone is stuck in the lift", "there is a snake in the kitchen", "the ceiling is collapsing", "I can smell gas"]) {
    const a = analyzeSafety(u);
    for (const c of a.clauses) assert.doesNotMatch(c.reason ?? "", /undefined/, u);
    assert.doesNotMatch(a.summary ?? "", /undefined/, u);
  }
  const js = read("public/app.js");
  assert.match(js, /electrical_hazard: "Electrical hazard"/);
  assert.match(js, /vulnerable_lockout: "Vulnerable lockout"/);
  assert.match(js, /lift_entrapment: "Lift entrapment"/);
  assert.match(js, /hazardLabel\(c\.hazardType\)/);
  assert.match(js, /Deterministic safety rules/);
});

test("v20 declined or timed-out technician is not shown as available while the ticket is open", () => {
  const js = read("public/app.js");
  assert.match(js, /declinedTechnicianIds \|\| \[\]\)\.includes\(c\.id\)/);
  assert.match(js, /"unavailable" : "declined"/);
  store.reset();
  const s = new AgentSession({ callSid: "v20-decline", callerPhone: PRIYA, providers: [] });
  return s.respond("Water is leaking under my sink, please send a plumber").then(() => {
    applyAck("NB-1001", "decline", "dashboard");
    const t = store.findTicket("NB-1001")!;
    assert.deepEqual(t.declinedTechnicianIds, ["T1"]);
    assert.ok((t.ackHistory ?? []).some(h => h.event === "declined" && h.actor.startsWith("Manjunath")));
  });
});

test("v20 scripted demo closes the loop with a simulated technician Accept; language scope is stated", () => {
  const js = read("public/app.js");
  assert.match(js, /await demoTechnicianAccept\(\)/);
  assert.match(js, /pressed 1 \(Accept\)/);
  const html = read("public/index.html");
  assert.match(html, /Supported languages: English and Hindi\/Hinglish/);
});
