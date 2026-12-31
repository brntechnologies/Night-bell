import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { analyzeSafety } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { AgentSession } from "../src/agent.ts";

beforeEach(() => { store.reset(); });

test("analyzeSafety: negated-lift trap is suppressed with 2 negated clauses", () => {
  const a = analyzeSafety("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
  assert.equal(a.outcome, "suppressed");
  const negated = a.clauses.filter((c) => c.status === "negated");
  assert.equal(negated.length, 2);
  assert.deepEqual(negated.map((c) => c.hazardType), ["lift_entrapment", "medical"]);
  assert.equal(a.clauses.filter((c) => c.status === "hazard").length, 0);
  assert.ok(a.clauses.some((c) => /door hinge broken/i.test(c.text) && c.status === "neutral"));
  assert.match(a.summary, /Suppressed 2 negated hazard clauses/);
});

test("analyzeSafety: 'no smoke, but I smell gas' escalates gas with 1 negated + 1 hazard clause", () => {
  const a = analyzeSafety("There is no smoke, but I smell gas in the kitchen");
  assert.equal(a.outcome, "escalated");
  assert.equal(a.clauses.filter((c) => c.status === "negated").length, 1);
  const hazard = a.clauses.filter((c) => c.status === "hazard");
  assert.equal(hazard.length, 1);
  assert.equal(hazard[0].hazardType, "gas");
  assert.match(a.summary, /Escalated gas from live clause/);
});

test("analyzeSafety: negated fire/gas list suppressed; routine leak is clear", () => {
  const list = analyzeSafety("There is no smoke, no fire and no gas smell. Just a damp patch on the bedroom wall.");
  assert.equal(list.outcome, "suppressed");
  assert.equal(list.clauses.filter((c) => c.status === "negated").length, 3);
  const leak = analyzeSafety("Hi, water is leaking from my kitchen ceiling.");
  assert.equal(leak.outcome, "clear");
  const power = analyzeSafety("The power trip left us with no electricity.");
  assert.equal(power.outcome, "clear", "'no electricity' is a fault, not a negated hazard");
});

test("analyzeSafety: live electrical hazard and negated wiring qualifier", () => {
  const live = analyzeSafety("Wait, also the kitchen lights are flickering and there is water near the switch.");
  assert.equal(live.outcome, "escalated");
  assert.ok(live.clauses.some((c) => c.status === "hazard" && c.hazardType === "electrical_hazard"));
  const safe = analyzeSafety("Wiring conduit is on the opposite wall, completely dry and far from the leak. Please send a plumber.");
  assert.equal(safe.outcome, "suppressed");
  assert.ok(safe.clauses.filter((c) => c.status === "negated").length >= 1);
});

test("safety trace is stored per session and included in the snapshot, cleared on reset", async () => {
  assert.equal(store.snapshot().safetyTrace, null);
  const a = new AgentSession({ callSid: "CA-why", callerPhone: "+919800000001", providers: [] });
  await a.respond("Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.");
  const snap = store.snapshot();
  assert.ok(snap.safetyTrace, "snapshot carries safetyTrace");
  assert.equal(snap.safetyTrace!.outcome, "suppressed");
  await a.respond("I can smell gas in the kitchen.");
  const snap2 = store.snapshot();
  assert.equal(snap2.safetyTrace!.outcome, "escalated");
  assert.equal(snap2.safetyHistory.length, 2);
  store.reset();
  assert.equal(store.snapshot().safetyTrace, null);
  assert.equal(store.snapshot().safetyHistory.length, 0);
});
