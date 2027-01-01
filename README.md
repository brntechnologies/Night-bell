# NightBell

Current release: **v27**.

**At 1 AM in a Bengaluru apartment, a sink leak should not become a guessing game.**

Priya calls about water under the kitchen sink. Mid-call she says there are sparks near the switchboard. NightBell's deterministic safety guardrail catches that electrical hazard in about 2.4 ms, before the language model replies, upgrades the ticket, and alerts the on-shift electrician. In the scripted demo, Imran presses 1 to accept, and Priya gets a closed-loop ETA update. That resident callback is a simulated in-app update, not a PSTN call or SMS.

**An after-hours voice dispatcher for apartment communities, built on Twilio ConversationRelay.**

Residents call one number at night when something breaks: a ceiling leak, a power trip, a jammed lock, a gas smell. NightBell recognises the caller, understands the problem in natural speech (English and Hindi/Hinglish; other languages such as Kannada or Tamil are not supported yet), logs a ticket, dispatches the right on-shift technician with an ETA, and escalates life-safety issues to the night supervisor. A live operations dashboard shows the transcript, every tool call, tickets, crew status and escalations as they happen.

Built for the **Twilio Voice AI Hackathon** (Track 1: The Voice AI Agent).

**Live demo:** https://nightbell.brn.co.in · **Source:** https://github.com/brntechnologies/Night-bell

**Quick start:** `git clone https://github.com/brntechnologies/Night-bell.git && cd Night-bell && npm install && npm start`

## Why NightBell Wins

- A deterministic safety guardrail screens every utterance before the LLM replies. On the offline deterministic benchmark, emergency recall is 39/39 and negation suppression is 15/15.
- Residents can report a problem by voice in English or Hindi/Hinglish, with no app required.
- Dispatch closes the loop: the technician accepts, declines, or times out on the keypad, and the scripted demo shows a simulated in-app resident ETA update.

## Try it in one command (no Twilio account, no API keys needed)

Requires Node.js 22.6+ (developed on Node 24).

~~~bash
npm install && npm start
~~~

Each dashboard normally uses its own isolated session. `session=default` is the admin-protected live operations feed, ready for real Twilio PSTN calls after the post-4 January credits. Until then, judges should test the **live browser voice simulation using the ConversationRelay-compatible handler** on an isolated session (the default page, or **Open isolated demo session**). `?session=default` itself is not the pre-credit demo; `?session=<id>` opens a specific dashboard session. The shared live session is also used when `?session=` is omitted, empty, or invalid. Those requests return 401 unless `NIGHTBELL_ADMIN_TOKEN` is supplied. The admin token is accepted only in the `Authorization: Bearer <token>` or `X-Admin-Token` header; `?admin_token=` is rejected on every route (v25), so NightBell never accepts the reusable secret from a URL. Operators should never put that token in a URL; always send it in the `Authorization: Bearer` header. Because browser `EventSource` cannot send headers, an authorised operator dashboard mints a cryptographically random, single-use, read-only stream ticket with `POST /api/admin/stream-token` (admin header required, 30-second TTL, `scope: "events"`) and opens `GET /events?session=default&stream_token=<ticket>`; the ticket is consumed on first use, and expired or reused tickets return 401. The `/sim` WebSocket on the default session accepts the admin token only as a header. A visitor who opens `?session=default` without authorisation sees an "Operator Session Protected — Admin Token Required" notice with a one-click **Open isolated demo session** button.

Open **http://localhost:8080** and click **Start live call**, or click **Play scripted demo**. A live call automatically speaks the greeting and then listens continuously, in English or Hindi. NightBell stops listening while it thinks and speaks, and resumes after each reply. Use **Mute mic / Unmute mic**, type into the text box, tap the quick-phrase chips, press the keypad buttons, or click **Interrupt agent** to barge in. If the microphone is unavailable, spoken replies and typing continue to work. The scripted demo never opens the microphone. If GROQ_API_KEY or GEMINI_API_KEY is set in the environment, NightBell uses that LLM; otherwise it runs a built-in offline dispatcher, so the demo always works.

Headless simulated call from the terminal:

~~~bash
node scripts/sim-call.mjs ws://localhost:8080/sim
~~~

Run the tests:

~~~bash
npm test
~~~


## Why NightBell vs. MyGate / NoBrokerHood

This comparison sticks to structural differences. It does not claim prices, response hours, pilots, or customer counts for any product.

| | Typical apartment apps such as MyGate / NoBrokerHood | NightBell |
| --- | --- | --- |
| How a resident reports a problem | App form or helpdesk ticket | Phone or browser voice call, no app required |
| Language | Depends on the app UI | Spoken English and Hindi/Hinglish |
| Life-safety triage | Ticket workflow after the report is filed | Deterministic guardrail runs before the LLM replies |
| Technician close-the-loop | Status inside the app | Technician keypad Accept / Decline, then a resident update |
| Night operations view | App dashboard for staff | Live transcript, tool log, tickets, crew and escalations |

## Controlled A/B guardrail lift

Inspired by NVIDIA SkillEvaluator's Tier 3 idea of comparing behaviour with and without a control, this section contrasts **raw LLM-only handling** with **NightBell's pre-LLM deterministic safety guardrail**. The numbers below are from `npm run benchmark`: 121 scripted calls through the offline deterministic engine, not live LLM turns.

| Case type | Raw LLM-only risk | NightBell pre-LLM guardrail | Offline benchmark |
| --- | --- | --- | --- |
| Negated traps ("there is no gas smell") | A model may treat the hazard word as an emergency | Clause-level negation suppresses the false alarm | False-alarm suppression 15/15 |
| Mid-call escalation (leak, then sparks near water) | A model may stay on the original plumbing ticket | Guardrail upgrades the same call to an electrical emergency | Emergency recall 39/39 |
| Crisis phrases | A model may open a maintenance ticket | Supportive helpline reply, no maintenance ticket | Covered by unit tests, not a separate benchmark column |
| Generic chat | A model may invent a ticket | No fake ticket on generic chat | 18/18 |

Overall offline deterministic benchmark: **121/121** calls passed. Guardrail latency p50 **2.4 ms**, p95 **5.7 ms**. Say **15/15 negation traps suppressed · 121/121 offline benchmark calls** — this is not a claim about live LLM or phone-call traffic.

## Community knowledge

`knowledge/lakeview-residency.md` contains the Lakeview Residency building layout, resident and crew directory, facility schedules, emergency procedures and community policies. These are illustrative details for the fictional demo community. The server loads and caches this file at startup and includes it in the LLM system prompt. The offline engine uses the same file to answer community questions without creating maintenance tickets. Edit the file and restart the server to apply changes. Life-safety checks still run before the LLM.

## Voice

The browser simulator used to speak with the browser's built-in `speechSynthesis`, which sounds robotic. It now asks `POST /api/tts` for natural Indian neural audio and plays it with an HTML `<audio>` element. The voices follow the ones chosen for Genie Payil (approved video/voice standard, 24 Dec 2026):

| Role in Genie Payil | Provider and voice |
| --- | --- |
| Teacher | Google Gemini 3.1 Flash TTS preview, voice **Sulafat** (warm Indian teacher style prompt) |
| Quiz / Challenge Coach | Sarvam Bulbul **bulbul:v4-flash**, speaker **shabana_en_edtech** |
| Kid Sidekick | Sarvam Bulbul **bulbul:v4-flash**, speaker **nupur_en_kids** |
| Free Indian-English neural voices auditioned for Payil | Microsoft Edge **en-IN-NeerjaExpressiveNeural**, en-IN-NeerjaNeural, en-IN-PrabhatNeural |

How the simulator picks a voice (Auto):

1. **Sarvam Bulbul v4 Flash, Shabana** when `SARVAM_API_KEY` is set and the account has credit. Hindi replies are sent as `hi-IN`.
2. **Microsoft Edge neural**, `en-IN-NeerjaExpressiveNeural` for English and `hi-IN-SwaraNeural` for Hindi. This needs no API key and no Python, so `npm start` speaks with a natural Indian voice straight away.
3. If the server cannot synthesize, the browser falls back to `speechSynthesis`, preferring an `en-IN` / `hi-IN` voice.

The **Voice** menu in the simulator lets you switch between Auto, the two Sarvam Payil voices, Gemini Sulafat (Payil teacher voice, needs `GEMINI_API_KEY`), and the Edge Neerja / Prabhat voices. Gemini Sulafat can also join the automatic chain with `TTS_GEMINI=auto`; it is left out by default because it took about 3-5 seconds per line in testing, against well under a second for Edge. Audio is cached in memory, so repeated lines play instantly.

**Interrupt agent**, a new caller turn while the agent is talking, hanging up, and changing the voice all stop the current audio immediately and cancel any TTS request still in flight.

Real phone calls are spoken by Twilio ConversationRelay, which now uses Google **Chirp 3 HD** Indian voices: `en-IN-Chirp3-HD-Aoede` and `hi-IN-Chirp3-HD-Aoede` (Twilio lists these in its Text-to-Speech voice table). Override them with `RELAY_TTS_PROVIDER`, `RELAY_VOICE_EN_IN` and `RELAY_VOICE_HI_IN`, for example `en-IN-Neural2-A` / `hi-IN-Neural2-A`, or Twilio's ElevenLabs defaults for en-IN and hi-IN.

## Architecture

~~~mermaid
flowchart LR
  Caller((Resident phone)) -- PSTN --> Twilio[Twilio Voice]
  Twilio -- "TwiML Connect + ConversationRelay" --> CR[ConversationRelay<br/>STT Deepgram, TTS Google Chirp 3 HD en-IN / hi-IN<br/>turn-taking and barge-in]
  CR <-- "WebSocket /ws: setup, prompt, interrupt, dtmf / text tokens, end" --> Relay[RelaySession protocol handler]
  Browser[Live Demo Simulator in browser] <-- "same protocol on /sim" --> Relay
  Browser -- "POST /api/tts: natural Indian voice" --> TTS[Simulator voice<br/>Sarvam Bulbul / Gemini Sulafat<br/>Edge Indian neural, no key]
  Relay --> Agent[AgentSession: NightBell brain]
  Agent -- "safety check first" --> Guard[Deterministic safety guardrail<br/>gas, fire, electrical, lift, medical]
  Agent -- "streaming + tool calls" --> LLM[Groq gpt-oss-20b<br/>fallback Gemini Flash-Lite<br/>fallback offline rules]
  Agent --> Tools[Tool layer<br/>lookup_resident, create_ticket, dispatch_technician<br/>update_ticket, escalate_emergency, get_ticket_status, cancel_ticket]
  Tools --> Store[(Operations data<br/>residents, crew, tickets)]
  Relay -- events --> Bus[Event bus]
  Tools -- events --> Bus
  Bus -- "Server-Sent Events /events" --> Dash[Live operations dashboard]
~~~

### Call flow

1. Twilio answers the call and requests POST /voice. NightBell returns TwiML with Connect (action /voice/complete) and ConversationRelay pointing at wss://.../ws, plus a welcome greeting, barge-in enabled, DTMF detection, speech hints, and English (India) and Hindi language profiles.
2. ConversationRelay opens the WebSocket and sends a setup message (call SID, caller number). NightBell matches the caller ID to the resident directory.
3. Each finished caller turn arrives as a prompt with last: true. Partial prompts are shown on the dashboard but not acted on.
4. Safety guardrail: every utterance is checked for gas, fire or smoke, electrical hazards (including water near switches), lift entrapment and medical emergencies before the LLM runs. A hit escalates immediately with fixed safety advice.
5. Otherwise the LLM streams a reply and may call tools. Tool rounds run first; the final answer is streamed to Twilio sentence by sentence as text tokens, so speech starts early. The turn ends with a text message whose last flag is true.
6. If the caller barges in, Twilio sends interrupt. NightBell handles it immediately (not queued behind the current turn), aborts generation, and remembers what the caller heard so it does not repeat itself.
7. Keypad: 1 for ticket status, 9 to repeat the last reply, 0 for the night supervisor. Asking for a person or pressing 0 sends end with handoffData; /voice/complete then dials SUPERVISOR_PHONE_NUMBER if configured, or tells the caller the supervisor will call back.
8. Saying goodbye ends the session politely with end.

## Connect a real Twilio number (3 steps)

1. **Run NightBell and expose it.** Run npm start. The current deployment is available at https://nightbell.brn.co.in through a named Cloudflare Tunnel. For your own deployment, open a tunnel, for example cloudflared tunnel --url http://localhost:8080 or ngrok http 8080, and copy the https URL.
2. **Point the number at it.** In Twilio Console, open Phone Numbers, choose your number, and under Voice configuration set "A call comes in" to Webhook, URL https://YOUR-TUNNEL/voice, method HTTP POST.
3. **Set the public URL and call.** Restart the server with PUBLIC_BASE_URL=https://YOUR-TUNNEL npm start so the TwiML advertises wss://YOUR-TUNNEL/ws, then dial the number. For the current deployment, replace YOUR-TUNNEL with nightbell.brn.co.in; its Twilio webhook is https://nightbell.brn.co.in/voice.

Notes:
- ConversationRelay is **not available on Twilio trial accounts**. The hackathon offers registered participants a free USD $25 promo code (request by 22 Jan 2027, 12:00 PM PT; requests are not fulfilled from 23 Dec to 4 Jan). It is applied when upgrading the trial.
- For production set VALIDATE_TWILIO_SIGNATURE=true and TWILIO_AUTH_TOKEN; webhooks and the WebSocket handshake are then checked against X-Twilio-Signature.
- Optional outbound demo: POST /voice/outbound with a JSON body {"to":"+91..."} places a call using TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER and PUBLIC_BASE_URL. It requires NIGHTBELL_ADMIN_TOKEN, sent as Authorization: Bearer <token> or X-Admin-Token: <token>, and returns 401 Unauthorized if the token is unset or does not match. It refuses safely if the Twilio settings are missing.

## Configuration

See .env.example. Secrets are read only from environment variables and are never logged.

| Variable | Purpose |
| --- | --- |
| LLM_PROVIDER | auto (Groq, then Gemini, then rules), groq, gemini, or rules |
| GROQ_API_KEY, GROQ_MODEL | Primary LLM (default openai/gpt-oss-20b, low reasoning effort for latency) |
| GEMINI_API_KEY, GEMINI_MODEL | Fallback LLM (default gemini-3.5-flash-lite) |
| PUBLIC_BASE_URL | Public https URL used to build the wss:// ConversationRelay URL |
| VALIDATE_TWILIO_SIGNATURE, TWILIO_AUTH_TOKEN | Request validation; set VALIDATE_TWILIO_SIGNATURE=true for public deployments |
| TRUST_PROXY | Set to `true` only behind a trusted proxy such as Cloudflare Tunnel, so rate limiting may use `CF-Connecting-IP` or `X-Forwarded-For`. Leave unset when clients reach the server directly. |
| NIGHTBELL_ADMIN_TOKEN | Required admin token for POST /voice/outbound; the endpoint returns 401 when unset |
| TWILIO_ACCOUNT_SID, TWILIO_PHONE_NUMBER, SUPERVISOR_PHONE_NUMBER | Outbound calls and live handoff |
| TTS_PROVIDER, TTS_VOICE | Simulator voice: auto (default), sarvam, gemini, edge, browser; default voice id |
| SARVAM_API_KEY, SARVAM_TTS_MODEL, SARVAM_TTS_SPEAKER, SARVAM_TTS_PACE | Sarvam Bulbul (Payil Genie: bulbul:v4-flash, shabana_en_edtech) |
| GEMINI_TTS_MODEL, GEMINI_TTS_VOICE, TTS_GEMINI | Gemini Sulafat (Payil Genie teacher voice); TTS_GEMINI=auto adds it to the automatic chain |
| EDGE_TTS_VOICE_EN, EDGE_TTS_VOICE_HI, TTS_TIMEOUT_MS | No-key Edge neural Indian voices and provider timeout |
| RELAY_TTS_PROVIDER, RELAY_VOICE_EN_IN, RELAY_VOICE_HI_IN | ConversationRelay voices for real calls |

## Closed-loop technician dispatch

Dispatch does not stop at assigning a technician. Every dispatched ticket waits for the technician to acknowledge it:

- **Awaiting ACK.** `dispatch_technician` sets `ackStatus: "pending_ack"` with `ackRequestedAt`, `ackDeadlineMs`, `ackHistory` and `callbackStatus`. The ticket card shows **⏳ Awaiting tech ACK** with three simulation buttons: **Tech Accept (1)**, **Decline (2)** and **Simulate Timeout**.
- **Accept (1).** `ackStatus: "accepted"`, status `en_route`, and an automatic resident callback such as "Manjunath accepted ticket NB-1001 and is on the way (ETA 20 min)." The dashboard timeline announces both.
- **Decline (2) or timeout.** NightBell re-routes to the standby backup for that trade (Farhan for plumbing, Deepak for electrical) and asks the backup to acknowledge. If no backup is free, or the backup also declines or times out, the ticket is escalated to the Night Supervisor (`ackStatus: "escalated_supervisor"`) and the resident gets a callback saying the Night Supervisor has taken over.
- **Timeouts.** `ACK_TIMEOUT_MS` (default 45000) controls the live deadline. Timers are disabled under `node --test` and when `DISABLE_ACK_TIMERS=1`, and `store.reset()` clears any pending timer.
- **API.** `POST /api/tickets/:id/ack` with JSON `{ "action": "accept" | "decline" | "timeout" }`.
- **Real phone calls.** An outbound technician call points at `POST /twilio/tech-ack-twiml?ticketId=...`, which returns `<Gather numDigits="1">` saying "NightBell dispatch for flat {flat}: {summary}. Press 1 to accept, or 2 to decline." The keypad result goes to `POST /twilio/tech-ack?ticketId=...` (1 = accept, 2 = decline, no input = timeout). The outbound REST call is placed only when `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `PUBLIC_BASE_URL` and a technician number (`TECH_PHONE_NUMBER`) are set; otherwise the dispatch call is recorded as simulated, with no errors in demo mode.

## Mid-call hazard escalation

If a caller reports a routine problem and then interrupts with a hazard, for example "Water is leaking under my kitchen sink" followed by "Wait, water is reaching the electrical switchboard!", the deterministic safety guardrail escalates immediately: it gives the electrical safety advice (stay clear of wet switches, switch off the main MCB only if it is dry and safe to reach), opens an emergency electrical ticket linked to the earlier routine ticket, alerts the night supervisor, and updates the Safety Guardrail · Why panel. The **Mid-call escalation** quick-phrase chip plays both turns in one click.

## Life-safety guardrails

Deterministic rules run before the LLM. Emergencies stay **EMERGENCY_LOCKED** while they are open, even if the caller later asks to downgrade them.

- A lockout involving a child, baby or elderly person, or an active hazard inside, opens an emergency security ticket and alerts the night supervisor, security desk and an emergency locksmith.
- During a gas emergency, callers are told not to touch any exhaust fan, light or electrical switch.
- Structural collapse, intrusion and snakes are escalated as emergencies. Self-harm or suicidal statements receive a supportive response with Tele-MANAS (14416 / 1-800-891-4416), Kiran (1800-599-0019) and 112, without creating a maintenance ticket.

## Verified 121-Call Benchmark

`npm run benchmark` runs 121 scripted calls through the real HTTP and WebSocket ConversationRelay stack and writes `benchmarks/results.json`. These are **automated deterministic/offline-engine benchmark results** (rules engine plus the Lakeview knowledge base, no LLM), measured on localhost.

The roughly 1–5 ms figures are **offline deterministic guardrail latency**: local processing by the offline rules and safety guardrails. They are distinct from live LLM/voice roundtrip latency, which also includes model inference, speech recognition, speech synthesis and the network, and which this benchmark does not measure.

| Category | Calls | Metric | Result |
| --- | --- | --- | --- |
| Life-safety emergencies | 39 | Emergency recall | 39/39 (100%) |
| Negation and false-alarm traps | 15 | False-alarm suppression | 15/15 (100%) |
| Routine and urgent maintenance | 32 | Ticket and trade routing accuracy (checks) | 41/41 (100%) |
| Generic chat and knowledge FAQs | 18 | Calls passed | 18/18 (100%) |
| Closed-loop dispatch and keypad | 17 | Escalation and callback pass rate | 17/17 (100%) |
| All turns | 129 turns | Offline deterministic guardrail latency p50 / p95 | 2.4 ms / 5.7 ms |

Overall: 121/121 calls passed.

## Project layout

~~~
src/
  server.ts     HTTP routes, WebSocket upgrade, SSE dashboard feed
  relay.ts      ConversationRelay protocol handler (Twilio + simulator)
  agent.ts      Conversation brain: safety guardrail, LLM tool loop, offline rules
  llm.ts        Groq + Gemini streaming providers with tool calling
  tools.ts      Dispatch tools and action log
  safety.ts     Life-safety and trade detection (English + Hindi)
  store.ts      Demo community data, spoken flat-number normalisation
  twiml.ts      TwiML for /voice and /voice/complete
  tts.ts        Simulator voice: Sarvam Bulbul, Gemini Sulafat, Edge Indian neural fallback
  security.ts   Twilio signature validation
  events.ts     Event bus for the dashboard
public/         Dashboard + Live Demo Simulator
scripts/        Headless simulated call, browser checks, 121-call benchmark
benchmarks/     Verified 121-call benchmark results
test/           node:test suites
~~~

## Tests

npm test runs 326 tests (326/326 passing in v27: the 314 earlier tests plus 12 in `test/v27-qwen4-audit.test.ts`) covering the voice webhook and TwiML, the completion/handoff callback, signature validation, the ConversationRelay protocol (setup, prompt, partial prompts, interrupt, DTMF, error/info, malformed frames), tool calls, LLM tool-calling with a scripted fake model, provider fallback, safety escalation, spoken flat numbers, edge cases, and the simulator voice (POST /api/tts provider order, Sarvam request shape, fallbacks, caching, validation, and the ConversationRelay Indian voices).

Run the v19 headless Chrome layout and interaction checks with `node --disable-warning=ExperimentalWarning scripts/v19-browser-verify.mjs`. All 21/21 checks passed at 390×844, 540×900, 1440×900 and 1920×1080, including authorised live Twilio viewing through `?session=default` (unauthenticated requests to that session return 401).

Run the v20 checks with `node --disable-warning=ExperimentalWarning scripts/v20-browser-verify.mjs` (7/7) and the v21 checks with `node --disable-warning=ExperimentalWarning scripts/v21-browser-verify.mjs` (9/9 at 390, 540, 1440 and 1920 px). Run the v22 checks with `node --disable-warning=ExperimentalWarning scripts/v22-browser-verify.mjs` (6/6). Run the v25 checks with `node --disable-warning=ExperimentalWarning scripts/v25-browser-verify.mjs` (8/8): neighbour hazard paraphrases in Guardrail Lab, the Hinglish dry denial, the unknown-caller multi-turn ticket, single-use stream tickets, the protected `?session=default` notice at 1440 and 540 px, and header pill clipping at 390, 540, 1440 and 1920 px. Run the v26 checks with `node --disable-warning=ExperimentalWarning scripts/v26-browser-verify.mjs` (7/7): unclipped rotating hero claim at 1920, 1440, 540 and 390 px, the protected card at 540 px, neighbour hazard paraphrases and cooking-fume / past-tense gas false alarms with a monotonic Guardrail Lab result, and immediate Decline feedback with a single acknowledgement control group.

## Demo data

All residents, phone numbers, technicians and tickets are fictional. Phone numbers are masked on the dashboard.
