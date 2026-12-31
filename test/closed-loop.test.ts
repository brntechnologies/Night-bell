import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { store } from "../src/store.ts";
import { runTool } from "../src/tools.ts";
import { applyAck, ackTimersEnabled } from "../src/dispatch.ts";
import { AgentSession } from "../src/agent.ts";
import { startTestServer, RelayClient, sleep } from "./helpers.ts";

beforeEach(() => store.reset());
afterEach(() => { store.reset(); delete process.env.ACK_TIMEOUT_MS; });

function dispatchLeak(callSid = "CA-loop") {
  const ctx = { callSid };
  const t = runTool("create_ticket", { flat: "B-1204", issue: "Water leaking under the kitchen sink", trade: "plumbing" }, ctx);
  const id = String(t.data.ticket_id);
  runTool("dispatch_technician", { ticket_id: id }, ctx);
  return store.findTicket(id)!;
}

test("closed loop: dispatch starts pending_ack with deadline and history", () => {
  const t = dispatchLeak();
  assert.equal(t.technicianName, "Manjunath");
  assert.equal(t.ackStatus, "pending_ack");
  assert.equal(t.callbackStatus, "none");
  assert.ok(t.ackRequestedAt && t.ackDeadlineAt);
  assert.ok((t.ackDeadlineMs ?? 0) > Date.now());
  assert.equal(t.ackHistory?.[0].event, "dispatch_requested");
  assert.equal(t.outboundCall, "simulated");
  assert.equal(ackTimersEnabled(), false, "timers stay off under node --test");
});

test("closed loop: accept marks en_route and sends the resident callback", () => {
  const t = dispatchLeak();
  const r = applyAck(t.id, "accept", "dashboard");
  assert.equal(r.outcome, "accepted");
  assert.equal(t.ackStatus, "accepted");
  assert.equal(t.status, "en_route");
  assert.equal(t.callbackStatus, "sent");
  assert.equal(t.callbackMessage, "Manjunath accepted ticket " + t.id + " and is on the way, ETA 20 minutes.");
  assert.equal(store.ackTimers.size, 0);
});

test("closed loop: decline re-routes to the backup technician, second decline escalates to the Night Supervisor", () => {
  const t = dispatchLeak();
  const first = applyAck(t.id, "decline");
  assert.equal(first.outcome, "redispatched_backup");
  assert.match(t.technicianName ?? "", /Farhan/);
  assert.equal(t.ackStatus, "pending_ack");
  assert.equal(store.technicians.find((x) => x.id === "T1")!.busy, false);
  const second = applyAck(t.id, "decline");
  assert.equal(second.outcome, "escalated_supervisor");
  assert.equal(t.ackStatus, "escalated_supervisor");
  assert.equal(t.escalatedTo, "Night supervisor");
  assert.equal(t.callbackStatus, "sent");
  assert.match(t.callbackMessage ?? "", /Night Supervisor has taken over/);
  assert.ok(store.escalations.some((e) => e.ticketId === t.id));
});

test("closed loop: timeout escalates to backup, then supervisor; carpentry without backup goes straight to supervisor", () => {
  const t = dispatchLeak();
  assert.equal(applyAck(t.id, "timeout", "timer").outcome, "redispatched_backup");
  assert.equal(applyAck(t.id, "timeout", "timer").outcome, "escalated_supervisor");
  assert.equal(t.callbackStatus, "sent");

  store.reset();
  const ctx = { callSid: "CA-carp" };
  const c = runTool("create_ticket", { flat: "B-0505", issue: "window hinge broken", trade: "carpentry" }, ctx);
  runTool("dispatch_technician", { ticket_id: c.data.ticket_id }, ctx);
  const ct = store.findTicket(String(c.data.ticket_id))!;
  assert.equal(applyAck(ct.id, "decline").outcome, "escalated_supervisor");
});

test("closed loop: cancelled tickets close the loop and reject later acknowledgements", () => {
  const t = dispatchLeak();
  runTool("cancel_ticket", { ticket_id: t.id, reason: "fixed" }, { callSid: "CA-loop" });
  assert.equal(t.ackStatus, undefined);
  assert.equal(applyAck(t.id, "accept").ok, false);
});

test("closed loop: live timer fires the timeout escalation and reset clears timers", async () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.ACK_TIMEOUT_MS = "40";
  try {
    const t = dispatchLeak();
    assert.equal(store.ackTimers.size, 1);
    await sleep(70);
    assert.match(t.technicianName ?? "", /Farhan/, "timeout re-routes to the backup");
    assert.equal(t.ackStatus, "pending_ack", "backup is now awaiting acknowledgement");
    await sleep(90);
    assert.equal(t.ackStatus, "escalated_supervisor", "backup timeout escalates to the Night Supervisor");
    assert.equal(t.callbackStatus, "sent");
    store.reset();
    assert.equal(store.ackTimers.size, 0);
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
});

test("closed loop: REST ack endpoint and Twilio technician webhooks", async () => {
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919800000001");
    await c.nextReply();
    await c.say("Water is leaking from my bathroom tap.");
    await c.say("Yes, please log it");
    await sleep(30);
    let state = await (await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json() as any;
    const id = state.tickets[0].id;
    assert.equal(state.tickets[0].ackStatus, "pending_ack");

    const twiml = await (await fetch(srv.url + "/twilio/tech-ack-twiml?ticketId=" + id, { method: "POST" })).text();
    assert.match(twiml, /<Gather numDigits="1"[^>]*action="\/twilio\/tech-ack\?ticketId=NB-1001(?:&amp;attemptId=[^"&]+)?(?:&amp;techId=[^"&]+)?"/);
    assert.match(twiml, /NightBell dispatch for flat B 1204: plumbing issue: Water is leaking from my bathroom tap\. Press 1 to accept, or 2 to decline\./);

    const decline = await (await fetch(srv.url + "/twilio/tech-ack?ticketId=" + id, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "Digits=2" })).text();
    assert.match(decline, /declined/);
    state = await (await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json() as any;
    assert.match(state.tickets[0].technicianName, /Farhan/);

    const bad = await fetch(srv.url + "/api/tickets/" + id + "/ack?session=default", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") }, body: JSON.stringify({ action: "dance" }) });
    assert.equal(bad.status, 400);

    const accept = await fetch(srv.url + "/api/tickets/" + id + "/ack?session=default", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") }, body: JSON.stringify({ action: "accept" }) });
    const body = await accept.json() as any;
    assert.equal(accept.status, 200);
    assert.equal(body.ticket.ackStatus, "accepted");
    assert.equal(body.ticket.status, "en_route");
    assert.equal(body.ticket.callbackStatus, "sent");

    const missing = await fetch(srv.url + "/api/tickets/NB-9999/ack?session=default", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") }, body: JSON.stringify({ action: "accept" }) });
    assert.equal(missing.status, 404);

    // No keypad input on the outbound call is treated as a timeout.
    const c2setup = await fetch(srv.url + "/api/reset?session=default", { method: "POST", headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } });
    assert.equal(c2setup.status, 200);
    c.close();
  } finally {
    await srv.close();
  }
});

test("closed loop: Twilio no-input posts a timeout", async () => {
  const srv = await startTestServer([]);
  try {
    const ctx = { callSid: "CA-tw" };
    const t = runTool("create_ticket", { flat: "B-1204", issue: "tap leaking", trade: "plumbing" }, ctx);
    runTool("dispatch_technician", { ticket_id: t.data.ticket_id }, ctx);
    const xml = await (await fetch(srv.url + "/twilio/tech-ack?ticketId=" + t.data.ticket_id, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "" })).text();
    assert.match(xml, /No response received/);
    assert.match(store.findTicket(String(t.data.ticket_id))!.technicianName ?? "", /Farhan/);
  } finally {
    await srv.close();
  }
});

test("mid-sentence escalation: sink leak then 'water reaching the electrical switchboard' escalates and links the earlier ticket", async () => {
  const a = new AgentSession({ callSid: "CA-mid", callerPhone: "+919800000001", providers: [] });
  await a.respond("Water is leaking under my kitchen sink");
  await a.respond("Yes, please log it");
  assert.equal(store.tickets.length, 1);
  const reply = await a.respond("Wait, water is reaching the electrical switchboard!");
  assert.match(reply.text, /electrical hazard/i);
  assert.match(reply.text, /MCB/);
  assert.match(reply.text, /upgraded your earlier ticket NB-1001/i);
  assert.equal(reply.engine, "safety-guardrail");
  const emergency = store.tickets.find((t) => t.priority === "emergency");
  assert.ok(emergency);
  assert.equal(emergency!.status, "escalated");
  assert.equal(emergency!.emergencyType, "electrical_hazard");
  assert.ok(store.escalations.some((e) => e.ticketId === emergency!.id));
  const routine = store.findTicket("NB-1001")!;
  assert.ok(routine.notes.some((n) => /Upgraded: caller reported electrical hazard/.test(n.text)));
  assert.equal(store.safetyTrace?.outcome, "escalated");
});
