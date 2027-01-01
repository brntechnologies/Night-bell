// TwiML builders for the Twilio Voice webhook and the <Connect> action callback.

export function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c] as string));
}

export const WELCOME = "Namaste, you've reached NightBell, the Lakeview Residency night desk. How can I help tonight?";

export const HINTS = [
  "NightBell", "Lakeview Residency", "flat", "block A", "block B", "block C",
  "B-1204", "A-0302", "C-0701", "leak", "seepage", "geyser", "MCB", "lift", "gas smell", "night supervisor",
].join(",");

/**
 * ConversationRelay voices for real phone calls.
 * Google Chirp 3 HD is Google's most natural generative voice family and Twilio lists
 * en-IN-Chirp3-HD-* and hi-IN-Chirp3-HD-* in its Text-to-Speech voice table (Neural2 kept as the documented alternative).
 * Override with RELAY_TTS_PROVIDER / RELAY_VOICE_EN_IN / RELAY_VOICE_HI_IN if your Twilio account prefers others,
 * e.g. Twilio's own ElevenLabs defaults for en-IN / hi-IN (see README).
 */
export const RELAY_DEFAULT_VOICES = { provider: "Google", enIN: "en-IN-Chirp3-HD-Aoede", hiIN: "hi-IN-Chirp3-HD-Aoede" };

function relayVoiceConfig(env: NodeJS.ProcessEnv = process.env) {
  const provider = (env.RELAY_TTS_PROVIDER || RELAY_DEFAULT_VOICES.provider).trim();
  const safe = (v: string | undefined, d: string) => (v && /^[A-Za-z0-9._-]{1,80}$/.test(v.trim()) ? v.trim() : d);
  return {
    provider: /^[A-Za-z]{1,20}$/.test(provider) ? provider : RELAY_DEFAULT_VOICES.provider,
    enIN: safe(env.RELAY_VOICE_EN_IN, RELAY_DEFAULT_VOICES.enIN),
    hiIN: safe(env.RELAY_VOICE_HI_IN, RELAY_DEFAULT_VOICES.hiIN),
  };
}

export function relayTwiml(wsUrl: string, opts: { language?: string; env?: NodeJS.ProcessEnv; welcomeGreeting?: string } = {}): string {
  const lang = opts.language ?? "en-IN";
  const v = relayVoiceConfig(opts.env);
  const primaryVoice = lang === "hi-IN" ? v.hiIN : v.enIN;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="/voice/complete">
    <ConversationRelay url="${escapeXml(wsUrl)}"
      welcomeGreeting="${escapeXml(opts.welcomeGreeting ?? WELCOME)}"
      welcomeGreetingInterruptible="any"
      language="${escapeXml(lang)}"
      ttsProvider="${escapeXml(v.provider)}"
      voice="${escapeXml(primaryVoice)}"
      transcriptionProvider="Deepgram"
      interruptible="any"
      interruptSensitivity="medium"
      dtmfDetection="true"
      reportInputDuringAgentSpeech="speech"
      hints="${escapeXml(HINTS)}">
      <Language code="en-IN" ttsProvider="${escapeXml(v.provider)}" voice="${escapeXml(v.enIN)}" transcriptionProvider="Deepgram" />
      <Language code="hi-IN" ttsProvider="${escapeXml(v.provider)}" voice="${escapeXml(v.hiIN)}" transcriptionProvider="Deepgram" />
      <Parameter name="app" value="nightbell" />
    </ConversationRelay>
  </Connect>
</Response>`;
}

/** Called by Twilio when the ConversationRelay session ends. Handles live-agent handoff. */
export function completeTwiml(handoffData?: string, supervisorNumber?: string): string {
  let data: any = {};
  if (handoffData) {
    try { data = JSON.parse(handoffData); } catch { data = {}; }
  }
  if (data.reasonCode === "live-agent-handoff") {
    if (supervisorNumber) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Aditi">Connecting you to the night supervisor now.</Say>
  <Dial timeout="25">${escapeXml(supervisorNumber)}</Dial>
  <Say voice="Polly.Aditi">Sorry, the supervisor could not be reached. Your request is logged and they will call you back.</Say>
</Response>`;
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="Polly.Aditi">The night supervisor has been paged and will call you back shortly. Good night.</Say>
  <Hangup/>
</Response>`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Hangup/>
</Response>`;
}
