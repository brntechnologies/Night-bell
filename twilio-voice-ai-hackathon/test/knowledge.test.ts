import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AgentSession } from "../src/agent.ts";
import { loadKnowledge, getKnowledgeSection, parseKnowledge, communityQuestion, knowledgePrompt } from "../src/knowledge.ts";
import { Store, store } from "../src/store.ts";
import { FakeLLM, FailingLLM } from "./helpers.ts";

beforeEach(() => store.reset());
const session = (providers: ConstructorParameters<typeof AgentSession>[0]["providers"] = [], phone = "+919800000001") =>
  new AgentSession({ callSid: "CA-knowledge-" + Math.random(), callerPhone: phone, providers });

test("knowledge: loads the Lakeview file once and exposes structured sections", () => {
  const kb = loadKnowledge();
  assert.equal(loadKnowledge(), kb);
  assert.equal(kb.markdown, fs.readFileSync(new URL("../knowledge/lakeview-residency.md", import.meta.url), "utf8"));
  assert.ok(kb.sections.length >= 6);
  assert.ok(kb.topics.length >= 25);
  assert.ok(getKnowledgeSection("Emergency procedures"));
  for (const id of ["dg-backup", "water-supply", "stp", "parking", "ev-charging", "visitors", "deliveries", "pets", "lockout-policy", "quiet-hours", "billing"]) {
    assert.ok(kb.topics.some(t => t.id === id), id);
  }
  const initial = new Store();
  for (const r of initial.residents) {
    assert.ok(kb.markdown.includes(r.name), r.name);
    assert.ok(kb.markdown.includes(r.flat), r.flat);
  }
  for (const t of initial.technicians.filter(t => t.id !== "T6")) assert.ok(kb.markdown.includes(t.name.split(" ")[0]), t.name);
  assert.throws(() => parseKnowledge(""));
});

const faqs: [string, string, RegExp][] = [
  ["When does the DG power backup kick in?", "dg-backup", /10 to 15 seconds/],
  ["What are the quiet hours?", "quiet-hours", /10 PM to 7 AM/],
  ["Can a late-night delivery come up to my flat?", "deliveries", /After 10 PM/],
  ["Where can I charge my electric car?", "ev-charging", /basement B1/],
  ["What is the water tank schedule?", "water-supply", /5 to 7 AM/],
  ["What are the visitor gate rules?", "visitors", /main gate/],
  ["What are the morning maintenance hours?", "morning-maintenance", /8 AM and 8 PM/],
  ["Are pets allowed?", "pets", /leash/],
  ["When does the water tanker come?", "water-tanker", /tanker/],
  ["How do I pay my maintenance bill?", "billing", /maintenance/],
  ["Where is the basement parking for visitors?", "parking", /visitor bays/],
  ["What does the STP do?", "stp", /sewage treatment/],
];

test("knowledge: unscripted community FAQs are answered offline without tickets, for known and unknown callers", async () => {
  for (const phone of ["+919800000001", "+919700000099"]) {
    for (const [question, id, expected] of faqs) {
      assert.equal(communityQuestion(question)?.topic.id, id, question);
      const reply = await session([], phone).respond(question);
      assert.match(reply.text, expected, question + " => " + reply.text);
      assert.doesNotMatch(reply.text, /didn't catch|don't understand/i);
    }
  }
  assert.equal(store.tickets.length, 0);
  assert.equal(store.escalations.length, 0);
  assert.equal(store.technicians.some(t => t.busy), false);
});

test("knowledge: Hindi and Hinglish FAQs receive Hindi answers and English switching still works", async () => {
  const a = session();
  const hi = await a.respond("DG backup kab start hota hai?");
  assert.equal(hi.language, "hi-IN");
  assert.match(hi.text, /जेनरेटर/);
  const deva = await a.respond("पानी की टंकी कब भरती है?");
  assert.equal(deva.language, "hi-IN");
  assert.match(deva.text, /टंक/);
  const en = await a.respond("What are the quiet hours?");
  assert.equal(en.language, "en-IN");
  assert.match(en.text, /10 PM/);
  assert.equal(store.tickets.length, 0);
});

test("knowledge: LLM receives the full community knowledge and cannot create tickets for an FAQ", async () => {
  let seen = "";
  const llm = new FakeLLM([
    messages => {
      seen = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
      return { text: "", toolCalls: [{ id: "bad", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "power problem", trade: "electrical" }) } }] };
    },
    () => ({ text: "The generator starts automatically about 10 to 15 seconds after a power cut.", toolCalls: [] }),
  ]);
  const a = session([llm]);
  const reply = await a.respond("When does the DG power backup kick in?");
  assert.ok(seen.includes("LAKEVIEW RESIDENCY COMMUNITY KNOWLEDGE"));
  assert.ok(seen.includes(loadKnowledge().markdown));
  assert.ok(knowledgePrompt().includes("Quiet hours"));
  assert.equal(reply.engine, "fake");
  assert.match(reply.text, /generator/i);
  assert.equal(store.tickets.length, 0);
});

test("knowledge: other natural questions reach the LLM, and failed providers use the knowledge fallback", async () => {
  let calls = 0;
  const llm = new FakeLLM([() => {
    calls++;
    return { text: "I don't have a confirmed answer about that, but the association office should be able to help in the morning.", toolCalls: [] };
  }]);
  const a = session([llm]);
  await a.respond("Can you tell me whether the neighbours have a book exchange?");
  assert.equal(calls, 1);

  const fallback = await session([new FailingLLM()]).respond("What are the quiet hours?");
  assert.equal(fallback.engine, "rules");
  assert.match(fallback.text, /10 PM to 7 AM/);
  assert.equal(store.tickets.length, 0);
});

test("knowledge: FAQs preserve existing tickets, pending issues, safety and lockout checks", async () => {
  const a = session();
  await a.respond("What are the quiet hours?");
  await a.respond("Water is leaking from my kitchen ceiling.");
  await a.respond("Yes, please log it");
  assert.equal(store.tickets.length, 1);
  const notes = store.tickets[0].notes.length;
  await a.respond("When is the water supply back to normal?");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].notes.length, notes);
  await a.respond("What's the status of my ticket?");
  assert.equal(store.tickets.length, 1);

  const emergency = await a.respond("No smoke, but I smell gas. What are the delivery rules?");
  assert.equal(emergency.engine, "safety-guardrail");
  assert.ok(store.escalations.length > 0);

  const lock = session([], "+919800000002");
  const locked = await lock.respond("I'm locked out of my flat.");
  assert.match(locked.text, /photo ID/i);

  store.reset();
  const unknown = session([], "+919700000099");
  await unknown.respond("The bedroom door hinge is broken.");
  await unknown.respond("What are the quiet hours?");
  await unknown.respond("My name is Arjun Mehta, flat C-1204");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "carpentry");
});


import { buildGeminiRequest, errorTypeFromBody, withCommunityKnowledge } from "../src/llm.ts";
import { QUICK_FACTS, relevantKnowledgePrompt } from "../src/knowledge.ts";

test("relevantKnowledgePrompt stays compact and attaches matching topics plus Quick Facts", () => {
  const full = knowledgePrompt();
  const compact = relevantKnowledgePrompt("What are the gym timings and late night Swiggy delivery rules?", 4);
  assert.ok(compact.includes(QUICK_FACTS));
  assert.ok(compact.length < full.length * 0.15, `compact (${compact.length}) should be <15% of full (${full.length})`);
  assert.match(compact, /Gym|Deliveries/i);
  const msgs = withCommunityKnowledge([
    { role: "system", content: "You are NightBell.\n\n" + full },
    { role: "user", content: "Can Swiggy deliver at 11 PM?" },
  ], true);
  assert.ok((msgs[0].content ?? "").length < full.length * 0.2);
});

test("buildGeminiRequest merges system messages, strictly alternates roles, drops empty text, and preserves thoughtSignature", () => {
  const req = buildGeminiRequest([
    { role: "system", content: "Sys A" },
    { role: "user", content: "" },
    { role: "user", content: "Hi" },
    { role: "user", content: "My tap is leaking" },
    { role: "system", content: "Sys B" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "create_ticket", arguments: '{"flat":"B-1204"}' }, thoughtSignature: "sig_123" }] },
    { role: "tool", name: "create_ticket", content: '{"ticket_id":"NB-1001"}' },
    { role: "tool", name: "dispatch_technician", content: '"ok"' },
    { role: "assistant", content: "Dispatched!", tool_calls: [{ id: "c2", type: "function", function: { name: "update_ticket", arguments: '{}' } }] },
  ]);
  assert.equal(req.systemInstruction?.parts[0].text, "Sys A\n\nSys B");
  assert.deepEqual(req.contents.map(c => c.role), ["user", "model", "user", "model"]);
  assert.equal(req.contents[0].parts.length, 2);
  assert.equal(req.contents[1].parts[0].thoughtSignature, "sig_123");
  assert.equal(req.contents[2].parts.length, 2);
  assert.deepEqual(req.contents[2].parts[1].functionResponse.response, { result: "ok" });
  assert.equal(req.contents[3].parts[1].thoughtSignature, "skip_thought_signature_validator");
});

test("errorTypeFromBody extracts Gemini status and message even when code is numeric", () => {
  const out = errorTypeFromBody(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Function call is missing a thought_signature" } }));
  assert.match(out, /INVALID_ARGUMENT/);
  assert.match(out, /thought_signature/);
});
