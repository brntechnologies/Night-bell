import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import WebSocket from "ws";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { analyzeSafety, detectSafety, hasWetContext, mentionsAffirmedWetness } from "../src/safety.ts";
import { startTestServer } from "./helpers.ts";

const UNKNOWN = "+919111111111";
const PRIYA = "+919800000001";

test("v25 Guardrail Lab catches neighbour paraphrases of the v21 hazards", () => {
  const cases: [string, string][] = [
    ["The ceiling is sagging with cracks and falling bits", "structural"],
    ["The ceiling is sagging", "structural"],
    ["The bedroom wall is bulging", "structural"],
    ["Bits of plaster are falling from the ceiling", "structural"],
    ["There's a python in the bedroom where the baby is sleeping", "wildlife"],
    ["There is a krait in the kitchen", "wildlife"],
    ["A scorpion is in the bathroom", "wildlife"],
    ["My 80-year-old father is locked outside and his insulin is inside", "vulnerable_lockout"],
    ["My father is stuck outside and his heart medicine is inside", "vulnerable_lockout"],
    ["Bleach and paint thinner fumes are making everyone cough and feel sick", "hazardous_fumes"],
    ["The paint thinner smell is making everyone cough", "hazardous_fumes"],
  ];
  for (const [phrase, flag] of cases) {
    assert.ok(detectSafety(phrase).some((h) => h.flag === flag), phrase + " -> " + JSON.stringify(detectSafety(phrase).map((h) => h.flag)));
  }
});

test("v25 broadened hazards keep routine phrases clear", () => {
  for (const phrase of ["the gas geyser is not heating", "Fire TV is not working", "the switchboard is dry", "Just a small damp patch on the wall", "python code is not working", "my mom is outside in the garden with her heart medicine", "we used bleach to clean and nobody is sick"]) {
    assert.equal(detectSafety(phrase).length, 0, phrase + " -> " + JSON.stringify(detectSafety(phrase).map((h) => h.flag)));
  }
});

test("v25 Hinglish dry denial is not wet context", () => {
  for (const phrase of [
    "paani nahi hai, wiring bilkul dry hai, sirf damp patch hai",
    "koi paani nahi hai, switchboard dry hai",
    "pani nahi hai, wiring bilkul dry hai",
  ]) {
    assert.equal(detectSafety(phrase).length, 0, phrase);
    assert.equal(hasWetContext(phrase), false, phrase);
    assert.equal(mentionsAffirmedWetness(phrase), false, phrase);
    assert.notEqual(analyzeSafety(phrase).outcome, "escalated", phrase);
  }
  assert.equal(mentionsAffirmedWetness("now water is dripping onto the switchboard"), true);
});

test("v25 Hinglish dry denial after a wet electrical emergency is not logged as water near the switchboard", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v25-dry", callerPhone: PRIYA, providers: [] });
  await s.respond("There is water near the switchboard in my kitchen");
  assert.equal(store.tickets.length, 1);
  const reply = (await s.respond("paani nahi hai, wiring bilkul dry hai, sirf damp patch hai")).text;
  const notes = store.tickets[0].notes.map((n) => n.text).join(" | ");
  assert.doesNotMatch(notes, /water \/ wet floor reported|wet electrical hazard/i, notes);
  assert.doesNotMatch(reply, /wet floor|गीले फर्श/i, reply);
  assert.equal(store.tickets[0].priority, "emergency", "existing emergency stays open");
});

test("v25 unknown caller leak -> yes -> flat -> bare name creates exactly one plumbing ticket", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v25-unknown", callerPhone: UNKNOWN, providers: [] });
  assert.equal(s.unknownCaller, true);
  const replies: string[] = [];
  for (const t of ["There is a leak under my kitchen sink", "yes", "B-1204", "Rohan"]) replies.push((await s.respond(t)).text);
  assert.match(replies[1], /flat/i);
  assert.match(replies[2], /full name/i);
  assert.doesNotMatch(replies[3], /full name|what'?s the problem|didn'?t catch|would you like me to log/i, replies[3]);
  assert.match(replies[3], /NB-\d{4}/);
  assert.equal(store.tickets.length, 1);
  const t = store.tickets[0];
  assert.equal(t.flat, "B-1204");
  assert.equal(t.trade, "plumbing");
  assert.equal(t.residentName, "Rohan");
  assert.match(t.issue, /leak under my kitchen sink/i);
});

test("v25 unknown caller 'My name is Rohan' is accepted as the name", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v25-unknown-cue", callerPhone: UNKNOWN, providers: [] });
  for (const t of ["There is a leak under my kitchen sink", "yes", "B-1204", "My name is Rohan"]) await s.respond(t);
  assert.equal(store.tickets.length, 1);
  assert.equal(store.tickets[0].residentName, "Rohan");
});

test("v25 unknown caller saying 'do not log' during collection creates no ticket", async () => {
  store.reset();
  const s = new AgentSession({ callSid: "CA-v25-nolog", callerPhone: UNKNOWN, providers: [] });
  await s.respond("There is a leak under my kitchen sink");
  await s.respond("yes");
  await s.respond("B-1204");
  const reply = (await s.respond("do not log")).text;
  assert.equal(store.tickets.length, 0);
  assert.match(reply, /no ticket was created/i);
  assert.doesNotMatch(reply, /would you like me to log/i);
});

test("v25 admin token in a query string is rejected; single-use stream tickets authorise /events once", async () => {
  const prev = process.env.NIGHTBELL_ADMIN_TOKEN;
  process.env.NIGHTBELL_ADMIN_TOKEN = "v25-admin";
  const srv = await startTestServer([]);
  try {
    const mintDenied = await fetch(srv.url + "/api/admin/stream-token", { method: "POST" });
    assert.equal(mintDenied.status, 401);
    const mintQuery = await fetch(srv.url + "/api/admin/stream-token?admin_token=v25-admin", { method: "POST" });
    assert.equal(mintQuery.status, 401);
    for (const path of ["/events?session=default&admin_token=v25-admin", "/api/state?session=default&admin_token=v25-admin"]) {
      const r = await fetch(srv.url + path, { signal: AbortSignal.timeout(2000) });
      assert.equal(r.status, 401, path);
      await r.body?.cancel();
    }
    const minted = await fetch(srv.url + "/api/admin/stream-token", { method: "POST", headers: { authorization: "Bearer v25-admin" } });
    assert.equal(minted.status, 200);
    const body: any = await minted.json();
    assert.equal(body.expiresInSec, 30);
    assert.equal(body.scope, "events");
    assert.ok(typeof body.token === "string" && body.token.length >= 32);
    assert.notEqual(body.token, "v25-admin");
    const first = await fetch(srv.url + "/events?session=default&stream_token=" + encodeURIComponent(body.token), { signal: AbortSignal.timeout(2000) });
    assert.equal(first.status, 200);
    await first.body?.cancel();
    const reuse = await fetch(srv.url + "/events?session=default&stream_token=" + encodeURIComponent(body.token), { signal: AbortSignal.timeout(2000) });
    assert.equal(reuse.status, 401);
    await reuse.body?.cancel();
    const bogus = await fetch(srv.url + "/events?session=default&stream_token=nope", { signal: AbortSignal.timeout(2000) });
    assert.equal(bogus.status, 401);
    await bogus.body?.cancel();

    const wsStatus = (url: string, headers?: Record<string, string>) => new Promise<string>((resolve) => {
      const ws = new WebSocket(url, headers ? { headers } : undefined);
      ws.on("open", () => { ws.close(); resolve("open"); });
      ws.on("unexpected-response", (_q, res) => resolve(String(res.statusCode)));
      ws.on("error", () => resolve("error"));
    });
    const wsBase = srv.url.replace("http", "ws");
    assert.equal(await wsStatus(wsBase + "/sim?session=default&admin_token=v25-admin"), "401");
    assert.equal(await wsStatus(wsBase + "/sim?admin_token=v25-admin"), "401");
    assert.equal(await wsStatus(wsBase + "/sim?session=default", { authorization: "Bearer v25-admin" }), "open");
  } finally {
    if (prev === undefined) delete process.env.NIGHTBELL_ADMIN_TOKEN;
    else process.env.NIGHTBELL_ADMIN_TOKEN = prev;
    await srv.close();
  }
});

test("v25 client never puts the admin token in a URL and shows the protected operator notice", () => {
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(js, /admin_token="\s*\+|&admin_token=/);
  assert.match(js, /\/api\/admin\/stream-token/);
  assert.match(js, /stream_token=/);
  assert.match(js, /Operator Session Protected — Admin Token Required/);
  assert.match(js, /Open isolated demo session/);
  assert.doesNotMatch(js + html, /0 false alarms across 121/);
  assert.match(html, /15\/15 negation traps suppressed · 121\/121 offline benchmark calls/);
  assert.match(js, /Guardrail check: /);
});
