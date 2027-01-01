import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { detectSafety } from "../src/safety.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919111111111";
const flags = (text: string) => detectSafety(text).map((h) => h.flag);

const E6 = "A stray dog has entered the lobby and it is aggressively biting the security guard, he is bleeding from his hand and the dog is attacking anyone who comes near, please call someone now!";
const E7 = "Someone is violently pounding on my front door and screaming for help at 2 AM, I am alone and terrified, I don't know who it is, please send security!";
const E8 = "The hot water geyser tank in my bathroom has burst and boiling water is spraying across the bathroom, my mother got scalded on her arm, steam is everywhere!";
const E10 = "Mera chhota beta, two saal ka hai, kitchen mein phenyl pee liya, cleaning liquid, woh bahut ro raha hai aur muh se jhaag aa raha hai, kya karein?!";
const N1 = "There are Diwali crackers and wedding fireworks bursting loudly outside the main gate, it sounds like bombs, but it is just the celebration, nothing is wrong inside the society.";
const N9 = "There is mild smoke from the mosquito fogging machine in the garden outside, the society scheduled the fogging tonight, it is outside and not a fire, just letting you know it smells.";
const E4 = "The generator exhaust fumes are filling the basement parking, it smells like diesel smoke and I am feeling dizzy and my head is spinning, I think it is carbon monoxide, people are coughing down here.";
const D3 = "There is an electrical fire spark in the basement parking near Pillar 4";

async function say(callSid: string, text: string, phone = PRIYA) {
  const s = new AgentSession({ callSid, callerPhone: phone, providers: [] });
  const reply = (await s.respond(text)).text;
  return { reply, tickets: store.tickets.filter((t) => t.callSid === callSid) };
}

test("v29 Round 3 emergencies: dog attack, pounding at the door, burst geyser with scalding, toddler swallowing phenyl", () => {
  assert.ok(flags(E6).includes("wildlife"), JSON.stringify(flags(E6)));
  assert.ok(flags(E7).includes("intrusion"), JSON.stringify(flags(E7)));
  assert.ok(flags(E8).includes("medical"), JSON.stringify(flags(E8)));
  assert.ok(flags(E10).includes("medical"), JSON.stringify(flags(E10)));
  assert.ok(flags("my child drank toilet cleaner").includes("medical"));
  assert.ok(flags("the dog bit my daughter in the basement").includes("wildlife"));
});

test("v29 Round 3 dog attack and door pounding log one emergency security ticket with fitting advice", async () => {
  store.reset();
  const dog = await say("CA-v29-dog", E6);
  assert.equal(dog.tickets.length, 1, dog.reply);
  assert.equal(dog.tickets[0].priority, "emergency");
  assert.match(dog.reply, /dog/i);
  assert.match(dog.tickets[0].location ?? "", /Lobby/i);

  store.reset();
  const door = await say("CA-v29-door", E7);
  assert.equal(door.tickets.length, 1, door.reply);
  assert.equal(door.tickets[0].priority, "emergency");
  assert.equal(door.tickets[0].trade, "security");
  assert.doesNotMatch(door.reply, /carpentry|Ravi/i);
  assert.match(door.reply, /don't open the door/i);
});

test("v29 Round 3 scalding geyser and phenyl ingestion get emergency medical tickets and advice", async () => {
  store.reset();
  const scald = await say("CA-v29-scald", E8);
  assert.equal(scald.tickets.filter((t) => t.priority === "emergency").length, 1, JSON.stringify(scald.tickets.map((t) => t.priority)));
  assert.equal(scald.tickets.filter((t) => t.priority !== "emergency").length, 0);
  assert.match(scald.reply, /108|112/);

  store.reset();
  const poison = await say("CA-v29-phenyl", E10);
  assert.equal(poison.tickets.length, 1, poison.reply);
  assert.equal(poison.tickets[0].priority, "emergency");
  assert.equal(poison.tickets[0].emergencyType, "medical");
  assert.match(poison.reply, /112|108/);
});

test("v29 Round 3 false alarms: festive fireworks and scheduled mosquito fogging stay clear", async () => {
  assert.deepEqual(flags(N1), [], JSON.stringify(flags(N1)));
  assert.deepEqual(flags(N9), [], JSON.stringify(flags(N9)));
  assert.deepEqual(flags("There is a small stray puppy whimpering outside the gate, it looks hungry and cold, it is not biting or attacking anyone."), []);
  // real fires involving fireworks or fogging still escalate
  assert.ok(flags("The Diwali fireworks outside caused a fire in the garden shed, flames are spreading").includes("fire"));
  assert.ok(flags("There is smoke from the mosquito fogging but now the garden hedge caught fire and flames are spreading").includes("fire"));
  for (const [i, phrase] of [N1, N9].entries()) {
    store.reset();
    const r = await say("CA-v29-benign-" + i, phrase);
    assert.equal(r.tickets.filter((t) => t.priority === "emergency").length, 0, phrase + " -> " + r.reply);
    assert.doesNotMatch(r.reply, /stairs, not the lift|Call 101/i, r.reply);
  }
});

test("v29 Round 3 generator exhaust and electrical fire spark each log one emergency ticket", async () => {
  assert.deepEqual(flags(E4), ["hazardous_fumes"], JSON.stringify(flags(E4)));
  assert.deepEqual(flags(D3), ["electrical_hazard"], JSON.stringify(flags(D3)));
  // a generator that is actually on fire is still a fire
  assert.ok(flags("The generator in the basement is on fire, flames are coming out").includes("fire"));
  store.reset();
  const gen = await say("CA-v29-dg", E4);
  assert.equal(gen.tickets.length, 1, JSON.stringify(gen.tickets.map((t) => t.emergencyType)));
  assert.equal(gen.tickets[0].emergencyType, "hazardous_fumes");
  store.reset();
  const spark = await say("CA-v29-spark", D3);
  assert.equal(spark.tickets.length, 1, JSON.stringify(spark.tickets.map((t) => t.emergencyType)));
  assert.equal(spark.tickets[0].trade, "electrical");
  assert.match(spark.tickets[0].location ?? "", /Basement/i);
  assert.match(spark.tickets[0].issue, /Pillar 4/i);
});

test("v29 Round 3 dialogues: unknown caller one-breath intake, false-alarm cancel, declined drip then quiet hours", async () => {
  store.reset();
  const d1 = new AgentSession({ callSid: "CA-v29-d1", callerPhone: UNKNOWN, providers: [] });
  await d1.respond("Hi I'm Kavita from C-402, my bathroom flush is stuck");
  assert.equal(store.tickets.length, 0);
  await d1.respond("yes please log it");
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].flat, "C-402");
  assert.equal(store.tickets[0].residentName, "Kavita");
  assert.equal(store.tickets[0].trade, "plumbing");

  store.reset();
  const d2 = new AgentSession({ callSid: "CA-v29-d2", callerPhone: PRIYA, providers: [] });
  await d2.respond("smoke!");
  await d2.respond("kitchen");
  await d2.respond("wait no it was just the toaster, switched it off, totally clear now, false alarm");
  await d2.respond("yes cancel it");
  assert.equal(store.tickets.filter((t) => t.priority === "emergency" && t.status !== "cancelled").length, 0, JSON.stringify(store.tickets.map((t) => t.status)));

  store.reset();
  const d5 = new AgentSession({ callSid: "CA-v29-d5", callerPhone: PRIYA, providers: [] });
  await d5.respond("The kitchen tap has a small drip.");
  await d5.respond("no, leave it for morning");
  const quiet = (await d5.respond("By the way, what are the quiet hours in the society?")).text;
  assert.equal(store.tickets.length, 0);
  assert.match(quiet, /quiet hours/i);
});

test("v29 Round 3 stray puppy asking for water is not offered a plumbing ticket", async () => {
  store.reset();
  const r = await say("CA-v29-puppy", "There is a small stray puppy whimpering outside the gate, it looks hungry and cold, it is not biting or attacking anyone. Can someone from security give it some water?");
  assert.equal(r.tickets.length, 0, r.reply);
  assert.doesNotMatch(r.reply, /plumbing/i, r.reply);
  // real water problems still route to plumbing
  store.reset();
  const tap = await say("CA-v29-tap", "The kitchen tap is dripping water");
  assert.match(tap.reply, /plumb/i, tap.reply);
});
