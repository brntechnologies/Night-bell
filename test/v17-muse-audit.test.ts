import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AgentSession } from "../src/agent.ts";
import { detectSafety, hasWetContext } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";

function session() {
  store.reset();
  return new AgentSession({ callSid: "v17-" + Math.random(), callerPhone: "+919800000001", providers: [] });
}
const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("v17 #1: transcript has no mask-image and no contain: paint", () => {
  const css = read("public/styles.css");
  assert.doesNotMatch(css, /mask-image/);
  const blocks = css.match(/#transcript\s*\{[^}]*\}/g) ?? [];
  assert.ok(blocks.length > 0);
  for (const b of blocks) assert.doesNotMatch(b, /contain:\s*paint/);
});

test("v17 #2: 'sparks from switchboard, no water anywhere' gives dry advice", async () => {
  for (const dry of [
    "sparks from switchboard, no water anywhere",
    "Sparks from the switchboard, no water anywhere",
    "There are sparks from the switchboard and no water anywhere",
    "switchboard sparking, paani nahi hai",
  ]) {
    assert.equal(hasWetContext(dry), false, dry);
    const elec = detectSafety(dry).find((h) => h.flag === "electrical_hazard");
    assert.ok(elec, "expected electrical_hazard for: " + dry);
    assert.doesNotMatch(elec!.advice, /wet area/i, dry);
    const s = session();
    const r = await s.respond(dry);
    assert.doesNotMatch(r.text, /wet area|गीली जगह/i, dry);
    assert.match(r.text, /switchboard|स्विचबोर्ड/i, dry);
    assert.equal(store.tickets[0]?.priority, "emergency", dry);
  }
});

test("v17 #2: genuine wet electrical hazards keep wet-area advice", async () => {
  for (const wet of [
    "Water is dripping onto the switchboard and it is sparking",
    "switchboard is sparking and there is water on the floor",
    "The socket is sparking and the wall is wet",
    "Sparks, no water, but the floor is wet",
  ]) {
    assert.equal(hasWetContext(wet), true, wet);
    const s = session();
    const r = await s.respond(wet);
    assert.match(r.text, /wet area/i, wet + " => " + r.text);
  }
});

test("v17 #2: client timeout notice is suppressed once the agent reply is rendered", () => {
  const js = read("public/app.js");
  assert.match(js, /if \(!entry\.received && !\(lastAgentReplyAt >= entry\.sentAt\)\)/);
  assert.match(js, /if \(role === "agent"\) lastAgentReplyAt = performance\.now\(\)/);
});

test("v17 #3: escalation rows for one ticket are duplicated in the store and deduped by ticketId for the banner", async () => {
  const s = session();
  await s.respond("sparks from switchboard, no water anywhere");
  for (let i = 0; i < 3; i++) {
    const t = store.tickets.find((x) => x.ackStatus === "pending_ack");
    if (t) applyAck(t.id, "timeout", "dashboard");
  }
  const rows = store.escalations.filter((e) => e.ticketId === "NB-1001");
  assert.ok(rows.length >= 2, "expected duplicate escalation rows for NB-1001, got " + rows.length);

  const two = session();
  await two.respond("Please log a ticket for my kitchen drip");
  await two.respond("I can smell gas in the kitchen");
  for (let i = 0; i < 6; i++) {
    const t = store.tickets.find((x) => x.ackStatus === "pending_ack");
    if (t) applyAck(t.id, "timeout", "dashboard");
  }
  const ids = new Set(store.escalations.map((e) => e.ticketId));
  assert.ok(store.escalations.length > ids.size, "store holds duplicate rows across tickets");
  assert.equal(ids.size, 2);

  const js = read("public/app.js");
  assert.match(js, /latestByTicket/);
  assert.match(js, /renderEmergencyBanner\(s, bannerActive\)/);
});

test("v17 #4: collapsed banner uses compact Supervisor wording", () => {
  const js = read("public/app.js");
  assert.match(js, /\? "Emergency · Supervisor"/);
  assert.doesNotMatch(js, /\? "Emergency · Night Supervisor"/);
  assert.match(js, /: "Supervisor follow-up"/);
});
