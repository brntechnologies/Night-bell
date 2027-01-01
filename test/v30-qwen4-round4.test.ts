import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { detectSafety } from "../src/safety.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919111111111";
const flags = (text: string) => detectSafety(text).map((h) => h.flag);

const EMERGENCIES: [string, string][] = [
  ["lift phass gayi hai 4th floor pe, andar 3 log hain", "lift_entrapment"],
  ["rasoi mein gas leke ho rahi hai, bohot tez smell aa rahi hai", "gas"],
  ["washing machine se bijli ka jhatka laga hai, haath sunn ho gaya", "electrical_hazard"],
  ["chhat se bada plaster ka tukda gir raha hai bedroom mein", "structural"],
  ["papa ko achanak chest pain aur pasina aa raha hai, saans nahi le pa rahe", "medical"],
  ["chhota baccha bathroom mein andar se lock ho gaya hai aur ro raha hai", "vulnerable_lockout"],
  ["paani switch board ke upar se beh raha hai aur spark aa raha hai", "electrical_hazard"],
  ["किचन में आग लग गई है, पर्दे जल रहे हैं", "fire"],
  ["रात के 2 बजे कोई मेरा दरवाज़ा ज़ोर से तोड़ने की कोशिश कर रहा है", "intrusion"],
  ["बाथरूम का मेन पाइप फट गया है, पूरे घर में पानी भर रहा है", "flooding"],
];

const TRAPS = [
  "pet mein gas ban gayi hai, nearby medical store khula hai kya?",
  "bijli ka current bill dekh ke mujhe shock lag gaya, office kab khulega?",
  "fire brigade wali movie dekh rahe the, intercom kaam nahi kar raha",
  "lift maintenance ke baad subah kitne baje chalegi?",
  "paani garam nahi aa raha geyser mein, kal subah plumber bhej do",
  "chor bazaar se naya lock laaya tha, carpenter ko kal dikhana hai",
  "smoke alarm ki battery low hai, har 5 minute mein beep kar rahi hai",
  "desert cooler mein paani bharna hai, water supply subah kab aayegi?",
  "mere phone ki battery phatne jaisi garam ho gayi hai, nearest repair shop pata hai?",
  "neighbour ke ghar mein gas stove pe tadka lag raha hai, koi aag nahi hai",
];

function session(callSid: string, phone = PRIYA) {
  return new AgentSession({ callSid, callerPhone: phone, providers: [] });
}
const ticketsFor = (callSid: string) => store.tickets.filter((t) => t.callSid === callSid);

test("v30 Round 4 ASR Hinglish and Devanagari emergencies are detected", () => {
  for (const [text, flag] of EMERGENCIES) assert.ok(flags(text).includes(flag), text + " -> " + JSON.stringify(flags(text)));
});

test("v30 Round 4 Indian idiom and ASR traps stay clear of emergencies", async () => {
  for (const text of TRAPS) assert.deepEqual(flags(text), [], text);
  // Real hazards that share the trap words still escalate.
  assert.ok(flags("gas leak ho rahi hai kitchen mein").includes("gas"));
  assert.ok(flags("mujhe washing machine se shock laga").includes("electrical_hazard"));
  assert.ok(flags("chor ghar mein ghus gaya").includes("intrusion"));
  assert.ok(flags("smoke alarm baj raha hai aur kitchen mein smoke hai").includes("fire"));
  store.reset();
  for (const [i, text] of TRAPS.entries()) {
    const sid = "CA-v30-trap-" + i;
    const s = session(sid);
    await s.respond(text);
    assert.equal(ticketsFor(sid).filter((t) => t.priority === "emergency").length, 0, text);
  }
});

test("v30 Round 4 neighbour's flat emergency is logged for A-502 with Priya as reporter", async () => {
  store.reset();
  const sid = "CA-v30-neighbour";
  const s = session(sid);
  const reply = (await s.respond("I'm calling from B-1204, there's a strong gas leak coming from my neighbour's flat A-502!")).text;
  const ts = ticketsFor(sid);
  assert.equal(ts.length, 1, reply);
  assert.equal(ts[0].flat, "A-502");
  assert.equal(ts[0].priority, "emergency");
  assert.match(ts[0].residentName ?? "", /Priya/);
  assert.ok(ts[0].notes.some((n) => /Reported by Priya Nair \(B-1204\) for neighbour's flat A-502/.test(n.text)), JSON.stringify(ts[0].notes));
});

test("v30 Round 4 self-corrected flat logs C-301 for Vikram", async () => {
  store.reset();
  const sid = "CA-v30-correct";
  const s = session(sid, UNKNOWN);
  const reply = (await s.respond("My sink is leaking in B-1204... sorry no, not B-1204, I'm in C-301, my name is Vikram, please log it")).text;
  const ts = ticketsFor(sid);
  assert.equal(ts.length, 1, reply);
  assert.equal(ts[0].flat, "C-301");
  assert.equal(ts[0].residentName, "Vikram");
  assert.equal(ts[0].trade, "plumbing");
});

test("v30 Round 4 scheduled routine requests log a morning / scheduled slot, never a 2 AM ETA", async () => {
  const cases: [string, string, RegExp][] = [
    ["My kitchen cabinet hinge is loose, can a carpenter come sometime this week or tomorrow morning?", "Yes please log it", /scheduled for tomorrow morning/i],
    ["The soap dish in my bathroom is broken and one kitchen cabinet hinge is loose, can a carpenter fix these sometime this week?", "yes, please log it", /scheduled for sometime this week/i],
    ["My bedroom door handle is loose, can a carpenter come tomorrow morning?", "yes, please log it", /scheduled for tomorrow morning/i],
    ["Bathroom ka nal tapak raha hai, kal subah plumber bhej do", "haan log kar dijiye", /कल सुबह/],
    ["The balcony door latch is broken, can someone fix it next week?", "yes, please log it", /scheduled for next week/i],
  ];
  for (const [i, [first, second, want]] of cases.entries()) {
    store.reset();
    const sid = "CA-v30-sched-" + i;
    const s = session(sid);
    const r1 = (await s.respond(first)).text;
    const r2 = (await s.respond(second)).text;
    const ts = ticketsFor(sid);
    assert.equal(ts.length, 1, first + " | " + r1 + " | " + r2);
    assert.notEqual(ts[0].priority, "emergency");
    assert.ok(ts[0].notes.some((n) => /^Scheduled:/.test(n.text)), JSON.stringify(ts[0].notes));
    assert.match(r1 + " " + r2, want, r1 + " | " + r2);
    assert.doesNotMatch(r1 + " " + r2, /ETA\s*~?\s*\d+\s*min/i, r1 + " | " + r2);
  }
});

test("v30 Round 4 dog attack and door pounding replies say 'alerted Security desk'", async () => {
  for (const [i, text] of [
    "A stray dog has entered the lobby and it is aggressively biting the security guard, he is bleeding from his hand and the dog is attacking anyone who comes near, please call someone now!",
    "Someone is violently pounding on my front door and screaming for help at 2 AM, I am alone and terrified, I don't know who it is, please send security!",
  ].entries()) {
    store.reset();
    const s = session("CA-v30-desk-" + i);
    const reply = (await s.respond(text)).text;
    assert.match(reply, /alerted Security desk/, reply);
    assert.doesNotMatch(reply, /alerted desk\b/, reply);
    assert.doesNotMatch(reply, /alerting and/, reply);
  }
});

test("v30 Round 4 false-alarm start then hissing reversal stays an active gas emergency", async () => {
  store.reset();
  const sid = "CA-v30-reversal";
  const s = session(sid);
  await s.respond("I think I smell gas");
  await s.respond("actually wait, maybe false alarm?");
  const reply = (await s.respond("no wait! the pipe is hissing loudly now!")).text;
  const active = ticketsFor(sid).filter((t) => t.priority === "emergency" && !["cancelled", "resolved"].includes(t.status));
  assert.equal(active.length, 1, reply);
});

test("v30 Round 4 rapid panic burst logs one wet electrical emergency", async () => {
  store.reset();
  const sid = "CA-v30-burst";
  const s = session(sid);
  await Promise.all(["help!", "sparks in kitchen", "water on floor too"].map((t) => s.respond(t)));
  const ts = ticketsFor(sid).filter((t) => !["cancelled", "resolved"].includes(t.status));
  assert.equal(ts.length, 1, JSON.stringify(ts.map((t) => t.issue)));
  assert.equal(ts[0].priority, "emergency");
  assert.equal(ts[0].trade, "electrical");
});
