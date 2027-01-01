import { formatFlatsForSpeech, formatTicketsForSpeech, naturalNames } from "./speech.ts";
// NightBell natural Indian voice (simulator TTS).
//
// Voice choices follow Genie Payil's approved "Zero-Rupee Native Indian Multi-Voice" standard (24 Dec 2026):
//   Teacher  : Google Gemini 3.1 Flash TTS preview, voice Sulafat, warm Indian school-teacher style prompt
//   Coach    : Sarvam Bulbul v4 Flash, speaker shabana_en_edtech
//   Sidekick : Sarvam Bulbul v4 Flash, speaker nupur_en_kids
//   Auditioned free Indian-English neural voices: Microsoft Edge en-IN-NeerjaExpressiveNeural / NeerjaNeural / PrabhatNeural
//
// Provider order in "auto" mode:
//   1. Sarvam Bulbul (only when SARVAM_API_KEY is set)
//   2. Microsoft Edge neural Indian voices (no key needed, pure Node via msedge-tts; ~0.4 s per line)
// Gemini Sulafat (Payil Genie teacher voice) is used when picked in the simulator's Voice menu or with
// TTS_PROVIDER=gemini / TTS_GEMINI=auto (it needs GEMINI_API_KEY and took ~3-5 s per line in live tests).
// If every provider fails, POST /api/tts answers 502 and the browser falls back to speechSynthesis with an Indian voice.
//
// Secrets are read only from environment variables and are never logged or returned.

export type Lang = "en-IN" | "hi-IN";
export type ProviderName = "sarvam" | "gemini" | "edge";

export interface VoiceOption {
  id: string;            // value used by the UI selector and TTS_VOICE
  label: string;
  provider: ProviderName;
  voice: string;         // provider voice / speaker id
  hindiVoice?: string;   // voice used for hi-IN text when it differs
  note?: string;
}

export const VOICE_OPTIONS: VoiceOption[] = [
  { id: "auto", label: "Auto · English (en-IN) & Hindi (hi-IN) voice", provider: "edge", voice: "", note: "Sarvam Shabana if SARVAM_API_KEY has credit, else Gemini Sulafat if GEMINI_API_KEY is set, else Edge Neerja Expressive" },
  { id: "sarvam-shabana", label: "Sarvam Bulbul v4 Flash · Shabana", provider: "sarvam", voice: "shabana_en_edtech" },
  { id: "sarvam-nupur", label: "Sarvam Bulbul v4 Flash · Nupur", provider: "sarvam", voice: "nupur_en_kids" },
  { id: "gemini-sulafat", label: "Gemini 3.1 Flash TTS · Sulafat", provider: "gemini", voice: "Sulafat" },
  { id: "edge-neerja-expressive", label: "Edge neural · Neerja Expressive (Indian English)", provider: "edge", voice: "en-IN-NeerjaExpressiveNeural", hindiVoice: "hi-IN-SwaraNeural" },
  { id: "edge-neerja", label: "Edge neural · Neerja (Indian English)", provider: "edge", voice: "en-IN-NeerjaNeural", hindiVoice: "hi-IN-SwaraNeural" },
  { id: "edge-prabhat", label: "Edge neural · Prabhat (Indian English, male)", provider: "edge", voice: "en-IN-PrabhatNeural", hindiVoice: "hi-IN-MadhurNeural" },
];

export const SARVAM_DEFAULT_SPEAKER = "shabana_en_edtech";
export const SARVAM_DEFAULT_MODEL = "bulbul:v4-flash";
export const GEMINI_DEFAULT_VOICE = "Sulafat";
export const GEMINI_DEFAULT_MODEL = "gemini-3.1-flash-tts-preview";
export const GEMINI_STYLE = "Say the following in a warm, calm, natural Indian English voice, like a friendly Indian night-desk dispatcher helping a resident. Read only the text, do not read these instructions";
export const EDGE_DEFAULT_EN = "en-IN-NeerjaExpressiveNeural";
export const EDGE_DEFAULT_HI = "hi-IN-SwaraNeural";

export const MAX_TTS_CHARS = 800;

export interface SynthResult {
  audio: Buffer;
  mime: string;
  provider: ProviderName;
  voice: string;
  model: string;
  cached?: boolean;
}

export class TtsError extends Error {
  status: number;
  attempts: string[];
  constructor(message: string, status = 502, attempts: string[] = []) {
    super(message);
    this.status = status;
    this.attempts = attempts;
  }
}

type FetchLike = typeof fetch;

export interface TtsDeps {
  fetch?: FetchLike;
  edge?: (text: string, voice: string, signal?: AbortSignal) => Promise<Buffer>;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface Attempt { provider: ProviderName; voice: string; hindiVoice?: string }

export function detectLang(text: string, hint?: string): Lang {
  if (/[\u0900-\u097F]/.test(text)) return "hi-IN";
  if (hint && /^hi/i.test(hint) && !/[a-z]/i.test(text)) return "hi-IN";
  return "en-IN";
}

/** Strip anything that should not be read aloud (markdown leftovers, emoji, control chars). */
export function cleanTtsText(text: string): string {
  const clean = text
    .replace(/[*_`#>|]/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return formatFlatsForSpeech(formatTicketsForSpeech(naturalNames(clean)));
}

function envVoiceOption(env: NodeJS.ProcessEnv): VoiceOption | undefined {
  const want = (env.TTS_VOICE ?? "").trim();
  if (!want) return undefined;
  return VOICE_OPTIONS.find((v) => v.id === want || v.voice === want);
}

/** Build the ordered provider attempts for a request. */
export function planAttempts(requestedVoice: string | undefined, env: NodeJS.ProcessEnv = process.env): Attempt[] {
  const mode = (env.TTS_PROVIDER ?? "auto").trim().toLowerCase();
  const chosen = (requestedVoice && VOICE_OPTIONS.find((v) => v.id === requestedVoice || v.voice === requestedVoice)) || envVoiceOption(env);
  const edgeEn = env.EDGE_TTS_VOICE_EN || EDGE_DEFAULT_EN;
  const edgeHi = env.EDGE_TTS_VOICE_HI || EDGE_DEFAULT_HI;
  const edgeFallback: Attempt = { provider: "edge", voice: edgeEn, hindiVoice: edgeHi };
  const sarvam: Attempt = { provider: "sarvam", voice: env.SARVAM_TTS_SPEAKER || SARVAM_DEFAULT_SPEAKER };
  const gemini: Attempt = { provider: "gemini", voice: env.GEMINI_TTS_VOICE || GEMINI_DEFAULT_VOICE };
  const hasSarvam = Boolean(env.SARVAM_API_KEY);
  const geminiMode = (env.TTS_GEMINI ?? "").toLowerCase();
  const hasGemini = Boolean(env.GEMINI_API_KEY) && geminiMode !== "off";
  const geminiInAuto = hasGemini && geminiMode === "auto";

  if (mode === "browser") return [];

  if (chosen && chosen.id !== "auto") {
    if (chosen.provider === "edge") return [{ provider: "edge", voice: chosen.voice, hindiVoice: chosen.hindiVoice }];
    const first: Attempt = { provider: chosen.provider, voice: chosen.voice };
    const rest: Attempt[] = [];
    if (chosen.provider === "gemini") rest.push(edgeFallback);
    else {
      if (hasGemini && geminiInAuto) rest.push(gemini);
      rest.push(edgeFallback);
    }
    return [first, ...rest.filter((x, i, arr) => arr.indexOf(x) === i)];
  }
  if (mode === "edge") return [edgeFallback];
  if (mode === "sarvam") return [sarvam, ...(geminiInAuto ? [gemini] : []), edgeFallback];
  if (mode === "gemini") return [gemini, edgeFallback];

  const plan: Attempt[] = [];
  if (hasSarvam) plan.push(sarvam);
  if (geminiInAuto) plan.push(gemini);
  plan.push(edgeFallback);
  return plan;
}

function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), ms);
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return { signal: ctrl.signal, done: () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); } };
}

function isAbort(err: unknown, outer?: AbortSignal): boolean {
  return Boolean(outer?.aborted) || (err instanceof Error && err.name === "AbortError" && Boolean(outer?.aborted));
}

// ---------------- Sarvam ----------------

export async function sarvamSynth(text: string, lang: Lang, speaker: string, deps: TtsDeps, signal?: AbortSignal): Promise<SynthResult> {
  const env = deps.env ?? process.env;
  const key = env.SARVAM_API_KEY;
  if (!key) throw new TtsError("sarvam: SARVAM_API_KEY not set", 503);
  const model = env.SARVAM_TTS_MODEL || SARVAM_DEFAULT_MODEL;
  const body: Record<string, unknown> = {
    text,
    target_language_code: lang,
    speaker,
    model,
    speech_sample_rate: 24000,
    output_audio_codec: "mp3",
  };
  if (env.SARVAM_TTS_PACE) body.pace = Number(env.SARVAM_TTS_PACE);
  const f = deps.fetch ?? fetch;
  const r = await f("https://api.sarvam.ai/text-to-speech", {
    method: "POST",
    headers: { "content-type": "application/json", "api-subscription-key": key },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) throw new TtsError(`sarvam: HTTP ${r.status}`, r.status);
  const j: any = await r.json();
  const b64 = j?.audios?.[0];
  if (!b64) throw new TtsError("sarvam: empty audio");
  const audio = Buffer.from(b64, "base64");
  if (audio.length < 100) throw new TtsError("sarvam: audio too short");
  return { audio, mime: "audio/mpeg", provider: "sarvam", voice: speaker, model };
}

// ---------------- Gemini ----------------

export function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1, bits = 16): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bits) / 8;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function geminiSynth(text: string, lang: Lang, voice: string, deps: TtsDeps, signal?: AbortSignal): Promise<SynthResult> {
  const env = deps.env ?? process.env;
  const key = env.GEMINI_API_KEY;
  if (!key) throw new TtsError("gemini: GEMINI_API_KEY not set", 503);
  const models = (env.GEMINI_TTS_MODEL || `${GEMINI_DEFAULT_MODEL},gemini-2.5-flash-preview-tts`).split(",").map((s) => s.trim()).filter(Boolean);
  const style = env.GEMINI_TTS_STYLE || GEMINI_STYLE;
  const langNote = lang === "hi-IN" ? " The text is in Hindi; read it naturally in Hindi with an Indian accent." : "";
  const f = deps.fetch ?? fetch;
  let lastErr: unknown;
  for (const model of models) {
    try {
      const r = await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: `${style}.${langNote}\n\n${text}` }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        }),
        signal,
      });
      if (!r.ok) throw new TtsError(`gemini ${model}: HTTP ${r.status}`, r.status);
      const j: any = await r.json();
      const parts: any[] = j?.candidates?.[0]?.content?.parts ?? [];
      const inline = parts.map((p) => p.inlineData ?? p.inline_data).find((d) => d?.data);
      if (!inline) throw new TtsError(`gemini ${model}: no audio`);
      const pcm = Buffer.from(inline.data, "base64");
      if (pcm.length < 100) throw new TtsError(`gemini ${model}: audio too short`);
      const mime: string = inline.mimeType ?? inline.mime_type ?? "";
      const rate = Number(/rate=(\d+)/.exec(mime)?.[1] ?? 24000);
      const audio = /wav/i.test(mime) ? pcm : pcmToWav(pcm, rate);
      return { audio, mime: "audio/wav", provider: "gemini", voice, model };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new TtsError("gemini: failed");
}

// ---------------- Microsoft Edge neural (no key) ----------------

export async function edgeSynth(text: string, voice: string, deps: TtsDeps, signal?: AbortSignal): Promise<SynthResult> {
  const run = deps.edge ?? defaultEdge;
  const audio = await run(text, voice, signal);
  if (!audio || audio.length < 100) throw new TtsError("edge: empty audio");
  return { audio, mime: "audio/mpeg", provider: "edge", voice, model: "edge-neural" };
}

async function defaultEdge(text: string, voice: string, signal?: AbortSignal): Promise<Buffer> {
  const mod: any = await import("msedge-tts");
  const tts = new mod.MsEdgeTTS();
  try {
    await tts.setMetadata(voice, mod.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const { audioStream } = tts.toStream(text);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => { try { audioStream.destroy?.(); } catch {} reject(Object.assign(new Error("aborted"), { name: "AbortError" })); };
      signal?.addEventListener("abort", onAbort, { once: true });
      audioStream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      audioStream.on("end", () => { signal?.removeEventListener("abort", onAbort); resolve(); });
      audioStream.on("close", () => { signal?.removeEventListener("abort", onAbort); resolve(); });
      audioStream.on("error", (e: Error) => { signal?.removeEventListener("abort", onAbort); reject(e); });
    });
    return Buffer.concat(chunks);
  } finally {
    try { tts.close(); } catch {}
  }
}

// ---------------- Orchestration + cache ----------------

const cache = new Map<string, SynthResult>();
const CACHE_MAX = 120;
let sarvamDisabledUntil = 0; // after 402/401/403, skip Sarvam for a while instead of paying the failed round trip

export function clearTtsCache() { cache.clear(); sarvamDisabledUntil = 0; }

function cacheGet(k: string): SynthResult | undefined {
  const v = cache.get(k);
  if (v) { cache.delete(k); cache.set(k, v); }
  return v;
}
function cachePut(k: string, v: SynthResult) {
  cache.set(k, v);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

export async function synthesize(input: { text: string; lang?: string; voice?: string }, deps: TtsDeps = {}, outer?: AbortSignal): Promise<SynthResult> {
  const env = deps.env ?? process.env;
  const text = cleanTtsText(String(input.text ?? ""));
  if (!text) throw new TtsError("text is required", 400);
  if (text.length > MAX_TTS_CHARS) throw new TtsError(`text too long (max ${MAX_TTS_CHARS} characters)`, 413);
  const lang = detectLang(text, input.lang);
  const plan = planAttempts(input.voice, env);
  if (lang === "hi-IN" && (!input.voice || input.voice === "auto") && !env.TTS_VOICE && (!env.TTS_PROVIDER || env.TTS_PROVIDER === "auto")) {
    const edgeIndex = plan.findIndex(p => p.provider === "edge");
    if (edgeIndex > 0) plan.unshift(...plan.splice(edgeIndex, 1));
  }
  if (!plan.length) throw new TtsError("server TTS disabled (TTS_PROVIDER=browser)", 503, ["browser"]);

  const attempts: string[] = [];
  const timeoutMs = deps.timeoutMs ?? Number(env.TTS_TIMEOUT_MS || 3000);
  for (const step of plan) {
    if (outer?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (step.provider === "sarvam" && Date.now() < sarvamDisabledUntil) { attempts.push("sarvam: skipped (recent auth/credit failure)"); continue; }
    const voice = lang === "hi-IN" && step.provider === "edge" ? (step.hindiVoice || env.EDGE_TTS_VOICE_HI || EDGE_DEFAULT_HI) : step.voice;
    const key = `${step.provider}|${voice}|${lang}|${text}`;
    const hit = cacheGet(key);
    if (hit) return { ...hit, cached: true };
    const stepTimeout = step.provider === "gemini" && deps.timeoutMs === undefined && !env.TTS_TIMEOUT_MS ? 5000 : timeoutMs;
    const t = withTimeout(outer, stepTimeout);
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(Object.assign(new Error(step.provider + " TTS timed out or was cancelled"), { name: "TimeoutError" }));
        if (t.signal.aborted) onAbort();
        else t.signal.addEventListener("abort", onAbort, { once: true });
      });
      const work = step.provider === "sarvam" ? sarvamSynth(text, lang, voice, deps, t.signal)
        : step.provider === "gemini" ? geminiSynth(text, lang, voice, deps, t.signal)
        : edgeSynth(text, voice, deps, t.signal);
      const res = await Promise.race([work, aborted]);
      cachePut(key, res);
      return res;
    } catch (err: any) {
      if (outer?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const status = err?.status;
      if (step.provider === "sarvam" && (status === 401 || status === 402 || status === 403)) sarvamDisabledUntil = Date.now() + 10 * 60_000;
      attempts.push(String(err?.message ?? err).slice(0, 120));
    } finally {
      if (onAbort) t.signal.removeEventListener("abort", onAbort);
      t.done();
    }
  }
  throw new TtsError("no TTS provider could synthesize this text", 502, attempts);
}

/** Public, secret-free description of the voice setup for the simulator UI. */
export function ttsInfo(env: NodeJS.ProcessEnv = process.env) {
  const plan = planAttempts(undefined, env);
  return {
    mode: (env.TTS_PROVIDER ?? "auto").toLowerCase(),
    chain: plan.map((p) => p.provider),
    defaultVoice: env.TTS_VOICE || "auto",
    sarvamConfigured: Boolean(env.SARVAM_API_KEY),
    geminiConfigured: Boolean(env.GEMINI_API_KEY) && (env.TTS_GEMINI ?? "").toLowerCase() !== "off",
    voices: VOICE_OPTIONS.map((v) => ({ id: v.id, label: v.label, provider: v.provider })),
    payilGenie: {
      teacher: "gemini-3.1-flash-tts-preview / Sulafat",
      coach: "sarvam bulbul:v4-flash / shabana_en_edtech",
      sidekick: "sarvam bulbul:v4-flash / nupur_en_kids",
      freeIndianFallback: "edge / en-IN-NeerjaExpressiveNeural",
    },
  };
}
