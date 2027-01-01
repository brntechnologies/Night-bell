import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/server.ts";
import { synthesize, planAttempts, detectLang, cleanTtsText, clearTtsCache, pcmToWav, TtsError, type TtsDeps } from "../src/tts.ts";
import { relayTwiml } from "../src/twiml.ts";

// Fake MP3 payload (starts with an ID3 tag) long enough to pass the minimum-size checks.
const FAKE_MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(400, 7)]);
const FAKE_PCM = Buffer.alloc(4800, 3);

interface Calls { sarvam: any[]; gemini: any[]; edge: { text: string; voice: string }[] }

function mockDeps(opts: { env?: NodeJS.ProcessEnv; sarvamStatus?: number; geminiStatus?: number; edgeFail?: boolean } = {}): { deps: TtsDeps; calls: Calls } {
  const calls: Calls = { sarvam: [], gemini: [], edge: [] };
  const fakeFetch = (async (url: any, init: any) => {
    const u = String(url);
    const body = JSON.parse(init.body);
    if (u.includes("api.sarvam.ai")) {
      calls.sarvam.push({ body, keyHeader: init.headers["api-subscription-key"] ? "present" : "missing" });
      if (opts.sarvamStatus && opts.sarvamStatus !== 200) return new Response(JSON.stringify({ error: { message: "No credits available." } }), { status: opts.sarvamStatus });
      return new Response(JSON.stringify({ audios: [FAKE_MP3.toString("base64")] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.includes("generativelanguage.googleapis.com")) {
      calls.gemini.push({ url: u, body });
      if (opts.geminiStatus && opts.geminiStatus !== 200) return new Response("{}", { status: opts.geminiStatus });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/l16; rate=24000; channels=1", data: FAKE_PCM.toString("base64") } }] } }] }), { status: 200 });
    }
    throw new Error("unexpected fetch " + u);
  }) as typeof fetch;
  const edge = async (text: string, voice: string) => {
    calls.edge.push({ text, voice });
    if (opts.edgeFail) throw new Error("edge down");
    return FAKE_MP3;
  };
  return { deps: { fetch: fakeFetch, edge, env: opts.env ?? {} }, calls };
}

beforeEach(() => clearTtsCache());

test("detectLang picks hi-IN for Devanagari and en-IN otherwise", () => {
  assert.equal(detectLang("Namaste, NightBell here"), "en-IN");
  assert.equal(detectLang("नमस्ते, मैं नाइटबेल हूँ"), "hi-IN");
});

test("cleanTtsText strips markdown and emoji but keeps Hindi", () => {
  assert.equal(cleanTtsText("**Ticket** NB-12 💧 logged"), "Ticket N B, one two logged");
  assert.equal(cleanTtsText("नमस्ते  जी"), "नमस्ते जी");
});

test("auto plan: Edge only when no keys; Sarvam first when SARVAM_API_KEY set; Gemini when only GEMINI_API_KEY", () => {
  assert.deepEqual(planAttempts(undefined, {}).map((a) => a.provider), ["edge"]);
  assert.deepEqual(planAttempts(undefined, { SARVAM_API_KEY: "x" }).map((a) => a.provider), ["sarvam", "edge"]);
  assert.deepEqual(planAttempts(undefined, { SARVAM_API_KEY: "x", GEMINI_API_KEY: "y" }).map((a) => a.provider), ["sarvam", "edge"]);
  assert.deepEqual(planAttempts(undefined, { SARVAM_API_KEY: "x", GEMINI_API_KEY: "y", TTS_GEMINI: "auto" }).map((a) => a.provider), ["sarvam", "gemini", "edge"]);
  assert.deepEqual(planAttempts(undefined, { GEMINI_API_KEY: "y" }).map((a) => a.provider), ["edge"]);
  assert.deepEqual(planAttempts("gemini-sulafat", { GEMINI_API_KEY: "y" }).map((a) => a.provider), ["gemini", "edge"]);
  assert.deepEqual(planAttempts(undefined, { GEMINI_API_KEY: "y", TTS_GEMINI: "off" }).map((a) => a.provider), ["edge"]);
  assert.deepEqual(planAttempts(undefined, { TTS_PROVIDER: "browser", SARVAM_API_KEY: "x" }), []);
});

test("voice selector: choosing a Payil Sarvam voice tries it first, choosing an Edge voice uses only Edge", () => {
  const p = planAttempts("sarvam-nupur", { GEMINI_API_KEY: "y" });
  assert.equal(p[0].provider, "sarvam");
  assert.equal(p[0].voice, "nupur_en_kids");
  assert.deepEqual(p.slice(1).map((a) => a.provider), ["edge"]);
  const e = planAttempts("edge-prabhat", { SARVAM_API_KEY: "x" });
  assert.deepEqual(e.map((a) => [a.provider, a.voice]), [["edge", "en-IN-PrabhatNeural"]]);
});

test("Sarvam path uses Payil Genie's bulbul:v4-flash + shabana_en_edtech request shape", async () => {
  const { deps, calls } = mockDeps({ env: { SARVAM_API_KEY: "test-key" } });
  const out = await synthesize({ text: "Namaste, NightBell here." }, deps);
  assert.equal(out.provider, "sarvam");
  assert.equal(out.voice, "shabana_en_edtech");
  assert.equal(out.mime, "audio/mpeg");
  assert.equal(calls.sarvam.length, 1);
  assert.equal(calls.sarvam[0].keyHeader, "present");
  assert.deepEqual(calls.sarvam[0].body, { text: "Namaste, NightBell here.", target_language_code: "en-IN", speaker: "shabana_en_edtech", model: "bulbul:v4-flash", speech_sample_rate: 24000, output_audio_codec: "mp3" });
});

test("Sarvam 402 (no credits) falls back to Gemini Sulafat when TTS_GEMINI=auto, returned as WAV", async () => {
  const { deps, calls } = mockDeps({ env: { SARVAM_API_KEY: "test-key", GEMINI_API_KEY: "g", TTS_GEMINI: "auto" }, sarvamStatus: 402 });
  const out = await synthesize({ text: "Your plumber is on the way." }, deps);
  assert.equal(out.provider, "gemini");
  assert.equal(out.voice, "Sulafat");
  assert.equal(out.mime, "audio/wav");
  assert.equal(out.audio.subarray(0, 4).toString(), "RIFF");
  assert.equal(out.audio.length, 44 + FAKE_PCM.length);
  assert.match(calls.gemini[0].url, /gemini-3\.1-flash-tts-preview/);
  assert.equal(calls.gemini[0].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Sulafat");
  // After a credit failure Sarvam is skipped for a while.
  await synthesize({ text: "Another line." }, deps);
  assert.equal(calls.sarvam.length, 1);
});

test("with no keys, Edge neural Indian voices are used: Neerja Expressive for English, Swara for Hindi", async () => {
  const { deps, calls } = mockDeps({ env: {} });
  const en = await synthesize({ text: "The technician will arrive in twenty minutes." }, deps);
  assert.equal(en.provider, "edge");
  assert.equal(en.voice, "en-IN-NeerjaExpressiveNeural");
  const hi = await synthesize({ text: "आपका टिकट दर्ज हो गया है।" }, deps);
  assert.equal(hi.voice, "hi-IN-SwaraNeural");
  assert.equal(calls.edge.length, 2);
});

test("Gemini failure falls through to Edge; all failing gives 502", async () => {
  const a = mockDeps({ env: { GEMINI_API_KEY: "g", TTS_GEMINI: "auto" }, geminiStatus: 429 });
  const out = await synthesize({ text: "Fallback please." }, a.deps);
  assert.equal(out.provider, "edge");
  const b = mockDeps({ env: {}, edgeFail: true });
  await assert.rejects(() => synthesize({ text: "Nothing works." }, b.deps), (e: any) => e instanceof TtsError && e.status === 502);
});

test("repeated text is served from the in-memory cache", async () => {
  const { deps, calls } = mockDeps({ env: {} });
  await synthesize({ text: "Cached line." }, deps);
  const again = await synthesize({ text: "Cached line." }, deps);
  assert.equal(again.cached, true);
  assert.equal(calls.edge.length, 1);
});

test("validation: empty text 400, too long 413, browser mode 503", async () => {
  const { deps } = mockDeps({ env: {} });
  await assert.rejects(() => synthesize({ text: "   " }, deps), (e: any) => e.status === 400);
  await assert.rejects(() => synthesize({ text: "a".repeat(801) }, deps), (e: any) => e.status === 413);
  const b = mockDeps({ env: { TTS_PROVIDER: "browser" } });
  await assert.rejects(() => synthesize({ text: "hello" }, b.deps), (e: any) => e.status === 503);
});

test("pcmToWav writes a valid 24 kHz mono 16-bit header", () => {
  const w = pcmToWav(FAKE_PCM);
  assert.equal(w.subarray(8, 12).toString(), "WAVE");
  assert.equal(w.readUInt32LE(24), 24000);
  assert.equal(w.readUInt16LE(22), 1);
  assert.equal(w.readUInt32LE(40), FAKE_PCM.length);
});

test("ConversationRelay TwiML uses Google Chirp 3 HD Indian voices, overridable by env", () => {
  const xml = relayTwiml("wss://x.example/ws", { env: {} });
  assert.match(xml, /<Language code="en-IN" ttsProvider="Google" voice="en-IN-Chirp3-HD-Aoede"/);
  assert.match(xml, /<Language code="hi-IN" ttsProvider="Google" voice="hi-IN-Chirp3-HD-Aoede"/);
  assert.match(xml, /voice="en-IN-Chirp3-HD-Aoede"/);
  const custom = relayTwiml("wss://x.example/ws", { env: { RELAY_VOICE_EN_IN: "en-IN-Neural2-A", RELAY_VOICE_HI_IN: 'bad"voice' } });
  assert.match(custom, /voice="en-IN-Neural2-A"/);
  assert.match(custom, /<Language code="hi-IN" ttsProvider="Google" voice="hi-IN-Chirp3-HD-Aoede"/);
});

// ---- HTTP route ----
let url = "";
let close: () => Promise<void>;
let routeCalls: Calls;
before(async () => {
  const m = mockDeps({ env: { SARVAM_API_KEY: "test-key" }, sarvamStatus: 402 });
  routeCalls = m.calls;
  const { server, clients } = createServer({ providers: [], tts: m.deps });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  close = () => new Promise<void>((r) => { for (const c of clients) c.terminate(); server.closeAllConnections?.(); server.close(() => r()); });
});
after(async () => { await close(); });

test("POST /api/tts returns audio bytes with provider headers (Sarvam 402 -> Edge fallback)", async () => {
  const r = await fetch(url + "/api/tts?session=test-http", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Namaste, you've reached NightBell." }) });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/mpeg");
  assert.equal(r.headers.get("x-tts-provider"), "edge");
  assert.equal(r.headers.get("x-tts-voice"), "en-IN-NeerjaExpressiveNeural");
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.length, FAKE_MP3.length);
  assert.ok(routeCalls.sarvam.length >= 1);
});

test("POST /api/tts validates input and GET is rejected", async () => {
  const bad = await fetch(url + "/api/tts?session=test-http", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400);
  const missing = await fetch(url + "/api/tts?session=test-http", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
  assert.equal(missing.status, 400);
  const get = await fetch(url + "/api/tts?session=test-http");
  assert.equal(get.status, 405);
});

test("GET /api/tts/voices lists Payil Genie voice choices without secrets", async () => {
  const r = await fetch(url + "/api/tts/voices");
  assert.equal(r.status, 200);
  const j = await r.json();
  const ids = j.voices.map((v: any) => v.id);
  for (const id of ["auto", "sarvam-shabana", "sarvam-nupur", "gemini-sulafat", "edge-neerja-expressive"]) assert.ok(ids.includes(id), id);
  assert.equal(j.sarvamConfigured, true);
  assert.ok(!JSON.stringify(j).includes("test-key"));
});
