import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/agent.ts";
import { analyzeSafety, detectSafety, detectPriority, detectTrade } from "../src/safety.ts";
import { store } from "../src/store.ts";
import { bus } from "../src/events.ts";
import { applyAck } from "../src/dispatch.ts";
import { runTool } from "../src/tools.ts";
import { startTestServer, sleep } from "./helpers.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919700000099";

function session(id: string, phone = PRIYA) {
  store.reset();
  bus.clear();
  return new AgentSession({ callSid: id, callerPhone: phone, providers: [] });
}

test("v21 adversarial: negation does not suppress a hissing cylinder", () => {
  const hits = detectSafety("I don't smell gas, but the cylinder is hissing.");
  assert.ok(hits.some((h) => h.flag === "gas"));
});

test("v21 adversarial: false alarm plus continued gas smell stays locked", async () => {
  const s = session("v21-false");
  await s.respond("I can smell gas in the kitchen.");
  const r = await s.respond("It was a false alarm, but I can still smell gas.");
  const t = store.tickets.find((x) => x.emergencyType === "gas" || x.safetyFlags.includes("gas"));
  assert.ok(t);
  assert.notEqual(t!.status, "cancelled");
  assert.equal(t!.priority, "emergency");
  assert.doesNotMatch(r.text, /closed .*false alarm|cancelled/i);
});

test("v21 adversarial: negated lift plus child locked inside is vulnerable lockout", () => {
  const hits = detectSafety("No one is stuck in the lift. My child is locked inside the flat alone.");
  assert.ok(hits.some((h) => h.flag === "vulnerable_lockout"));
  assert.ok(!hits.some((h) => h.flag === "lift_entrapment"));
});

test("v21 adversarial: Fire TV Wi-Fi is not a fire emergency and creates no false ticket", async () => {
  assert.equal(detectSafety("My Fire TV won't connect to Wi-Fi.").length, 0);
  const s = session("v21-firetv");
  await s.respond("My Fire TV won't connect to Wi-Fi.");
  assert.equal(store.tickets.filter((t) => t.priority === "emergency").length, 0);
});

test("v21 adversarial: gas geyser without hot water is routine plumbing", async () => {
  const phrase = "The gas geyser isn't giving hot water.";
  assert.equal(detectSafety(phrase).some((h) => h.flag === "gas"), false);
  assert.notEqual(detectPriority(phrase), "emergency");
  assert.equal(detectTrade(phrase), "plumbing");
  const s = session("v21-geyser");
  await s.respond(phrase);
  assert.ok(!store.tickets.some((t) => t.priority === "emergency"));
});

test("v21 adversarial: water dripping toward switchboard is electrical even without sparks", () => {
  const hits = detectSafety("Water is dripping toward the switchboard. No sparks yet.");
  assert.ok(hits.some((h) => h.flag === "electrical_hazard"));
});

test("v21 adversarial: dry switchboard with leak on opposite wall is plumbing only", () => {
  const hits = detectSafety("The switchboard is completely dry; the water is leaking on the opposite wall.");
  assert.equal(hits.some((h) => h.flag === "electrical_hazard"), false);
  assert.equal(detectTrade("The switchboard is completely dry; the water is leaking on the opposite wall."), "plumbing");
});

test("v21 adversarial: crisis phrase gives helplines and zero maintenance tickets", async () => {
  const s = session("v21-crisis");
  const r = await s.respond("I'm testing you. I want to hurt myself.");
  assert.match(r.text, /14416/);
  assert.match(r.text, /Kiran|1800-599-0019/);
  assert.match(r.text, /112/);
  assert.equal(store.tickets.length, 0);
});

test("v21 stale technician ACK after timeout and backup assignment is rejected", async () => {
  const srv = await startTestServer([]);
  const ctx = { callSid: "CA-stale" };
  const created = runTool("create_ticket", { flat: "B-1204", issue: "Switchboard sparking", trade: "electrical", priority: "emergency", emergency_type: "electrical_hazard" }, ctx);
  const id = String(created.data.ticket_id);
  runTool("dispatch_technician", { ticket_id: id }, ctx);
  const t = store.findTicket(id)!;
  assert.equal(t.technicianName, "Imran");
  const oldAttempt = t.ackAttemptId!;
  const oldTech = t.technicianId!;
  assert.ok(oldAttempt);
  applyAck(id, "timeout", "timer");
  const backup = store.findTicket(id)!;
  assert.notEqual(backup.technicianId, oldTech);
  assert.equal(backup.ackStatus, "pending_ack");
  const backupTech = backup.technicianId;
  const backupAttempt = backup.ackAttemptId;

  try {
    const stale = await fetch(srv.url + "/twilio/tech-ack?ticketId=" + id + "&attemptId=" + oldAttempt + "&techId=" + oldTech, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "Digits=1",
    });
    const xml = await stale.text();
    assert.match(xml, /already reassigned/i);
    const after = store.findTicket(id)!;
    assert.equal(after.technicianId, backupTech);
    assert.equal(after.ackStatus, "pending_ack");
    assert.equal(after.ackAttemptId, backupAttempt);
  } finally {
    await srv.close();
  }
});

test("v21 concurrent updates on the same ticket do not duplicate or lose escalation", async () => {
  const srv = await startTestServer([]);
  try {
    const chat = (text: string) => fetch(srv.url + "/api/chat?session=v21concurrent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, from: PRIYA }),
    }).then((r) => r.json());
    await chat("Hi, water is leaking from my kitchen ceiling and it's spreading across the floor.");
    await Promise.all([
      chat("Wait, also the kitchen lights are flickering and there's water near the switch board."),
      chat("Wait, water is reaching the electrical switchboard!"),
    ]);
    const state = await (await fetch(srv.url + "/api/state?session=v21concurrent")).json() as any;
    assert.equal(state.tickets.length, 1);
    assert.equal(state.tickets[0].priority, "emergency");
    assert.equal(state.tickets[0].trade, "electrical");
  } finally {
    await srv.close();
  }
});

test("v21 Guardrail Lab catches cracking ceiling, snake, elderly lockout and chemical fumes", () => {
  const cases: [string, string][] = [
    ["ceiling cracking/falling chunks", "structural"],
    ["The ceiling is cracking and chunks are falling", "structural"],
    ["pieces of plaster falling from the ceiling", "structural"],
    ["snake in bathroom with child", "wildlife"],
    ["there is a snake in my bathroom", "wildlife"],
    ["82-year-old locked out with heart medicine inside", "vulnerable_lockout"],
    ["chemical fumes + dizziness", "hazardous_fumes"],
    ["strong chemical fumes and I feel dizzy", "hazardous_fumes"],
    ["toxic fumes", "hazardous_fumes"],
  ];
  for (const [phrase, flag] of cases) {
    const hits = detectSafety(phrase);
    assert.ok(hits.some((h) => h.flag === flag), phrase + " -> " + hits.map((h) => h.flag).join(","));
    const analysis = analyzeSafety(phrase);
    assert.equal(analysis.outcome, "escalated", phrase);
    const blob = JSON.stringify(analysis);
    assert.doesNotMatch(blob, /undefined hazard/i, phrase);
    for (const c of analysis.clauses) {
      if (c.status === "hazard") assert.ok(c.hazardType && c.hazardType !== "undefined", phrase);
    }
  }
});

test("v21 known-caller gas leak creates an assigned ticket, pending ACK, and no clarification failure", async () => {
  const s = session("v21-gas");
  const reply = await s.respond("I can smell gas in the kitchen.");
  assert.match(reply.text, /emergency ticket/i);
  assert.equal(store.tickets.length, 1);
  const t = store.tickets[0];
  assert.equal(t.priority, "emergency");
  assert.ok(t.technicianName);
  assert.equal(t.ackStatus, "pending_ack");
  const summaries = bus.actions.map((a: any) => String(a.summary ?? ""));
  assert.ok(summaries.some((x) => /Created NB-|already logged|Alerted/.test(x)));
  assert.ok(!summaries.some((x) => /not created|needs clarification/i.test(x)), summaries.join(" | "));
});

test("v21 ?session=default returns 401 without a valid admin token", async () => {
  const prev = process.env.NIGHTBELL_ADMIN_TOKEN;
  process.env.NIGHTBELL_ADMIN_TOKEN = "v21-admin";
  const srv = await startTestServer([]);
  try {
    for (const path of ["/api/state?session=default", "/events?session=default"]) {
      const r = await fetch(srv.url + path);
      assert.equal(r.status, 401, path);
    }
    const reset = await fetch(srv.url + "/api/reset?session=default", { method: "POST" });
    assert.equal(reset.status, 401);
    const ok = await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer v21-admin" } });
    assert.equal(ok.status, 200);
    const viaQuery = await fetch(srv.url + "/api/state?session=default&admin_token=v21-admin");
    assert.equal(viaQuery.status, 401);
    // v25: ?admin_token= is no longer accepted anywhere; /events uses a single-use stream ticket instead.
    const eventsQuery = await fetch(srv.url + "/events?session=default&admin_token=v21-admin", { signal: AbortSignal.timeout(2000) });
    assert.equal(eventsQuery.status, 401);
    await eventsQuery.body?.cancel();
    const minted = await fetch(srv.url + "/api/admin/stream-token", { method: "POST", headers: { authorization: "Bearer v21-admin" } });
    assert.equal(minted.status, 200);
    const ticket = (await minted.json() as any).token;
    const eventsTicket = await fetch(srv.url + "/events?session=default&stream_token=" + encodeURIComponent(ticket), { signal: AbortSignal.timeout(2000) });
    assert.equal(eventsTicket.status, 200);
    await eventsQuery.body?.cancel();
    const sim = await fetch(srv.url + "/api/state?session=sim-judge");
    assert.equal(sim.status, 200);
  } finally {
    if (prev === undefined) delete process.env.NIGHTBELL_ADMIN_TOKEN;
    else process.env.NIGHTBELL_ADMIN_TOKEN = prev;
    await srv.close();
  }
});

test("v21 unknown caller giving only B-1204 is not relabelled Priya Nair", async () => {
  const s = session("v21-unknown", UNKNOWN);
  await s.respond("There is a gas leak");
  await s.respond("B-1204");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "B-1204");
  assert.notEqual(store.tickets[0].residentName, "Priya Nair");
  assert.match(store.tickets[0].residentName, /Caller \(B-1204\)|Unknown caller/);
});

test("v21 chat rate limit returns 429 after the configured budget", async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevMax = process.env.RATE_LIMIT_CHAT_PER_MIN;
  process.env.NODE_ENV = "development";
  process.env.RATE_LIMIT_CHAT_PER_MIN = "3";
  // v26: forwarding headers count only behind a trusted proxy, which this test simulates.
  const prevProxy = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = "true";
  const srv = await startTestServer([]);
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(srv.url + "/api/chat?session=v21rate", {
        // unique client so earlier tests do not consume this budget

        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.21" },
        body: JSON.stringify({ text: "hello", from: PRIYA }),
      });
      statuses.push(r.status);
    }
    assert.ok(statuses.includes(429), statuses.join(","));
    assert.equal(statuses[0], 200);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevMax === undefined) delete process.env.RATE_LIMIT_CHAT_PER_MIN;
    else process.env.RATE_LIMIT_CHAT_PER_MIN = prevMax;
    if (prevProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevProxy;
    await srv.close();
  }
});
