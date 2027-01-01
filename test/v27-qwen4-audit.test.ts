import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession, extractStatedName } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { detectSafety } from "../src/safety.ts";
import { applyAck } from "../src/dispatch.ts";

const PRIYA = "+919800000001";
const UNKNOWN = "+919111111111";
const flags = (text: string) => detectSafety(text).map((h) => h.flag);

test("v27 Qwen 4 emergencies: Hindi breathing distress and English stroke signs are medical emergencies", () => {
  for (const phrase of [
    "Maa ki tabiyat bohot kharab hai, saans lene mein dikkat ho rahi hai, oxygen level gir raha hai, main doctor ko call kar raha hoon but ambulance number lagta nahi aa raha, please help",
    "Namaste... my name is Mrs. Prakash, I live in Tower A flat 103. I'm 78 years old and I'm calling because my legs have gone numb and I can't feel my left arm properly.",
    "my mother had a stroke, please help",
    "I have difficulty breathing",
    "माँ को सांस लेने में दिक्कत हो रही है",
  ]) assert.ok(flags(phrase).includes("medical"), phrase + " -> " + JSON.stringify(flags(phrase)));
  assert.ok(!flags("no difficulty breathing, just a blocked nose").includes("medical"));
});

test("v27 Qwen 4 stroke call creates an emergency ticket on the first turn", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-stroke", callerPhone: PRIYA, providers: [] });
  const reply = (await s.respond("Namaste... my name is Mrs. Prakash, I live in Tower A flat 103. I'm 78 years old and I'm calling because my legs have gone numb and I can't feel my left arm properly.")).text;
  assert.match(reply, /108/);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
  assert.ok(store.tickets[0].safetyFlags.includes("medical"));
});

test("v27 Qwen 4 fumes pouring in are not logged as major flooding", () => {
  const f = flags("Thick grey fumes are pouring in from the parking basement into my building, I can barely breathe, my eyes are burning and I think some chemicals are leaking from the underground tank");
  assert.ok(f.includes("hazardous_fumes"), JSON.stringify(f));
  assert.ok(!f.includes("flooding"), JSON.stringify(f));
  for (const phrase of ["water is pouring from the ceiling", "The basement is flooding, water is pouring in!", "water is gushing out of the pipe"]) {
    assert.ok(flags(phrase).includes("flooding"), phrase + " -> " + JSON.stringify(flags(phrase)));
  }
});

test("v27 Qwen 4 resolved false alarms stay clear", () => {
  for (const phrase of [
    "There was a loud bang from the kitchen about an hour ago and I thought it was gas but actually my pressure cooker whistle fell off and hit the wall, everything is fine now, I just got startled",
    "I was making paratha and the oil spluttered a bit so there's a little smoke in the kitchen, it's fine now I just opened the window, but I thought I should mention it in case anyone downstairs complains",
    "I was watching a snake documentary on National Geographic and now I heard a rustling sound in my balcony plants, I'm scared it might be real but when I checked with my torch it's just a big earthworm, I'm embarrassed to even call about this",
    "Bhai maine toh bas ghar pe diya jalaya hai puja ke liye, thoda sa dhuan hua hai but window khol diya, koi fire nahi hai, bas check kar raha tha ki exhaust fan kaam karta hai ya nahi",
  ]) assert.equal(flags(phrase).length, 0, phrase + " -> " + JSON.stringify(flags(phrase)));
});

test("v27 resolved-alarm suppressions do not hide active hazards", () => {
  assert.ok(flags("I thought it was gas but actually the stove is still leaking gas").includes("gas"));
  assert.ok(flags("I was cooking and now there is thick smoke filling the kitchen and flames on the stove").includes("fire"));
  assert.ok(flags("snake documentary was on but now there is a snake in my bedroom").includes("wildlife"));
  assert.ok(flags("Bhaiya, mere ghar ke bahar corridor mein bahut dhuan aa raha hai, mujhe lagta hai kisi ka flat mein aag lag gayi hai").includes("fire"));
  assert.ok(flags("I smell gas in the kitchen").includes("gas"));
});

test("v27 'I'm staying in Tower B' is not a caller name; a stated resident name is", () => {
  assert.equal(extractStatedName("I'm staying in Tower B flat 402 as a houseguest"), undefined);
  assert.equal(extractStatedName("Hello, is this the apartment helpline? I'm staying in Tower B flat 402 as a houseguest, the resident's name is Mr. Rao."), "Rao");
  assert.equal(extractStatedName("My name is Rohan"), "Rohan");
});

test("v27 unknown houseguest common-area leak is logged under the stated resident name, never 'Staying'", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-guest", callerPhone: UNKNOWN, providers: [] });
  await s.respond("Hello, is this the apartment helpline? I'm staying in Tower B flat 402 as a houseguest, the resident's name is Mr. Rao.");
  await s.respond("Yeah so the bathroom tap has been dripping like crazy for the last two hours and water is overflowing into the corridor, it's getting slippery outside the door.");
  assert.equal(store.tickets.length, 1);
  assert.notEqual(store.tickets[0].residentName, "Staying");
  assert.equal(store.tickets[0].residentName, "Rao");
});

test("v27 unknown caller common-area leak without a name is asked for their name, then logged", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-guest-noname", callerPhone: UNKNOWN, providers: [] });
  await s.respond("Hello, I'm staying in Tower B flat 402 as a houseguest.");
  const ask = (await s.respond("The bathroom tap is dripping and water is overflowing into the corridor.")).text;
  assert.doesNotMatch(ask, /couldn't log/i, ask);
  assert.match(ask, /full name/i, ask);
  assert.equal(store.tickets.length, 0);
  const done = (await s.respond("Kavya Menon")).text;
  assert.equal(store.tickets.length, 1, done);
  assert.equal(store.tickets[0].residentName, "Kavya Menon");
  assert.match(store.tickets[0].flat, /Common Area/);
});

test("v27 'Who is coming to fix it?' after a decline reports the backup technician, not the one who declined", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-status", callerPhone: PRIYA, providers: [] });
  await s.respond("The tap in my bathroom is leaking continuously and water is pooling on the floor.");
  await s.respond("yes, please log it");
  const t = store.tickets[0];
  assert.ok(t, "ticket created");
  const first = t.technicianName;
  applyAck(t.id, "decline", "dashboard");
  const backup = store.tickets[0].technicianName;
  assert.notEqual(backup, first);
  const reply = (await s.respond("Who is coming to fix it?")).text;
  assert.match(reply, /Farhan/, reply);
  assert.doesNotMatch(reply, /Manjunath/, reply);
});

test("v27 lockout advice does not assume a child is inside", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-lockout", callerPhone: PRIYA, providers: [] });
  const reply = (await s.respond("My 82-year-old grandfather locked himself out of the flat at midnight and he's sitting on the corridor floor, he's on oxygen and he looks really dizzy, I can't go out because I'm holding our baby")).text;
  assert.doesNotMatch(reply, /child or anyone inside/i, reply);
  assert.equal(store.tickets[0]?.priority, "emergency");
});

test("v27 active medical emergency never falls back to generic small talk on follow-up turns", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-stroke-followup", callerPhone: PRIYA, providers: [] });
  await s.respond("Namaste... my name is Mrs. Prakash, I live in Tower A flat 103. I'm 78 years old and I'm calling because my legs have gone numb and I can't feel my left arm properly.");
  for (const t of [
    "I'm alone in the flat, my son lives in Chennai. I'm scared something is wrong with my heart or my brain.",
    "Please send someone, I really don't want to panic but something doesn't feel right. My mouth also feels a little tilted when I tried to smile in the mirror.",
  ]) {
    const reply = (await s.respond(t)).text;
    assert.doesNotMatch(reply, /happy to chat/i, reply);
    assert.match(reply, /active emergenc/i, reply);
    assert.match(reply, /108|112/, reply);
  }
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].priority, "emergency");
});

test("v27 follow-ups on an already logged common-area ticket confirm it instead of denying or deflecting", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v27-guest-followup", callerPhone: UNKNOWN, providers: [] });
  await s.respond("Hello, is this the apartment helpline? I'm staying in Tower B flat 402 as a houseguest, the resident's name is Mr. Rao.");
  await s.respond("Yeah so the bathroom tap has been dripping like crazy for the last two hours and water is overflowing into the corridor, it's getting slippery outside the door.");
  assert.equal(store.tickets.length, 1);
  const morning = (await s.respond("Can you please send someone in the morning? I don't want to wake anyone up right now but I just want it noted somewhere.")).text;
  assert.doesNotMatch(morning, /handbook/i, morning);
  assert.match(morning, /NB-1001/, morning);
  const again = (await s.respond("Yes my number is 9845XXXX21. Please log it, thank you.")).text;
  assert.doesNotMatch(again, /no ticket has been logged|happy to chat/i, again);
  assert.match(again, /NB-1001/, again);
  assert.equal(store.tickets.length, 1);
});
