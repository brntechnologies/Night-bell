import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AgentSession } from "../src/agent.ts";
import { detectCommonArea, isAmbiguousPoolLeak, mentionsAffirmedWetness } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { getOps, runInSession } from "../src/sessions.ts";
import { startTestServer } from "./helpers.ts";

function session(callSid = "v18-" + Math.random()) {
  store.reset();
  return new AgentSession({ callSid, callerPhone: "+919800000001", providers: [] });
}
const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("v18 #1: Hindi wet follow-up after dry sparks stays EMERGENCY_LOCKED and updates NB-1001", async () => {
  const s = session();
  await s.respond("sparks from switchboard, no water anywhere");
  assert.equal(store.tickets.length, 1);
  const r = await s.respond("Aur paas mein paani bhi hai zameen par");
  assert.doesNotMatch(r.text, /रूटीन|routine|plumbing|प्लंबिंग|सुबह तक|छोटी समस्या/i, r.text);
  assert.match(r.text, /गीले फर्श|गीली जगह/, r.text);
  assert.match(r.text, /दूर रहें/, r.text);
  assert.match(r.text, /स्विच|एमसीबी/, r.text);
  assert.match(r.text, /NB-1001/, r.text);
  assert.equal(r.engine, "safety-guardrail");
  assert.equal(store.tickets.length, 1, "no routine plumbing ticket");
  const t = store.tickets[0];
  assert.equal(t.id, "NB-1001");
  assert.equal(t.priority, "emergency");
  assert.equal(t.trade, "electrical");
  assert.ok(t.notes.some((n) => /wet electrical hazard/i.test(n.text)), JSON.stringify(t.notes));
  assert.equal(store.safetyTrace?.outcome, "escalated");
  assert.deepEqual(store.safetyTrace?.activeHazards, ["electrical_hazard"]);
  // A later "yes" must not create the routine plumbing ticket either.
  await s.respond("haan");
  assert.equal(store.tickets.length, 1);
});

test("v18 #1: English wet follow-up after dry sparks stays emergency", async () => {
  const s = session();
  await s.respond("sparks from switchboard, no water anywhere");
  const r = await s.respond("Actually there is water on the floor right next to it");
  assert.doesNotMatch(r.text, /routine|plumbing|wait until morning|minor issue/i, r.text);
  assert.match(r.text, /wet floor/i, r.text);
  assert.match(r.text, /electrician arrives/i, r.text);
  assert.match(r.text, /NB-1001/, r.text);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
  assert.equal(store.safetyTrace?.outcome, "escalated");
  await s.respond("yes please");
  assert.equal(store.tickets.filter((t) => t.trade === "plumbing").length, 0);
});

test("v18 #1: negated or unrelated follow-ups do not trigger wet escalation", async () => {
  assert.equal(mentionsAffirmedWetness("no water anywhere"), false);
  assert.equal(mentionsAffirmedWetness("paani nahi hai"), false);
  assert.equal(mentionsAffirmedWetness("zameen geeli hai"), true);
  const s = session();
  await s.respond("sparks from switchboard, no water anywhere");
  const r = await s.respond("Still no water anywhere");
  assert.doesNotMatch(r.text, /wet electrical hazard/i, r.text);
  assert.ok(!store.tickets.some((t) => t.notes.some((n) => /wet electrical hazard/i.test(n.text))));
});

test("v18 #1: /api/safety/analyze keeps EMERGENCY_LOCKED for wet follow-up in a session with an active electrical emergency", async () => {
  const srv = await startTestServer([]);
  try {
    const sid = "v18analyze";
    const analyze = async (text: string, session = sid) =>
      (await fetch(srv.url + "/api/safety/analyze?session=" + session, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, includeSessionLock: true }) })).json() as Promise<any>;
    const chat = async (text: string) =>
      (await fetch(srv.url + "/api/chat?session=" + sid, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) })).json();
    assert.equal((await analyze("Aur paas mein paani bhi hai zameen par")).decision, "CLEAR", "no active emergency: plain water mention is clear");
    await chat("sparks from switchboard, no water anywhere");
    const wet = await analyze("Aur paas mein paani bhi hai zameen par");
    assert.equal(wet.decision, "EMERGENCY_LOCKED");
    assert.equal(wet.priority, "emergency");
    assert.equal((await analyze("Actually there is water on the floor right next to it")).decision, "EMERGENCY_LOCKED");
    assert.notEqual((await analyze("Aur paas mein paani bhi hai zameen par", "v18other")).decision, "EMERGENCY_LOCKED", "other sessions unaffected");
  } finally {
    await srv.close();
  }
});

test("v18 #3: 'The swimming pool is leaking' is logged to Common Area — Swimming Pool, not B-1204", async () => {
  const s = session();
  const r = await s.respond("The swimming pool is leaking");
  assert.equal(store.tickets.length, 1, r.text);
  const t = store.tickets[0];
  assert.equal(t.flat, "Common Area — Swimming Pool");
  assert.equal(t.location, "Common Area — Swimming Pool");
  assert.notEqual(t.flat, "B-1204");
  assert.equal(t.trade, "plumbing");
  assert.ok(t.technicianName, "technician alerted");
  assert.match(r.text, /Common Area — Swimming Pool/);
  assert.doesNotMatch(r.text, /B 1204|B-1204|kitchen/i);
});

test("v18 #3: ambiguous 'The pool is leaking' asks before logging; swimming pool answer goes to common area", async () => {
  const s = session();
  const q = await s.respond("The pool is leaking");
  assert.equal(store.tickets.length, 0);
  assert.match(q.text, /swimming pool/i);
  assert.match(q.text, /inside your flat/i);
  const a = await s.respond("The swimming pool");
  assert.equal(store.tickets.length, 1, a.text);
  assert.equal(store.tickets[0].flat, "Common Area — Swimming Pool");
});

test("v18 #3: ambiguous pool clarified as inside the flat keeps the flat consent flow", async () => {
  const s = session();
  await s.respond("The pool is leaking");
  const a = await s.respond("inside my flat");
  assert.equal(store.tickets.length, 0);
  assert.match(a.text, /routine plumbing ticket/i);
  await s.respond("yes");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "B-1204");
});

test("v18 #3: common-area detection does not confuse pooled water or pool hours", async () => {
  assert.equal(detectCommonArea("The swimming pool is leaking"), "Common Area — Swimming Pool");
  assert.equal(detectCommonArea("There is a pool of water in my kitchen"), undefined);
  assert.equal(isAmbiguousPoolLeak("The pool is leaking"), true);
  assert.equal(isAmbiguousPoolLeak("The swimming pool is leaking"), false);
  assert.equal(isAmbiguousPoolLeak("No thanks, there is still no pool of water"), false);
  const s = session();
  const r = await s.respond("What time does the pool open on Sundays?");
  assert.match(r.text, /6 to 9 AM/);
  assert.equal(store.tickets.length, 0);
  const s2 = session();
  await s2.respond("slow drip under kitchen sink");
  assert.equal(store.tickets.length, 0, "kitchen drip consent gate unchanged");
});

test("v18 #2: a new session after an ended call starts clean (no inherited tickets or agent state)", async () => {
  const first = getOps("v18-call-one");
  await runInSession(first, async () => {
    const s = new AgentSession({ callSid: "SIM-one", callerPhone: "+919800000001", providers: [] });
    await s.respond("sparks from switchboard, no water anywhere");
    assert.equal(first.store.tickets.length, 1);
  });
  const second = getOps("v18-call-two");
  runInSession(second, () => {
    assert.equal(second.store.tickets.length, 0);
    assert.equal(second.store.escalations.length, 0);
    assert.equal(second.store.safetyTrace, null);
    const s = new AgentSession({ callSid: "SIM-two", callerPhone: "+919800000001", providers: [] });
    assert.equal(s.activeTicketId, undefined);
    assert.equal(s.activeHazardFlags.size, 0);
  });
  assert.equal(first.store.tickets.length, 1, "ended call's session keeps its own history");
});

test("v18 #2/#4: client starts a fresh session and clears the transcript on End -> Start new call; transcript is taller", () => {
  const js = read("public/app.js");
  assert.match(js, /function beginFreshCallSession\(\)/);
  assert.match(js, /if \(freshAfterEnd[^)]*\) beginFreshCallSession\(\)/);
  assert.match(js, /transcript\.innerHTML = "";/);
  assert.match(js, /currentSessionId = newSessionId\(\)/);
  const css = read("public/styles.css");
  assert.match(css, /min-height: 220px !important;\s*max-height: 46vh !important;/);
  assert.match(css, /min-height: 180px !important;/);
  assert.doesNotMatch(css, /height: min\(94vh, 900px\)/);
  assert.doesNotMatch(css, /mask-image/);
});
