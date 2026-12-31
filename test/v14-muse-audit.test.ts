
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { AgentSession, cleanDisplayText } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { applyAck } from "../src/dispatch.ts";
import { sanitizePreAckReply } from "../src/ack-wording.ts";
import { runTool, type ToolContext } from "../src/tools.ts";
import { withCommunityKnowledge } from "../src/llm.ts";
import { FakeLLM, FailingLLM, startTestServer } from "./helpers.ts";

const PRIYA = "+919800000001";
const PREMATURE = /will reach|will arrive|has been dispatched|on the way|on his way|on her way|heading over|reaching in|arriving in/i;
const read = (p: string) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

function session(phone: string | undefined = PRIYA, providers: FakeLLM[] | FailingLLM[] = []) {
  store.reset();
  return new AgentSession({ callSid: "v14", callerPhone: phone, providers });
}
async function book(s: AgentSession) {
  await s.respond("slow drip under kitchen sink");
  return s.respond("Yes, please log it");
}

test("v14 #1: rules engine, fallbacks and callbacks never promise arrival before ACK", async () => {
  const s = session();
  const created = await book(s);
  assert.match(created.text, /I've logged NB-1001 and alerted Manjunath — waiting for confirmation \(typical ETA ~20 minutes once accepted\)/);
  const status = await s.respond("What's the status of my ticket?");
  for (const r of [created.text, status.text, s.latestRepeatText()]) assert.doesNotMatch(r, PREMATURE);

  const backup = applyAck("NB-1001", "decline", "dashboard");
  assert.match(backup.ticket?.callbackMessage ?? "", /alerted backup technician Farhan — waiting for confirmation/);
  assert.doesNotMatch(backup.ticket?.callbackMessage ?? "", PREMATURE);
  const accepted = applyAck("NB-1001", "accept", "dashboard");
  assert.equal(accepted.ticket?.callbackMessage, "Farhan accepted ticket NB-1001 and is on the way, ETA 35 minutes.");

  for (const phrase of [
    "I can smell gas in the kitchen.",
    "Switchboard se chingariyaan ud rahi hain, aag nahi hai",
    "मेरी किचन में गैस लीक हो रही है",
  ]) {
    const e = session();
    const r = await e.respond(phrase);
    assert.doesNotMatch(r.text, PREMATURE, phrase);
    assert.doesNotMatch(r.text, /मिनट में पहुँचेंगे/, phrase);
    assert.match(r.text, /waiting for confirmation|पुष्टि का इंतज़ार है/, phrase);
  }

  const e = session();
  await book(e);
  const upgraded = await e.respond("Wait, water is reaching the electrical switchboard!");
  assert.match(upgraded.text, /alerted Imran — waiting for confirmation/);
  assert.doesNotMatch(upgraded.text, PREMATURE);

  const f = session(PRIYA, [new FailingLLM()]);
  const fallback = await f.respond("Please log a ticket for my kitchen drip");
  assert.doesNotMatch(fallback.text, PREMATURE);
  assert.match(fallback.text, /waiting for confirmation/);
});

test("v14 #1: deterministic sanitizer rewrites LLM-shaped premature promises", async () => {
  const s = session();
  await book(s);
  const t = store.findTicket("NB-1001")!;
  const phrases = [
    "Manjunath will reach in ~10 minutes.",
    "The plumber will arrive in 20 minutes.",
    "Manjunath is on the way.",
    "He is on his way.",
    "She is on her way.",
    "Manjunath is heading over.",
    "Manjunath has been dispatched.",
    "I've dispatched Manjunath.",
    "Dispatched Manjunath to your flat.",
    "Manjunath is reaching in 10 minutes.",
    "Arriving in 15 minutes.",
    "मंजुनाथ 10 मिनट में पहुँचेंगे।",
  ];
  for (const phrase of phrases) {
    const safe = sanitizePreAckReply(phrase, [t], t, false);
    assert.match(safe, /alerted Manjunath — waiting for confirmation/, phrase + " => " + safe);
    assert.doesNotMatch(safe, PREMATURE, phrase);
    assert.doesNotMatch(safe, /dispatched Manjunath/i);
    assert.equal(sanitizePreAckReply(safe, [t], t, false), safe, "idempotent: " + safe);
  }
  assert.match(sanitizePreAckReply("Manjunath will arrive in 20 minutes.", [t], t), /typical ETA ~20 min once confirmed/);
  const safety = sanitizePreAckReply("Please leave the building immediately, Manjunath is on the way.", [t], t);
  assert.match(safety, /Please leave the building immediately/);
  assert.doesNotMatch(safety, PREMATURE);

  await s.respond("Bathroom flush overflowing, send plumber now");
  applyAck("NB-1001", "accept");
  const multi = await s.respond("What's the status of my tickets?");
  assert.match(multi.text, /NB-1001 \(plumbing, Manjunath confirmed and is on the way, ETA 20 minutes\)/);
  assert.match(multi.text, /NB-1002 \(plumbing, alerted Farhan — waiting for confirmation/);
  assert.equal(sanitizePreAckReply("Manjunath is on the way, ETA 20 minutes.", [t], t), "Manjunath is on the way, ETA 20 minutes.");
});

test("v14 #1: streaming LLM output is sanitized even before deterministic ticket completion", async () => {
  store.reset();
  const llm = new FakeLLM([() => ({ text: "Please turn off the water. Manjunath will arrive in 20 minutes. He is on his way.", toolCalls: [] })]);
  const s = new AgentSession({ callSid: "v14-llm", callerPhone: PRIYA, providers: [llm] });
  let spoken = "";
  const r = await s.respond("Please log a ticket for my kitchen drip", undefined, { onChunk: c => { spoken += c; } });
  assert.equal(store.tickets.length, 1);
  assert.ok(llm.calls > 0);
  assert.doesNotMatch(r.text, PREMATURE);
  assert.doesNotMatch(spoken, PREMATURE);
  assert.match(r.text, /waiting for confirmation/);
  assert.ok(spoken.includes(r.text), spoken);

  const existing = new FakeLLM([() => ({ text: "I've dispatched Manjunath and he is heading over.", toolCalls: [] })]);
  const s2 = new AgentSession({ callSid: "v14-llm2", callerPhone: PRIYA, providers: [existing] });
  spoken = "";
  const r2 = await s2.respond("Tell me something reassuring", undefined, { onChunk: c => { spoken += c; } });
  assert.doesNotMatch(r2.text, /dispatched Manjunath|heading over/);
  assert.doesNotMatch(spoken, /dispatched Manjunath|heading over/);
  assert.match(r2.text, /waiting for confirmation/);
});

test("v14 #1: tool outputs and prompts carry acknowledgement instructions", async () => {
  store.reset();
  const ctx: ToolContext = { callSid: "tools", flat: "B-1204" };
  const c = runTool("create_ticket", { flat: "B-1204", issue: "kitchen tap dripping", trade: "plumbing" }, ctx);
  assert.equal(c.data.ackStatus, "awaiting_ack");
  const d = runTool("dispatch_technician", { ticket_id: c.data.ticket_id }, ctx);
  assert.equal(d.data.ackStatus, "awaiting_ack");
  assert.match(String(d.data.instruction), /NEVER say/);
  const s = new AgentSession({ callSid: "prompt", callerPhone: PRIYA, providers: [] });
  assert.match(s.history[0].content ?? "", /NEVER say "will reach"/);
  const messages = withCommunityKnowledge([{ role: "system", content: "You are NightBell." }]);
  assert.match(messages[0].content ?? "", /waiting for confirmation/);
  applyAck(String(c.data.ticket_id), "accept");
  assert.equal(runTool("get_ticket_status", { ticket_id: c.data.ticket_id }, ctx).data.ackStatus, "accepted");
});

test("v14 #2a: Hindi status for awaiting ACK includes priority, trade, name and exact ACK", async () => {
  const s = session();
  await book(s);
  const r = await s.respond("Mera ticket ka status kya hai?");
  assert.match(r.text, /NB-1001 \(रूटीन, प्लंबिंग\)/);
  assert.match(r.text, /मंजुनाथ/);
  assert.ok(r.text.includes("पुष्टि का इंतज़ार है"), r.text);
  assert.doesNotMatch(r.text, /इमरजेंसी|आपातकालीन|emergency/i);
});

test("v14 #2b: Hindi status for accepted ticket includes exact confirmed status", async () => {
  const s = session();
  await book(s);
  applyAck("NB-1001", "accept");
  const r = await s.respond("मेरी टिकट का स्टेटस क्या है?");
  assert.match(r.text, /NB-1001 \(रूटीन, प्लंबिंग\)/);
  assert.match(r.text, /मंजुनाथ/);
  assert.ok(r.text.includes("पुष्टि हो चुकी है, रास्ते में हैं"), r.text);
});

test("v14 #2c: Hindi status after routine timeout never calls it an emergency", async () => {
  store.reset();
  const llm = new FakeLLM([() => ({ text: "आपकी इमरजेंसी टिकट दर्ज है।", toolCalls: [] })]);
  const s = new AgentSession({ callSid: "v14-hi", callerPhone: PRIYA, providers: [llm] });
  await book(s);
  applyAck("NB-1001", "timeout");
  const backup = await s.respond("Mera ticket ka status kya hai?");
  assert.match(backup.text, /फ़रहान/);
  applyAck("NB-1001", "timeout");
  for (const q of ["Mera ticket ka status kya hai?", "मेरी टिकट का स्टेटस क्या है?", "1"]) {
    const r = await s.respond(q);
    assert.match(r.text, /NB-1001 \(रूटीन, प्लंबिंग\)/);
    assert.ok(r.text.includes("पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है"), r.text);
    assert.doesNotMatch(r.text, /इमरजेंसी|आपातकालीन|emergency/i);
  }
});

test("v14 #2: Hindi multi-ticket status reports every active ticket and distinguishes emergencies", async () => {
  const s = session();
  await s.respond("Bathroom flush overflowing, send plumber now");
  await s.respond("I can smell gas in the kitchen.");
  const tickets = [...store.tickets].sort((a, b) => a.id.localeCompare(b.id));
  const urgent = tickets[0];
  const emergency = tickets[1];
  urgent.ackStatus = "escalated_supervisor";
  urgent.technicianName = undefined;
  emergency.ackStatus = "escalated_supervisor";
  emergency.technicianName = undefined;
  const r = await s.respond("मेरी टिकट का स्टेटस क्या है?");
  const parts = r.text.split(/(?=आपकी टिकट NB-)/);
  const u = parts.find(p => p.includes(urgent.id)) ?? "";
  const e = parts.find(p => p.includes(emergency.id)) ?? "";
  assert.match(u, /अर्जेंट/);
  assert.ok(u.includes("पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है"), r.text);
  assert.doesNotMatch(u, /इमरजेंसी|आपातकालीन|emergency/i);
  assert.ok(e.includes("आपातकालीन टिकट — नाइट सुपरवाइज़र को तुरंत अलर्ट किया गया है"), r.text);

  for (const [name, hi] of [["Manjunath","मंजुनाथ"],["Farhan","फ़रहान"],["Imran","इमरान"],["Deepak","दीपक"],["Ravi","रवि"]]) {
    urgent.technicianName = name;
    urgent.ackStatus = "pending_ack";
    const one = await s.respond("NB-" + urgent.id.slice(3) + " का स्टेटस क्या है? " + "");
    // A specific ticket status must use the proper Devanagari name.
    if (one.text.includes(urgent.id)) assert.ok(one.text.includes(hi), one.text);
  }
  const specific = await s.respond(urgent.id + " का स्टेटस क्या है?");
  assert.ok(specific.text.includes("रवि"), specific.text);
});

test("v14 #3: negated hazards still route the remaining question to community knowledge", async () => {
  for (const phone of [PRIYA, ""]) {
    const s = session(phone);
    const r = await s.respond("No fire/smoke, only asking pool Sundays");
    assert.equal(store.tickets.length, 0);
    assert.match(r.text, /Sundays.*6 to 9 AM and 4 to 8 PM/);
    assert.doesNotMatch(r.text, /which block|flat number|your name|what issue/i);
    assert.equal(r.endCall, false);
  }
  store.reset();
  const llm = new FakeLLM([() => ({ text: "Which block and flat number are you calling from?", toolCalls: [] })]);
  const s = new AgentSession({ callSid: "v14-neg", providers: [llm] });
  const r = await s.respond("No fire/smoke, only asking pool Sundays");
  assert.match(r.text, /6 to 9 AM and 4 to 8 PM/);
  assert.doesNotMatch(r.text, /flat number/i);

  await s.respond("slow drip under kitchen sink");
  const pending = await s.respond("No fire/smoke, only asking pool Sundays");
  assert.match(pending.text, /6 to 9 AM and 4 to 8 PM/);

  for (const [q, expected] of [
    ["No fire, gym timings", /gym/i],
    ["No smoke, only asking about Swiggy", /deliver|10 PM|gate/i],
    ["No gas, only asking RWA contact", /RWA|association|\+91/i],
    ["No fire, only asking about MyGate", /MyGate|visitor|intercom/i],
    ["No smoke. Hospital nearby?", /hospital/i],
  ] as const) {
    const x = session("");
    const answer = await x.respond(q);
    assert.equal(store.tickets.length, 0, q);
    assert.match(answer.text, expected, q + " => " + answer.text);
    assert.doesNotMatch(answer.text, /which block and flat/i, q);
  }
  const active = session();
  await active.respond("No fire, but the switchboard is sparking");
  assert.equal(store.tickets[0]?.priority, "emergency");
});

test("v14 #4: deterministic actions also answer a secondary community question", async () => {
  for (const existing of [false, true]) {
    const s = session();
    if (existing) await book(s);
    const r = await s.respond("Cancel NB-9999, and what time does the pool open on Sundays?");
    assert.match(r.text, /NB-9999 was not found/);
    assert.match(r.text, /6 to 9 AM and 4 to 8 PM/);
    if (existing) assert.notEqual(store.findTicket("NB-1001")!.status, "cancelled");
    const short = await s.respond("Cancel NB-9999 + pool?");
    assert.match(short.text, /NB-9999 was not found/);
    assert.match(short.text, /6 to 9 AM and 4 to 8 PM/);
  }

  const s = session();
  await book(s);
  let spoken = "";
  const status = await s.respond("What's the status of my ticket, and when does the gym open?", undefined, { onChunk: c => { spoken += c; } });
  assert.match(status.text, /NB-1001/);
  assert.match(status.text, /gym is open/i);
  assert.match(spoken, /gym is open/i);

  const cancel = await s.respond("Cancel my ticket, and where is the RWA office?");
  assert.equal(store.findTicket("NB-1001")!.status, "cancelled");
  assert.match(cancel.text, /cancelled ticket NB-1001/);
  assert.match(cancel.text, /RWA|association|office/i);

  const d = session();
  await d.respond("slow drip under kitchen sink");
  const declined = await d.respond("No thanks. What time does the pool open Sundays?");
  assert.match(declined.text, /won't log a ticket/);
  assert.match(declined.text, /6 to 9 AM and 4 to 8 PM/);
  assert.equal(declined.endCall, false);

  const h = session();
  await book(h);
  const hi = await h.respond("मेरी टिकट का स्टेटस क्या है? पूल कब खुलता है?");
  assert.match(hi.text, /पुष्टि का इंतज़ार है/);
  assert.match(hi.text, /पूल/);
});

function frontendHarness(fetchFn: (url: string, options?: any) => Promise<any>) {
  const js = read("public/app.js");
  const start = js.indexOf("  let ackGeneration = 0;");
  const end = js.indexOf("  function renderStickyAck(tickets) {", start);
  assert.ok(start >= 0 && end > start);
  const messages: string[] = [];
  const ticket = { id: "NB-1001", ackStatus: "pending_ack", dispatchAttempts: 1, technicianId: "T1", status: "dispatched" };
  const context: any = {
    fetch: fetchFn, AbortController, setTimeout, clearTimeout,
    loopBusy: new Set(), currentEpoch: 0, resetting: null,
    lastState: { tickets: [{ ...ticket }] }, sessionQuery: "?session=test",
    addSys: (m: string) => messages.push(m), refresh: async () => {},
  };
  vm.createContext(context);
  vm.runInContext(js.slice(start, end) + "\nthis.sendAck = sendAck; this.invalidateAckRequests = invalidateAckRequests;", context);
  return { context, messages, ticket };
}
const response = (data: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

test("v14 #5: dispatch UI retries a transient failure once and hides reconciled errors", async () => {
  let posts = 0;
  const h = frontendHarness(async (url, options) => {
    if (options?.method === "POST") {
      posts++;
      if (posts === 1) throw new TypeError("Failed to fetch");
      return response({ ok: true });
    }
    return response({ epoch: 0, tickets: [h.ticket] });
  });
  await h.context.sendAck("NB-1001", "timeout");
  assert.equal(posts, 2);
  assert.deepEqual(h.messages, []);

  posts = 0;
  const lost = frontendHarness(async (url, options) => {
    if (options?.method === "POST") {
      posts++;
      lost.ticket.ackStatus = "pending_ack";
      lost.ticket.dispatchAttempts = 2;
      lost.ticket.technicianId = "T7";
      throw new TypeError("Failed to fetch");
    }
    return response({ epoch: 0, tickets: [lost.ticket] });
  });
  await lost.context.sendAck("NB-1001", "timeout");
  assert.equal(posts, 1, "must not repeat a timeout that already rerouted the ticket");
  assert.deepEqual(lost.messages, []);

  let resetPosts = 0;
  const reset = frontendHarness(async () => {
    resetPosts++;
    reset.context.invalidateAckRequests();
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  });
  await reset.context.sendAck("NB-1001", "accept");
  assert.equal(resetPosts, 1);
  assert.deepEqual(reset.messages, []);

  posts = 0;
  const down = frontendHarness(async (_url, options) => {
    if (options?.method === "POST") posts++;
    throw new TypeError("Failed to fetch");
  });
  await down.context.sendAck("NB-1001", "accept");
  assert.equal(posts, 2);
  assert.equal(down.messages.length, 1);
  assert.doesNotMatch(down.messages[0], /Dispatch loop could not reach the server/);
});

test("v14 #5: server ignores a stale dashboard acknowledgement after rerouting", async () => {
  const srv = await startTestServer();
  try {
    store.reset();
    const s = new AgentSession({ callSid: "http", callerPhone: PRIYA, providers: [] });
    await book(s);
    const post = async (body: unknown) => {
      const r = await fetch(srv.url + "/api/tickets/NB-1001/ack?session=default", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") }, body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() as any };
    };
    const state = await (await fetch(srv.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json() as any;
    const current = state.tickets.find((t: any) => t.id === "NB-1001");
    const body = { action: "timeout", expectedAttempt: current.dispatchAttempts, expectedTechnicianId: current.technicianId, expectedEpoch: state.epoch };
    const first = await post(body);
    assert.equal(first.data.outcome, "redispatched_backup");
    const retry = await post(body);
    assert.equal(retry.status, 200);
    assert.equal(retry.data.reconciled, true);
    assert.equal(retry.data.ticket.dispatchAttempts, 2);
    assert.equal(retry.data.ticket.technicianName, "Farhan (backup plumber)");
  } finally {
    await srv.close();
  }
});

test("v14 #5: transcript scrolls internally and v13 stacking remains", () => {
  const css = read("public/styles.css");
  const js = read("public/app.js");
  assert.match(css, /#transcript\s*\{[\s\S]*?max-height:\s*clamp\(220px, 38vh, 380px\)/);
  assert.match(css, /#transcript\s*\{[\s\S]*?overflow-y:\s*auto/);
  assert.match(css, /@media \(max-width: 1100px\)[\s\S]*body:not\(\[data-stage="idle"\]\) \.layout > \.rail/);
  assert.match(js, /function scrollTranscriptToBottom\(\)/);
  assert.ok((js.match(/^\s*scrollTranscriptToBottom\(\);/gm) ?? []).length >= 3);
  assert.doesNotMatch(js, /Dispatch loop: could not reach the server/);
});

test("v14: greeting separates the flat confirmation and the following question", () => {
  const s = session();
  assert.match(s.greeting(), /Hello Priya, Flat B-1204 — how can I help you tonight\?/);
  assert.equal(cleanDisplayText("Am I speaking with Priya from B 1204?How can I help tonight?"),
    "Am I speaking with Priya from B 1204? How can I help tonight?");
});
