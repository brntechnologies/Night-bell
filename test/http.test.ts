import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestServer } from "./helpers.ts";
import { computeSignature } from "../src/security.ts";

let srv: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { srv = await startTestServer(); });
after(async () => { await srv.close(); });

test("health endpoint reports service and engines", async () => {
  const r = await fetch(srv.url + "/health");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, "nightbell");
});

test("POST /voice returns ConversationRelay TwiML pointing at the socket", async () => {
  const r = await fetch(srv.url + "/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "CallSid=CA123&From=%2B919800000001" });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /xml/);
  const xml = await r.text();
  assert.match(xml, /<Connect action="\/voice\/complete">/);
  assert.match(xml, /<ConversationRelay url="ws:\/\/127\.0\.0\.1:\d+\/ws"/);
  assert.match(xml, /interruptible="any"/);
  assert.match(xml, /dtmfDetection="true"/);
  assert.match(xml, /<Language code="hi-IN"/);
});

test("PUBLIC_BASE_URL produces a wss:// URL for Twilio", async () => {
  process.env.PUBLIC_BASE_URL = "https://nightbell.example.com/";
  try {
    const xml = await (await fetch(srv.url + "/voice", { method: "POST" })).text();
    assert.match(xml, /url="wss:\/\/nightbell\.example\.com\/ws"/);
  } finally {
    delete process.env.PUBLIC_BASE_URL;
  }
});

test("GET /voice also works (Twilio can be configured with GET)", async () => {
  const r = await fetch(srv.url + "/voice");
  assert.equal(r.status, 200);
});

test("/voice/complete hangs up normally and handles live-agent handoff", async () => {
  const normal = await (await fetch(srv.url + "/voice/complete", { method: "POST", body: "" })).text();
  assert.match(normal, /<Hangup\/>/);
  const handoff = await (await fetch(srv.url + "/voice/complete", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ HandoffData: JSON.stringify({ reasonCode: "live-agent-handoff" }) }) })).text();
  assert.match(handoff, /night supervisor/i);
  process.env.SUPERVISOR_PHONE_NUMBER = "+910000000000";
  try {
    const dial = await (await fetch(srv.url + "/voice/complete", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ HandoffData: JSON.stringify({ reasonCode: "live-agent-handoff" }) }) })).text();
    assert.match(dial, /<Dial timeout="25">\+910000000000<\/Dial>/);
  } finally {
    delete process.env.SUPERVISOR_PHONE_NUMBER;
  }
});

test("malformed handoff data does not crash the callback", async () => {
  const r = await fetch(srv.url + "/voice/complete", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "HandoffData=not-json" });
  assert.equal(r.status, 200);
});

test("outbound trigger refuses safely when Twilio credentials are absent", async () => {
  const previous = process.env.NIGHTBELL_ADMIN_TOKEN;
  process.env.NIGHTBELL_ADMIN_TOKEN = "test-admin-token";
  try {
    const r = await fetch(srv.url + "/voice/outbound", { method: "POST", headers: { authorization: "Bearer test-admin-token" }, body: JSON.stringify({ to: "+919800000001" }) });
    assert.equal(r.status, 503);
  } finally {
    if (previous === undefined) delete process.env.NIGHTBELL_ADMIN_TOKEN;
    else process.env.NIGHTBELL_ADMIN_TOKEN = previous;
  }
});

test("dashboard, state and reset endpoints", async () => {
  const page = await fetch(srv.url + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Live Demo Simulator/);
  const state = await (await fetch(srv.url + "/api/state?session=test-http")).json();
  assert.equal(state.community, "Lakeview Residency");
  assert.ok(Array.isArray(state.technicians));
  const reset = await fetch(srv.url + "/api/reset?session=test-http", { method: "POST" });
  assert.equal(reset.status, 200);
  assert.equal((await fetch(srv.url + "/nope")).status, 404);
});

test("SSE stream sends hello", async () => {
  const ctrl = new AbortController();
  const r = await fetch(srv.url + "/events?session=test-http", { signal: ctrl.signal });
  assert.match(r.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = r.body!.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /event: hello/);
  ctrl.abort();
});

test("signature validation rejects unsigned Twilio webhooks when enabled", async () => {
  process.env.VALIDATE_TWILIO_SIGNATURE = "true";
  process.env.TWILIO_AUTH_TOKEN = "test-token-not-real";
  try {
    const bad = await fetch(srv.url + "/voice", { method: "POST", body: "CallSid=CA1" });
    assert.equal(bad.status, 403);
    const params = { CallSid: "CA1", From: "+919800000001" };
    const sig = computeSignature("test-token-not-real", srv.url + "/voice", params);
    const good = await fetch(srv.url + "/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig }, body: new URLSearchParams(params) });
    assert.equal(good.status, 200);
  } finally {
    delete process.env.VALIDATE_TWILIO_SIGNATURE;
    delete process.env.TWILIO_AUTH_TOKEN;
  }
});
