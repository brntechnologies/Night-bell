import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startTestServer, RelayClient, sleep, FakeLLM, FailingLLM } from "./helpers.ts";
import { store } from "../src/store.ts";
import { computeSignature } from "../src/security.ts";

let srv: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { srv = await startTestServer(); });
after(async () => { await srv.close(); });
beforeEach(() => store.reset());

const wsUrl = (p: string) => srv.url.replace("http", "ws") + p;

async function simCall(from = "+919800000001") {
  const c = new RelayClient(wsUrl("/sim"));
  await c.open();
  const greet = c.nextReply();
  await c.setup(from);
  await greet;
  return c;
}

test("simulator setup produces a personalised greeting for a known caller", async () => {
  const c = new RelayClient(wsUrl("/sim"));
  await c.open();
  const greet = c.nextReply();
  await c.setup();
  assert.match(await greet, /Priya/);
  const texts = c.frames.filter((f) => f.type === "text");
  assert.equal(texts.at(-1)!.last, true);
  c.close();
});

test("real Twilio channel does not double-speak the TwiML welcome greeting", async () => {
  const c = new RelayClient(wsUrl("/ws"));
  await c.open();
  await c.setup();
  await sleep(150);
  assert.equal(c.frames.filter((f) => f.type === "text").length, 0);
  c.close();
});

test("end-to-end: leak -> ticket + dispatch -> status -> goodbye ends the session", async () => {
  const c = await simCall();
  const r1 = await c.say("Hi, water is leaking from my kitchen ceiling and it's spreading.");
  assert.match(r1, /NB-1001/);
  assert.match(r1, /Manjunath/);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "B-1204");
  assert.equal(store.tickets[0].status, "dispatched");

  const r2 = await c.say("What's the status of my ticket?");
  assert.match(r2, /waiting for confirmation/);

  const bye = await c.say("That's all, thank you, bye.");
  assert.match(bye, /Good night/);
  await sleep(100);
  assert.equal(c.ends.length, 1);
  assert.match(String(c.ends[0].handoffData), /completed/);
  c.close();
});

test("safety guardrail escalates water near electrical fittings", async () => {
  const c = await simCall();
  await c.say("Water is leaking from my kitchen ceiling.");
  const r = await c.say("Wait, also the kitchen lights are flickering and there's water near the switch.");
  assert.match(r, /electrical hazard/i);
  assert.match(r, /supervisor/i);
  assert.equal(store.tickets[0].priority, "emergency");
  assert.equal(store.tickets[0].status, "escalated");
  assert.equal(store.escalations.length, 1);
  c.close();
});

test("gas smell on first utterance escalates immediately", async () => {
  const c = await simCall("+919800000003");
  const r = await c.say("I can smell gas in the kitchen.");
  assert.match(r, /गैस लीक/);
  assert.match(r, /खिड़कियाँ खोलें/);
  assert.equal(store.escalations[0].flat, "C-0701");
  c.close();
});

test("unknown caller is asked for the flat, then served once flat is given", async () => {
  const c = await simCall("+919700000099");
  await c.say("There is a water leak in my bathroom.");
  const r1 = await c.say("Yes, please log it");
  assert.match(r1, /flat number/i);
  assert.equal(store.tickets.length, 0);
  const r2 = await c.say("It's flat A 0302.");
  assert.match(r2, /full name/i);
  assert.equal(store.tickets.length, 0);
  const r3 = await c.say("My name is Kavita Iyer.");
  assert.match(r3, /NB-1001/);
  assert.equal(store.tickets[0].flat, "A-0302");
  c.close();
});

test("spoken flat numbers as words are understood", async () => {
  const c = await simCall("+919700000099");
  await c.say("The bedroom door lock is jammed.");
  await c.say("Block bee, twelve oh four.");
  assert.equal(store.tickets.length, 0);
  await c.say("My name is Kavita Iyer.");
  assert.equal(store.tickets[0]?.flat, "B-1204");
  c.close();
});

test("partial prompts (last=false) do not trigger a response", async () => {
  const c = await simCall();
  c.send({ type: "prompt", voicePrompt: "water is", lang: "en-IN", last: false });
  await sleep(150);
  assert.equal(c.frames.filter((f) => f.type === "text" && f.last === true).length, 1); // only greeting
  const r = await c.say("water is leaking from the ceiling");
  assert.match(r, /ticket/i);
  c.close();
});

test("DTMF: 1 gives status, 9 repeats, 0 hands off to supervisor, other digits explain menu", async () => {
  const c = await simCall();
  await c.say("Water is leaking from my kitchen ceiling.");
  await c.say("Yes, please log it");
  let p = c.nextReply();
  c.send({ type: "dtmf", digit: "1" });
  assert.match(await p, /status|waiting for confirmation/i);
  p = c.nextReply();
  c.send({ type: "dtmf", digit: "9" });
  assert.match(await p, /NB-1001/);
  p = c.nextReply();
  c.send({ type: "dtmf", digit: "5" });
  assert.match(await p, /pressed 5/);
  p = c.nextReply();
  c.send({ type: "dtmf", digit: "0" });
  assert.match(await p, /supervisor/);
  await sleep(100);
  assert.match(String(c.ends.at(-1)?.handoffData), /live-agent-handoff/);
  c.close();
});

test("asking for a person triggers handoff end message", async () => {
  const c = await simCall();
  const r = await c.say("I want to talk to a real person please.");
  assert.match(r, /supervisor/);
  await sleep(100);
  assert.equal(c.ends.length, 1);
  c.close();
});

test("malformed JSON, missing type and unknown types are ignored without closing the socket", async () => {
  const c = await simCall();
  c.sendRaw("{not json");
  c.sendRaw(JSON.stringify({ foo: 1 }));
  c.send({ type: "somethingNew" });
  c.send({ type: "error", description: "Invalid message" });
  c.send({ type: "info", name: "configUpdated", value: {} });
  await sleep(100);
  assert.equal(c.ws.readyState, WebSocket.OPEN);
  const r = await c.say("Water is leaking from my kitchen ceiling.");
  assert.match(r, /ticket/i);
  c.close();
});

test("interrupt while generating cancels the pending response", async () => {
  const slow = await startTestServer([new FakeLLM([() => ({ text: "This reply should never be spoken.", toolCalls: [] })], 400)]);
  try {
    const c = new RelayClient(slow.url.replace("http", "ws") + "/ws");
    await c.open();
    await c.setup();
    c.send({ type: "prompt", voicePrompt: "Tell me something", lang: "en-IN", last: true });
    await sleep(80);
    c.send({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 100 });
    await sleep(600);
    const spoken = c.frames.filter((f) => f.type === "text").map((f) => String(f.token)).join("");
    assert.doesNotMatch(spoken, /never be spoken/);
    c.close();
  } finally {
    await slow.close();
  }
});

test("interrupt stops audio that is still playing and the next utterance is answered", async () => {
  const c = new RelayClient(wsUrl("/sim"));
  await c.open();
  const greet = c.nextReply();
  await c.setup();
  await greet;
  c.send({ type: "interrupt", utteranceUntilInterrupt: "Namaste, you've reached", durationUntilInterruptMs: 900 });
  const r = await c.say("Water is leaking from my kitchen ceiling.");
  assert.match(r, /ticket/i);
  c.close();
});


test("LLM tool calling: model calls tools, results drive the spoken answer", async () => {
  const fake = new FakeLLM([
    () => ({ text: "", toolCalls: [{ id: "c1", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "ceiling leak", trade: "plumbing", priority: "urgent" }) } }] }),
    () => ({ text: "", toolCalls: [{ id: "c2", type: "function", function: { name: "dispatch_technician", arguments: JSON.stringify({ ticket_id: "NB-1001" }) } }] }),
    () => ({ text: "Done Priya. Ticket NB-1001 is logged and Manjunath will arrive in about 20 minutes.", toolCalls: [] }),
  ]);
  const s = await startTestServer([fake]);
  try {
    const c = new RelayClient(s.url.replace("http", "ws") + "/ws");
    await c.open();
    await c.setup();
    await c.say("Water is leaking from my kitchen ceiling.");
    const r = await c.say("Yes, please log it");
    assert.match(r, /NB-1001|N B, one zero zero one/);
    assert.equal(store.tickets[0].technicianName, "Manjunath");
    const tokenFrames = c.frames.filter((f) => f.type === "text" && f.last === false);
    assert.ok(tokenFrames.length >= 1);
    c.close();
  } finally {
    await s.close();
  }
});

test("when every LLM provider fails, the offline rules engine answers", async () => {
  const s = await startTestServer([new FailingLLM()]);
  try {
    const c = new RelayClient(s.url.replace("http", "ws") + "/ws");
    await c.open();
    await c.setup();
    await c.say("Water is leaking from my kitchen ceiling.");
    const r = await c.say("Yes, please log it");
    assert.match(r, /Manjunath/);
    c.close();
  } finally {
    await s.close();
  }
});

test("prompt before setup still works (defensive)", async () => {
  const c = new RelayClient(wsUrl("/ws"));
  await c.open();
  const r = await c.say("Hello?");
  assert.ok(r.length > 0);
  c.close();
});

test("WebSocket handshake signature is enforced when validation is enabled", async () => {
  process.env.VALIDATE_TWILIO_SIGNATURE = "true";
  process.env.TWILIO_AUTH_TOKEN = "test-token-not-real";
  try {
    const bad = new WebSocket(wsUrl("/ws"));
    const code = await new Promise<number | string>((resolve) => { bad.on("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0)); bad.on("error", () => resolve("error")); });
    assert.equal(code, 403);
    const sig = computeSignature("test-token-not-real", wsUrl("/ws"));
    const good = new WebSocket(wsUrl("/ws"), { headers: { "X-Twilio-Signature": sig } });
    await new Promise<void>((resolve, reject) => { good.on("open", () => resolve()); good.on("error", reject); });
    good.close();
    const sim = new WebSocket(wsUrl("/sim"), { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } });
    await new Promise<void>((resolve, reject) => { sim.on("open", () => resolve()); sim.on("error", reject); });
    sim.close();
  } finally {
    delete process.env.VALIDATE_TWILIO_SIGNATURE;
    delete process.env.TWILIO_AUTH_TOKEN;
  }
});

test("unknown websocket path is rejected", async () => {
  const bad = new WebSocket(wsUrl("/other"));
  const result = await new Promise<string>((resolve) => { bad.on("open", () => resolve("open")); bad.on("error", () => resolve("error")); });
  assert.equal(result, "error");
});
