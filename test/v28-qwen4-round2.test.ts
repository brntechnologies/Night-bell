import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { detectSafety } from "../src/safety.ts";
import { communityQuestion } from "../src/knowledge.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919111111111";
const flags = (text: string) => detectSafety(text).map((h) => h.flag);

const E2 = "Oh god oh god, my toddler is standing next to the balcony railing and the whole railing is loose, I can see it moving when I touched it, the bolts are completely gone and there's a three-year-old right beside it, I'm holding him but he keeps pulling away, someone please come immediately, Tower C, flat 704";
const E4 = "Bhaiya... maa... maa ko... seene mein dard hua hai... bahut zyada... unka face pura paasina hai, haath pair thande ho gaye hain, bol nahi pa rahi hain... main unko table pe litaya hoon... please koi ambulance bhejo jaldi, Tower B flat 506, please jaldi karo bhaiya";
const E5 = "My son is choking on a grape, he's two years old, his face is turning blue and he can't cry or cough, I'm shaking so much I can't do the Heimlich properly, he's not making any sound, someone please tell me what to do NOW, Tower D flat 1102";
const E6 = "I'm inside the lift, Tower A, and the lift just dropped suddenly like two feet, it's shaking and there's a pregnant woman with me, she's eight months along and she's in pain, she's holding her belly and crying, the lift has stopped again, please please someone open it, I'm pressing every button";
const E8 = "Bhaiya koi bahar mere darwaza kholne ki try kar raha hai, I can hear the handle jingling again and again, I've locked the deadbolt but someone is pulling hard, I think it's not my family because they don't come at 2 AM, main dar gayi hoon, please someone check Tower B flat 603";
const N1 = "Hello, mera kitchen se smoke aa raha hai, I think someone left a mosquito coil burning, the whole flat smells like that Harpic-Odomos thing, there's a little smoke near the window, should I be worried?";
const N2 = "Hi, I'm calling because there's so much smoke in my pooja room, I lit like five agarbattis and the exhaust is not working, the whole corridor outside is smelling like sandalwood, I hope nobody downstairs complains but should I open a window?";
const N4 = "Hello, I turned on the TV and there was breaking news about a huge fire in some building in Chennai and also an earthquake warning for Mumbai, my neighbor started panicking and I got confused, I thought something was happening here too, but I checked outside, everything is normal, I just got scared by the news";
const N10 = "Hi, last week our whole floor lost power and the breaker tripped, the electrician came and fixed it, everything is fine now, I'm just calling because I never got a confirmation of who fixed it or what the actual issue was, can someone tell me what happened last Tuesday?";

test("v28 Round 2 emergencies: loose balcony railing with toddler, Hindi chest pain, choking child, lift drop, Hinglish door-handle intruder", () => {
  assert.ok(flags(E2).includes("structural"), JSON.stringify(flags(E2)));
  assert.ok(flags(E4).includes("medical"), JSON.stringify(flags(E4)));
  assert.ok(flags(E5).includes("medical"), JSON.stringify(flags(E5)));
  assert.ok(flags(E6).includes("lift_entrapment"), JSON.stringify(flags(E6)));
  assert.ok(flags(E8).includes("intrusion"), JSON.stringify(flags(E8)));
  assert.ok(flags("someone is trying to open my front door from outside").includes("intrusion"));
  // neighbours that must stay non-emergency
  assert.ok(!flags("my balcony railing is loose").includes("structural"));
  assert.ok(!flags("I am trying to open my door but the key is stuck").includes("intrusion"));
  assert.ok(!flags("the lift is not working, it shows an error").includes("lift_entrapment"));
});

test("v28 Round 2 railing emergency gives railing advice, not ceiling-collapse advice", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-rail", callerPhone: PRIYA, providers: [] });
  const reply = (await s.respond(E2)).text;
  assert.match(reply, /railing/i);
  assert.doesNotMatch(reply, /ceiling and walls/i);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
});

test("v28 Round 2 false alarms: mosquito coil, agarbatti smoke and TV news fire stay clear and log no ticket", async () => {
  for (const phrase of [N1, N2, N4]) assert.deepEqual(flags(phrase), [], phrase + " -> " + JSON.stringify(flags(phrase)));
  // real fires nearby still escalate
  assert.ok(flags("mosquito coil smoke but now the curtain caught fire").includes("fire"));
  assert.ok(flags("The curtain is on fire from a candle").includes("fire"));
  assert.ok(flags("news said fire and now I see smoke in my corridor").includes("fire"));
  let i = 0;
  for (const phrase of [N1, N2, N4, N10]) {
    store.reset();
    const s = new AgentSession({ callSid: "CA-v28-benign-" + (i++), callerPhone: PRIYA, providers: [] });
    const reply = (await s.respond(phrase)).text;
    assert.equal(store.tickets.length, 0, phrase + " -> " + reply);
    assert.doesNotMatch(reply, /evacuate|stairs, not the lift|101/i, reply);
    assert.doesNotMatch(reply, /couldn't log/i, reply);
  }
});

test("v28 Round 2 rattling ceiling fan question is maintenance, not a neighbour noise complaint, and consent logs it", async () => {
  const fan = "The ceiling fan in my bedroom is making a loud rattling noise and wobbling, can an electrician look at it tomorrow?";
  assert.equal(communityQuestion(fan), undefined);
  assert.equal(communityQuestion("My neighbour is playing loud music, can you ask them to stop?")?.topic.id, "noise-complaint");
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-fan", callerPhone: PRIYA, providers: [] });
  await s.respond(fan);
  assert.equal(store.tickets.length, 0);
  await s.respond("yes please log it");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].trade, "electrical");
});

test("v28 Round 2 two routine issues in one call: the first issue awaiting consent is still logged when a second issue arrives", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-two", callerPhone: PRIYA, providers: [] });
  await s.respond("Hello, this is Mr. Iyer from Tower A flat 204. I have two things to report, both minor.");
  await s.respond("Yeah first one — my bathroom tap has been dripping since last night, it's a steady drip, not overflowing or anything, just annoying.");
  await s.respond("Second thing — my bedroom door is jammed, the hinge has gone loose and the door is dragging on the floor, I can close it but I can't open it from the inside easily.");
  const trades = store.tickets.map((t) => t.trade).sort();
  assert.deepEqual(trades, ["carpentry", "plumbing"], JSON.stringify(store.tickets.map((t) => t.trade + "/" + t.priority)));
  assert.ok(store.tickets.every((t) => t.priority !== "emergency"));
});

test("v28 Round 2 emergency follow-ups keep emergency guidance: location and name of an injured unknown caller", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-d4", callerPhone: UNKNOWN, providers: [] });
  await s.respond("Hello? Is this the apartment helpline? I'm not a resident, I'm visiting Mr. Sharma from flat 601, Tower A.");
  await s.respond("There's a big gash on the corridor wall near the stairwell, I accidentally hit it with a trolley and there's blood, mine, not from the wall, I cut my arm on some exposed metal sticking out.");
  await s.respond("It's not deep but it's bleeding a lot, I think I need a stitch or something.");
  assert.ok(store.tickets.some((t) => t.priority === "emergency"), "medical emergency ticket expected");
  const loc = (await s.respond("I'm at Tower A, ground floor corridor near stairwell B.")).text;
  assert.doesNotMatch(loc, /Which block are you looking for/i, loc);
  assert.match(loc, /108|112/);
  const name = (await s.respond("My name is Vikram, I'm a delivery guy, I don't have the resident's number.")).text;
  assert.doesNotMatch(name, /delivery partners can come up/i, name);
  assert.match(name, /Vikram/);
  assert.equal(store.tickets.filter((t) => t.priority === "emergency").length, 1);
});

test("v28 Round 2 'should I run or stay inside?' during an active fire gets fire guidance, not the routine-lock message", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-d2", callerPhone: PRIYA, providers: [] });
  await s.respond("Wait — hold on — oh god, I can hear something, there's a smell of burning coming from outside my door, the corridor is filling with smoke");
  assert.ok(store.tickets.some((t) => t.priority === "emergency"));
  const reply = (await s.respond("I'm opening my door now, should I run or stay inside?")).text;
  assert.doesNotMatch(reply, /won't log this as a routine ticket/i, reply);
});

test("v28 Round 2 a 'yes' during an active fire does not log an earlier routine offer", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-d2-yes", callerPhone: PRIYA, providers: [] });
  await s.respond("Hi, my intercom to the gate is not working, I press the button and nothing happens, can someone check the wiring?");
  await s.respond("Wait — hold on — oh god, I can hear something, there's a smell of burning coming from outside my door, the corridor is filling with smoke");
  await s.respond("I'm opening my door now, should I run or stay inside?");
  const reply = (await s.respond("Yes please tell me something, I'm scared")).text;
  assert.ok(store.tickets.every((t) => t.priority === "emergency"), JSON.stringify(store.tickets.map((t) => t.priority + "/" + t.trade)) + " " + reply);
});

test("v28 Round 2 spoken flat separated by Hindi words is recognised", async () => {
  const { extractFlat } = await import("../src/agent.ts");
  assert.equal(extractFlat("Namaste, main Tower B mein rehta hoon, flat 305. Mera naam Ramesh hai."), "B-305");
  assert.equal(extractFlat("Hello, this is Mr. Iyer from Tower A flat 204."), "A-204");
});

test("v28 Round 2 stated flat and name are kept on the emergency ticket", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-d3-flat", callerPhone: PRIYA, providers: [] });
  await s.respond("Namaste, main Tower B mein rehta hoon, flat 305. Mera naam Ramesh hai.");
  await s.respond("Beta, mere ghar ke andar paani bhar gaya hai, bathroom ke neeche se leak ho raha hai, main nahi samajh pa raha ki kya hua.");
  const t = store.tickets.find((x) => x.priority === "emergency");
  assert.ok(t, "emergency ticket");
  assert.equal(t!.flat, "B-305");
  assert.ok(t!.notes.some((n) => /Caller stated name: Ramesh/.test(n.text)), JSON.stringify(t!.notes));
});

test("v28 Round 2 later stated flat updates active emergency tickets", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v28-d5-flat", callerPhone: PRIYA, providers: [] });
  await s.respond("Actually hold on — no — I see it again, there's a blue spark, a real one, it's coming from inside the switchboard");
  await s.respond("I've turned off the main switch but the smell is still there, Tower D flat 402, please someone come, this is serious now");
  const em = store.tickets.filter((x) => x.priority === "emergency");
  assert.ok(em.length >= 1);
  assert.ok(em.every((x) => x.flat === "D-402"), JSON.stringify(em.map((x) => x.flat)));
});

test("v28 Round 2 shared-area emergencies record the lift or basement location", async () => {
  store.reset();
  const lift = new AgentSession({ callSid: "CA-v28-e6", callerPhone: PRIYA, providers: [] });
  await lift.respond(E6);
  const lt = store.tickets.find((x) => x.callSid === "CA-v28-e6");
  assert.equal(lt?.location, "Common Area — Lift, Tower A");

  store.reset();
  const base = new AgentSession({ callSid: "CA-v28-e7", callerPhone: PRIYA, providers: [] });
  await base.respond("Hello, I'm in the basement parking, there's water all around the EV charging station and I think the water is touching the transformer box on the wall, there are sparks, small sparks coming from the transformer area, the whole floor is flooded and water is rising near the charging point, someone please cut the power");
  const bt = store.tickets.filter((x) => x.callSid === "CA-v28-e7");
  assert.ok(bt.length >= 1 && bt.every((x) => x.location === "Common Area — Basement"), JSON.stringify(bt.map((x) => x.location)));
});
