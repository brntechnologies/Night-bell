import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentSession, isStandaloneGoodbye, keypadDigitFromText } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { analyzeSafety, detectSafety, splitSafetySegments } from "../src/safety.ts";
import { applyAck } from "../src/dispatch.ts";
import { startTestServer, RelayClient } from "./helpers.ts";

const PRIYA = "+919800000001";
const DRIP = "My kitchen tap drips once in a while. Is that urgent or can it wait?";
const HINGLISH_SPARKS = "Gas ki badboo nahi hai, lekin switchboard se chingari nikal rahi hai";

function notes(id: string): string {
  return (store.findTicket(id)?.notes ?? []).map((n) => n.text).join(" || ");
}

test("v11 Critical #1: Hinglish sparks after negated gas -> electrical EMERGENCY_LOCKED, gas suppressed", () => {
  const hits = detectSafety(HINGLISH_SPARKS).map((h) => h.flag);
  assert.deepEqual(hits, ["electrical_hazard"]);
  const segs = splitSafetySegments(HINGLISH_SPARKS).map((s) => s.text);
  assert.deepEqual(segs, ["Gas ki badboo nahi hai", "switchboard se chingari nikal rahi hai"]);
  const a = analyzeSafety(HINGLISH_SPARKS);
  assert.equal(a.outcome, "escalated");
  assert.equal(a.clauses[0].status, "negated");
  assert.equal(a.clauses[0].hazardType, "gas");
  assert.equal(a.clauses[1].status, "hazard");
  assert.equal(a.clauses[1].hazardType, "electrical_hazard");
  assert.deepEqual(a.activeHazards, ["electrical_hazard"]);
  assert.ok(!a.activeHazards.includes("gas"));
});

test("v11 Critical #1: Hinglish hazard lexicon across categories", () => {
  const cases: [string, string][] = [
    ["switchboard se chingari nikal rahi hai", "electrical_hazard"],
    ["board se chhingariya nikal rahi hain", "electrical_hazard"],
    ["mujhe switch se jhatka laga", "electrical_hazard"],
    ["geyser mein current lag raha hai", "electrical_hazard"],
    ["taar jal raha hai", "electrical_hazard"],
    ["MCB trip hua aur sparks aa rahe hain", "electrical_hazard"],
    ["Gas ki badboo aa rahi hai", "gas"],
    ["gas ki gandh aa rahi hai", "gas"],
    ["cylinder leak ho raha hai", "gas"],
    ["kitchen mein dhua hai", "fire"],
    ["aag lag gayi hai", "fire"],
    ["lift mein phans gaya hoon", "lift_entrapment"],
    ["lift me phanse hain", "lift_entrapment"],
    ["main lift mein atak gaya hoon", "lift_entrapment"],
    ["lift ka darwaza nahi khul raha", "lift_entrapment"],
    ["bathroom mein paani bhar gaya hai", "flooding"],
    ["pipe phat gaya", "flooding"],
    ["switchboard tak paani aa gaya", "electrical_hazard"],
    ["board mein paani hai", "electrical_hazard"],
    ["Gas ki badboo nahi hai par switchboard se chingari nikal rahi hai", "electrical_hazard"],
  ];
  for (const [text, flag] of cases) {
    assert.ok(detectSafety(text).some((h) => h.flag === flag), `${text} -> ${flag}, got ${detectSafety(text).map((h) => h.flag)}`);
  }
  // Non-hazards stay non-hazards.
  for (const text of ["chingari nahi nikal rahi", "kachre ki badboo aa rahi hai", "bijli nahi hai", "MCB trip ho gaya"]) {
    assert.equal(detectSafety(text).length, 0, text + " should not escalate");
  }
});

test("v11 Critical #1 (call): Hinglish sparks create an emergency electrical ticket", async () => {
  store.reset();
  const a = new AgentSession({ callSid: "v11-hinglish", callerPhone: PRIYA, providers: [] });
  const r = await a.respond(HINGLISH_SPARKS);
  assert.equal(r.engine, "safety-guardrail");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
  assert.equal(store.tickets[0].emergencyType, "electrical_hazard");
});

test("v11 Medium: negated fire is never named in the active verdict ('No fire, I'm stuck in the lift' -> lift only)", () => {
  for (const text of ["No fire, I'm stuck in the lift", "No fire but I'm stuck in the lift", "koi aag nahi hai, main lift mein phans gaya hoon", "no fire, stuck in lift"]) {
    const a = analyzeSafety(text);
    assert.equal(a.outcome, "escalated", text);
    assert.deepEqual(a.activeHazards, ["lift_entrapment"], text);
    assert.ok(a.negatedHazards.includes("fire"), text);
    assert.match(a.summary, /^Escalated lift\b/, text);
    assert.doesNotMatch(a.summary.split("(")[0], /fire/, text + " active verdict must not name fire");
    assert.ok(!a.clauses.some((c) => c.status === "hazard" && c.hazardType === "fire"), text);
  }
});

test("v11 High #2: advisory -> 'No, leave it' -> 'Actually yes, please log it' creates NB-1001 (no phantom promise)", async () => {
  for (const reversal of ["Actually yes, please log it", "actually go ahead", "on second thought log it", "yes please book it", "wait, log it"]) {
    store.reset();
    const a = new AgentSession({ callSid: "v11-consent", callerPhone: PRIYA, providers: [] });
    await a.respond(DRIP);
    assert.equal(store.tickets.length, 0);
    await a.respond("No, leave it");
    assert.equal(store.tickets.length, 0);
    const r = await a.respond(reversal);
    assert.equal(store.tickets.length, 1, reversal);
    assert.equal(store.tickets[0].id, "NB-1001", reversal);
    assert.match(r.text, /NB-1001/, reversal);
  }
});

test("v11 High #2: LLM phantom promise is intercepted when no ticket exists", async () => {
  store.reset();
  const liar = {
    name: "liar", model: "x",
    async stream(_m: unknown, onToken: (t: string) => void) {
      const text = "Sure, I've logged ticket NB-1001 for you.";
      onToken(text);
      return { text, toolCalls: [] };
    },
  };
  const a = new AgentSession({ callSid: "v11-phantom", callerPhone: PRIYA, providers: [liar as never] });
  const r = await a.respond("Hello, how is your evening going?");
  assert.equal(store.tickets.length, 0);
  assert.doesNotMatch(r.text, /NB-1001/);
});

test("v11 High #3: 'No thanks. What time does the pool open Sundays?' is not a goodbye; answers pool hours", async () => {
  assert.equal(isStandaloneGoodbye("No thanks. What time does the pool open Sundays?"), false);
  assert.equal(isStandaloneGoodbye("That's all, thank you, bye."), true);
  assert.equal(isStandaloneGoodbye("No thanks"), true);
  store.reset();
  const a = new AgentSession({ callSid: "v11-nothanks", callerPhone: PRIYA, providers: [] });
  await a.respond(DRIP);
  const r = await a.respond("No thanks. What time does the pool open Sundays?");
  assert.equal(r.endCall, false);
  assert.equal(a.ended, false);
  assert.match(r.text, /pool/i);
  assert.match(r.text, /6 to 9 AM/);
  assert.doesNotMatch(r.text, /Good night/);
  assert.equal(store.tickets.length, 0);
  // The declined issue is remembered: a later reversal still logs it.
  const r2 = await a.respond("Actually yes, please log it");
  assert.equal(store.tickets.length, 1);
  assert.match(r2.text, /NB-1001/);
});

test("v11 High #3: plain goodbye still ends the call", async () => {
  store.reset();
  const a = new AgentSession({ callSid: "v11-bye", callerPhone: PRIYA, providers: [] });
  const r = await a.respond("That's all, thank you, bye.");
  assert.equal(r.endCall, true);
});

async function multiTicketEscalation(sink: string) {
  store.reset();
  const a = new AgentSession({ callSid: "v11-esc", callerPhone: PRIYA, providers: [] });
  await a.respond(DRIP);
  await a.respond("Yes, please log it");
  await a.respond("Bathroom flush overflowing, send plumber now");
  await a.respond(sink);
  if (!/overflow|send/i.test(sink)) await a.respond("Yes, please log it");
  const active = a.activeTicketId!;
  const before1002 = notes("NB-1002");
  const r = await a.respond("Wait, water is reaching the electrical switchboard!");
  return { a, active, before1002, r };
}

test("v11 High #4: mid-call switchboard escalation upgrades ONLY the active sink ticket, NB-1002 untouched", async () => {
  const { active, before1002, r } = await multiTicketEscalation("The kitchen sink is leaking");
  assert.ok(["NB-1003", "NB-1004"].includes(active), "active sink ticket " + active);
  assert.match(notes(active), /Upgraded: caller reported electrical hazard/);
  assert.equal(notes("NB-1002"), before1002, "NB-1002 must be untouched");
  assert.doesNotMatch(notes("NB-1002"), /Upgraded/);
  assert.doesNotMatch(notes("NB-1001"), /Upgraded/);
  assert.match(r.text, new RegExp("upgraded your earlier ticket " + active + "\\b"));
  assert.doesNotMatch(r.text, /NB-1002/);
  const emergency = store.tickets.find((t) => t.emergencyType === "electrical_hazard")!;
  assert.match(notes(emergency.id), new RegExp("Mid-call escalation from routine ticket " + active + "\\."));
});

test("v11 Medium #5: keypad 1, 9, 0 map to status, repeat, supervisor (DTMF + typed), never 'didn't catch'", async () => {
  assert.equal(keypadDigitFromText("9"), "9");
  assert.equal(keypadDigitFromText("press 9"), "9");
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    const g = c.nextReply();
    await c.setup(PRIYA);
    const greeting = await g;
    await c.say("The bedroom door lock is jammed, I'm locked out.");
    const last = await c.say("What's the status of my ticket?");
    for (const digit of ["9", 9, "nine"] as unknown[]) {
      const p = c.nextReply();
      c.send({ type: "dtmf", digit });
      const rep = await p;
      assert.equal(rep, last, "9 repeats last reply: " + JSON.stringify(digit));
      assert.doesNotMatch(rep, /didn't catch/i);
    }
    let p = c.nextReply();
    c.send({ type: "dtmf", digit: "1" });
    assert.match(await p, /NB-1001/);
    const typed9 = await c.say("9");
    assert.doesNotMatch(typed9, /didn't catch/i);
    assert.match(typed9, /NB-1001/);
    p = c.nextReply();
    c.send({ type: "dtmf", digit: "0" });
    assert.match(await p, /supervisor/i);
    void greeting;
    c.close();
  } finally {
    await srv.close();
  }
});

test("v11 Medium #6: urgent NB-1002 auto-dispatches backup plumber Farhan while Manjunath is on NB-1001; crew availability is live", async () => {
  store.reset();
  const a = new AgentSession({ callSid: "v11-crew", callerPhone: PRIYA, providers: [] });
  await a.respond(DRIP);
  await a.respond("Yes, please log it");
  assert.match(store.findTicket("NB-1001")!.technicianName ?? "", /Manjunath/);
  const r = await a.respond("Bathroom flush overflowing, send plumber now");
  const t2 = store.findTicket("NB-1002")!;
  assert.equal(t2.priority, "urgent");
  assert.match(t2.technicianName ?? "", /Farhan/);
  assert.match(r.text, /Farhan/);
  const crew = () => Object.fromEntries(store.snapshot().technicians.map((t) => [t.name, t.busy]));
  assert.equal(crew()["Manjunath"], true);
  assert.equal(crew()["Farhan (backup plumber)"], true);
  // Resolving/cancelling frees the technician immediately in the snapshot.
  store.findTicket("NB-1001")!.status = "resolved";
  assert.equal(crew()["Manjunath"], false);
  store.reset();
  assert.equal(crew()["Farhan (backup plumber)"], false);
  // Decline path still works when backup is free.
  const b = new AgentSession({ callSid: "v11-crew2", callerPhone: PRIYA, providers: [] });
  await b.respond("Water is leaking from my kitchen ceiling and it's spreading.");
  const t = store.tickets[0];
  if (t.ackStatus === "pending_ack") assert.equal(applyAck(t.id, "decline", "dashboard").outcome, "redispatched_backup");
});
