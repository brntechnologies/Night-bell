import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AgentSession, isUnintelligible } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { FakeLLM, FailingLLM } from "./helpers.ts";

beforeEach(() => store.reset());
const session = (providers: ConstructorParameters<typeof AgentSession>[0]["providers"] = [], phone = "+919800000001") =>
  new AgentSession({ callSid: "CA-generic-" + Math.random(), callerPhone: phone, providers });

const generic = [
  "Hey, how are you doing tonight?",
  "I just moved into Lakeview, tell me about the gym and deliveries",
  "My neighbour is playing loud music",
  "I just moved in",
  "Tell me about this apartment",
  "What can you help with?",
  "Thanks, that's helpful",
  "Hello",
  "Aaj raat kya chal raha hai?",
];

test("generic chat: small talk and casual statements reach the LLM and never create tickets", async () => {
  for (const phone of ["+919800000001", "+919700000099"]) {
    for (const input of generic) {
      let calls = 0;
      let sawInformational = false;
      const llm = new FakeLLM([(messages) => {
        calls++;
        sawInformational = messages.some(m => m.role === "system" && /informational conversation turn/.test(m.content ?? ""));
        return { text: "", toolCalls: [{ id: "bad", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "general", trade: "general" }) } }] };
      }, () => ({ text: /[\u0900-\u097F]/.test(input) || /aaj/i.test(input) ? "मैं ठीक हूँ, पूछने के लिए धन्यवाद! बताइए, आज रात क्या मदद करूँ?" : "I'm doing well, thanks for asking! How can I help you tonight?", toolCalls: [] })]);
      const reply = await session([llm], phone).respond(input);
      assert.ok(calls >= 1, `${input} should reach the LLM`);
      assert.ok(sawInformational, `${input} should be an informational turn`);
      assert.equal(reply.engine, "fake", input);
      assert.doesNotMatch(reply.text, /didn't catch|didn't understand/i, input);
      assert.equal(store.tickets.length, 0, input);
    }
  }
  assert.equal(store.technicians.some(t => t.busy), false);
});

test("generic chat: system prompt asks for warm concierge-style conversation", async () => {
  let sys = "";
  const llm = new FakeLLM([(messages) => { sys = messages.filter(m => m.role === "system").map(m => m.content).join("\n"); return { text: "Hello! Lovely to hear from you.", toolCalls: [] }; }]);
  await session([llm]).respond("Hey, how are you doing tonight?");
  assert.match(sys, /warm, human-sounding night desk assistant/);
  assert.match(sys, /do NOT demand a maintenance issue or flat number/i);
  assert.match(sys, /Bellandur/);
});

test("generic chat: safety, human handoff, goodbye, status and identity stay deterministic with an LLM", async () => {
  const llm = new FakeLLM([() => ({ text: "LLM reply that should not be used.", toolCalls: [] })]);
  const gas = await session([llm]).respond("I can smell gas in the kitchen.");
  assert.equal(gas.engine, "safety-guardrail");
  const human = await session([llm]).respond("I want to talk to a real person please.");
  assert.equal(human.handoff, true);
  const bye = await session([llm]).respond("That's all, thank you, bye.");
  assert.equal(bye.endCall, true);
  const id = await session([llm], "+919700000099").respond("My name is Arjun Mehta, flat C-1204");
  assert.match(id.text, /noted flat C-1204/);
  assert.equal(llm.calls, 0);
});

test("generic chat: gibberish stays on the clarification path even with an LLM", async () => {
  assert.equal(isUnintelligible("asdf qwer zxcv blorp 12345 !!!"), true);
  assert.equal(isUnintelligible("My neighbour is playing loud music"), false);
  const llm = new FakeLLM([() => ({ text: "unused", toolCalls: [] })]);
  const r = await session([llm]).respond("asdf qwer zxcv blorp 12345 !!!");
  assert.equal(llm.calls, 0);
  assert.match(r.text, /didn't catch|problem/i);
});

test("generic chat: offline rules mode and failed providers answer warmly instead of 'didn't catch'", async () => {
  for (const providers of [[], [new FailingLLM()]]) {
    const moved = await session(providers).respond("I just moved in");
    assert.doesNotMatch(moved.text, /didn't catch/i);
    assert.match(moved.text, /happy to chat|Lakeview/i);
    const noise = await session(providers).respond("My neighbour is playing loud music");
    assert.match(noise.text, /10 PM to 7 AM/);
    assert.equal(store.tickets.length, 0);
  }
  const hi = await session([]).respond("मैं यहाँ नया आया हूँ");
  assert.doesNotMatch(hi.text, /समझ नहीं/);
});
