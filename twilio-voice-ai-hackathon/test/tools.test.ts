import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { store, normalizeFlat, wordsToDigits } from "../src/store.ts";
import { runTool, type ToolContext } from "../src/tools.ts";
import { detectSafety, detectTrade } from "../src/safety.ts";
import { cleanForSpeech } from "../src/agent.ts";
import { parseOpenAIStream, selectProviders } from "../src/llm.ts";
import { escapeXml, relayTwiml } from "../src/twiml.ts";

beforeEach(() => store.reset());
const ctx = (): ToolContext => ({ callSid: "CA-unit", callerPhone: "+919800000001" });

test("normalizeFlat handles typed and spoken forms", () => {
  assert.equal(normalizeFlat("B-1204"), "B-1204");
  assert.equal(normalizeFlat("b 1204"), "B-1204");
  assert.equal(normalizeFlat("flat B1204"), "B-1204");
  assert.equal(normalizeFlat("bee 1204"), "B-1204");
  assert.equal(normalizeFlat(wordsToDigits("block bee twelve oh four")), "B-1204");
  assert.equal(normalizeFlat("302"), "A-0302");
  assert.equal(normalizeFlat("garage"), undefined);
});

test("lookup_resident by caller phone and by flat", () => {
  const c = ctx();
  const r = runTool("lookup_resident", { use_caller_phone: true }, c);
  assert.equal(r.data.name, "Priya Nair");
  assert.equal(c.flat, "B-1204");
  const r2 = runTool("lookup_resident", { flat: "C 0701" }, ctx());
  assert.equal(r2.data.name, "Sunita Sharma");
  const r3 = runTool("lookup_resident", { use_caller_phone: true }, { callSid: "x", callerPhone: "+910000" });
  assert.equal(r3.data.found, false);
});

test("create_ticket requires a flat and deduplicates same flat + trade", () => {
  const noFlat = runTool("create_ticket", { issue: "leak", trade: "plumbing" }, { callSid: "x" });
  assert.equal(noFlat.ok, false);
  const c = ctx();
  const a = runTool("create_ticket", { flat: "B-1204", issue: "leak", trade: "plumbing" }, c);
  const b = runTool("create_ticket", { flat: "B-1204", issue: "leak again", trade: "plumbing" }, c);
  assert.equal(a.data.ticket_id, b.data.ticket_id);
  assert.equal(b.data.duplicate, true);
  assert.equal(store.tickets.length, 1);
});

test("dispatch picks on-shift technician, marks busy, and is idempotent", () => {
  const c = ctx();
  const t = runTool("create_ticket", { flat: "B-1204", issue: "leak", trade: "plumbing" }, c);
  const d = runTool("dispatch_technician", { ticket_id: t.data.ticket_id }, c);
  assert.equal(d.data.technician, "Manjunath"); // Suresh is off shift
  assert.equal(store.technicians.find((x) => x.id === "T1")!.busy, true);
  const again = runTool("dispatch_technician", { ticket_id: t.data.ticket_id }, c);
  assert.equal(again.data.already_dispatched, true);
});

test("dispatch queues for supervisor when nobody is free; unknown ticket fails cleanly", () => {
  const c = ctx();
  store.technicians.find((x) => x.id === "T2")!.busy = true;
  const t = runTool("create_ticket", { flat: "A-0302", issue: "power trip", trade: "electrical" }, c);
  const d = runTool("dispatch_technician", { ticket_id: t.data.ticket_id }, c);
  // v11: the primary electrician is busy, so the available backup electrician (Deepak) is auto-dispatched.
  assert.equal(d.data.dispatched, true);
  assert.match(String(d.data.technician), /Deepak/);
  // With the backup busy too, the ticket is queued for the night supervisor.
  store.technicians.find((x) => x.id === "T8")!.busy = true;
  const t2 = runTool("create_ticket", { flat: "B-1204", issue: "socket not working", trade: "electrical" }, ctx());
  const d2 = runTool("dispatch_technician", { ticket_id: t2.data.ticket_id }, { callSid: "c2" });
  assert.equal(d2.data.dispatched, false);
  const missing = runTool("dispatch_technician", { ticket_id: "NB-9999" }, { callSid: "x" });
  assert.equal(missing.ok, false);
});

test("escalate, update, status and cancel", () => {
  const c = ctx();
  const t = runTool("create_ticket", { flat: "B-1204", issue: "leak", trade: "plumbing" }, c);
  const id = String(t.data.ticket_id);
  runTool("dispatch_technician", { ticket_id: id }, c);
  const u = runTool("update_ticket", { ticket_id: id, note: "also dripping in hall" }, c);
  assert.equal(u.ok, true);
  const e = runTool("escalate_emergency", { ticket_id: id, reason: "Electrical hazard" }, c);
  assert.equal(e.ok, true);
  assert.notEqual(e.data.ticket_id, id);
  assert.equal(store.findTicket(String(e.data.ticket_id))!.status, "escalated");
  assert.equal(store.findTicket(id)!.priority, "routine");
  runTool("escalate_emergency", { ticket_id: id, reason: "Electrical hazard" }, c);
  assert.equal(store.escalations.length, 1);
  const s = runTool("get_ticket_status", { ticket_id: id }, c);
  assert.equal(s.data.ticket_id, id);
  const cancel = runTool("cancel_ticket", { ticket_id: id, reason: "fixed" }, c);
  assert.equal(cancel.data.status, "cancelled");
  assert.equal(store.technicians.find((x) => x.id === "T1")!.busy, false);
  assert.equal(runTool("nope", {}, c).ok, false);
});

test("safety detector catches hazards and ignores ordinary requests", () => {
  assert.equal(detectSafety("I can smell gas")[0].flag, "gas");
  assert.equal(detectSafety("there is smoke in the corridor")[0].flag, "fire");
  assert.equal(detectSafety("my mother is stuck in the lift")[0].flag, "lift_entrapment");
  assert.ok(detectSafety("water is dripping near the switch board").some((h) => h.flag === "electrical_hazard"));
  assert.equal(detectSafety("the tap is dripping slowly").length, 0);
  assert.equal(detectTrade("the geyser is leaking"), "plumbing");
  assert.equal(detectTrade("no power in the flat"), "electrical");
  assert.equal(detectTrade("मेरे फ्लैट में पानी लीक हो रहा है"), "plumbing");
  assert.equal(detectSafety("गैस की smell आ रही है")[0].flag, "gas");
});

test("cleanForSpeech removes markdown and spells ticket ids, including unicode hyphens", () => {
  assert.equal(cleanForSpeech("**Ticket** NB-1001 is ready"), "Ticket N B, one zero zero one is ready");
  assert.equal(cleanForSpeech("Ticket NB\u20111001"), "Ticket N B, one zero zero one");
});

test("OpenAI-style stream parser assembles tokens and tool calls", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"abc","function":{"name":"create_","arguments":"{\\"flat\\""}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ticket","arguments":":\\"B-1204\\"}"}}]}}]}\n',
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\n',
    'data: {"choices":[{"delta":{"content":"there."}}]}\n',
    "data: [DONE]\n",
  ];
  const stream = new ReadableStream<Uint8Array>({ start(ctrl) { const enc = new TextEncoder(); for (const c of chunks) ctrl.enqueue(enc.encode(c)); ctrl.close(); } });
  const tokens: string[] = [];
  const res = await parseOpenAIStream(stream, (tk) => tokens.push(tk));
  assert.equal(res.text, "Hello there.");
  assert.deepEqual(tokens, ["Hello ", "there."]);
  assert.equal(res.toolCalls[0].function.name, "create_ticket");
  assert.equal(res.toolCalls[0].function.arguments, '{"flat":"B-1204"}');
});

test("provider selection respects LLM_PROVIDER and never needs keys for rules mode", () => {
  assert.deepEqual(selectProviders({ LLM_PROVIDER: "rules", GROQ_API_KEY: "x" }), []);
  assert.deepEqual(selectProviders({}), []);
  assert.deepEqual(selectProviders({ GROQ_API_KEY: "x", GEMINI_API_KEY: "y" }).map((p) => p.name), ["groq", "gemini"]);
  assert.deepEqual(selectProviders({ LLM_PROVIDER: "gemini", GROQ_API_KEY: "x", GEMINI_API_KEY: "y" }).map((p) => p.name), ["gemini", "groq"]);
});

test("TwiML escapes XML special characters", () => {
  assert.equal(escapeXml("a<b>&\"'"), "a&lt;b&gt;&amp;&quot;&apos;");
  assert.match(relayTwiml("wss://x.example/ws?a=1&b=2"), /a=1&amp;b=2/);
});
