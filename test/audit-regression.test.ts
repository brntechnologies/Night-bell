import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestServer, RelayClient, sleep, FakeLLM } from "./helpers.ts";
import { store } from "../src/store.ts";
import { bus } from "../src/events.ts";
import { AgentSession, cleanForSpeech } from "../src/agent.ts";
import { runTool, MAX_DESCRIPTION } from "../src/tools.ts";
import { cleanTtsText, synthesize, pcmToWav, clearTtsCache } from "../src/tts.ts";
import { RelaySession } from "../src/relay.ts";

beforeEach(() => { store.reset(); bus.clear(); });

const session = (phone = "+919800000001", providers: any[] = []) =>
  new AgentSession({ callSid: "CA-audit", callerPhone: phone, providers });
const devanagari = /[\u0900-\u097F]/;

async function withServer(fn: (s: Awaited<ReturnType<typeof startTestServer>>) => Promise<void>, providers: any[] = []) {
  const s = await startTestServer(providers);
  try { await fn(s); } finally { await s.close(); }
}
async function connect(s: Awaited<ReturnType<typeof startTestServer>>, phone = "+919800000001", sid = "SIM-audit") {
  const c = new RelayClient(s.url.replace("http", "ws") + "/sim");
  await c.open();
  const greeting = c.nextReply();
  await c.setup(phone, { callSid: sid });
  await greeting;
  return c;
}

test("audit 3: gibberish and vague input never create or dispatch tickets", async () => {
  for (const phone of ["+919800000001", "+919700000099"]) {
    const a = session(phone);
    const hostile = session(phone, [new FakeLLM([
      () => ({ text: "", toolCalls: [
        { id: "1", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "power problem", trade: "electrical" }) } },
        { id: "2", type: "function", function: { name: "dispatch_technician", arguments: "{}" } },
      ] }),
      () => ({ text: "I'm sorry, I can help with that.", toolCalls: [] }),
    ])]);
    const replies: string[] = [];
    for (const input of ["asdf qwer zxcv blorp 12345 !!!", "Something is wrong...", "asdf qwer zxcv blorp 12345 !!!"]) {
      const before = store.tickets.length;
      const guarded = runTool("create_ticket", { flat: "B-1204", issue: input, trade: "electrical" }, hostile.ctx);
      assert.equal(guarded.ok, false);
      assert.equal(store.tickets.length, before);
      replies.push((await a.respond(input)).text);
      const hr = await hostile.respond(input);
      assert.match(hr.text, /couldn't|didn't|detail|problem|tell me/i);
    }
    assert.notEqual(replies[0], replies[1]);
    assert.match(replies[0], /what.*wrong/i);
  }
  assert.equal(store.tickets.length, 0);
  assert.equal(store.technicians.some(t => t.busy), false);

  const a = session();
  await a.respond("asdf qwer zxcv blorp 12345 !!!");
  await a.respond("The bedroom door lock is jammed.");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "carpentry");
  const notes = store.tickets[0].notes.length;
  await a.respond("Something is wrong...");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].notes.length, notes);
});

test("audit 3: unknown caller cannot get a ticket for a flat invented by the LLM", async () => {
  const fake = new FakeLLM([
    () => ({ text: "", toolCalls: [{ id: "1", type: "function", function: { name: "lookup_resident", arguments: JSON.stringify({ flat: "B-1204" }) } }] }),
    () => ({ text: "", toolCalls: [{ id: "2", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "water leak", trade: "plumbing" }) } }] }),
    () => ({ text: "Which flat?", toolCalls: [] }),
  ]);
  const a = session("+919700000099", [fake]);
  const first = await a.respond("There is a water leak in my bathroom.");
  assert.equal(store.tickets.length, 0);
  assert.match(first.text, /log a routine plumbing ticket|flat/i);
  const r = await a.respond("Yes, please log it");
  assert.match(r.text, /flat number/);
  assert.equal(store.tickets.length, 0);
  await a.respond("Yes, please log it");
  const ask = await a.respond("flat B-1204");
  // Unknown callers must also state their full name before a dispatch.
  assert.match(ask.text, /full name/i);
  assert.equal(store.tickets.length, 0);
  await a.respond("My name is Kavita Iyer");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "B-1204");
});

test("audit 6: distinct emergencies create separate tickets and dispatch the correct trades", async () => {
  const a = session();
  await a.respond("Water is leaking from my kitchen ceiling.");
  await a.respond("Yes, please log it");
  await a.respond("There is water near the switch.");
  await a.respond("I can smell gas in the kitchen.");
  await a.respond("My mother is stuck in the lift.");
  const tickets = [...store.tickets].reverse();
  assert.deepEqual(tickets.map(t => [t.id, t.trade, t.technicianName]), [
    ["NB-1001", "plumbing", "Manjunath"],
    ["NB-1002", "electrical", "Imran"],
    ["NB-1003", "security", "Security desk"],
    ["NB-1004", "lift", "Kiran (lift vendor)"],
  ]);
  assert.equal(tickets[0].priority, "routine");
  assert.deepEqual(tickets[0].safetyFlags, []);
  assert.equal(store.escalations.length, 3);

  await a.respond("I can smell gas in the kitchen.");
  assert.equal(store.tickets.length, 4);
  const again = runTool("create_ticket", { flat: "B-1204", issue: "gas leak", trade: "plumbing", priority: "emergency" }, { callSid: "another" });
  assert.equal(again.data.ticket_id, "NB-1003");
  assert.equal(again.data.duplicate, true);

  const hostile = runTool("update_ticket", { ticket_id: "NB-1001", note: "Water near the switch" }, a.ctx);
  assert.equal(hostile.ok, false);
});

test("audit 6: multiple emergencies in one utterance and electrical emergency after a power trip stay separate", async () => {
  const a = session();
  await a.respond("power trip");
  await a.respond("There is water near the switch board.");
  assert.equal(store.tickets.length, 2);
  assert.equal(store.findTicket("NB-1002")!.technicianName, "Imran");

  const b = session("+919800000002");
  await b.respond("I smell gas and someone is stuck in the lift.");
  const bs = store.openTicketsForFlat("A-0302");
  assert.deepEqual(bs.map(t => t.emergencyType).sort(), ["gas", "lift_entrapment"]);
});

test("audit 5: Sunita, Devanagari and Hinglish receive Hindi replies with technician and ETA", async () => {
  await withServer(async s => {
    const c = new RelayClient(s.url.replace("http", "ws") + "/sim");
    await c.open();
    const greeting = c.nextReply();
    await c.setup("+919800000003");
    assert.match(await greeting, /नमस्ते सुनीता/);
    await c.say("My kitchen ceiling is leaking water.", "en-IN");
    const leak = await c.say("Yes, please log it", "en-IN");
    assert.match(leak, devanagari);
    assert.match(leak, /मंजुनाथ/);
    assert.match(leak, /पुष्टि/);
    const status = await c.say("Plumber kab tak aayega?", "en-IN");
    assert.match(status, /मंजुनाथ/);
    assert.doesNotMatch(status, /जोड़ दी/);
    for (const digit of ["1", "9", "0"]) {
      const p = c.nextReply();
      c.send({ type: "dtmf", digit });
      assert.match(await p, devanagari);
    }
    c.close();
  });

  store.reset();
  const a = session();
  await a.respond("बाथरूम में पानी लीक हो रहा है।");
  const r = await a.respond("हाँ, लॉग कर दो");
  assert.equal(r.engine, "rules");
  assert.match(r.text, devanagari);
  assert.match(r.text, /मंजुनाथ/);

  store.reset();
  const b = session();
  await b.respond("Water is leaking from the kitchen.");
  await b.respond("Yes, please log it");
  await b.respond("There is a power cut.");
  const before = store.tickets.map(t => t.notes.length);
  const st = await b.respond("Plumber kab tak aayega?");
  assert.match(st.text, /मंजुनाथ/);
  assert.deepEqual(store.tickets.map(t => t.notes.length), before);

  for (const input of ["bhaiya madad", "bijli chali gayi", "lift mein phasa hoon", "gas aa rahi hai", "light nahi hai", "paani aa raha hai"]) {
    store.reset();
    const h = session();
    const reply = await h.respond(input);
    assert.match(reply.text, devanagari, input);
  }
});

test("audit 9: power failures immediately reply and dispatch an electrician without waiting for an LLM", async () => {
  for (const input of ["power trip", "power cut", "no electricity", "MCB tripped"]) {
    store.reset();
    const slow = new FakeLLM([() => ({ text: "late", toolCalls: [] })], 2000);
    const a = session("+919800000001", [slow]);
    const started = Date.now();
    const r = await a.respond(input);
    assert.ok(Date.now() - started < 1000, input);
    assert.match(r.text, /Imran/);
    assert.equal(store.tickets.length, 1);
    assert.equal(store.tickets[0].trade, "electrical");
    assert.equal(store.tickets[0].technicianName, "Imran");
    assert.equal(slow.calls, 0);
  }
});

test("audit 9: long input is clamped to 180 characters in ticket descriptions and notes", async () => {
  const a = session();
  const long = "Water is leaking " + "x".repeat(2000);
  await a.respond(long.slice(0, 2000));
  await a.respond("Yes, please log it");
  assert.equal(store.tickets.length, 1);
  assert.ok(Array.from(store.tickets[0].issue).length <= MAX_DESCRIPTION);
  await a.respond("Water is leaking again " + "y".repeat(2000));
  assert.ok(store.tickets[0].notes.every(n => Array.from(n.text).length <= MAX_DESCRIPTION));

  store.reset();
  const emergency = session();
  await emergency.respond("I can smell gas " + "z".repeat(2000));
  assert.ok(Array.from(store.tickets[0].issue).length <= 180);
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /word-break:\s*break-word/);
});

test("audit 1 and 2: state and simulator WebSocket carry actions and every agent reply without SSE", async () => {
  await withServer(async s => {
    const c = await connect(s);
    await c.say("Water is leaking from my kitchen ceiling.");
    await c.say("I can smell gas in the kitchen.");
    for (const digit of ["1", "9"]) {
      const p = c.nextReply();
      c.send({ type: "dtmf", digit });
      await p;
    }
    const p = c.nextReply();
    c.send({ type: "dtmf", digit: "0" });
    await p;
    await sleep(30);
    const finals = c.frames.filter(f => f.type === "text" && f.last === true);
    assert.equal(finals.length, 6); // greeting, leak, gas, 1, 9, 0
    assert.equal(new Set(finals.map(f => f.messageId)).size, 6);
    for (const f of finals) {
      assert.ok(String(f.reply || "").length > 0);
      assert.ok(f.engine);
      assert.equal(typeof f.totalMs, "number");
      assert.equal(f.callSid, "SIM-audit");
    }
    const mirrored = c.frames.filter(f => f.type === "dashboard_event").map(f => f.event as any);
    assert.ok(mirrored.some(e => e.type === "tool" && e.name === "create_ticket"));
    assert.ok(mirrored.some(e => e.type === "escalation"));

    const state: any = await (await fetch(s.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json();
    assert.ok(state.actions.length >= 4);
    assert.ok(state.actions.some((e: any) => e.name === "dispatch_technician"));

    const ctrl = new AbortController();
    const r = await fetch(s.url + "/events?session=default", { signal: ctrl.signal, headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } });
    assert.equal(r.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(r.headers.get("x-accel-buffering"), "no");
    assert.equal(r.headers.get("connection"), "keep-alive");
    const { value } = await r.body!.getReader().read();
    assert.match(new TextDecoder().decode(value), /^: connected\n\n/);
    ctrl.abort();
    c.close();
  });
});

test("audit 8: ticket identifiers are spoken digit by digit and names stay natural", () => {
  assert.equal(cleanTtsText("NB-1001"), "ticket N B, one zero zero one");
  assert.equal(cleanTtsText("I've logged ticket NB-1001."), "I've logged ticket N B, one zero zero one.");
  assert.equal(cleanForSpeech("Ticket NB-1001"), "Ticket N B, one zero zero one");
  const spoken = cleanTtsText("Thanks, Priya. Manjunath is on the way.");
  assert.equal(spoken, "Thank you Priya. Manjunath is on the way.");
  assert.doesNotMatch(cleanTtsText("Hello, Priya."), /,\s*Priya/);
  assert.equal(cleanTtsText(cleanTtsText("ticket NB-1002")), "ticket N B, one zero zero two");
});

test("audit 4: rapid prompts are answered in order without dropping replies", async () => {
  const fake = new FakeLLM([
    (messages) => {
      const last = [...messages].reverse().find(m => m.role === "user")?.content;
      return { text: "", toolCalls: [{ id: "c", type: "function", function: {
        name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: last, trade: "plumbing" }) } }] };
    },
  ], 20);
  // Use deterministic type of... the provider alternates by counting calls below.
  let n = 0;
  const provider: any = {
    name: "slow", model: "slow",
    async stream(messages: any[], onToken: (t: string) => void) {
      await sleep(25);
      n++;
      const last = [...messages].reverse().find(m => m.role === "user")?.content ?? "";
      if (n % 3 === 1) {
        return { text: "", toolCalls: [{ id: "c" + n, type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: last, trade: "plumbing" }) } }] };
      }
      if (n % 3 === 2) {
        return { text: "", toolCalls: [{ id: "d" + n, type: "function", function: { name: "dispatch_technician", arguments: JSON.stringify({ ticket_id: store.tickets[0].id }) } }] };
      }
      const text = "Recorded: " + last;
      onToken(text);
      return { text, toolCalls: [] };
    },
  };
  void fake;
  await withServer(async s => {
    const c = await connect(s);
    const inputs = [
      "Water is leaking from the kitchen ceiling, please send a plumber.",
      "My bedroom door lock is jammed.",
      "The lift is making a strange noise, please send someone.",
    ];
    for (const [i, input] of inputs.entries()) c.send({ type: "prompt", voicePrompt: input, last: true, requestId: "r" + i });
    const replies: string[] = [];
    for (let i = 0; i < inputs.length; i++) replies.push(await c.nextReply());
    assert.deepEqual(replies, inputs.map(i => "Recorded: " + i));
    assert.deepEqual([...store.tickets].reverse().map(t => t.trade), ["plumbing", "carpentry", "lift"]);
    c.close();
  }, [provider]);
});

test("audit 4 and 7: reset closes active calls and prevents late replies or state changes", async () => {
  // A provider that ignores cancellation and resolves later.
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const provider: any = {
    name: "ignores-abort", model: "x",
    async stream() {
      entered();
      await gate;
      return { text: "", toolCalls: [{ id: "late", type: "function", function: { name: "create_ticket", arguments: JSON.stringify({ flat: "B-1204", issue: "water leak", trade: "plumbing" }) } }] };
    },
  };
  await withServer(async s => {
    const old = await connect(s, "+919800000001", "SIM-old");
    await old.say("power trip");
    old.send({ type: "prompt", voicePrompt: "Water is leaking.", last: true });
    await started;
    const reset = await fetch(s.url + "/api/reset?session=default", { method: "POST", headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } });
    assert.equal(reset.status, 200);
    const fresh = await connect(s, "+919800000002", "SIM-new");
    release();
    await sleep(100);
    const state: any = await (await fetch(s.url + "/api/state?session=default", { headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } })).json();
    assert.equal(state.tickets.length, 0);
    assert.equal(state.escalations.length, 0);
    assert.equal(state.actions.length, 0);
    assert.equal(state.technicians.some((t: any) => t.busy), false);
    const freshReplies = fresh.frames.filter(f => f.type === "text" && f.last).map(f => f.callSid);
    assert.deepEqual(freshReplies, ["SIM-new"]);
    old.close(); fresh.close();
  }, [provider]);
});

test("audit 4: reset clears escalations and busy technicians", async () => {
  await withServer(async s => {
    const c = await connect(s);
    await c.say("I can smell gas.");
    await c.say("Water is leaking.");
    assert.ok(store.tickets.length > 0);
    await fetch(s.url + "/api/reset?session=default", { method: "POST", headers: { authorization: "Bearer " + (process.env.NIGHTBELL_ADMIN_TOKEN || "") } });
    assert.deepEqual(store.tickets, []);
    assert.deepEqual(store.escalations, []);
    assert.deepEqual(bus.actions, []);
    assert.ok(store.technicians.every(t => !t.busy));
    const d = await connect(s, "+919800000001", "SIM-bye");
    const bye = await d.say("That's all, thank you, bye.");
    assert.match(bye, /Good night/);
    d.close();
  });
});

test("audit 4: a TTS provider that never resolves times out instead of hanging", async () => {
  clearTtsCache();
  const started = Date.now();
  const out = await synthesize({ text: "Timeout fallback test phrase", voice: "auto" }, {
    env: { SARVAM_API_KEY: "test-placeholder" },
    timeoutMs: 50,
    fetch: (() => new Promise(() => {})) as any,
    edge: async () => pcmToWav(Buffer.alloc(200)),
  });
  assert.equal(out.provider, "edge");
  assert.ok(Date.now() - started < 2000);
  clearTtsCache();
});

test("audit 4: closing a relay session suppresses later input", async () => {
  const frames: Record<string, unknown>[] = [];
  const r = new RelaySession({ send: m => frames.push(m), close() {} }, "simulator", []);
  await r.handle({ type: "setup", callSid: "SIM-close", from: "+919800000001" });
  r.onClose();
  const count = frames.length;
  await r.handle({ type: "prompt", voicePrompt: "Water is leaking", last: true });
  assert.equal(frames.length, count);
  assert.equal(store.tickets.length, 0);
});
