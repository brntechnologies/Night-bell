# Devpost submission draft: NightBell

**Live demo:** https://nightbell.brn.co.in · **Source:** https://github.com/brntechnologies/Night-bell

## The 1 AM call

It is 1 AM in a Bengaluru apartment. A resident calls about a sink leak. While the ticket is being logged, she interrupts: there are sparks near the switchboard. NightBell's deterministic guardrail catches the electrical hazard in about 2.2 ms, before the LLM replies. The ticket is upgraded, electrician Imran is alerted, and in the scripted demo he presses 1 to accept. The resident then receives a closed-loop ETA update. That callback is a simulated in-app update, not a live PSTN call.


## Why NightBell Wins

- A deterministic safety guardrail screens every utterance before the LLM replies. On the offline deterministic benchmark, emergency recall is 39/39 and negation suppression is 15/15.
- Residents can report a problem by voice in English or Hindi/Hinglish, with no app required.
- Dispatch closes the loop: the technician accepts, declines, or times out on the keypad, and the scripted demo shows a simulated in-app resident ETA update.

## Why NightBell vs. MyGate / NoBrokerHood

Structural comparison only. No prices, pilots, or traction are claimed.

| | Typical apartment apps such as MyGate / NoBrokerHood | NightBell |
| --- | --- | --- |
| Reporting | App form or helpdesk ticket | Zero-app voice call, English and Hindi/Hinglish |
| Safety | After the ticket is filed | Pre-LLM deterministic safety triage |
| Close the loop | In-app status | Technician keypad ACK and a resident update |

## Controlled A/B guardrail lift

Following the controlled-comparison idea in NVIDIA SkillEvaluator Tier 3, NightBell contrasts raw LLM-only handling with the pre-LLM deterministic guardrail. Results are the offline deterministic benchmark, not live LLM turns: negation suppression **15/15**, emergency recall **39/39**, zero fake tickets on generic chat **18/18**, overall **121/121**. Guardrail latency p50 **2.2 ms**, p95 **5.9 ms**. The qualified claim is **0 false alarms across 121 offline deterministic benchmark calls**.

## Architecture

```mermaid
flowchart LR
  Caller[Resident phone or browser simulator] --> Twilio[Twilio ConversationRelay]
  Twilio --> WS[WebSocket /ws]
  WS --> Guard[Deterministic safety guardrail]
  Guard --> LLM[LLM plus tools]
  Guard --> Tools[Ticket and dispatch tools]
  LLM --> Tools
  Tools --> ACK[Attempt-bound dispatch ACK]
  ACK --> Dash[Operations dashboard]
  Tools --> Dash
```

The resident callback shown in the scripted demo is a simulated in-app update, not a PSTN call or SMS. Live Twilio PSTN calls remain pending the post-4 January hackathon credits.

## Submission Readiness Checklist

The live demo is available at https://nightbell.brn.co.in. The public source is at https://github.com/brntechnologies/Night-bell.

- [x] **Code complete:** 293/293 automated tests (`npm test`), `npm run typecheck`, and all 21/21 v19 headless Chrome checks (`node --disable-warning=ExperimentalWarning scripts/v19-browser-verify.mjs`) pass, including the Safety Guardrail · Why panel, headline rotation and 390×844, 540×900, 1440×900 and 1920×1080 layouts.
- [x] **MIT license** is in place (`LICENSE`).
- [x] **No secrets in the repo:** `.env` is git-ignored; only `.env.example` (empty values) ships.
- [x] **Public GitHub repo:** https://github.com/brntechnologies/Night-bell
  ```bash
  cd twilio-voice-ai-hackathon
  git remote add origin https://github.com/brntechnologies/Night-bell.git
  git push -u origin main
  ```
- [ ] **Register on Devpost:** open https://twilio.devpost.com, click *Join hackathon*, and complete the registration form.
- [ ] **Claim the free $25 Twilio promo code:** request it from the hackathon page / Resources tab on Devpost (Twilio sends it by email), then redeem it under *Billing* in the Twilio Console and upgrade the account (ConversationRelay is not available on trial accounts).
- [ ] **Wire a live Twilio number:**
  1. Buy or pick a voice-capable number in the Twilio Console (Phone Numbers → Manage → Buy a number).
  2. Use the stable public URL https://nightbell.brn.co.in, served through a named Cloudflare Tunnel. For your own deployment, expose the server with `cloudflared tunnel --url http://localhost:8080` (or ngrok).
  3. On the number's Voice configuration set *A call comes in* → **Webhook**, `https://nightbell.brn.co.in/voice`, **HTTP POST**.
  4. Start the server with an LLM key for the live engine pill: `GROQ_API_KEY=... npm start` (optional; falls back to Gemini, then offline rules).
  5. Call the number from a handset, say the negated-lift line, then press 9 and 0 to show repeat and supervisor transfer.
- [ ] **Record the 3-minute demo video** using the 90-second winning arc below, including one real phone call leg.
- [ ] **Submit on Devpost:** project name, tagline, video link, public GitHub link, and the description below.

## 90-second winning demo arc

1. **Negated-lift trap (0:00–0:20).** Caller: *"Nobody is stuck in the lift and there is no medical emergency. Door hinge broken."* The **Safety Guardrail · Why** panel strikes through both negated clauses (`Nobody is stuck in the lift` · negated, `there is no medical emergency` · negated), shows **✓ False alarm suppressed**, and the ticket goes to **Ravi (carpentry)**, routine.
2. **Hinglish unknown-caller identity + lockout (0:20–0:40).** An unknown caller says *"Mera naam Arjun Mehta hai, flat C-1204"*; NightBell acknowledges him by name. A lockout request shows the photo-ID / resident-registry verification note in the reply and on the ticket card.
3. **Live emergency (0:40–1:05).** *"There is no smoke, but I smell gas in the kitchen."* The Why panel marks `There is no smoke` as negated and `I smell gas in the kitchen` as a crimson **gas** hazard, outcome **🚨 Life-safety escalated**; the crimson banner, emergency ticket and crew dispatch appear in the same frame as the agent's reply.
4. **Keypad 9 and 0 (1:05–1:30).** Press **9**: NightBell repeats its last reply verbatim. Press **0**: the call transfers to the night supervisor and the stage shows *Transferred to night supervisor*.

If filming a real call, repeat steps 1 and 4 on the handset so judges see the Twilio ConversationRelay leg.


**Tagline:** The night maintenance line residents actually want to call back. One phone call, and a technician is on the way.

**Track:** Track 1: The Voice AI Agent
**Twilio products:** ConversationRelay (Twilio Voice), with Deepgram speech-to-text and Google text-to-speech for en-IN and hi-IN

## Inspiration

In Indian apartment communities, after-hours maintenance calls usually go to a sleepy security guard's phone or an answering machine. A leak at 1 AM becomes a WhatsApp message nobody reads until morning. Worse, real emergencies (a gas smell, water dripping onto a switchboard, someone stuck in a lift) get the same slow treatment as a dripping tap. We wanted a night line that picks up instantly, talks like a calm dispatcher, actually gets someone moving, and knows when a call is an emergency.

## What it does

A resident dials the community's NightBell number and just explains the problem.

- **Recognises the caller.** The caller ID is matched to the resident directory, so NightBell confirms "Am I speaking with Priya from B 1204?" instead of interrogating them.
- **Does the work.** It logs a ticket, checks which on-shift technician fits the trade, dispatches them, and reads back the ticket number, technician name and ETA.
- **Handles interruptions.** Residents can barge in mid-sentence; NightBell stops talking, listens, and continues from the new information.
- **Catches emergencies deterministically.** Every utterance is screened for gas, fire or smoke, sparks, water near electrical fittings, lift entrapment and medical emergencies before the LLM responds. A hit escalates to the night supervisor and security, gives clear safety advice, and marks the ticket as an emergency.
- **Speaks English (India) and Hindi**, and follows the language the caller uses.
- **Explains its safety decisions.** A live **Safety Guardrail · Why** panel in the operations rail splits each caller utterance into clauses, strikes through negated hazard clauses ("nobody is stuck in the lift" · negated), highlights live hazards in crimson ("I smell gas in the kitchen" · gas), and shows the outcome: *False alarm suppressed*, *Life-safety escalated* or *Clear*. Judges can see exactly why NightBell escalated or held back.
- **Keypad shortcuts:** 1 for status, 9 to repeat, 0 for a human. Asking for a person hands the call to the night supervisor.
- **Live operations dashboard** for the facility team: live transcript, tool-call action log, tickets, crew availability, escalations, and response latency.

## How we built it

- **Twilio ConversationRelay** handles telephony, speech recognition (Deepgram), speech synthesis (Google voices), turn-taking and barge-in. Our server returns TwiML with <Connect><ConversationRelay> and speaks ConversationRelay's WebSocket protocol: setup, prompt, interrupt, dtmf, error in; streamed text tokens, language and end out.
- **Node.js + TypeScript**, one small dependency (ws). No build step: Node runs the TypeScript directly.
- **Bring your own LLM:** Groq (openai/gpt-oss-20b, low reasoning effort) for fast tool calling, falling back to Gemini Flash-Lite, then to a built-in offline dispatcher so the line never goes silent. Responses stream sentence by sentence to Twilio to keep latency low.
- **Tool layer:** lookup_resident, check_technician_availability, create_ticket, dispatch_technician, update_ticket, escalate_emergency, get_ticket_status, cancel_ticket.
- **Safety guardrail** in code, not only in the prompt, so emergencies never depend on model judgement.
- **Explainable guardrail trace:** `analyzeSafety()` returns the clause-by-clause verdict (negated / hazard / neutral), the outcome and a one-line summary. It is stored per browser session and delivered atomically in the same dashboard snapshot as the agent's reply.
- **Live Demo Simulator** in the browser speaks the exact same ConversationRelay protocol to the same handler, so the whole experience can be tested without a phone call.
- **Automated tests** cover the webhook, protocol, tools, interruptions, DTMF, handoff and failure modes.

## Challenges we ran into

- **Barge-in timing.** Interrupt messages must be acted on immediately, not queued behind the turn they interrupt. We process interrupts out of band and abort in-flight generation.
- **Model churn and free-tier limits.** Default model names we started with had been retired, and free tiers rate-limit tokens per minute. We moved to current models and built automatic fallback so a 404 or 429 never drops a call.
- **Spoken flat numbers.** Speech recognition writes "block bee, twelve oh four"; we normalise spoken numbers and block letters into B-1204.
- **Emergencies hidden inside ordinary calls.** The best demo moment is a leak that turns dangerous when the caller adds "the lights are flickering and there's water near the switch". The guardrail catches that mid-call and escalates.
- **Trial accounts.** ConversationRelay is not available on Twilio trial accounts, so the simulator was essential for development; the hackathon promo code unlocks real calls after upgrade.

## Accomplishments that we're proud of

- A complete phone agent loop: recognise, triage, ticket, dispatch, confirm, escalate, hand off.
- Safety escalation that is deterministic and fast.
- Negation-aware safety across gas, fire/smoke, electrical, lift, medical and flooding, with the reasoning shown live in the Safety Guardrail · Why panel.
- 293/293 passing automated tests plus 21/21 v19, 7/7 v20, 9/9 v21 and 6/6 v22 headless Chrome checks at 390, 540, 1440 and 1920 px.
- 121/121 benchmark calls passed, with **offline deterministic guardrail latency** of p50 2.2 ms and p95 5.9 ms (roughly 1–5 ms). This is local offline processing time and is distinct from live LLM/voice roundtrip latency, which the benchmark does not measure.
- A dashboard that makes the agent's actions visible while the call is happening.
- A local simulator that exercises the production code path, plus a full automated test suite.

## What we learned

Voice UX is mostly about timing and trust: short replies, one question at a time, reading numbers clearly, never inventing an ETA, and letting people interrupt. Splitting "what the model decides" from "what must always happen" (safety) made the agent both more natural and more reliable.

## What's next

- SMS or WhatsApp confirmation to the resident and a job ping to the technician (Twilio Messaging).
- Real facility-management system integration instead of demo data.
- Outbound callbacks when a technician is delayed.
- More Indian languages (Tamil, Kannada, Telugu) using ConversationRelay language switching.
- Conversation analytics for recurring faults per block.

## Judging criteria map

| Criterion | How NightBell addresses it |
| --- | --- |
| Technological Implementation | ConversationRelay WebSocket with streamed tokens, immediate barge-in handling, DTMF, live handoff via end + action callback, signature validation, LLM tool calling with two fallbacks, 293 passing automated tests, 121/121 benchmark calls passed |
| Design | Personalised greeting, short spoken replies, spelled-out ticket numbers, keypad shortcuts, graceful fallback when an LLM fails, polite close |
| Potential Impact | After-hours maintenance for apartment communities and facility teams; emergencies escalated in seconds |
| Innovation/Idea | Dispatcher that acts (dispatch + ETA) rather than answers FAQs, deterministic safety guardrail, live ops dashboard, English/Hindi |
| Presentation | Scripted demo shows a live call, a barge-in, an escalation and the dashboard updating |

## 3-minute demo video script

| Time | Visual | Voiceover / action |
| --- | --- | --- |
| 0:00–0:15 | Phone dialling the NightBell number (or simulator Start call), greeting plays | "It's 1 AM. Water is pouring from Priya's kitchen ceiling. She calls NightBell." Show the live call working in the first seconds. |
| 0:15–0:45 | Live transcript + action log | Priya: "Water is leaking from my kitchen ceiling and it's spreading." NightBell confirms her flat, logs a ticket, dispatches Manjunath, gives ETA. Point at lookup_resident, create_ticket, dispatch_technician in the action log and the new ticket card. |
| 0:45–1:15 | Barge-in | While NightBell is speaking, interrupt: "Wait, the kitchen lights are flickering and there's water near the switch." Show the barge-in marker, the safety guardrail flag, escalation to supervisor and security, ticket turns emergency. |
| 1:15–1:35 | Keypad / status | Press 1 for status. NightBell reads ticket status and technician. |
| 1:35–1:55 | Hindi + human handoff | Short Hindi request, then "Can I talk to a real person?" Show handoff. |
| 1:55–2:25 | Architecture diagram | "Twilio ConversationRelay handles speech recognition, speech synthesis and turn-taking. Our Node server runs the dispatcher brain, calls Groq or Gemini with tools, and streams text back. A safety guardrail runs before the LLM." |
| 2:25–2:45 | Dashboard overview | Tickets, crew, escalations, latency pill. Mention the simulator uses the same protocol. |
| 2:45–3:00 | Close | "NightBell: the night line residents actually want to call back. Built on Twilio ConversationRelay." |

## Submission checklist (for Anthony)

- [ ] Register on twilio.devpost.com and request the $25 promo code (by 22 Jan 2027, 12:00 PM PT).
- [ ] Create/upgrade Twilio account, get a voice number, wire /voice (README 3-step guide).
- [ ] Publish the repo publicly with the MIT LICENSE visible at the top of the repo page.
- [ ] Record a demo video under 3 minutes, upload publicly to YouTube.
- [ ] Provide the phone number judges can call (keep it live, free of charge, until judging ends 16 Feb 2027).
- [ ] Optional: architecture diagram.
- [ ] Deadline: 25 Jan 2027, 5:00 PM PT (26 Jan 2027, 6:30 AM IST).
