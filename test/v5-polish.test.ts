import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AgentSession, LOCKOUT_ID_REPLY_EN } from "../src/agent.ts";
import { analyzeSafety, detectSafety } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { LOCKOUT_ID_NOTE } from "../src/tools.ts";
import { startTestServer, RelayClient } from "./helpers.ts";

beforeEach(() => store.reset());

test("v5: known caller lockout includes photo-ID / resident-registry verification in reply and ticket", async () => {
  for (const phone of ["+919800000001", "+919800000003"]) {
    store.reset();
    const a = new AgentSession({ callSid: "CA-v5-lock", callerPhone: phone, providers: [] });
    const chunks: string[] = [];
    const reply = await a.respond("The bedroom door lock is jammed, I'm locked out.", undefined, { onChunk: (c: string) => { chunks.push(c); } });
    assert.equal(store.tickets.length, 1);
    assert.equal(store.tickets[0].technicianName, "Ravi");
    assert.equal(store.tickets[0].notes.filter((n) => n.text === LOCKOUT_ID_NOTE).length, 1);
    if (phone === "+919800000001") {
      assert.ok(reply.text.includes(LOCKOUT_ID_REPLY_EN), reply.text);
      assert.ok(chunks.join("").includes(LOCKOUT_ID_REPLY_EN));
    } else {
      assert.match(reply.text, /फोटो पहचान पत्र/);
      assert.match(reply.text, /निवासी रजिस्टर/);
    }
  }
});

test("v5: lockout merged into an existing carpentry ticket still requires ID verification", async () => {
  const a = new AgentSession({ callSid: "CA-v5-merge", callerPhone: "+919800000001", providers: [] });
  await a.respond("The bedroom door hinge is broken.");
  assert.equal(store.tickets[0].notes.some((n) => n.text === LOCKOUT_ID_NOTE), false);
  const reply = await a.respond("I'm locked out now.");
  assert.match(reply.text, /photo ID/i);
  assert.ok(store.tickets.some((t) => t.notes.some((n) => n.text === LOCKOUT_ID_NOTE)));
});

test("v5: no leak and nobody trapped are negated; acknowledgements pruned; duplicate clauses deduped", () => {
  for (const text of ["no leak", "nobody trapped", "no one trapped"]) {
    const a = analyzeSafety(text);
    assert.equal(a.clauses.length, 1, text);
    assert.equal(a.clauses[0].status, "negated", text);
  }
  for (const text of ["yes", "no", "ok", "okay", "haan", "ji", "thanks", "thank you", "Yes!", "Haan."]) {
    assert.deepEqual(analyzeSafety(text).clauses, [], text);
  }
  const mixed = analyzeSafety("Yes, I smell gas. I smell gas! Haan, no smoke. No smoke.");
  assert.equal(mixed.outcome, "escalated");
  assert.deepEqual(mixed.clauses.map((c) => [c.text, c.status]), [
    ["I smell gas", "hazard"],
    ["no smoke", "negated"],
  ]);
  assert.ok(detectSafety("I smell gas").length > 0);
});

test("v5: acknowledgement-only turn preserves the previous safety audit", async () => {
  const a = new AgentSession({ callSid: "CA-v5-ack", callerPhone: "+919800000001", providers: [] });
  await a.respond("no leak");
  const before = store.snapshot();
  await a.respond("Haan");
  assert.equal(store.snapshot().safetyHistory.length, before.safetyHistory.length);
  assert.equal(store.snapshot().safetyTrace?.utterance, "no leak");
});

test("v5: English status questions switch back to English except for Sunita", async () => {
  for (const q of ["What's the status?", "What’s the status?", "Status?", "Any update?", "Where is my plumber?"]) {
    store.reset();
    const a = new AgentSession({ callSid: "CA-v5-lang", callerPhone: "+919800000001", providers: [] });
    await a.respond("मेरे बाथरूम में पानी लीक हो रहा है।");
    assert.equal(a.language, "hi-IN");
    const r = await a.respond(q, "hi-IN");
    assert.equal(r.language, "en-IN", q);
    assert.doesNotMatch(r.text, /[\u0900-\u097F]/, q);
  }
  store.reset();
  const s = new AgentSession({ callSid: "CA-v5-sunita", callerPhone: "+919800000003", providers: [] });
  await s.respond("मेरे बाथरूम में पानी लीक हो रहा है।");
  assert.equal((await s.respond("What's the status?")).language, "hi-IN");
});

test("v5: a new call clears the previous call's safety trace before greeting", async () => {
  const srv = await startTestServer();
  const clients: RelayClient[] = [];
  try {
    const base = srv.url.replace("http", "ws") + "/sim?session=v5-new-call";
    const get = async () => await (await fetch(srv.url + "/api/state?session=v5-new-call")).json() as any;
    const first = new RelayClient(base); clients.push(first);
    await first.open();
    let greeting = first.nextReply();
    await first.setup("+919800000001", { callSid: "SIM-first" });
    await greeting;
    await first.say("I can smell gas in the kitchen.");
    assert.equal((await get()).safetyTrace.outcome, "escalated");

    const second = new RelayClient(base); clients.push(second);
    await second.open();
    greeting = second.nextReply();
    await second.setup("+919800000001", { callSid: "SIM-second" });
    await greeting;
    const fresh = await get();
    assert.equal(fresh.safetyTrace, null);
    assert.deepEqual(fresh.safetyHistory, []);
    await second.say("no leak");
    assert.equal((await get()).safetyTrace.callSid, "SIM-second");
  } finally {
    for (const c of clients) c.close();
    await srv.close();
  }
});
