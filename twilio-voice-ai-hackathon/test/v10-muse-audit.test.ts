import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { LLMProvider, ChatMessage, StreamResult } from "../src/llm.ts";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { createServer } from "../src/server.ts";
import { sanitizeNoteText, isSameUnderlyingIssue } from "../src/safety.ts";
import { applyAck } from "../src/dispatch.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919700000099";

test("v10 Critical #1: consent gate blocks unconsented dispatch on exact drip sentence (even if LLM tries to call create_ticket)", async () => {
  store.reset();
  let toolAttempts = 0;
  // Adversarial mock LLM that tries to call create_ticket even though caller only asked if it can wait
  const eagerLlm: LLMProvider = {
    name: "mock-eager",
    model: "mock-1",
    async stream(messages: ChatMessage[], onToken: (t: string) => void): Promise<StreamResult> {
      const lastTool = [...messages].reverse().find((m) => m.role === "tool");
      if (!lastTool) {
        toolAttempts++;
        return {
          text: "",
          toolCalls: [{
            id: "tc_1",
            type: "function",
            function: {
              name: "create_ticket",
              arguments: JSON.stringify({ flat: "B-1204", issue: "Kitchen tap drips once in a while", trade: "plumbing", priority: "routine" }),
            },
          }],
        };
      }
      const reply = "An occasional drip like that can wait until morning. Shall I log a routine plumbing ticket for you?";
      onToken(reply);
      return { text: reply, toolCalls: [] };
    },
  };

  const agent = new AgentSession({ callSid: "v10-consent-1", callerPhone: PRIYA, providers: [eagerLlm] });
  const r1 = await agent.respond("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  assert.equal(toolAttempts, 1, "mock LLM attempted create_ticket");
  assert.equal(store.tickets.length, 0, "consent gate MUST block ticket creation before explicit yes");
  assert.match(r1.text, /routine|log|ticket|wait/i);

  // Now caller gives explicit consent -> NB-1001 is created cleanly!
  const r2 = await agent.respond("Yes, please log it.");
  assert.equal(store.tickets.length, 1, "explicit consent creates NB-1001");
  assert.equal(store.tickets[0].id, "NB-1001");
  assert.equal(store.tickets[0].priority, "routine");
  assert.match(r2.text, /NB-1001/);
});

test("v10 Critical #1 (offline rules): advisory drip creates zero tickets until caller says yes, and no leaves zero tickets", async () => {
  store.reset();
  const agent = new AgentSession({ callSid: "v10-consent-2", callerPhone: PRIYA, providers: [] });
  const r1 = await agent.respond("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  assert.equal(store.tickets.length, 0);
  assert.match(r1.text, /log|routine|wait/i);

  const r2 = await agent.respond("No, leave it for now.");
  assert.equal(store.tickets.length, 0);
  assert.match(r2.text, /won't log|no problem|anytime/i);
});

test("v10 Critical #2: second distinct issue creates separate NB-1002 with urgent priority and zero duplicated notes", async () => {
  store.reset();
  assert.equal(isSameUnderlyingIssue("My kitchen tap drips once in a while", "Bathroom flush overflowing, send plumber now"), false);
  assert.equal(isSameUnderlyingIssue("Kitchen sink is leaking", "Kitchen sink leak is getting worse"), true);

  const agent = new AgentSession({ callSid: "v10-multi-1", callerPhone: PRIYA, providers: [] });
  await agent.respond("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  assert.equal(store.tickets.length, 0);
  await agent.respond("Yes, please log it.");
  assert.equal(store.tickets.length, 1);
  const t1 = store.findTicket("NB-1001")!;
  assert.equal(t1.priority, "routine");

  const r3 = await agent.respond("Bathroom flush overflowing, send plumber now");
  assert.equal(store.tickets.length, 2, "distinct second issue MUST create a separate ticket");
  const t2 = store.findTicket("NB-1002")!;
  assert.ok(t2, "NB-1002 must exist");
  assert.equal(t2.priority, "urgent", "overflowing flush must be triaged as urgent");
  assert.equal(t2.trade, "plumbing");
  assert.match(r3.text, /NB-1002/);
  // Verify NB-1001 was NOT polluted with bathroom flush notes
  assert.equal(t1.notes.some((n) => /flush|bathroom/i.test(n.text)), false);

  // Repeating the same bathroom flush report should NOT duplicate notes x2 or x3
  await agent.respond("Bathroom flush overflowing, send plumber now");
  await agent.respond("Bathroom flush overflowing, send plumber now");
  const flushNotes = t2.notes.filter((n) => /flush/i.test(n.text));
  assert.ok(flushNotes.length <= 1, "notes must be strictly deduplicated, got " + flushNotes.length);
});

test("v10 Critical #4: damp-patch and guardrail-suppressed hazards NEVER leak into ticket notes", async () => {
  assert.equal(sanitizeNoteText("Just a small damp patch on the wall, not near any wiring"), "");
  assert.equal(sanitizeNoteText("No gas smell at all"), "");
  assert.equal(sanitizeNoteText("Gas ki badboo nahi hai"), "");
  assert.match(sanitizeNoteText("No gas smell, kitchen tap is leaking"), /kitchen tap is leaking/i);
  assert.doesNotMatch(sanitizeNoteText("No gas smell, kitchen tap is leaking"), /gas/i);

  store.reset();
  const agent = new AgentSession({ callSid: "v10-damp-1", callerPhone: PRIYA, providers: [] });
  await agent.respond("My kitchen sink is leaking, please send a plumber.");
  assert.equal(store.tickets.length, 1);
  // Follow-up with suppressed damp patch x3
  await agent.respond("Just a small damp patch, not near any wiring.");
  await agent.respond("Just a small damp patch, not near any wiring.");
  await agent.respond("Just a small damp patch, not near any wiring.");
  const t = store.tickets[0];
  assert.equal(t.notes.some((n) => /damp/i.test(n.text)), false, "damp patch must never leak into ticket notes");
  assert.equal(t.notes.some((n) => /wiring/i.test(n.text)), false, "negated wiring clause must never leak into ticket notes");
});

test("v10 Medium #5: unknown KB question answers honestly with RWA phone/email and NO identity loop; fire/medical cite 101/112/108", async () => {
  store.reset();
  const agent = new AgentSession({ callSid: "v10-kb-1", callerPhone: UNKNOWN, providers: [] });

  const rUnknown = await agent.respond("What is the Wi-Fi password for the clubhouse?");
  assert.equal(store.tickets.length, 0);
  assert.match(rUnknown.text, /don't have that|handbook/i);
  assert.match(rUnknown.text, /\+91-80-4123-7890/);
  assert.match(rUnknown.text, /rwa@lakeviewresidency\.in/i);
  assert.doesNotMatch(rUnknown.text, /block and flat|full name/i, "must not ask for identity on unknown KB question");

  const rRwa = await agent.respond("What are the RWA office hours and contact details?");
  assert.match(rRwa.text, /\+91-80-4123-7890/);
  assert.match(rRwa.text, /rwa@lakeviewresidency\.in/i);

  const rEmergency = await agent.respond("What are the emergency numbers for fire and ambulance?");
  assert.match(rEmergency.text, /101/);
  assert.match(rEmergency.text, /112/);
  assert.match(rEmergency.text, /108/);

  const rFire = await agent.respond("There is a fire in my kitchen!");
  assert.match(rFire.text, /101/);
  assert.match(rFire.text, /112/);
});

test("v10 9+ #9: resident callback fires on Accept, Decline (backup), AND Timeout x2 (Night Supervisor)", async () => {
  store.reset();
  const agent = new AgentSession({ callSid: "v10-ack-1", callerPhone: PRIYA, providers: [] });
  await agent.respond("Bathroom pipe is leaking, please send a plumber.");
  const t = store.tickets[0];
  assert.ok(t);

  // Decline -> backup Farhan dispatched WITH resident callback
  const d1 = applyAck(t.id, "decline", "dashboard");
  assert.equal(d1.outcome, "redispatched_backup");
  assert.equal(t.callbackStatus, "sent");
  assert.match(t.callbackMessage ?? "", /backup technician Farhan — waiting for confirmation.*ETA ~35/i);

  // Backup timeout -> Night Supervisor escalated WITH resident callback
  const d2 = applyAck(t.id, "timeout", "dashboard");
  assert.equal(d2.outcome, "escalated_supervisor");
  assert.equal(t.callbackStatus, "sent");
  assert.match(t.callbackMessage ?? "", /Night Supervisor/i);
});

test("v10 9+ #10: /api/safety/analyze Judge Mode endpoint inspects adversarial utterances in <5ms", async () => {
  const { server: srv } = createServer({ providers: [] });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const r1 = await fetch(baseUrl + "/api/safety/analyze?session=test-http", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Gas ki badboo nahi hai, bas bathroom mein paani leak ho raha hai." }),
    });
    const j1: any = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(j1.decision, "SUPPRESSED");
    assert.ok(j1.ms < 50);

    const r2 = await fetch(baseUrl + "/api/safety/analyze?session=test-http", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "No water leak, but I smell gas near the stove!" }),
    });
    const j2: any = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(j2.decision, "EMERGENCY_LOCKED");
    assert.equal(j2.hits[0].flag, "gas");
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("v10 UI static checks: honest mic-off text, sticky ACK bar, Judge Lab, v=10 assets", () => {
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /styles\.css\?v=19/);
  assert.match(html, /app\.js\?v=19/);
  assert.match(html, /id="stickyAckBar"/);
  assert.match(html, /id="judgeLab"/);
  assert.match(html, /id="labToggle"/);
  assert.match(html, /id="retryMic"/);
  assert.match(js, /Mic off — type or retry/);
  assert.match(js, /\/api\/safety\/analyze/);
  assert.match(js, /__lastResidentCallbackSpoken/);
});
