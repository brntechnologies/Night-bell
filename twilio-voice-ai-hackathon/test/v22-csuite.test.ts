import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, RelayClient, sleep } from "./helpers.ts";
import { formatFlatsForSpeech } from "../src/speech.ts";
import { cleanTtsText } from "../src/tts.ts";
import { store } from "../src/store.ts";

test("v22 omitted, empty, and invalid session ids cannot read or reset the live default session", async () => {
  const prev = process.env.NIGHTBELL_ADMIN_TOKEN;
  process.env.NIGHTBELL_ADMIN_TOKEN = "v22-admin";
  const srv = await startTestServer([]);
  try {
    for (const path of ["/api/state", "/api/state?session=", "/api/state?session=!!!invalid!!!"]) {
      const r = await fetch(srv.url + path);
      assert.equal(r.status, 401, path);
    }
    const reset = await fetch(srv.url + "/api/reset", { method: "POST" });
    assert.equal(reset.status, 401);
    const ok = await fetch(srv.url + "/api/state", { headers: { authorization: "Bearer v22-admin" } });
    assert.equal(ok.status, 200);
    const header = await fetch(srv.url + "/api/state?session=", { headers: { "x-admin-token": "v22-admin" } });
    assert.equal(header.status, 200);
    const queryPost = await fetch(srv.url + "/api/reset?admin_token=v22-admin", { method: "POST" });
    assert.equal(queryPost.status, 401);
    const isolated = await fetch(srv.url + "/api/state?session=test-http");
    assert.equal(isolated.status, 200);
  } finally {
    if (prev === undefined) delete process.env.NIGHTBELL_ADMIN_TOKEN;
    else process.env.NIGHTBELL_ADMIN_TOKEN = prev;
    await srv.close();
  }
});

test("v22 POST /voice greets known English resident Priya and names Flat B-1204", async () => {
  const srv = await startTestServer([]);
  try {
    const r = await fetch(srv.url + "/voice", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "From=%2B919800000001&To=%2B918000000000",
    });
    const xml = await r.text();
    assert.equal(r.status, 200);
    assert.match(xml, /welcomeGreeting="[^"]*Priya[^"]*B-1204/);
  } finally {
    await srv.close();
  }
});

test("v22 interrupt without playbackOnly aborts generation", async () => {
  const { FakeLLM } = await import("./helpers.ts");
  const slow = await startTestServer([new FakeLLM([() => ({ text: "This reply should never be spoken.", toolCalls: [] })], 400)]);
  try {
    const c = new RelayClient(slow.url.replace("http", "ws") + "/ws");
    await c.open();
    await c.setup();
    c.send({ type: "prompt", voicePrompt: "Tell me something", lang: "en-IN", last: true });
    await sleep(80);
    c.send({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0, local: true });
    await sleep(600);
    const spoken = c.frames.filter((f) => f.type === "text").map((f) => String(f.token)).join("");
    assert.doesNotMatch(spoken, /never be spoken/);
    c.close();
  } finally {
    await slow.close();
  }
});

test("v22 Guardrail Lab stays stateless after an active emergency unless includeSessionLock is set", async () => {
  const srv = await startTestServer([]);
  try {
    const sid = "v22lab";
    const chat = await fetch(srv.url + "/api/chat?session=" + sid, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "I smell gas", from: "+919800000001" }),
    });
    assert.equal(chat.status, 200);
    const analyze = async (body: unknown) => (await fetch(srv.url + "/api/safety/analyze?session=" + sid, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })).json() as Promise<any>;
    const lab = await analyze({ text: "There is no gas smell at all, just a dripping kitchen tap." });
    assert.notEqual(lab.decision, "EMERGENCY_LOCKED", JSON.stringify(lab));
    assert.ok(lab.decision === "CLEAR" || lab.decision === "SUPPRESSED", lab.decision);
    assert.equal(lab.activeCallLocked, true);
    const locked = await analyze({ text: "There is no gas smell at all, just a dripping kitchen tap.", includeSessionLock: true });
    assert.equal(locked.decision, "EMERGENCY_LOCKED");
  } finally {
    await srv.close();
  }
});

test("v22 emergency replies do not repeat the night supervisor and security sentence", async () => {
  const srv = await startTestServer([]);
  try {
    const c = new RelayClient(srv.url.replace("http", "ws") + "/sim?session=v22speech");
    await c.open();
    const greet = c.nextReply();
    await c.setup("+919800000001");
    await greet;
    await c.say("Water is leaking from my kitchen sink.");
    await c.say("Yes, please log it");
    const escalated = await c.say("Wait, the kitchen lights are flickering and there's water near the switch.");
    const hits = escalated.match(/night supervisor and security/gi) ?? [];
    assert.ok(hits.length <= 1, escalated);
    c.close();
    void store;
  } finally {
    await srv.close();
  }
});

test("v22 spoken flats are read digit by digit", () => {
  assert.equal(formatFlatsForSpeech("Flat B-1204"), "Flat B, one two zero four");
  assert.equal(cleanTtsText("Hello Priya, Flat B-1204"), "Hello Priya, Flat B, one two zero four");
});
