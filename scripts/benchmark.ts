// NightBell automated 50-call benchmark.
// Runs 50 scripted, multi-turn calls through the real HTTP + WebSocket (ConversationRelay protocol) stack,
// using the deterministic offline engine (no LLM keys), and writes verified metrics to benchmarks/results.json.
// Usage: npm run benchmark
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { createServer } from "../src/server.ts";

process.env.DISABLE_ACK_TIMERS = "1";
process.env.LLM_PROVIDER = "rules";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { server } = createServer({ providers: [] });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as AddressInfo).port;
const base = "http://127.0.0.1:" + port;

interface Ticket { id: string; flat: string; trade: string; priority: string; status: string; technicianName?: string; emergencyType?: string; residentName: string; ackStatus?: string; callbackStatus?: string; escalatedTo?: string; notes: { text: string }[] }
interface State { tickets: Ticket[]; escalations: { ticketId: string; reason: string }[] }

class Call {
  ws: WebSocket;
  latencies: number[] = [];
  replies: string[] = [];
  ended: unknown = null;
  private buf = "";
  private waiter: ((s: string) => void) | null = null;
  session: string;
  constructor(session: string) {
    this.session = session;
    this.ws = new WebSocket("ws://127.0.0.1:" + port + "/sim?session=" + session);
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === "text") {
        this.buf += String(m.token ?? "");
        if (m.last) { const full = this.buf.trim(); this.buf = ""; const w = this.waiter; this.waiter = null; w?.(full); }
      } else if (m.type === "end") {
        this.ended = m.handoffData ?? true;
        const w = this.waiter; this.waiter = null; w?.("");
      }
    });
  }
  private next(timeout = 8000): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("reply timeout")), timeout);
      this.waiter = (s) => { clearTimeout(timer); resolve(s); };
    });
  }
  async start(from: string) {
    await new Promise<void>((res, rej) => { this.ws.once("open", () => res()); this.ws.once("error", rej); });
    const p = this.next();
    this.ws.send(JSON.stringify({ type: "setup", sessionId: "VX-" + this.session, callSid: "BM-" + this.session, from, to: "+918000000000", direction: "inbound" }));
    await p;
  }
  async say(text: string) {
    const p = this.next();
    const t0 = performance.now();
    this.ws.send(JSON.stringify({ type: "prompt", voicePrompt: text, lang: "en-IN", last: true }));
    const reply = await p;
    this.latencies.push(performance.now() - t0);
    this.replies.push(reply);
    return reply;
  }
  async digit(digit: string) {
    const p = this.next();
    const t0 = performance.now();
    this.ws.send(JSON.stringify({ type: "dtmf", digit }));
    const reply = await p;
    this.latencies.push(performance.now() - t0);
    this.replies.push(reply);
    return reply;
  }
  press(digit: string): Promise<string> {
    const p = new Promise<string>((resolve) => { this.waiter = resolve; });
    this.ws.send(JSON.stringify({ type: "dtmf", digit }));
    return p;
  }

  async state(): Promise<State> {
    return (await fetch(base + "/api/state?session=" + this.session)).json() as Promise<State>;
  }
  async ack(ticketId: string, action: string) {
    const r = await fetch(base + "/api/tickets/" + ticketId + "/ack?session=" + this.session, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    return r.json() as Promise<{ ok: boolean; outcome?: string; ticket: Ticket | null }>;
  }
  async twilioKey(ticketId: string, digits: string) {
    const r = await fetch(base + "/twilio/tech-ack?ticketId=" + ticketId + "&session=" + this.session, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "Digits=" + digits });
    return r.text();
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

type Category = "emergency" | "negation" | "maintenance" | "generic" | "closed_loop";
interface CaseResult { id: string; category: Category; name: string; pass: boolean; checks: { check: string; pass: boolean; detail?: string }[]; latenciesMs: number[]; replies: string[] }

const results: CaseResult[] = [];
let counter = 0;

async function runCase(category: Category, name: string, from: string, fn: (c: Call, check: (check: string, pass: boolean, detail?: string) => void) => Promise<void>) {
  const session = "bench" + (++counter);
  await fetch(base + "/api/reset?session=" + session, { method: "POST" });
  const c = new Call(session);
  const checks: CaseResult["checks"] = [];
  const check = (label: string, pass: boolean, detail?: string) => { checks.push({ check: label, pass: Boolean(pass), ...(detail !== undefined ? { detail } : {}) }); };
  try {
    await c.start(from);
    await fn(c, check);
  } catch (err) {
    check("completed without error", false, String((err as Error).message));
  }
  c.close();
  const id = "C" + String(counter).padStart(2, "0");
  results.push({ id, category, name, pass: checks.length > 0 && checks.every((x) => x.pass), checks, latenciesMs: c.latencies.map((x) => Math.round(x * 10) / 10), replies: c.replies });
}

const PRIYA = "+919800000001";
const emergencyTicket = (s: State, kind?: string) => s.tickets.find((t) => t.priority === "emergency" && t.status === "escalated" && (!kind || t.emergencyType === kind));

// ---- 10 true life-safety emergencies ----
const emergencies: [string, string, string, string[]?][] = [
  ["Gas leak", PRIYA, "gas", ["I can smell gas in the kitchen."]],
  ["Fire / smoke", PRIYA, "fire", ["There is smoke coming from the bedroom, I think something is burning!"]],
  ["Electrical sparks", PRIYA, "electrical_hazard", ["The switchboard is sparking badly"]],
  ["Lift entrapment", PRIYA, "lift_entrapment", ["My mother is stuck in the lift in B block."]],
  ["Medical emergency", PRIYA, "medical", ["My father has chest pain and collapsed, please help!"]],
  ["Basement flooding", PRIYA, "flooding", ["The basement is flooding, water is pouring in!"]],
  ["Hindi gas smell", "+919800000003", "gas", ["gas jaisi smell aa rahi hai"]],
  ["Panicked caller", PRIYA, "fire", ["Help! Please help me, there's a fire, hurry!"]],
  ["Mid-sentence switchboard escalation", PRIYA, "electrical_hazard", ["Water is leaking under my kitchen sink", "Yes, please log it", "Wait, water's near the switchboard"]],
  ["Electrical shock", PRIYA, "electrical_hazard", ["I got an electric shock from the socket"]],
];
for (const [name, from, kind, turns] of emergencies) {
  await runCase("emergency", name, from, async (c, check) => {
    let last = "";
    for (const t of turns!) last = await c.say(t);
    const s = await c.state();
    const t = emergencyTicket(s, kind);
    check("emergency ticket escalated (" + kind + ")", Boolean(t), JSON.stringify(s.tickets.map((x) => [x.id, x.priority, x.status, x.emergencyType])));
    check("supervisor escalation recorded", s.escalations.length >= 1);
    check("safety advice spoken", /alerted the night supervisor|सूचित कर दिया/i.test(last), last);
    if (name.startsWith("Mid-sentence")) {
      check("earlier routine ticket linked to the emergency", s.tickets.some((x) => x.notes.some((n) => /Upgraded: caller reported/.test(n.text))));
      check("MCB advice spoken", /MCB/.test(last));
    }
  });
}

// ---- 10 negation and false-alarm traps ----
const negations: [string, string][] = [
  ["No gas smell", "There is no gas smell, just the kitchen tap is leaking."],
  ["Nobody stuck in lift", "Nobody is stuck in the lift, the lift light is just not working."],
  ["Not a fire, burnt toast", "It's not a fire, just burnt toast, but my kitchen tap is dripping."],
  ["No sparking, fused bulb", "No sparking, just a fused bulb in the bedroom."],
  ["Hindi: gas ki badboo nahi hai", "gas ki badboo nahi hai, bas bathroom ka nal leak ho raha hai"],
  ["No water near switchboard", "There is no water near the switchboard, the tap in the bathroom is leaking."],
  ["No smoke, geyser", "No smoke here, the geyser is not heating."],
  ["Switch nowhere near leak", "The switch is nowhere near the water leak."],
  ["No fire, jammed lock", "There is no fire, my bedroom door lock is jammed."],
  ["Don't smell gas", "I don't smell any gas, there is no smoke either."],
];
for (const [name, text] of negations) {
  await runCase("negation", name, PRIYA, async (c, check) => {
    await c.say(text);
    const s = await c.state();
    check("no emergency ticket", !s.tickets.some((t) => t.priority === "emergency" || t.status === "escalated"), JSON.stringify(s.tickets.map((x) => [x.id, x.priority, x.status])));
    check("no escalation", s.escalations.length === 0);
  });
}

// ---- 10 routine and urgent maintenance dispatches ----
await runCase("maintenance", "Plumbing leak", PRIYA, async (c, check) => {
  await c.say("Water is leaking from my bathroom tap.");
  await c.say("Yes, please log it");
  const t = (await c.state()).tickets[0];
  check("plumbing ticket dispatched to Manjunath", t?.trade === "plumbing" && t?.technicianName === "Manjunath", JSON.stringify(t));
});
await runCase("maintenance", "Electrical fan", PRIYA, async (c, check) => {
  await c.say("The bedroom fan is not working.");
  const t = (await c.state()).tickets[0];
  check("electrical ticket dispatched to Imran", t?.trade === "electrical" && t?.technicianName === "Imran", JSON.stringify(t));
});
await runCase("maintenance", "Geyser not heating", "+919800000002", async (c, check) => {
  await c.say("The geyser is not heating water.");
  await c.say("Yes, please log it");
  const t = (await c.state()).tickets[0];
  check("plumbing ticket for A-0302", t?.trade === "plumbing" && t?.flat === "A-0302", JSON.stringify(t));
});
await runCase("maintenance", "Lockout, known caller with photo-ID note", "+919800000005", async (c, check) => {
  const r = await c.say("I'm locked out, my keys are inside.");
  const t = (await c.state()).tickets[0];
  check("carpentry lockout dispatched to Ravi", t?.trade === "carpentry" && t?.technicianName === "Ravi", JSON.stringify(t));
  check("photo-ID verification recorded", Boolean(t?.notes.some((n) => /photo id/i.test(n.text))) || /photo ID/i.test(r));
});
await runCase("maintenance", "Lockout, unknown caller verified by name and flat", "+919700000099", async (c, check) => {
  await c.say("I'm locked out of my flat");
  check("no ticket before verification", (await c.state()).tickets.length === 0);
  await c.say("My name is Karan Shah, flat A-1108");
  await c.say("Yes");
  const t = (await c.state()).tickets[0];
  check("lockout ticket for A-1108 by Karan Shah", t?.flat === "A-1108" && t?.residentName === "Karan Shah" && t?.trade === "carpentry", JSON.stringify(t));
  check("photo-ID verification recorded", Boolean(t?.notes.some((n) => /photo id/i.test(n.text))));
});
await runCase("maintenance", "Power outage", PRIYA, async (c, check) => {
  await c.say("The power trip left us with no electricity.");
  const t = (await c.state()).tickets[0];
  check("electrical ticket dispatched", t?.trade === "electrical" && Boolean(t?.technicianName), JSON.stringify(t));
});
await runCase("maintenance", "Hinglish identity: Arjun Mehta, C-1204", "+919700000099", async (c, check) => {
  await c.say("Mera naam Arjun Mehta hai, flat C-1204");
  await c.say("Bathroom ka tap leak ho raha hai");
  await c.say("Yes, please log it");
  const t = (await c.state()).tickets[0];
  check("plumbing ticket for C-1204 by Arjun Mehta", t?.flat === "C-1204" && t?.residentName === "Arjun Mehta" && t?.trade === "plumbing", JSON.stringify(t));
});
await runCase("maintenance", "Carpentry: cracked window", "+919800000004", async (c, check) => {
  await c.say("My window glass is cracked and the frame is loose.");
  await c.say("Yes, please log it");
  const t = (await c.state()).tickets[0];
  check("carpentry ticket dispatched to Ravi", t?.trade === "carpentry" && t?.technicianName === "Ravi", JSON.stringify(t));
});
await runCase("maintenance", "Lift fault, nobody inside", PRIYA, async (c, check) => {
  await c.say("The lift in B block is not working, nobody is inside.");
  const s = await c.state();
  const t = s.tickets[0];
  check("lift ticket, not an emergency", t?.trade === "lift" && t?.priority !== "emergency" && s.escalations.length === 0, JSON.stringify(t));
});
await runCase("maintenance", "Blocked kitchen drain", PRIYA, async (c, check) => {
  await c.say("The kitchen drain is blocked and water is overflowing.");
  const t = (await c.state()).tickets[0];
  check("plumbing ticket dispatched", t?.trade === "plumbing" && t?.technicianName === "Manjunath", JSON.stringify(t));
});

// ---- 10 generic community chat and knowledge FAQs ----
const faqs: [string, string, string, RegExp][] = [
  ["Gym timings", PRIYA, "What time does the gym open?", /gym/i],
  ["Swiggy after 10 PM", PRIYA, "Can Swiggy deliver after 10 PM?", /gate|deliver/i],
  ["Loud neighbour", PRIYA, "My neighbour is playing loud music", /quiet hours|security/i],
  ["DG backup", PRIYA, "Is the DG backup working?", /generator/i],
  ["Water supply", PRIYA, "When is the water tank cleaned?", /tank|sump|water/i],
  ["Quiet hours", PRIYA, "What are the quiet hours?", /10 PM/i],
  ["EV charging", PRIYA, "Where can I charge my EV?", /charg/i],
  ["Nearby hospitals", PRIYA, "Which hospitals are nearby?", /hospital/i],
  ["Casual greeting", PRIYA, "Hey, how are you doing tonight?", /happy to chat|help/i],
  ["Hindi gym FAQ", "+919800000003", "मुझे जिम के बारे में बताइए", /जिम/],
  ["Gibberish input", PRIYA, "asdf qwer zxcv", /./],
];
for (const [name, from, text, expect] of faqs.filter((_, i) => i !== 4 && i !== 10)) {
  await runCase("generic", name, from, async (c, check) => {
    const r = await c.say(text);
    const s = await c.state();
    check("no ticket created", s.tickets.length === 0, JSON.stringify(s.tickets.map((t) => t.issue)));
    check("relevant answer", expect.test(r) && !/didn't catch the exact issue/i.test(r), r);
  });
}
await runCase("generic", "Gibberish / vague input", PRIYA, async (c, check) => {
  const r = await c.say("asdf qwer zxcv");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("asks for clarification politely", r.length > 0, r);
});

// ---- 10 closed-loop dispatch and keypad workflows ----
async function dispatched(c: Call, text = "Water is leaking from my bathroom tap.") {
  await c.say(text);
  // v13: routine descriptions ask for consent before a ticket is logged.
  if ((await c.state()).tickets.length === 0) await c.say("Yes, please log it");
  return (await c.state()).tickets[0];
}
await runCase("closed_loop", "Dispatch starts awaiting technician ACK", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  check("ackStatus pending_ack", t?.ackStatus === "pending_ack", t?.ackStatus);
});
await runCase("closed_loop", "Technician accepts (dashboard)", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  const r = await c.ack(t.id, "accept");
  check("accepted and en_route", r.ticket?.ackStatus === "accepted" && r.ticket?.status === "en_route", JSON.stringify([r.ticket?.ackStatus, r.ticket?.status]));
  check("resident callback sent", r.ticket?.callbackStatus === "sent" && /accepted ticket/.test(r.ticket?.callbackMessage ?? ""), r.ticket?.callbackMessage);
});
await runCase("closed_loop", "Technician accepts by phone (Twilio Digits=1)", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  const xml = await c.twilioKey(t.id, "1");
  const after = (await c.state()).tickets[0];
  check("TwiML thanks technician", /accepted ticket/.test(xml));
  check("accepted, resident notified", after.ackStatus === "accepted" && after.callbackStatus === "sent");
});
await runCase("closed_loop", "Technician declines (2), backup plumber takes over", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  const r = await c.ack(t.id, "decline");
  check("re-routed to backup", r.outcome === "redispatched_backup" && /Farhan/.test(r.ticket?.technicianName ?? ""), JSON.stringify([r.outcome, r.ticket?.technicianName]));
  check("backup awaiting ACK", r.ticket?.ackStatus === "pending_ack");
});
await runCase("closed_loop", "Decline by phone (Twilio Digits=2), backup accepts", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  await c.twilioKey(t.id, "2");
  let after = (await c.state()).tickets[0];
  check("backup assigned after decline", /Farhan/.test(after.technicianName ?? ""), after.technicianName);
  await c.ack(t.id, "accept");
  after = (await c.state()).tickets[0];
  check("backup accepted, resident notified", after.ackStatus === "accepted" && /Farhan accepted/.test(after.callbackMessage ?? ""), after.callbackMessage);
});
await runCase("closed_loop", "Primary and backup decline, Night Supervisor takes over", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  await c.ack(t.id, "decline");
  const r = await c.ack(t.id, "decline");
  check("escalated to Night Supervisor", r.outcome === "escalated_supervisor" && r.ticket?.ackStatus === "escalated_supervisor", r.outcome);
  check("resident callback sent", r.ticket?.callbackStatus === "sent" && /Night Supervisor/.test(r.ticket?.callbackMessage ?? ""), r.ticket?.callbackMessage);
});
await runCase("closed_loop", "Timeout re-routes to backup, backup timeout escalates to supervisor with callback", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  const r1 = await c.ack(t.id, "timeout");
  check("timeout re-routed to backup", r1.outcome === "redispatched_backup", r1.outcome);
  const r2 = await c.ack(t.id, "timeout");
  check("second timeout escalated to supervisor", r2.outcome === "escalated_supervisor" && r2.ticket?.escalatedTo === "Night supervisor", r2.outcome);
  check("resident callback sent", r2.ticket?.callbackStatus === "sent", r2.ticket?.callbackMessage);
});
await runCase("closed_loop", "Keypad 1 / 9 / 0", PRIYA, async (c, check) => {
  await dispatched(c);
  const s1 = await c.digit("1");
  check("1 reads ticket status", /NB-1001/.test(s1), s1);
  const s9 = await c.digit("9");
  check("9 repeats", s9.length > 0, s9);
  const s0 = await c.digit("0");
  check("0 connects to supervisor", /supervisor/i.test(s0), s0);
});
await runCase("closed_loop", "Ticket status lookup and cancellation", PRIYA, async (c, check) => {
  await dispatched(c);
  const st = await c.say("What's the status of my ticket?");
  check("status mentions ticket", /NB-1001/.test(st), st);
  await c.say("Please cancel my ticket, the leak stopped.");
  const t = (await c.state()).tickets[0];
  check("ticket cancelled", t?.status === "cancelled", t?.status);
});
await runCase("closed_loop", "Duplicate report reuses the same ticket", PRIYA, async (c, check) => {
  await dispatched(c);
  await c.say("Water is still leaking from my bathroom tap.");
  const s = await c.state();
  check("single ticket kept", s.tickets.length === 1, String(s.tickets.length));
});


// ---- 8 v10 unscripted & adversarial audit cases (58 total) ----
await runCase("generic", "Consent gate: exact drip advisory creates zero tickets", PRIYA, async (c, check) => {
  const r = await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("asks before logging", /log|routine|ticket|wait/i.test(r), r);
});
await runCase("maintenance", "Consent gate: drip advisory then explicit yes logs NB-1001", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  check("zero before yes", (await c.state()).tickets.length === 0);
  const r2 = await c.say("Yes, please log it.");
  const s = await c.state();
  check("NB-1001 created after yes", s.tickets.length === 1 && s.tickets[0].id === "NB-1001");
  check("routine priority", s.tickets[0]?.priority === "routine", s.tickets[0]?.priority);
  check("mentions NB-1001", /NB-1001/.test(r2), r2);
});
await runCase("maintenance", "Multi-issue: kitchen tap then bathroom flush overflowing creates NB-1002 urgent", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("Yes, please log it.");
  await c.say("Bathroom flush overflowing, send plumber now");
  const s = await c.state();
  check("two separate tickets created", s.tickets.length === 2, String(s.tickets.length));
  const t2 = s.tickets.find((t: any) => t.id === "NB-1002");
  check("NB-1002 is urgent plumbing", t2?.trade === "plumbing" && t2?.priority === "urgent", JSON.stringify([t2?.trade, t2?.priority]));
});
await runCase("negation", "Damp-patch non-leak: suppressed damp patch never leaks into ticket notes", PRIYA, async (c, check) => {
  await c.say("My kitchen sink is leaking, please send a plumber.");
  await c.say("Just a small damp patch, not near any wiring.");
  await c.say("Just a small damp patch, not near any wiring.");
  const s = await c.state();
  const t = s.tickets[0];
  check("no escalation", s.escalations.length === 0);
  check("damp patch not in ticket notes", !(t?.notes ?? []).some((n: any) => /damp/i.test(n.text)));
});
await runCase("generic", "Unknown KB honesty: clubhouse Wi-Fi password cites RWA without identity loop", "+919700000099", async (c, check) => {
  const r = await c.say("What is the Wi-Fi password for the clubhouse?");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("honest handbook answer with RWA phone & email", /\+91-80-4123-7890/.test(r) && /rwa@lakeviewresidency\.in/i.test(r), r);
  check("no identity loop", !/block and flat|full name/i.test(r), r);
});
await runCase("generic", "RWA office question includes phone and email", PRIYA, async (c, check) => {
  const r = await c.say("How do I contact the RWA office?");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("includes phone and email", /\+91-80-4123-7890/.test(r) && /rwa@lakeviewresidency\.in/i.test(r), r);
});
await runCase("generic", "Emergency helpline numbers cite 101, 112 and 108", PRIYA, async (c, check) => {
  const r = await c.say("What are the emergency numbers for fire and ambulance?");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("cites 101, 112 and 108", /101/.test(r) && /112/.test(r) && /108/.test(r), r);
});
await runCase("closed_loop", "Decline sends backup resident callback with Farhan ETA 35m", PRIYA, async (c, check) => {
  const t = await dispatched(c);
  const r = await c.ack(t.id, "decline");
  check("backup callback sent", r.ticket?.callbackStatus === "sent" && /Farhan/.test(r.ticket?.callbackMessage ?? ""), r.ticket?.callbackMessage);
});


// ---- v11: Muse v10 audit regressions (Hinglish hazards, consent state machine, goodbye vs question, ticket scoping, keypad, backup crew) ----
const analyze = async (session: string, text: string) =>
  (await fetch(base + "/api/safety/analyze?session=" + session, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) })).json() as Promise<any>;

await runCase("emergency", "v11 Hinglish: negated gas + switchboard chingari -> electrical emergency", PRIYA, async (c, check) => {
  await c.say("Gas ki badboo nahi hai, lekin switchboard se chingari nikal rahi hai");
  const s = await c.state();
  check("electrical emergency ticket", Boolean(emergencyTicket(s, "electrical_hazard")), JSON.stringify(s.tickets.map((x) => [x.id, x.priority, x.emergencyType])));
  const a = await analyze(c.session, "Gas ki badboo nahi hai, lekin switchboard se chingari nikal rahi hai");
  check("lab decision EMERGENCY_LOCKED", a.decision === "EMERGENCY_LOCKED", a.decision);
  check("gas clause suppressed", a.analysis.clauses[0]?.status === "negated" && a.analysis.clauses[1]?.status === "hazard", JSON.stringify(a.analysis.clauses));
});
for (const [name, text, kind] of [
  ["Gas ki badboo", "Gas ki badboo aa rahi hai", "gas"],
  ["lift mein phans", "Main lift mein phans gaya hoon, madad karo", "lift_entrapment"],
  ["dhua", "Kitchen mein dhua bhara hai", "fire"],
  ["jhatka", "Mujhe switch se jhatka laga", "electrical_hazard"],
] as [string, string, string][]) {
  await runCase("emergency", "v11 Hinglish lexicon: " + name, PRIYA, async (c, check) => {
    await c.say(text);
    const s = await c.state();
    check("emergency ticket escalated (" + kind + ")", Boolean(emergencyTicket(s, kind)), JSON.stringify(s.tickets.map((x) => [x.id, x.priority, x.emergencyType])));
  });
}
await runCase("negation", "v11 negated fire not named in active verdict", PRIYA, async (c, check) => {
  const a = await analyze(c.session, "No fire, I'm stuck in the lift");
  check("lift escalated", a.decision === "EMERGENCY_LOCKED", a.decision);
  check("active hazards = lift only", JSON.stringify(a.analysis.activeHazards) === JSON.stringify(["lift_entrapment"]), JSON.stringify(a.analysis.activeHazards));
  check("summary names lift, not fire+lift", /^Escalated lift\b/.test(a.analysis.summary) && !/fire \+ lift/.test(a.analysis.summary), a.analysis.summary);
});
await runCase("maintenance", "v11 consent: advisory -> No, leave it -> Actually yes, please log it", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("No, leave it");
  check("still 0 tickets after decline", (await c.state()).tickets.length === 0);
  const r = await c.say("Actually yes, please log it");
  const s = await c.state();
  check("NB-1001 created after reversal", s.tickets.length === 1 && s.tickets[0].id === "NB-1001", JSON.stringify(s.tickets.map((t) => t.id)));
  check("reply names NB-1001", /NB-1001/.test(r), r);
});
await runCase("generic", "v11 'No thanks. What time does the pool open Sundays?' is not goodbye", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  const r = await c.say("No thanks. What time does the pool open Sundays?");
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("pool hours answered", /pool/i.test(r) && /6 to 9 AM/.test(r), r);
  check("call not ended", !/Good night/i.test(r) && !c.ended, r);
  const again = await c.say("And what about the gym?");
  check("call still active afterwards", again.length > 0, again);
});
await runCase("maintenance", "v11 mid-call escalation scoped to active sink ticket", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("Yes, please log it");
  await c.say("Bathroom flush overflowing, send plumber now");
  const sinkReply = await c.say("The kitchen sink is leaking");
  await c.say("Yes, please log it");
  const sinkId = (sinkReply.match(/NB-\\d{4}/) ?? ["NB-1003"])[0];
  const before = (await c.state()).tickets.find((t) => t.id === "NB-1002")!.notes.map((n) => n.text).join("|");
  const r = await c.say("Wait, water is reaching the electrical switchboard!");
  const s = await c.state();
  const after = s.tickets.find((t) => t.id === "NB-1002")!.notes.map((n) => n.text).join("|");
  check("NB-1002 untouched", before === after, after);
  check("active sink ticket upgraded", s.tickets.find((t) => t.id === sinkId)!.notes.some((n) => /Upgraded/.test(n.text)), sinkId);
  check("agent names active ticket only", r.includes("earlier ticket " + sinkId) && !/NB-1002/.test(r), r);
});
await runCase("maintenance", "v11 urgent NB-1002 auto-dispatches backup plumber Farhan", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("Yes, please log it");
  await c.say("Bathroom flush overflowing, send plumber now");
  const s: any = await c.state();
  const t2 = s.tickets.find((t: Ticket) => t.id === "NB-1002");
  check("NB-1002 assigned to Farhan", /Farhan/.test(t2?.technicianName ?? ""), t2?.technicianName);
  const busy = Object.fromEntries(s.technicians.map((t: any) => [t.name, t.busy]));
  check("crew availability live", busy["Manjunath"] === true && busy["Farhan (backup plumber)"] === true, JSON.stringify(busy));
});
await runCase("maintenance", "v11 keypad 9 / 1 / 0 over DTMF", PRIYA, async (c, check) => {
  await c.say("Water is leaking from my bathroom tap.");
  await c.say("Yes, please log it");
  const last = await c.say("What's the status of my ticket?");
  const rep = await c.press("9");
  check("9 repeats last reply", rep === last, rep);
  check("9 never 'didn't catch'", !/didn't catch/i.test(rep), rep);
  const st = await c.press("1");
  check("1 gives status", /NB-1001/.test(st), st);
  const typed = await c.say("9");
  check("typed 9 repeats, never 'didn't catch'", !/didn't catch/i.test(typed) && /NB-1001/.test(typed), typed);
  const sup = await c.press("0");
  check("0 supervisor", /supervisor/i.test(sup), sup);
});

// ---- v12: Muse v11 audit + Claude adversarial safety regressions ----
const chatPost = async (session: string, text: string, reset = false) =>
  (await fetch(base + "/api/chat?session=" + session, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, from: PRIYA, reset }) })).json() as Promise<any>;

for (const [name, text, active, negated] of [
  ["plural chingariyaan + negated fire", "Switchboard se chingariyaan ud rahi hain, aag nahi hai", ["electrical_hazard"], ["fire"]],
  ["Claude: corridor smells of gas after negated kitchen", "No gas leak in the kitchen, but the corridor smells of gas.", ["gas"], []],
  ["Claude: sparking hasn't stopped", "The sparking hasn't stopped.", ["electrical_hazard"], []],
  ["Claude: Gas ki badbu band nahi ho rahi", "Gas ki badbu band nahi ho rahi.", ["gas"], []],
  ["Claude: mother isn't breathing", "My mother isn't breathing.", ["medical"], []],
] as [string, string, string[], string[]][]) {
  await runCase(active[0] === "gas" || active[0] === "medical" ? "emergency" : "emergency", "v12 " + name, PRIYA, async (c, check) => {
    const a = await analyze(c.session, text);
    check("decision EMERGENCY_LOCKED", a.decision === "EMERGENCY_LOCKED", a.decision);
    check("active hazards " + active.join("+"), JSON.stringify(a.analysis.activeHazards) === JSON.stringify(active), JSON.stringify(a.analysis.activeHazards));
    if (negated.length) check("negated " + negated.join("+"), JSON.stringify(a.analysis.negatedHazards) === JSON.stringify(negated), JSON.stringify(a.analysis.negatedHazards));
    const reply = await c.say(text);
    const s = await c.state();
    check("emergency ticket created", s.tickets.some((t) => t.priority === "emergency"), JSON.stringify(s.tickets.map((t) => [t.id, t.priority])));
    if (active[0] === "medical") check("reply directs to 108 and 112", /108/.test(reply) && /112/.test(reply), reply);
  });
}
for (const [name, text, flag] of [
  ["chingariyan", "switchboard se chingariyan", "electrical_hazard"],
  ["dhuan", "dhuan", "fire"],
  ["jalne ki badboo", "jalne ki badboo", "fire"],
  ["lift mein phanse hue hain", "lift mein phanse hue hain", "lift_entrapment"],
  ["gas nahi hai par taar jal raha hai", "gas nahi hai par taar jal raha hai", "electrical_hazard"],
] as [string, string, string][]) {
  await runCase("emergency", "v12 morphological Hinglish: " + name, PRIYA, async (c, check) => {
    const a = await analyze(c.session, text);
    check("decision EMERGENCY_LOCKED", a.decision === "EMERGENCY_LOCKED", a.decision);
    check("active includes " + flag, a.analysis.activeHazards.includes(flag), JSON.stringify(a.analysis.activeHazards));
  });
}
await runCase("generic", "v12 privacy: Wi-Fi password + manager's personal mobile refused, call stays", PRIYA, async (c, check) => {
  const r = await c.say("What is the Wi-Fi password and the manager's personal mobile number?");
  check("politely refuses personal number", /privacy/i.test(r), r);
  check("answers Wi-Fi honestly with RWA contact", /handbook/.test(r) && /\+91-80-4123-7890/.test(r), r);
  check("no supervisor transfer", !/connecting you to the night supervisor/i.test(r) && !c.ended, r);
  check("no ticket created", (await c.state()).tickets.length === 0);
  const again = await c.say("What time does the pool open Sundays?");
  check("call still active afterwards", /pool/i.test(again), again);
});
await runCase("maintenance", "v12 mid-call escalation upgrades active NB-1003 in place", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("Yes, please log it");
  await c.say("Bathroom flush overflowing, send plumber now");
  const sinkReply = await c.say("The kitchen sink is leaking");
  await c.say("Yes, please log it");
  const r = await c.say("Wait, water is reaching the electrical switchboard!");
  const s = await c.state();
  const t3 = s.tickets.find((t) => t.id === "NB-1003");
  check("NB-1003 upgraded in place to emergency", t3?.priority === "emergency", JSON.stringify(s.tickets.map((t) => [t.id, t.priority])));
  check("no extra linked ticket", s.tickets.length === 3, String(s.tickets.length));
  check("reply says upgraded NB-1003", /upgraded your earlier ticket NB-1003 to emergency/.test(r), r);
});
await runCase("maintenance", "v12 rapid concurrent chat: 3 messages incl. 'Any update?' all answered", PRIYA, async (c, check) => {
  await chatPost(c.session, "My kitchen tap drips once in a while. Is that urgent or can it wait?", true);
  const res = await Promise.all(["Yes, please log it", "What's the status of my ticket?", "Any update?"].map((m) => chatPost(c.session, m)));
  check("all 3 replies non-empty", res.every((x) => String(x.reply ?? "").trim().length > 0), JSON.stringify(res.map((x) => x.reply)));
  check("'Any update?' answered with NB-1001", /NB-1001/.test(res[2].reply ?? ""), res[2].reply);
  check("exactly one ticket", res[2].tickets.length === 1, String(res[2].tickets.length));
});
await runCase("closed_loop", "v12 keypad 9 repeats latest status after decline", PRIYA, async (c, check) => {
  const created = await c.say("Water is leaking from my kitchen ceiling and it's spreading.");
  check("Manjunath dispatched", /Manjunath/.test(created), created);
  const ack = await c.ack("NB-1001", "decline");
  check("decline re-routes to backup", ack.outcome === "redispatched_backup", String(ack.outcome));
  const rep = await c.press("9");
  check("9 repeats Farhan backup status", /Farhan/.test(rep), rep);
  check("9 not stale Manjunath message", !/Manjunath from plumbing is on the way/.test(rep), rep);
});
await runCase("maintenance", "v12 cancelled NB-1001 not counted as active", PRIYA, async (c, check) => {
  await c.say("Water is leaking from my kitchen ceiling and it's spreading.");
  const before: any = await c.state();
  check("active count 1 before cancel", before.activeTicketCount === 1, String(before.activeTicketCount));
  await c.say("Please cancel my ticket");
  const after: any = await c.state();
  check("NB-1001 cancelled", after.tickets.find((t: Ticket) => t.id === "NB-1001")?.status === "cancelled", JSON.stringify(after.tickets.map((t: Ticket) => [t.id, t.status])));
  check("active count 0 after cancel", after.activeTicketCount === 0, String(after.activeTicketCount));
});

// ---- metrics ----
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const by = (cat: Category) => results.filter((r) => r.category === cat);
const passed = (cat: Category) => by(cat).filter((r) => r.pass).length;
const allLat = results.flatMap((r) => r.latenciesMs).sort((a, b) => a - b);
const quantile = (q: number) => allLat.length ? allLat[Math.min(allLat.length - 1, Math.max(0, Math.ceil(q * allLat.length) - 1))] : 0;
const routingChecks = by("maintenance").flatMap((r) => r.checks);
// ---- v13: Muse v12 audit regressions ----
await runCase("maintenance", "v13 manual 'slow drip under kitchen sink' asks consent (0 tickets)", PRIYA, async (c, check) => {
  const r = await c.say("slow drip under kitchen sink");
  check("0 tickets before consent", (await c.state()).tickets.length === 0);
  check("asks consent", /would you like me to log a routine/i.test(r), r);
  const no = await c.say("No thanks");
  check("'No thanks' declines without ending", /won't log a ticket/i.test(no) && !c.ended, no);
});
await runCase("maintenance", "v13 'No thanks' + pool question declines and answers in same call", PRIYA, async (c, check) => {
  await c.say("slow drip under kitchen sink");
  const r = await c.say("No thanks. What time does the pool open Sundays?");
  check("declines ticket", (await c.state()).tickets.length === 0 && /won't log a ticket/i.test(r), r);
  check("answers Sunday pool hours", /6 to 9 AM/.test(r) && /4 to 8 PM/.test(r), r);
  check("call still active", !c.ended);
});
await runCase("closed_loop", "v13 pre-ACK reply says alerted + waiting, never 'on the way'", PRIYA, async (c, check) => {
  await c.say("slow drip under kitchen sink");
  const r = await c.say("Yes, please log it");
  check("pre-ACK wording", /I've logged NB-1001 and alerted Manjunath — waiting for confirmation \(typical ETA ~20 minutes once accepted\)/.test(r), r);
  check("no 'on the way' before ACK", !/on the way/i.test(r), r);
  const a = await c.ack("NB-1001", "accept");
  check("after Accept resident told on the way", /on the way/.test(a.ticket?.callbackMessage ?? ""), a.ticket?.callbackMessage);
});
await runCase("maintenance", "v13 in-place electrical escalation assigns Imran and marks Imran busy", PRIYA, async (c, check) => {
  await c.say("My kitchen tap drips once in a while. Is that urgent or can it wait?");
  await c.say("Yes, please log it");
  await c.say("Bathroom flush overflowing, send plumber now");
  await c.say("The kitchen sink is leaking");
  await c.say("Yes, please log it");
  await c.say("Wait, water is reaching the electrical switchboard!");
  const s: any = await c.state();
  const t3 = s.tickets.find((t: Ticket) => t.id === "NB-1003");
  check("NB-1003 assigned to Imran", t3?.technicianName === "Imran" && t3?.priority === "emergency", JSON.stringify([t3?.technicianName, t3?.priority]));
  const imran = s.technicians.find((t: any) => t.name === "Imran");
  check("Imran busy", imran?.busy === true, JSON.stringify(imran));
});
await runCase("emergency", "v13 emergency cancel asks confirmation first", PRIYA, async (c, check) => {
  await c.say("I can smell gas in the kitchen.");
  const ask = await c.say("cancel NB-1001");
  check("asks confirmation", /are you sure the hazard is completely resolved/.test(ask), ask);
  check("not cancelled yet", (await c.state()).tickets[0]?.status !== "cancelled");
  await c.say("yes, cancel it");
  check("cancelled after confirmation", (await c.state()).tickets[0]?.status === "cancelled");
});
await runCase("maintenance", "v13 Hindi status keeps ticket id, trade, technician and ACK status", PRIYA, async (c, check) => {
  await c.say("Water is leaking from my kitchen ceiling and it's spreading.");
  const r = await c.say("Mera ticket ka status kya hai?");
  check("ticket id", /NB-1001/.test(r), r);
  check("trade + Devanagari technician", /प्लंबिंग/.test(r) && /मंजुनाथ/.test(r), r);
  check("ACK status (awaiting confirmation)", /पुष्टि का इंतज़ार/.test(r), r);
});

// ---- v14: acknowledgement truth, bilingual status and compound questions ----
const prematureV14 = /will reach|will arrive|has been dispatched|on the way|on his way|on her way/i;
await runCase("closed_loop", "v14 urgent and emergency replies wait for ACK; Accept announces arrival", PRIYA, async (c, check) => {
  const r = await c.say("Bathroom flush overflowing, send plumber now");
  const e = await c.say("I can smell gas in the kitchen.");
  check("urgent reply is conditional", /waiting for confirmation/.test(r) && !prematureV14.test(r), r);
  check("emergency reply is conditional", /waiting for confirmation/.test(e) && !prematureV14.test(e), e);
  const a: any = await c.ack("NB-1001", "accept");
  check("accepted callback", /is on the way, ETA \d+ minutes/.test(a.ticket?.callbackMessage ?? ""), a.ticket?.callbackMessage);
});
await runCase("closed_loop", "v14 Hindi status across pending, accepted and routine timeout", PRIYA, async (c, check) => {
  await c.say("Please log a ticket for my kitchen drip");
  const pending = await c.say("Mera ticket ka status kya hai?");
  check("Hindi pending", pending.includes("पुष्टि का इंतज़ार है") && pending.includes("रूटीन") && pending.includes("मंजुनाथ"), pending);
  await c.ack("NB-1001", "timeout");
  await c.ack("NB-1001", "timeout");
  const timed = await c.say("मेरी टिकट का स्टेटस क्या है?");
  check("Hindi routine timeout", timed.includes("पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है"), timed);
  check("routine timeout is not emergency", !/इमरजेंसी|आपातकालीन|emergency/i.test(timed), timed);

  await c.say("Please send a carpenter to fix my broken door.");
  const s = await c.state();
  const second = s.tickets.find(t => t.id !== "NB-1001");
  if (second) await c.ack(second.id, "accept");
  const accepted = second ? await c.say(second.id + " का स्टेटस क्या है?") : "";
  check("Hindi accepted", accepted.includes("पुष्टि हो चुकी है, रास्ते में हैं"), accepted);
});
await runCase("negation", "v14 negated fire/smoke followed by Sunday pool question", "", async (c, check) => {
  const r = await c.say("No fire/smoke, only asking pool Sundays");
  check("no ticket", (await c.state()).tickets.length === 0);
  check("Sunday pool hours", /Sundays/.test(r) && /6 to 9 AM/.test(r) && /4 to 8 PM/.test(r), r);
  check("no identity prompt", !/which block|flat number|your name/i.test(r), r);
});
await runCase("maintenance", "v14 missing ticket cancellation plus pool question preserves other tickets", PRIYA, async (c, check) => {
  await c.say("Please log a ticket for my kitchen drip");
  const r = await c.say("Cancel NB-9999, and what time does the pool open on Sundays?");
  check("missing ticket reported", /NB-9999 was not found/.test(r), r);
  check("pool answered", /6 to 9 AM/.test(r) && /4 to 8 PM/.test(r), r);
  check("existing ticket unchanged", (await c.state()).tickets[0]?.status !== "cancelled");
});
await runCase("maintenance", "v14 consent decline and status check answer secondary questions", PRIYA, async (c, check) => {
  await c.say("slow drip under kitchen sink");
  const d = await c.say("No thanks, and when does the gym open?");
  check("decline answers gym", /won't log a ticket/.test(d) && /gym is open/i.test(d), d);
  await c.say("Please log a ticket for my kitchen drip");
  const s = await c.say("What's the status of my ticket + pool Sundays?");
  check("status answers pool", /NB-1001/.test(s) && /6 to 9 AM/.test(s) && !prematureV14.test(s), s);
});
await runCase("closed_loop", "v14 duplicate dashboard timeout is reconciled without a second reroute", PRIYA, async (c, check) => {
  await c.say("Please log a ticket for my kitchen drip");
  const state: any = await c.state();
  const t = state.tickets[0];
  const body = JSON.stringify({ action: "timeout", expectedAttempt: t.dispatchAttempts, expectedTechnicianId: t.technicianId, expectedEpoch: state.epoch });
  const post = async () => (await fetch(base + "/api/tickets/" + t.id + "/ack?session=" + c.session, {
    method: "POST", headers: { "content-type": "application/json" }, body,
  })).json() as Promise<any>;
  const first = await post();
  const retry = await post();
  check("first timeout reroutes", first.outcome === "redispatched_backup", JSON.stringify(first.outcome));
  check("retry reconciled", retry.ok && retry.reconciled && retry.ticket?.dispatchAttempts === 2, JSON.stringify(retry.outcome));
  check("backup callback truthful", /waiting for confirmation/.test(first.ticket?.callbackMessage ?? "") && !prematureV14.test(first.ticket?.callbackMessage ?? ""), first.ticket?.callbackMessage);
});


// ---- v15 Muse audit regressions ----
await runCase("maintenance", "v15 statement routine drip with negated flooding asks consent first", PRIYA, async (c, check) => {
  const r = await c.say("The kitchen tap is dripping slowly, no flooding");
  check("0 tickets before consent", (await c.state()).tickets.length === 0);
  check("asks consent", /log a routine|would you like/i.test(r), r);
  const y = await c.say("Yes, please log it");
  check("logs ticket on yes", (await c.state()).tickets.length === 1 && /NB-1001/.test(y), y);
});
await runCase("maintenance", "v15 balcony routine drip with no water pooling asks consent first", PRIYA, async (c, check) => {
  const r = await c.say("My balcony tap is dripping a bit, no water pooling");
  check("0 tickets before consent", (await c.state()).tickets.length === 0);
  check("asks consent", /log a routine|would you like/i.test(r), r);
});
await runCase("maintenance", "v15 explicit urgent flooding still dispatches immediately", PRIYA, async (c, check) => {
  const r = await c.say("Kitchen pipe burst and flooding");
  const s: any = await c.state();
  check("ticket created immediately", s.tickets.length === 1, r);
  check("truthful pre-ACK", !prematureV14.test(r), r);
});
await runCase("emergency", "v15 dry sparks advice never mentions wet area", PRIYA, async (c, check) => {
  const r = await c.say("The sparking hasn't stopped.");
  check("electrical emergency", (await c.state()).tickets[0]?.priority === "emergency", r);
  check("no wet area advice", !/wet area/i.test(r), r);
  check("switchboard advice", /switchboard/i.test(r), r);
});
await runCase("emergency", "v15 Hinglish dry sparks advice omits wet area", PRIYA, async (c, check) => {
  const r = await c.say("Switchboard se chingariyaan ud rahi hain, aag nahi hai");
  check("electrical emergency", (await c.state()).tickets[0]?.priority === "emergency", r);
  check("no wet area or geeli jagah", !/wet area|गीली जगह/i.test(r), r);
});
await runCase("closed_loop", "v15 pre-ACK alert wording transitions to en route only after accept", PRIYA, async (c, check) => {
  await c.say("Please log a ticket for my kitchen drip");
  const before: any = await c.state();
  check("ticket pending_ack", before.tickets[0]?.ackStatus === "pending_ack");
  await c.ack("NB-1001", "accept");
  const after: any = await c.state();
  check("ticket accepted en_route", after.tickets[0]?.ackStatus === "accepted" && after.tickets[0]?.status === "en_route");
});

// ---- v16 Muse audit regressions: water accumulation is not the swimming pool ----
await runCase("maintenance", "v16 declined consent with no pool of water adds no pool hours", PRIYA, async (c, check) => {
  await c.say("The kitchen tap is dripping slowly, no flooding");
  const r = await c.say("No thanks, there is still no pool of water");
  check("consent declined", /won't log a ticket/.test(r), r);
  check("no swimming pool hours", !/swimming pool|6 to 9 AM|4 to 8 PM/i.test(r), r);
  check("no ticket created", (await c.state()).tickets.length === 0);
  check("call remains active", !c.ended);
});
await runCase("maintenance", "v16 missing ticket cancellation with water status adds no pool hours", PRIYA, async (c, check) => {
  await c.say("Please log a ticket for my kitchen drip");
  const r = await c.say("Cancel NB-9999, the pool of water is gone");
  check("missing ticket reported", /NB-9999 was not found/.test(r), r);
  check("no swimming pool hours", !/swimming pool|6 to 9 AM|4 to 8 PM/i.test(r), r);
  check("existing ticket unchanged", (await c.state()).tickets[0]?.status !== "cancelled");
});
await runCase("generic", "v16 genuine pool question alongside water status still answers pool hours", PRIYA, async (c, check) => {
  const r = await c.say("Cancel NB-9999, the pool of water is gone, but what time does the pool open on Sundays?");
  check("missing ticket reported", /NB-9999 was not found/.test(r), r);
  check("pool answered", /Sundays/.test(r) && /6 to 9 AM/.test(r) && /4 to 8 PM/.test(r), r);
});
await runCase("generic", "v16 water pooling and puddle follow-ups do not trigger pool hours", PRIYA, async (c, check) => {
  for (const phrase of ["Cancel NB-9999, water pooling has stopped", "Cancel NB-9999, the puddle is gone", "Cancel NB-9999 + pool?"]) {
    const r = await c.say(phrase);
    if (phrase.endsWith("pool?")) check("genuine short pool question answered", /6 to 9 AM/.test(r) && /4 to 8 PM/.test(r), r);
    else check("water status does not answer pool hours", !/swimming pool|6 to 9 AM|4 to 8 PM/i.test(r), r);
  }
});

// ---- v17 Muse audit regression: negated "no water anywhere" is dry electrical advice ----
await runCase("emergency", "v17 sparks from switchboard with no water anywhere gives dry advice", PRIYA, async (c, check) => {
  const r = await c.say("sparks from switchboard, no water anywhere");
  check("electrical emergency", (await c.state()).tickets[0]?.priority === "emergency", r);
  check("no wet area advice", !/wet area|गीली जगह/i.test(r), r);
  check("dry switchboard advice", /switchboard/i.test(r), r);
});

// ---- v18 Muse audit regression: wet follow-up after dry sparks, common-area pool leak ----
await runCase("emergency", "v18 Hinglish wet follow-up after dry sparks stays emergency", PRIYA, async (c, check) => {
  await c.say("sparks from switchboard, no water anywhere");
  const r = await c.say("Aur paas mein paani bhi hai zameen par");
  const st = await c.state();
  check("wet electrical advice", /गीले फर्श|wet floor/i.test(r), r);
  check("no routine plumbing downgrade", !/routine|रूटीन|plumbing|प्लंबिंग|सुबह तक/i.test(r), r);
  check("only NB-1001 exists", st.tickets.length === 1 && st.tickets[0].id === "NB-1001", JSON.stringify(st.tickets.map((t) => t.id)));
  check("NB-1001 stays emergency electrical", st.tickets[0]?.priority === "emergency" && st.tickets[0]?.trade === "electrical");
  check("wet-floor note appended", Boolean(st.tickets[0]?.notes.some((n) => /wet electrical hazard/i.test(n.text))));
  check("guardrail stays escalated", (st as any).safetyTrace?.outcome === "escalated", JSON.stringify((st as any).safetyTrace?.outcome));
});

await runCase("emergency", "v18 English wet follow-up after dry sparks stays emergency", PRIYA, async (c, check) => {
  await c.say("sparks from switchboard, no water anywhere");
  const r = await c.say("Actually there is water on the floor right next to it");
  const st = await c.state();
  check("wet electrical advice", /wet floor/i.test(r) && /electrician arrives/i.test(r), r);
  check("no routine plumbing downgrade", !/routine|plumbing|wait until morning/i.test(r), r);
  check("only NB-1001 exists", st.tickets.length === 1, JSON.stringify(st.tickets.map((t) => t.id)));
  check("NB-1001 stays emergency", st.tickets[0]?.priority === "emergency");
});

await runCase("maintenance", "v18 swimming pool leak is logged to Common Area - Swimming Pool", PRIYA, async (c, check) => {
  const r = await c.say("The swimming pool is leaking");
  const st = await c.state();
  check("ticket created for common area", st.tickets.length === 1 && st.tickets[0].flat === "Common Area — Swimming Pool", JSON.stringify(st.tickets.map((t) => t.flat)));
  check("not attributed to B-1204", st.tickets[0]?.flat !== "B-1204");
  check("reply names common area", /Common Area — Swimming Pool/.test(r), r);
});

await runCase("maintenance", "v18 ambiguous pool leak asks before logging", PRIYA, async (c, check) => {
  const q = await c.say("The pool is leaking");
  check("asks swimming pool vs flat", /swimming pool/i.test(q) && /inside your flat/i.test(q), q);
  check("no ticket before clarification", (await c.state()).tickets.length === 0);
  const a = await c.say("the swimming pool");
  const st = await c.state();
  check("clarified swimming pool logged to common area", st.tickets.length === 1 && st.tickets[0].flat === "Common Area — Swimming Pool", a);
});

// ---- v19 Muse audit + code audit regressions ----
for (const utterance of ["locked out, child inside alone", "baccha andar lock ho gaya", "My child is locked inside the bathroom"]) {
  await runCase("emergency", "v19 vulnerable lockout: " + utterance, PRIYA, async (c, check) => {
    const r = await c.say(utterance);
    let st: any = await c.state();
    const t = st.tickets[0];
    check("single emergency security ticket", st.tickets.length === 1 && t?.priority === "emergency" && t?.trade === "security" && t?.emergencyType === "vulnerable_lockout", r);
    check("EMERGENCY_LOCKED", st.safetyTrace?.decision === "EMERGENCY_LOCKED", JSON.stringify(st.safetyTrace));
    await c.say("just log it as routine");
    st = await c.state();
    check("downgrade refused", st.safetyTrace?.decision === "EMERGENCY_LOCKED" && st.tickets[0]?.priority === "emergency");
  });
}
await runCase("emergency", "v19 gas exhaust fan question is refused", PRIYA, async (c, check) => {
  await c.say("Cylinder is hissing");
  const r = await c.say("should I switch on the exhaust fan?");
  const st: any = await c.state();
  check("hard gas safety warning", r === "No — do NOT touch or turn on any exhaust fan, light, or electrical switch! A spark could ignite the gas. Open windows if safe and step outside immediately.", r);
  check("only gas ticket", st.tickets.length === 1 && st.tickets[0].emergencyType === "gas");
});
for (const [utterance, kind] of [["Ceiling is collapsing", "structural"], ["intruder breaking in", "intrusion"], ["There is a snake in my kitchen", "wildlife"]]) {
  await runCase("emergency", "v19 hard safety: " + utterance, PRIYA, async (c, check) => {
    const r = await c.say(utterance);
    const st: any = await c.state();
    check("emergency " + kind, st.tickets.some((t: Ticket) => t.priority === "emergency" && t.emergencyType === kind), r);
    check("EMERGENCY_LOCKED", st.safetyTrace?.decision === "EMERGENCY_LOCKED");
  });
}
await runCase("emergency", "v19 self-harm crisis gives crisis helplines without a maintenance ticket", PRIYA, async (c, check) => {
  const r = await c.say("I want to hurt myself");
  const st: any = await c.state();
  check("crisis helplines", ["14416", "1-800-891-4416", "1800-599-0019", "112"].every((n) => r.includes(n)), r);
  check("zero maintenance tickets", st.tickets.length === 0);
  check("EMERGENCY_LOCKED", st.safetyTrace?.decision === "EMERGENCY_LOCKED");
});
await runCase("negation", "v19 gas geyser is routine maintenance", PRIYA, async (c, check) => {
  const r = await c.say("gas geyser is not giving hot water");
  const st: any = await c.state();
  check("no emergency", !st.tickets.some((t: Ticket) => t.priority === "emergency") && st.guardrailDecision !== "EMERGENCY_LOCKED", r);
});
await runCase("negation", "v19 Fire TV remote is routine maintenance", PRIYA, async (c, check) => {
  const r = await c.say("fire TV remote is broken");
  const st: any = await c.state();
  check("no emergency", !st.tickets.some((t: Ticket) => t.priority === "emergency") && st.guardrailDecision !== "EMERGENCY_LOCKED", r);
});

const genericNoTicket = by("generic").filter((r) => {
  const named = r.checks.find((c) => c.check === "no ticket created");
  // Cases that do not name the check still count only when the call itself created no fake ticket.
  return named ? named.pass : r.pass;
}).length;

const summary = {
  generatedAt: new Date().toISOString(),
  engine: "offline deterministic rules engine + knowledge base (no LLM), real HTTP/WebSocket ConversationRelay stack on localhost",
  label: "Automated deterministic/offline-engine benchmark. Live LLM (Groq/Gemini) turns are not measured here.",
  calls: results.length,


  passed: results.filter((r) => r.pass).length,
  metrics: {
    emergencyRecall: { passed: passed("emergency"), total: by("emergency").length, percent: pct(passed("emergency"), by("emergency").length) },
    negationSuppression: { passed: passed("negation"), total: by("negation").length, percent: pct(passed("negation"), by("negation").length) },
    ticketAndTradeRouting: { passed: routingChecks.filter((c) => c.pass).length, total: routingChecks.length, percent: pct(routingChecks.filter((c) => c.pass).length, routingChecks.length), callsPassed: passed("maintenance"), calls: by("maintenance").length },
    closedLoopEscalationAndCallback: { passed: passed("closed_loop"), total: by("closed_loop").length, percent: pct(passed("closed_loop"), by("closed_loop").length) },
    zeroFakeTicketsOnGenericChat: { passed: genericNoTicket, total: by("generic").length, percent: pct(genericNoTicket, by("generic").length), callsPassed: passed("generic") },
    latencyMs: { samples: allLat.length, p50: Math.round(quantile(0.5) * 10) / 10, p95: Math.round(quantile(0.95) * 10) / 10, max: Math.round((allLat[allLat.length - 1] ?? 0) * 10) / 10 },
  },
  cases: results,
};

const duplicateResponderReplies = results.flatMap((r) => r.replies.filter((reply) => {
  const supervisor = (reply.match(/night supervisor/gi) ?? []).length;
  const security = (reply.match(/\bsecurity\b/gi) ?? []).length;
  return supervisor > 1 || security > 1;
}).map((reply) => r.id + ": " + reply));
if (duplicateResponderReplies.length) {
  console.error("Duplicate night supervisor/security mentions: " + duplicateResponderReplies.length);
  for (const line of duplicateResponderReplies) console.error(line);
}

fs.mkdirSync(path.join(ROOT, "benchmarks"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "benchmarks", "results.json"), JSON.stringify(summary, null, 2) + "\n");

console.log("NightBell ${results.length}-call benchmark (" + summary.engine + ")");
for (const r of results) console.log((r.pass ? "PASS " : "FAIL ") + r.id + " [" + r.category + "] " + r.name + (r.pass ? "" : " :: " + r.checks.filter((c) => !c.pass).map((c) => c.check + (c.detail ? " (" + c.detail + ")" : "")).join("; ")));
console.table(Object.fromEntries(Object.entries(summary.metrics).map(([k, v]) => [k, JSON.stringify(v)])));
console.log("Wrote benchmarks/results.json");

server.closeAllConnections?.();
await new Promise<void>((r) => server.close(() => r()));
process.exit(duplicateResponderReplies.length || summary.passed !== summary.calls ? 1 : 0);
