import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { AgentSession } from "../src/agent.ts";
import { communityQuestion, lookupKnowledge, mentionsSwimmingPool, secondaryKnowledgeQuestions, topicQuestion } from "../src/knowledge.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";
import { bus } from "../src/events.ts";

function session() {
  store.reset();
  return new AgentSession({ callSid: "v16-" + Math.random(), callerPhone: "+919800000001", providers: [] });
}
const poolHours = /swimming.pool|पूल|6 to 9 AM|4 to 8 PM|6 से 9/i;
function assertPoolHours(text: string) {
  assert.match(text, /pool/i, text);
  assert.match(text, /6(?:\s*-\s*|\s+to\s+)9\s*AM/i, text);
  assert.match(text, /4(?:\s*-\s*|\s+to\s+)8\s*PM/i, text);
}

test("v16: declining consent with a pool-of-water statement does not append swimming pool hours", async () => {
  const s = session();
  await s.respond("The kitchen tap is dripping slowly, no flooding");
  const r = await s.respond("No thanks, there is still no pool of water");
  assert.match(r.text, /won't log a ticket/i);
  assert.doesNotMatch(r.text, poolHours);
  assert.equal(store.tickets.length, 0);
  assert.equal(Boolean(r.endCall), false);
});

test("v16: cancelling a nonexistent ticket with a water-status statement preserves other tickets", async () => {
  const s = session();
  await s.respond("Please log a ticket for my kitchen drip");
  const before = JSON.stringify(store.tickets);
  const r = await s.respond("Cancel NB-9999, the pool of water is gone");
  assert.match(r.text, /NB-9999 was not found/);
  assert.doesNotMatch(r.text, poolHours);
  assert.equal(JSON.stringify(store.tickets), before);
});

test("v16: genuine swimming pool questions still return opening hours", async () => {
  let s = session();
  const direct = await s.respond("What time does the pool open Sundays?");
  assertPoolHours(direct.text);
  assert.equal(store.tickets.length, 0);

  s = session();
  await s.respond("slow drip under kitchen sink");
  assertPoolHours((await s.respond("No thanks. What time does the pool open Sundays?")).text);

  s = session();
  assertPoolHours((await s.respond("Cancel NB-9999, and what time does the pool open on Sundays?")).text);
  assertPoolHours((await s.respond("Cancel NB-9999, the pool of water is gone, but what time does the pool open on Sundays?")).text);

  for (const phrase of ["swimming pool", "pool hours", "pool timing", "pool open", "pool close", "pool on Sunday", "pool?"]) {
    assert.equal(secondaryKnowledgeQuestions("Cancel NB-9999, " + phrase).length, 1, phrase);
  }
});

test("v16: water accumulation idioms and maintenance statements are separate from amenity questions", async () => {
  for (const phrase of [
    "There is a pool of water",
    "Water is pooling",
    "water pool",
    "water pooling",
    "The water is pooling on the kitchen floor",
    "pool near the sink",
    "pool under the sink",
    "pool in the balcony",
    "pooling in bathroom",
    "The puddle is gone",
    "There is a small pool of water?",
  ]) {
    assert.equal(mentionsSwimmingPool(phrase), false, phrase);
    const ids = [
      ...lookupKnowledge(phrase).map(m => m.topic.id),
      communityQuestion(phrase)?.topic.id,
      topicQuestion(phrase)?.topic.id,
      ...secondaryKnowledgeQuestions("Cancel NB-9999, " + phrase).map(m => m.match.topic.id),
    ];
    assert.equal(ids.some(id => id === "amenities" || id === "amenity-timings"), false, phrase + ": " + ids.join(","));
  }

  for (const statement of [
    "the pool of water is gone",
    "water pooling has stopped",
    "the puddle near the sink is gone",
    "the sink is still dripping",
    "the gym is closed",
    "I went to the pool",
  ]) {
    const s = session();
    const r = await s.respond("Cancel NB-9999, " + statement);
    assert.doesNotMatch(r.text, /swimming pool|gym is open/i, statement + " => " + r.text);
    assert.deepEqual(secondaryKnowledgeQuestions("Cancel NB-9999, " + statement), [], statement);
  }
});

test("v16: emergency transcript pill is literal before ACK and changes to dispatched only after Accept", async () => {
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const start = js.indexOf("  function emergencyAckPillText(e) {");
  const end = js.indexOf("  function handle(e) {", start);
  assert.ok(start >= 0 && end > start);
  const context: any = { lastState: null };
  vm.createContext(context);
  vm.runInContext(js.slice(start, end) + "\nthis.format = emergencyAckPillText;", context);

  const events: any[] = [];
  const off = bus.on((e: any) => { if (e.type === "ticket_ack") events.push(e); });
  try {
    const s = session();
    await s.respond("The sparking hasn't stopped.");
    const t = store.tickets[0];
    assert.equal(t.priority, "emergency");
    const pending = events.find(e => e.event === "dispatch_requested");
    assert.ok(pending);
    assert.equal(context.format(pending), "Emergency alert sent · awaiting ACK from Imran");
    assert.match(pending.message, /^Emergency alert sent · awaiting ACK from Imran/);
    assert.doesNotMatch(pending.message, /dispatched|en route/i);
    assert.equal(context.format({ ...pending, event: "accepted" }), null);

    assert.equal(applyAck(t.id, "accept", "dashboard").ok, true);
    const accepted = events.find(e => e.event === "accepted");
    assert.ok(accepted);
    assert.equal(context.format(accepted), "Emergency dispatched · Imran en route");
    assert.match(accepted.message, /^Emergency dispatched · Imran en route/);

    events.length = 0;
    const routine = session();
    await routine.respond("Please log a ticket for my kitchen drip");
    const routinePending = events.find(e => e.event === "dispatch_requested");
    assert.ok(routinePending);
    assert.match(routinePending.message, /^Alert sent · awaiting ACK/);
    assert.equal(context.format(routinePending), null);
  } finally {
    off();
  }
});
