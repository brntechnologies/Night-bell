import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIYA = "+919800000001";
const SLOW_DRIP = "slow drip under kitchen sink";

function session(id: string, phone = PRIYA) {
  store.reset();
  return new AgentSession({ callSid: id, callerPhone: phone, providers: [] });
}

// ---- MAJOR #3: consent gate on manual routine descriptions ----
test("v13 Major #3: manual 'slow drip under kitchen sink' creates 0 tickets and asks consent", async () => {
  for (const phrase of [SLOW_DRIP, "my kitchen tap has a slow drip", "balcony light is dim"]) {
    const s = session("v13-consent");
    const r = await s.respond(phrase);
    assert.equal(store.tickets.length, 0, phrase + " -> " + r.text);
    assert.match(r.text, /would you like me to log a routine/i, r.text);
  }
});

test("v13 Major #3: explicit booking / urgent / emergency still dispatch immediately", async () => {
  let s = session("v13-explicit");
  await s.respond("Please log a ticket for my kitchen drip");
  assert.equal(store.tickets.length, 1);
  s = session("v13-urgent");
  await s.respond("Bathroom flush overflowing, send plumber now");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "urgent");
  s = session("v13-emerg");
  await s.respond("I can smell gas in the kitchen.");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
});

test("v13 Medium: 'No thanks' after the consent prompt declines without ending the call", async () => {
  const s = session("v13-nothanks");
  await s.respond(SLOW_DRIP);
  const r = await s.respond("No thanks");
  assert.equal(r.endCall, false, r.text);
  assert.equal(s.ended, false);
  assert.equal(store.tickets.length, 0);
  assert.match(r.text, /Okay, I won't log a ticket\. Is there anything else I can help with\?/);
  const more = await s.respond("What time does the pool open Sundays?");
  assert.match(more.text, /pool/i);
});

test("v13 Major #3: 'No thanks. What time does the pool open Sundays?' declines and answers pool hours in the same call", async () => {
  const s = session("v13-nothanks-pool");
  await s.respond(SLOW_DRIP);
  const r = await s.respond("No thanks. What time does the pool open Sundays?");
  assert.equal(r.endCall, false);
  assert.equal(store.tickets.length, 0);
  assert.match(r.text, /won't log a ticket/i);
  assert.match(r.text, /6 to 9 AM/);
  assert.match(r.text, /4 to 8 PM/);
});

test("v13: standalone goodbye still ends the call when no consent offer is pending", async () => {
  const s = session("v13-bye");
  const r = await s.respond("No thanks");
  assert.equal(r.endCall, true);
});

// ---- MAJOR #2: routine ACK timeout is not labelled emergency ----
test("v13 Major #2: stage status separates supervisor follow-up from life-safety emergency", () => {
  const js = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  assert.match(js, /supervisorFollowUp = bannerShown && banner\.dataset\.kind === "unacknowledged"/);
  assert.match(js, /Live call · supervisor follow-up/);
  assert.match(js, /emergency \? "Live call · emergency" : supervisorFollowUp \? "Live call · supervisor follow-up"/);
});

// ---- MEDIUM #4 ----
test("v13 Medium #4.1: pre-ACK reply never says 'on the way'; after Accept it does", async () => {
  const s = session("v13-preack");
  await s.respond(SLOW_DRIP);
  const created = await s.respond("Yes, please log it");
  assert.match(created.text, /I've logged NB-1001 and alerted Manjunath — waiting for confirmation \(typical ETA ~20 minutes once accepted\)\./);
  assert.doesNotMatch(created.text, /on the way/i);
  const statusBefore = await s.respond("What's the status of my ticket?");
  assert.doesNotMatch(statusBefore.text, /on the way/i);
  applyAck("NB-1001", "accept", "dashboard");
  const statusAfter = await s.respond("What's the status of my ticket?");
  assert.match(store.findTicket("NB-1001")!.callbackMessage ?? "", /on the way/);
  assert.equal(store.findTicket("NB-1001")!.ackStatus, "accepted");
  void statusAfter;
});

test("v13 Medium #4.2: in-place electrical escalation assigns Imran; crew marks Imran busy", async () => {
  const s = session("v13-imran");
  await s.respond("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await s.respond("Yes, please log it");
  await s.respond("Bathroom flush overflowing, send plumber now");
  await s.respond("The kitchen sink is leaking");
  await s.respond("Yes, please log it");
  const r = await s.respond("Wait, water is reaching the electrical switchboard!");
  const t3 = store.findTicket("NB-1003")!;
  assert.equal(t3.priority, "emergency");
  assert.equal(t3.technicianName, "Imran");
  assert.equal(t3.ackStatus, "pending_ack");
  assert.match(r.text, /Imran/);
  const crew = store.snapshot().technicians;
  const imran = crew.find((c) => c.name === "Imran")!;
  assert.equal(imran.busy, true, "Imran must be busy while assigned to NB-1003");
  assert.deepEqual(imran.activeTickets, ["NB-1003"]);
  const manju = crew.find((c) => c.name === "Manjunath")!;
  assert.deepEqual(manju.activeTickets, ["NB-1001"], "Manjunath availability recalculated from remaining tickets");
});

test("v13 Medium #4.3: emergency cancel asks confirmation first; confirming cancels; routine cancel is direct", async () => {
  let s = session("v13-emcancel");
  await s.respond("I can smell gas in the kitchen.");
  const ask = await s.respond("cancel NB-1001");
  assert.match(ask.text, /NB-1001 is an active emergency ticket — are you sure the hazard is completely resolved and you want me to cancel it\?/);
  assert.notEqual(store.findTicket("NB-1001")!.status, "cancelled");
  const done = await s.respond("yes, it's safe now");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled", done.text);

  s = session("v13-emcancel-no");
  await s.respond("I can smell gas in the kitchen.");
  await s.respond("cancel the emergency ticket");
  await s.respond("no, keep it");
  assert.notEqual(store.findTicket("NB-1001")!.status, "cancelled");

  s = session("v13-routinecancel");
  await s.respond("Water is leaking from my kitchen ceiling and it's spreading.");
  const c = await s.respond("Please cancel my ticket");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled", c.text);
});

test("v13 Medium #4.4: Hindi status keeps ticket ID, trade, technician (Devanagari) and ACK status", async () => {
  const s = session("v13-histatus");
  await s.respond("Water is leaking from my kitchen ceiling and it's spreading.");
  for (const q of ["Mera ticket ka status kya hai?", "kya update hai?", "ticket ka kya hua?"]) {
    const r = await s.respond(q);
    assert.match(r.text, /NB-1001/, q + " -> " + r.text);
    assert.match(r.text, /प्लंबिंग/, q + " -> " + r.text);
    assert.match(r.text, /मंजुनाथ/, q + " -> " + r.text);
    assert.match(r.text, /पुष्टि का इंतज़ार/, q + " -> " + r.text);
    assert.doesNotMatch(r.text, /Manjunath/);
  }
  applyAck("NB-1001", "accept", "dashboard");
  const after = await s.respond("Mera ticket ka status kya hai?");
  assert.match(after.text, /NB-1001/);
  assert.match(after.text, /पुष्टि हो चुकी है, रास्ते में हैं/);
});

// ---- CRITICAL #1: narrow layout is single-column flow ----
test("v13 Critical #1: narrow live layout uses single-column flow with Operations below the Call stage", () => {
  const css = fs.readFileSync(path.join(ROOT, "public/styles.css"), "utf8");
  const block = css.slice(css.indexOf("NightBell v13"));
  assert.match(block, /@media \(max-width: 1100px\)/);
  assert.match(block, /flex-direction: column !important/);
  const js = fs.readFileSync(path.join(ROOT, "public/app.js"), "utf8");
  assert.doesNotMatch(js, /matches\("\(max-width: 720px\)"\) && \$\("toolsPanel"\)\) \$\("toolsPanel"\)\.open = false/);
});
