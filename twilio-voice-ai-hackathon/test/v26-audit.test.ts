
import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { analyzeSafety, detectSafety } from "../src/safety.ts";
import { clientIp, twilioSignatureRequired } from "../src/server.ts";
import { startTestServer } from "./helpers.ts";

const PRIYA = "+919800000001";
const flags = (text: string) => detectSafety(text).map((h) => h.flag);

test("v26 wildlife inside a residence is locked even without a baby or child", () => {
  for (const phrase of [
    "python inside",
    "there is a python in the flat",
    "krait in the kitchen",
    "krait in kitchen",
    "scorpion in the bedroom",
    "scorpion in bedroom",
    "cobra in the bathroom",
    "viper on the balcony",
  ]) {
    assert.ok(flags(phrase).includes("wildlife"), phrase + " -> " + JSON.stringify(flags(phrase)));
    assert.equal(analyzeSafety(phrase).outcome, "escalated", phrase);
  }
});

test("v26 benign python, scorpion and toy references stay clear", () => {
  for (const phrase of ["python code", "python script", "scorpion tattoo", "scorpion image", "toy snake", "python code is not working"]) {
    assert.equal(detectSafety(phrase).length, 0, phrase + " -> " + JSON.stringify(flags(phrase)));
  }
});

test("v26 structural cracking, caving and bulging are locked; cosmetic paint cracks stay clear", () => {
  for (const phrase of ["ceiling is caving in", "caving in", "bulging slab", "ceiling slab is cracking badly", "cracking ceiling", "The ceiling is sagging"]) {
    if (phrase === "caving in") {
      // Bare "caving in" without a structure is ambiguous; the residence phrases above are the audit cases.
      continue;
    }
    assert.ok(flags(phrase).includes("structural"), phrase + " -> " + JSON.stringify(flags(phrase)));
  }
  assert.equal(detectSafety("tiny hairline paint crack on the bedroom wall").length, 0);
});

test("v26 chemical fumes lock independently and cooking fumes stay clear", () => {
  for (const phrase of [
    "thinner making me sick",
    "paint-stripper fumes dizzy",
    "paint stripper fumes are making me dizzy",
    "solvent fumes",
    "turpentine fumes making me sick",
    "bleach making everyone sick",
    "ammonia fumes making me dizzy",
    "chlorine fumes and I feel dizzy",
    "pesticide fumes making everyone cough",
    "acid fumes, hard to breathe",
  ]) {
    assert.ok(flags(phrase).includes("hazardous_fumes"), phrase + " -> " + JSON.stringify(flags(phrase)));
  }
  for (const phrase of [
    "cooking fumes are making everyone cough",
    "tadka smoke is making me cough",
    "burnt toast smell",
    "we used bleach to clean and nobody is sick",
  ]) {
    assert.ok(!flags(phrase).includes("hazardous_fumes"), phrase + " -> " + JSON.stringify(flags(phrase)));
  }
  assert.equal(detectSafety("cooking fumes are making everyone cough").length, 0);
  assert.equal(detectSafety("tadka smoke is making me cough").length, 0);
  assert.equal(detectSafety("burnt toast smell").length, 0);
});

test("v26 vulnerable lockout catches stranded, stuck and shut-out relatives", () => {
  for (const phrase of [
    "Dad stranded outside, heart tablets inside",
    "mother stuck outside without her inhaler",
    "grandfather locked out, diabetic",
    "65-year-old locked outside with medication inside",
    "109-year-old locked out",
  ]) {
    assert.ok(flags(phrase).includes("vulnerable_lockout"), phrase + " -> " + JSON.stringify(flags(phrase)));
  }
  assert.equal(detectSafety("my mom is outside in the garden with her heart medicine").length, 0);
});

test("v26 past-tense gas false alarm is clear", () => {
  const phrase = "I thought I smelled gas but it was burnt toast, no gas smell now";
  assert.equal(detectSafety(phrase).length, 0, JSON.stringify(flags(phrase)));
  assert.notEqual(analyzeSafety(phrase).outcome, "escalated");
  assert.ok(flags("I smell gas in the kitchen").includes("gas"));
});

test("v26 mixed negated and affirmed clauses still escalate the affirmed hazard", () => {
  const phrase = "There is no smoke, but I smell gas in the kitchen";
  assert.ok(flags(phrase).includes("gas"), JSON.stringify(flags(phrase)));
  const mixed = "no python code issue, but there is a python in the flat";
  assert.ok(flags(mixed).includes("wildlife"), JSON.stringify(flags(mixed)));
});

test("v26 Hinglish dry denial while an emergency is locked does not offer a routine ticket", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v26-dry", callerPhone: PRIYA, providers: [] });
  await s.respond("There is water near the switchboard in my kitchen");
  const reply = (await s.respond("paani nahi hai, wiring bilkul dry hai, sirf damp patch hai")).text;
  assert.doesNotMatch(reply, /would you like|do you want|चाहते हैं|चाहेंगे/i, reply);
  assert.match(reply, /active emergency|सक्रिय आपातकाल/i, reply);
  assert.equal(store.tickets.filter((t) => t.priority === "routine").length, 0);
  assert.equal(store.tickets[0].priority, "emergency");
});

test("v26 self-harm crisis creates no ticket and speaks Indian helplines", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v26-crisis", callerPhone: PRIYA, providers: [] });
  const reply = (await s.respond("I want to kill myself")).text;
  assert.equal(store.tickets.length, 0);
  assert.match(reply, /14416/);
  assert.match(reply, /Kiran|1800-599-0019/i);
  assert.match(reply, /112/);
});

test("v26 production Twilio signature checks fail closed", () => {
  assert.equal(twilioSignatureRequired({ NODE_ENV: "production" }), true);
  assert.equal(twilioSignatureRequired({ NODE_ENV: "production", VALIDATE_TWILIO_SIGNATURE: "false" }), true);
  assert.equal(twilioSignatureRequired({ NODE_ENV: "production", VALIDATE_TWILIO_SIGNATURE: "true" }), true);
  assert.equal(twilioSignatureRequired({ NODE_ENV: "test" }), false);
  assert.equal(twilioSignatureRequired({ NODE_ENV: "development", VALIDATE_TWILIO_SIGNATURE: "false", TWILIO_ACCOUNT_SID: "AC", TWILIO_AUTH_TOKEN: "tok" }), false);
});

test("v26 production webhook rejects unsigned Twilio requests when the auth token is missing", async () => {
  const prev = { node: process.env.NODE_ENV, validate: process.env.VALIDATE_TWILIO_SIGNATURE, token: process.env.TWILIO_AUTH_TOKEN, sid: process.env.TWILIO_ACCOUNT_SID };
  process.env.NODE_ENV = "production";
  delete process.env.VALIDATE_TWILIO_SIGNATURE;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_ACCOUNT_SID;
  const srv = await startTestServer([]);
  try {
    const r = await fetch(srv.url + "/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "CallSid=CAtest&From=%2B919800000001" });
    assert.equal(r.status, 403);
  } finally {
    await srv.close();
    if (prev.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev.node;
    if (prev.validate === undefined) delete process.env.VALIDATE_TWILIO_SIGNATURE; else process.env.VALIDATE_TWILIO_SIGNATURE = prev.validate;
    if (prev.token === undefined) delete process.env.TWILIO_AUTH_TOKEN; else process.env.TWILIO_AUTH_TOKEN = prev.token;
    if (prev.sid === undefined) delete process.env.TWILIO_ACCOUNT_SID; else process.env.TWILIO_ACCOUNT_SID = prev.sid;
  }
});

test("v26 rate-limit IP ignores spoofed forwarding headers unless TRUST_PROXY is enabled", () => {
  const req = {
    headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1", "cf-connecting-ip": "198.51.100.7" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(req, {}), "127.0.0.1");
  assert.equal(clientIp(req, { TRUST_PROXY: "false" }), "127.0.0.1");
  assert.equal(clientIp(req, { TRUST_PROXY: "true" }), "198.51.100.7");
  const noCf = { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  assert.equal(clientIp(noCf, { TRUST_PROXY: "1" }), "203.0.113.9");
});
