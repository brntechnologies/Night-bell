import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestServer, RelayClient, sleep } from "./helpers.ts";
import { store } from "../src/store.ts";
import { bus } from "../src/events.ts";
import { AgentSession } from "../src/agent.ts";
import { detectLifeSafety, detectSafety, detectTrade } from "../src/safety.ts";
import { runTool } from "../src/tools.ts";

beforeEach(() => { store.reset(); bus.clear(); });

const WIRING = "Wiring conduit is on the opposite wall, completely dry and far from the leak. Please send a plumber.";

test("golden safety: negation- and clause-aware classifier (positive and negative cases)", () => {
  const negative = [
    WIRING,
    "The wiring is dry and away from the leak.",
    "The switch is nowhere near the water leak.",
    "The socket is not near the dripping pipe.",
    "There is no water near the switchboard.",
    "No sparks, just a power cut.",
    "The socket is not sparking.",
    "The wiring is safe from the leak.",
    "The leak is in the kitchen, and the switchboard is on the opposite wall.",
    "Water is leaking in the bathroom. The wiring is fine.",
    "I have a question about the wiring",
    "The wiring in my flat is old, can someone check it?",
    "The tap is dripping slowly",
  ];
  for (const s of negative) assert.equal(detectLifeSafety(s), null, "should not be life-safety: " + s);

  const positive: [string, string][] = [
    ["water is dripping onto the switchboard", "electrical_hazard"],
    ["kitchen lights are flickering and water is near the switch board", "electrical_hazard"],
    ["sparking wire in the kitchen", "electrical_hazard"],
    ["burning smell from the main panel", "electrical_hazard"],
    ["Wait, also the kitchen lights are flickering and there's water near the switch board.", "electrical_hazard"],
    ["There is water near the switch.", "electrical_hazard"],
    ["exposed wiring", "electrical_hazard"],
    ["the socket gave me an electric shock", "electrical_hazard"],
    ["I can smell gas in the kitchen.", "gas"],
    ["My mother is stuck in the lift.", "lift_entrapment"],
    ["water is dripping onto the switchboard, but the bedroom is dry", "electrical_hazard"],
  ];
  for (const [s, flag] of positive) {
    assert.ok(detectSafety(s).some((h) => h.flag === flag), "should be " + flag + ": " + s);
  }
  assert.ok(negative.length + positive.length >= 12);
});

test("golden safety: the dry wiring sentence routes to plumbing and dispatches Manjunath, not Imran", async () => {
  assert.equal(detectTrade(WIRING), "plumbing");
  const a = new AgentSession({ callSid: "CA-golden", callerPhone: "+919800000001", providers: [] });
  const reply = (await a.respond(WIRING)).text;
  assert.doesNotMatch(reply, /hazard|emergency/i);
  assert.match(reply, /Manjunath/);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "plumbing");
  assert.equal(store.tickets[0].technicianName, "Manjunath");
  assert.notEqual(store.tickets[0].priority, "emergency");
  assert.equal(store.escalations.length, 0);
  assert.equal(store.technicians.find((t) => t.id === "T2")!.busy, false, "electrician must stay free");
  // The electrician is still available for a later power trip.
  await a.respond("The power trip left us with no electricity.");
  const power = store.tickets.find((t) => t.trade === "electrical");
  assert.equal(power?.technicianName, "Imran");
});

test("golden dedupe: an electrical emergency does not merge into an existing routine electrical ticket", async () => {
  const a = new AgentSession({ callSid: "CA-dedupe", callerPhone: "+919800000001", providers: [] });
  await a.respond("The bedroom light is not working.");
  assert.equal(store.tickets.length, 1);
  assert.notEqual(store.tickets[0].priority, "emergency");
  await a.respond("Now water is dripping onto the switchboard.");
  assert.equal(store.tickets.length, 2);
  const emergency = store.tickets.find((t) => t.priority === "emergency");
  assert.ok(emergency);
  assert.equal(emergency!.emergencyType, "electrical_hazard");
  assert.equal(store.tickets.find((t) => t.id === "NB-1001")!.priority, "routine");
  assert.equal(store.escalations.length, 1);
  assert.equal(store.escalations[0].ticketId, emergency!.id);

  // Direct tool call: emergency create after routine electrical ticket of the same flat.
  const created = runTool("create_ticket", { flat: "B-1204", issue: "water near the switch", trade: "electrical", priority: "emergency", emergency_type: "electrical_hazard" }, { callSid: "direct" });
  assert.equal(created.data.duplicate, true, "same emergency kind is still deduplicated");

  // Escalating by ticket id of the routine ticket creates its own emergency incident.
  store.reset();
  const routine = runTool("create_ticket", { flat: "A-0302", issue: "fan not working", trade: "electrical", priority: "routine" }, { callSid: "direct" });
  const esc = runTool("escalate_emergency", { ticket_id: routine.data.ticket_id, reason: "water is dripping onto the switchboard" }, { callSid: "direct" });
  assert.notEqual(esc.data.ticket_id, routine.data.ticket_id);
  assert.equal(store.findTicket(String(routine.data.ticket_id))!.priority, "routine");
  assert.equal(store.openTicketsForFlat("A-0302").length, 2);
});

test("golden sessions: ?session=a and ?session=b are isolated, default API still works", async () => {
  const srv = await startTestServer([]);
  try {
    const wsBase = srv.url.replace("http", "ws");
    const a = new RelayClient(wsBase + "/sim?session=judge-a");
    const b = new RelayClient(wsBase + "/sim?session=judge-b");
    await a.open(); await b.open();
    let g = a.nextReply(); a.setup("+919800000001"); await g;
    g = b.nextReply(); b.setup("+919800000002"); await g;
    await a.say("Water is leaking from the kitchen ceiling.");
    await a.say("Yes, please log it");
    const sa = await (await fetch(srv.url + "/api/state?session=judge-a")).json();
    const sb = await (await fetch(srv.url + "/api/state?session=judge-b")).json();
    const sd = await (await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json();
    assert.equal(sa.tickets.length, 1);
    assert.equal(sa.tickets[0].flat, "B-1204");
    assert.equal(sb.tickets.length, 0);
    assert.equal(sd.tickets.length, 0);
    assert.ok(sa.actions.length > 0);
    assert.equal(sb.actions.length, 0);

    await b.say("The bedroom door lock is jammed.");
    const sb2 = await (await fetch(srv.url + "/api/state?session=judge-b")).json();
    assert.equal(sb2.tickets.length, 1);
    assert.equal(sb2.tickets[0].flat, "A-0302");
    assert.equal((await (await fetch(srv.url + "/api/state?session=judge-a")).json()).tickets.length, 1);

    // Resetting one session leaves the other alone.
    await fetch(srv.url + "/api/reset?session=judge-a", { method: "POST" });
    assert.equal((await (await fetch(srv.url + "/api/state?session=judge-a")).json()).tickets.length, 0);
    assert.equal((await (await fetch(srv.url + "/api/state?session=judge-b")).json()).tickets.length, 1);

    // Real Twilio channel uses the default store.
    const tw = new RelayClient(wsBase + "/ws");
    await tw.open();
    tw.setup("+919800000001");
    await sleep(80);
    await tw.say("Water is leaking from the kitchen ceiling.");
    await tw.say("Yes, please log it");
    assert.equal((await (await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json()).tickets.length, 1);
    assert.equal(store.tickets.length, 1);
    assert.equal((await (await fetch(srv.url + "/api/state?session=judge-b")).json()).tickets.length, 1);
    a.close(); b.close(); tw.close();
  } finally { await srv.close(); }
});

test("golden verification: unknown caller lockout asks for name + flat confirmation before dispatch", async () => {
  const a = new AgentSession({ callSid: "CA-unknown", callerPhone: "+919700000099", providers: [] });
  assert.match((await a.respond("I'm locked out, the bedroom door lock is jammed.")).text, /block and flat/i);
  const asked = (await a.respond("Block B flat 999")).text;
  assert.match(asked, /full name/i);
  assert.match(asked, /photo ID/i);
  assert.match(asked, /resident registry/i);
  assert.equal(store.tickets.length, 0);
  const confirm = (await a.respond("My name is Anil Kumar")).text;
  assert.match(confirm, /confirm/i);
  assert.match(confirm, /Anil Kumar/);
  assert.match(confirm, /B 999/);
  assert.equal(store.tickets.length, 0, "no dispatch before confirmation");
  const done = (await a.respond("Yes")).text;
  assert.match(done, /NB-1001/);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "B-999");
  assert.equal(store.tickets[0].residentName, "Anil Kumar");

  // Non-lockout unknown caller: flat + full name required, then dispatched.
  store.reset();
  const b = new AgentSession({ callSid: "CA-unknown2", callerPhone: "+919700000099", providers: [] });
  await b.respond("Water is leaking from the kitchen tap.");
  await b.respond("Yes, please log it");
  assert.match((await b.respond("Block B flat 999")).text, /full name/i);
  assert.equal(store.tickets.length, 0);
  await b.respond("My name is Anil Kumar");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].technicianName, "Manjunath");

  // A known resident is not asked for their name.
  store.reset();
  const c = new AgentSession({ callSid: "CA-known", callerPhone: "+919800000001", providers: [] });
  assert.doesNotMatch((await c.respond("Water is leaking from the kitchen tap.")).text, /full name/i);
  await c.respond("Yes, please log it");
  assert.equal(store.tickets.length, 1);
});

test("golden client: session id, ended handoff, chip guard, interrupt and show-all wiring exist", () => {
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(js, /const sessionId = /);
  for (const path of ["/sim", "/events", "/api/state", "/api/reset"]) assert.ok(js.includes(path + '" + sessionQuery') || js.includes(path + '" + headerlessQuery') || js.includes(path + '" + sessionQuery') || js.includes(path + '" + headerlessQuery') || js.includes(path + "\" + sessionQuery"), path);
  assert.match(js, /endCallNow\(handoff \? "handoff" : "completed"\)/);
  assert.match(js, /Transferred to night supervisor/);
  assert.match(js, /isStatusOrGoodbyeChip/);
  assert.match(js, /preview\.hidden = more\.open/);
});
