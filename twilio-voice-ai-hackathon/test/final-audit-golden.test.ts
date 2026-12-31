import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startTestServer, RelayClient } from "./helpers.ts";
import { store } from "../src/store.ts";
import { bus } from "../src/events.ts";
import { AgentSession, extractStatedName, extractFlat } from "../src/agent.ts";
import { detectLifeSafety, detectSafety, detectTrade } from "../src/safety.ts";
import { LOCKOUT_ID_NOTE } from "../src/tools.ts";

beforeEach(() => { store.reset(); bus.clear(); });

const flags = (s: string) => detectSafety(s).map((h) => h.flag).sort();

test("final audit 1: negated fire/gas list is not an emergency; damp patch is plumbing", async () => {
  const s = "There is no smoke, no fire and no gas smell. Just a damp patch on the bedroom wall.";
  assert.equal(detectLifeSafety(s), null);
  assert.deepEqual(flags(s), []);
  assert.equal(detectTrade(s), "plumbing");
  const a = new AgentSession({ callSid: "CA-damp", callerPhone: "+919800000001", providers: [] });
  let reply = (await a.respond(s)).text;
  assert.doesNotMatch(reply, /emergency|112|101|gas leak|supervisor has been alerted/i);
  assert.equal(store.escalations.length, 0, "zero escalations");
  assert.equal(store.tickets.length, 0, "routine damp patch asks consent first");
  reply = (await a.respond("Yes, please log it")).text;
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "plumbing");
  assert.notEqual(store.tickets[0].priority, "emergency");
});

test("final audit 2: mixed clause suppresses fire/smoke but still triggers gas", () => {
  for (const s of ["There is no smoke, but I smell gas in the kitchen", "There is no smoke, but I definitely smell gas in the kitchen"]) {
    const f = flags(s);
    assert.ok(f.includes("gas"), s);
    assert.ok(!f.includes("fire"), s);
  }
  assert.deepEqual(flags("no fire, but smoke is coming from the bedroom"), ["fire"]);
});

test("final audit 3: negated lists and mixed clauses across all five hazard types", () => {
  const negative = [
    // gas
    "There is no gas smell in the kitchen.",
    "I don't smell gas.",
    "No gas leak, just a leaking tap.",
    // fire / smoke
    "There is no smoke and no fire.",
    "no sign of smoke",
    "no smoke, fire or flames",
    // electrical
    "No sparks, no shock and no burning smell.",
    "The socket is not sparking.",
    "Wiring conduit is on the opposite wall, completely dry and far from the leak.",
    // lift
    "nobody is stuck in the lift",
    "No one is trapped in the elevator.",
    "The lift is not stuck, it is just slow.",
    // medical
    "nobody is injured, no medical emergency",
    "No chest pain, no medical emergency.",
    // combined negated list
    "There is no smoke, no fire and no gas smell.",
    "No gas, no smoke, nobody stuck in the lift and no medical emergency.",
  ];
  for (const s of negative) assert.equal(detectLifeSafety(s), null, "should not be life-safety: " + s);

  const positive: [string, string][] = [
    ["I can smell gas in the kitchen.", "gas"],
    ["There is no fire, but I can smell gas.", "gas"],
    ["there is smoke in the corridor", "fire"],
    ["No gas smell, but there is smoke in the corridor.", "fire"],
    ["water is dripping onto the switchboard", "electrical_hazard"],
    ["No smoke, but water is dripping onto the switchboard.", "electrical_hazard"],
    ["my mother is stuck in the lift", "lift_entrapment"],
    ["No fire, but my mother is stuck in the lift.", "lift_entrapment"],
    ["someone collapsed in the lobby", "medical"],
    ["he is not breathing", "medical"],
    ["No gas smell, but my father has chest pain.", "medical"],
    ["gas leak, and there is smoke too", "fire"],
  ];
  for (const [s, flag] of positive) assert.ok(flags(s).includes(flag), "should be " + flag + ": " + s + " got " + JSON.stringify(flags(s)));
});

test("final audit 4: Hinglish identity parses on turn 1 and English switches replies back to English", async () => {
  assert.equal(extractStatedName("Mera naam Arjun Mehta hai, flat C-1204"), "Arjun Mehta");
  assert.equal(extractFlat("Mera naam Arjun Mehta hai, flat C-1204"), "C-1204");
  for (const s of ["Main Arjun Mehta bol raha hoon", "Main Arjun Mehta hoon", "Naam Arjun Mehta", "I am Arjun Mehta", "My name is Arjun Mehta", "This is Arjun Mehta", "Arjun Mehta, flat C-1204"]) {
    assert.equal(extractStatedName(s), "Arjun Mehta", s);
  }
  assert.equal(extractStatedName("This is flat B 999"), undefined);

  const a = new AgentSession({ callSid: "CA-hinglish", callerPhone: "+919700000099", providers: [] });
  const first = await a.respond("Mera naam Arjun Mehta hai, flat C-1204");
  assert.doesNotMatch(first.text, /पूरा नाम|full name|ब्लॉक और फ्लैट|block and flat/i, "must not loop asking for name/flat");
  assert.equal(a.ctx.residentName, "Arjun Mehta");
  assert.equal(a.ctx.flat, "C-1204");
  assert.equal(first.language, "hi-IN");
  const lock = await a.respond("The bedroom door lock is jammed, I am locked out.");
  assert.equal(lock.language, "en-IN", "pure English switches back to English");
  assert.match(lock.text, /Arjun Mehta/);
  assert.doesNotMatch(lock.text, /full name/i);
  const done = await a.respond("Yes");
  assert.equal(done.language, "en-IN");
  assert.match(done.text, /NB-1001/);
  assert.equal(store.tickets[0].residentName, "Arjun Mehta");
  assert.equal(store.tickets[0].flat, "C-1204");
});

test("final audit 4b: Sunita stays in Hindi for English turns unless she asks for English", async () => {
  const s = new AgentSession({ callSid: "CA-sunita", callerPhone: "+919800000003", providers: [] });
  await s.respond("मेरे बाथरूम में पानी लीक हो रहा है।");
  const status = await s.respond("What is the status of my ticket?");
  assert.equal(status.language, "hi-IN");
  const en = await s.respond("Please reply in English. What is the status?");
  assert.equal(en.language, "en-IN");
});

test("final audit 5: unknown-caller lockout carries photo-ID / resident-registry note in reply and ticket", async () => {
  const a = new AgentSession({ callSid: "CA-lock", callerPhone: "+919700000099", providers: [] });
  await a.respond("I'm locked out, the bedroom door lock is jammed.");
  await a.respond("Block B flat 999");
  await a.respond("My name is Anil Kumar");
  const done = (await a.respond("Yes")).text;
  assert.match(done, /NB-1001/);
  assert.match(done, /photo ID/i);
  assert.match(done, /resident registry/i);
  assert.equal(store.tickets.length, 1);
  assert.ok(store.tickets[0].notes.some((n) => n.text === LOCKOUT_ID_NOTE), "ticket notes record the verification requirement");

  // Known resident lockouts require the same verification before unlocking.
  store.reset();
  const k = new AgentSession({ callSid: "CA-known-lock", callerPhone: "+919800000001", providers: [] });
  const knownReply = await k.respond("I'm locked out, the bedroom door lock is jammed.");
  assert.match(knownReply.text, /photo ID/i);
  assert.ok(store.tickets.length === 1 && store.tickets.every((t) => t.notes.some((n) => n.text === LOCKOUT_ID_NOTE)));
});

test("final audit 6: goodbye mentions all open tickets for the flat", async () => {
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim");
    await c.open();
    c.setup("+919800000001");
    await c.nextReply();
    await c.say("Water is leaking from my kitchen ceiling.");
    await c.say("Yes, please log it");
    await c.say("The bedroom door lock is jammed.");
    assert.equal(store.tickets.length, 2);
    const bye = await c.say("That's all, thank you, bye.");
    assert.match(bye, /NB-1001 and NB-1002 are active/);
    c.close();
  } finally { await srv.close(); }
});

test("v3 audit 1: negated lift and medical clauses route a broken door hinge to Ravi without escalation", async () => {
  const input = "Nobody is stuck in the lift and there is no medical emergency. Door hinge broken.";
  assert.deepEqual(detectSafety(input), []);
  assert.equal(detectTrade(input), "carpentry");
  const a = new AgentSession({ callSid: "CA-v3-hinge", callerPhone: "+919800000001", providers: [] });
  const reply = await a.respond(input);
  assert.match(reply.text, /Ravi/);
  assert.equal(store.escalations.length, 0);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "carpentry");
  assert.equal(store.tickets[0].technicianName, "Ravi");
  assert.equal(store.tickets[0].priority, "routine");
  assert.equal(store.technicians.find(t => t.name.startsWith("Kiran"))?.busy, false);

  const cases: [string, string | undefined][] = [
    ["No gas, no fire. Door hinge broken.", "carpentry"],
    ["No smoke, fire or lift problems. The fan is noisy.", "electrical"],
    ["Wiring conduit is on the opposite wall, completely dry and far from the leak. Please send a plumber.", "plumbing"],
    ["लिफ्ट में कोई नहीं फंसा है। दरवाज़ा टूट गया है।", "carpentry"],
    ["The bedroom light is not working.", "electrical"],
    ["no power in the flat", "electrical"],
    ["There is no water", "plumbing"],
    ["lift nahi chal rahi", "lift"],
    ["The lift is slow.", "lift"],
    ["The door won't close.", "carpentry"],
    ["Nobody is stuck in the lift and there is no medical emergency.", undefined],
    ["Someone is stuck in the lift.", "lift"],
    ["No smoke, but I smell gas.", "security"],
  ];
  for (const [s, expected] of cases) assert.equal(detectTrade(s), expected, s);
});

test("v3 audit 2: identity-only turns receive a warm acknowledgement in Hindi or English", async () => {
  const a = new AgentSession({ callSid: "CA-v3-identity", callerPhone: "+919700000099", providers: [] });
  const r = await a.respond("Mera naam Arjun Mehta hai, flat C-1204");
  assert.equal(r.language, "hi-IN");
  assert.match(r.text, /धन्यवाद/);
  assert.match(r.text, /Arjun Mehta/);
  assert.match(r.text, /C-1204/);
  assert.doesNotMatch(r.text, /didn't understand|didn't catch|समझ नहीं/i);
  assert.equal(store.tickets.length, 0);

  const en = new AgentSession({ callSid: "CA-v3-identity-en", callerPhone: "+919700000098", providers: [] });
  assert.equal((await en.respond("My name is Arjun Mehta, flat C-1204")).text,
    "Thanks, Arjun Mehta — I've noted flat C-1204. What issue can I help you with tonight?");

  const partial = new AgentSession({ callSid: "CA-v3-partial", callerPhone: "+919700000097", providers: [] });
  const nameOnly = await partial.respond("Mera naam Arjun Mehta hai");
  assert.match(nameOnly.text, /धन्यवाद.*Arjun Mehta/);
  const flatOnly = await partial.respond("Block C flat 1204");
  assert.match(flatOnly.text, /C-1204/);
  assert.equal(store.tickets.length, 0);

  const pendingIssue = new AgentSession({ callSid: "CA-v3-pending", callerPhone: "+919700000096", providers: [] });
  await pendingIssue.respond("Door hinge broken.");
  const dispatched = await pendingIssue.respond("Mera naam Arjun Mehta hai, flat C-1204");
  assert.match(dispatched.text, /NB-1001/);
  assert.equal(store.tickets[0].trade, "carpentry");
  const gibberish = await pendingIssue.respond("qwx zzz blah");
  assert.doesNotMatch(gibberish.text, /धन्यवाद,|Thanks, Arjun/);
});

test("v3 audit 3: keypad 9 repeats the exact last agent reply verbatim", async () => {
  const srv = await startTestServer([]);
  const clients: RelayClient[] = [];
  try {
    const open = async (path: string, from: string) => {
      const c = new RelayClient(srv.url.replace("http", "ws") + path);
      clients.push(c);
      await c.open();
      const greeting = path === "/sim" ? c.nextReply() : undefined;
      await c.setup(from);
      return { c, greeting: greeting ? await greeting : "" };
    };
    const repeat = async (c: RelayClient) => {
      const p = c.nextReply();
      c.send({ type: "dtmf", digit: "9" });
      await p;
      const last = c.frames.filter(f => f.type === "text" && f.last === true).at(-1)!;
      return String(last.reply ?? "");
    };
    const { c, greeting } = await open("/sim", "+919800000001");
    assert.equal(await repeat(c), greeting);
    await c.say("Water is leaking from my kitchen ceiling.");
    const issue = await c.say("Yes, please log it");
    assert.equal(await repeat(c), issue);
    const unclear = await c.say("qwx zzz blah");
    assert.doesNotMatch(unclear, /NB-1001/);
    assert.equal(await repeat(c), unclear);
    assert.equal(await repeat(c), unclear);
    assert.equal(store.tickets.length, 1);

    const hi = await open("/sim", "+919700000099");
    const ack = await hi.c.say("Mera naam Arjun Mehta hai, flat C-1204", "hi-IN");
    assert.equal(await repeat(hi.c), ack);

    // A fresh setup on the same connection must not repeat the previous call.
    const nextGreeting = c.nextReply();
    await c.setup("+919800000001");
    const fresh = await nextGreeting;
    assert.equal(await repeat(c), fresh);

    const real = await open("/ws", "+919700000099");
    const p = real.c.nextReply();
    real.c.send({ type: "dtmf", digit: "9" });
    assert.match(await p, /Namaste, you've reached NightBell/);
  } finally {
    for (const c of clients) c.close();
    await srv.close();
  }
});

test("v3 audit 4: visual styles use dark surfaces and solid gold text without backdrop overlays", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /background-clip\s*:\s*text|-webkit-text-fill-color\s*:\s*transparent/);
  assert.doesNotMatch(css, /mix-blend-mode\s*:\s*(?:screen|lighten)/);
  assert.match(css, /\.kin-phrase\s*\{[^}]*color:\s*#f5c96b;/);
  assert.match(css, /body \.topbar,[\s\S]*?background:\s*rgba\(15, 20, 30, 0\.92\)/);
  assert.match(css, /\.chips button\s*\{[\s\S]*?white-space:\s*normal/);
});
