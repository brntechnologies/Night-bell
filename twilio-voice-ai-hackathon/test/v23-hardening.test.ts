import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, RelayClient } from "./helpers.ts";
import { forwardedProto } from "../src/server.ts";
import { dedupeResponderMentions } from "../src/agent.ts";

test("v23 security headers are present on HTTP responses", async () => {
  const srv = await startTestServer([]);
  try {
    const r = await fetch(srv.url + "/");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /blob:/);
    assert.match(csp, /ws:/);
    const api = await fetch(srv.url + "/api/state?session=v23headers");
    assert.equal(api.headers.get("x-content-type-options"), "nosniff");
    assert.equal(api.headers.get("x-frame-options"), "DENY");
  } finally {
    await srv.close();
  }
});

test("v23 X-Forwarded-Proto accepts only http or https", async () => {
  assert.equal(forwardedProto("https"), "https");
  assert.equal(forwardedProto("http"), "http");
  assert.equal(forwardedProto("HTTPS"), "https");
  assert.equal(forwardedProto("javascript"), "http");
  assert.equal(forwardedProto("ftp"), "http");
  assert.equal(forwardedProto("https, javascript"), "https");
  assert.equal(forwardedProto(undefined), "http");

  const srv = await startTestServer([]);
  const prev = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  try {
    const forged = await fetch(srv.url + "/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "javascript" }, body: "From=%2B910000000000" });
    const xml = await forged.text();
    assert.match(xml, /url="ws:\/\//);
    assert.doesNotMatch(xml, /javascript/i);
    const https = await fetch(srv.url + "/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "https" }, body: "From=%2B910000000000" });
    assert.match(await https.text(), /url="wss:\/\//);
  } finally {
    if (prev === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prev;
    await srv.close();
  }
});

test("v23 unexpected errors return a safe 500 body", async () => {
  const srv = await startTestServer([]);
  try {
    const r = await fetch(srv.url + "/%E0%A4%A");
    const text = await r.text();
    assert.ok(r.status === 500 || r.status === 400 || r.status === 404, String(r.status));
    assert.doesNotMatch(text, /\n\s+at\s/);
    assert.doesNotMatch(text, /stack/i);
  } finally {
    await srv.close();
  }
});

test("v23 hazard replies mention night supervisor and security at most once", async () => {
  const srv = await startTestServer([]);
  try {
    const phrases = [
      "locked out, child inside alone",
      "My child is locked inside the bathroom",
      "Ceiling is collapsing",
      "There is a break-in",
      "There is a snake in my kitchen",
      "I can smell gas in the kitchen.",
      "My father has chest pain and collapsed, please help!",
    ];
    for (const [i, phrase] of phrases.entries()) {
      const c = new RelayClient(srv.url.replace("http", "ws") + "/sim?session=v23haz" + i);
      await c.open();
      const greet = c.nextReply();
      await c.setup("+919800000001");
      await greet;
      const reply = await c.say(phrase);
      assert.ok((reply.match(/night supervisor/gi) ?? []).length <= 1, reply);
      assert.ok((reply.match(/\bsecurity\b/gi) ?? []).length <= 1, reply);
      c.close();
    }
    const cleaned = dedupeResponderMentions("I'm alerting the night supervisor and security. Emergency ticket NB-1001 is logged; alerted Security desk, and alerted the night supervisor and security.");
    assert.ok((cleaned.match(/night supervisor/gi) ?? []).length <= 1, cleaned);
    assert.ok((cleaned.match(/\bsecurity\b/gi) ?? []).length <= 1, cleaned);
  } finally {
    await srv.close();
  }
});
