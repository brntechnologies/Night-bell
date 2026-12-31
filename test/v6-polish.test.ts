import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentSession } from "../src/agent.ts";
import { store } from "../src/store.ts";
import { LOCKOUT_ID_NOTE } from "../src/tools.ts";

beforeEach(() => store.reset());

test("v6: status queries do not repeat lockout ID reminders, while tickets retain the requirement", async () => {
  for (const phone of ["+919800000001", "+919800000003"]) {
    store.reset();
    const a = new AgentSession({ callSid: "CA-v6-lock", callerPhone: phone, providers: [] });
    const created = await a.respond("The bedroom door lock is jammed, I'm locked out.");
    assert.match(created.text, /photo ID|पहचान पत्र/i);
    for (const q of ["What's the status?", "Any update?", "What is the status of my lockout?"]) {
      const chunks: string[] = [];
      const status = await a.respond(q, undefined, { onChunk: (c: string) => { chunks.push(c); } });
      assert.match(status.text, /NB-1001/, status.text);
      assert.doesNotMatch(status.text, /photo ID|पहचान पत्र/i, q);
      assert.doesNotMatch(chunks.join(""), /photo ID|पहचान पत्र/i, q);
    }
    assert.ok(store.tickets[0].notes.some(n => n.text === LOCKOUT_ID_NOTE));
  }
});

test("v6: unknown caller confirmation still includes lockout ID reminder, subsequent status does not", async () => {
  const a = new AgentSession({ callSid: "CA-v6-unknown", callerPhone: "+919700000099", providers: [] });
  await a.respond("I'm locked out, the bedroom door lock is jammed.");
  await a.respond("Block B flat 999");
  await a.respond("My name is Anil Kumar");
  const done = await a.respond("Yes");
  assert.match(done.text, /photo ID/i);
  const status = await a.respond("What's the status?");
  assert.match(status.text, /NB-1001/);
  assert.doesNotMatch(status.text, /photo ID|पहचान पत्र/i);
  assert.ok(store.tickets[0].notes.some(n => n.text === LOCKOUT_ID_NOTE));
});

test("v6: page and stage use a solid background and versioned assets", () => {
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const version = html.match(/\/styles\.css\?v=(\d+)/)?.[1];
  assert.ok(version && Number(version) >= 6);
  assert.ok(html.includes("/app.js?v=" + version));
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(",").map(x => x.trim());
    if (selectors.some(x => /^(html|body)(\[[^\]]+\])*$/.test(x) || /(^|\s)\.(stage|hero|idle-hero|hero-main)(:hover)?$/.test(x))) {
      assert.doesNotMatch(m[2], /gradient\(/, m[1]);
    }
  }
});
