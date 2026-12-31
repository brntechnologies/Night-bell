// Twilio ConversationRelay WebSocket protocol handler.
// Inbound from Twilio: setup | prompt | interrupt | dtmf | info | error
// Outbound to Twilio:  text | play | language | end | sendDigits
// The same handler serves real Twilio calls and the browser Live Demo Simulator,
// so what Anthony tests locally is exactly the code path a phone call uses.
import { AgentSession } from "./agent.ts";
import { bus } from "./events.ts";
import type { LLMProvider } from "./llm.ts";
import { store } from "./store.ts";
import { getOps, runInSession, type OpsSession } from "./sessions.ts";
import { formatFlatsForSpeech, formatTicketsForSpeech, naturalNames } from "./speech.ts";
import { WELCOME } from "./twiml.ts";

export interface Transport {
  send(msg: Record<string, unknown>): void;
  close(): void;
}

export type Channel = "twilio" | "simulator";

interface PromptBuffer { parts: string[]; lang?: string }

export class RelaySession {
  readonly channel: Channel;
  private transport: Transport;
  private providers: LLMProvider[];
  agent?: AgentSession;
  callSid = "unknown";
  sessionId?: string;
  from?: string;
  speaking = false;
  closed = false;
  latencies: number[] = [];
  private abort?: AbortController;
  private turnSeq = 0;
  private partial: PromptBuffer = { parts: [] };
  private lastAgentText = "";
  private queue: Promise<void> = Promise.resolve();
  private replySeq = 0;
  private unsubscribe?: () => void;
  private ending = false;
  private ops: OpsSession;

  constructor(transport: Transport, channel: Channel, providers: LLMProvider[], ops: OpsSession = getOps()) {
    this.transport = transport;
    this.channel = channel;
    this.providers = providers;
    this.ops = ops;
    if (channel === "simulator") {
      this.unsubscribe = bus.on((e) => runInSession(this.ops, () => {
        if (this.closed || e.callSid !== this.callSid || e.type === "transcript") return;
        this.send({ type: "dashboard_event", callSid: this.callSid, event: e });
        // Push the full dashboard snapshot on the same socket right after each tool call or escalation,
        // so ticket cards, counts and the emergency banner never lag behind the agent's words.
        if (["tool", "escalation", "state", "safety", "ticket_ack", "resident_callback"].includes(e.type)) this.pushState();
      }));
    }
  }

  /** Handle one raw WebSocket frame. Never throws: protocol errors are reported, not fatal. */
  async handleRaw(raw: string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      bus.emit({ type: "protocol_error", channel: this.channel, callSid: this.callSid, detail: "Malformed JSON frame ignored" });
      return;
    }
    if (!msg || typeof msg.type !== "string") {
      bus.emit({ type: "protocol_error", channel: this.channel, callSid: this.callSid, detail: "Frame without a type ignored" });
      return;
    }
    try {
      await this.handle(msg);
    } catch (err: any) {
      bus.emit({ type: "protocol_error", channel: this.channel, callSid: this.callSid, detail: `Handler error: ${err?.name ?? "error"}` });
      if (!this.closed) {
        this.say(this.agent?.hindi ? "माफ़ कीजिए, कुछ गड़बड़ हो गई। कृपया फिर से बताइए।" : "Sorry, something went wrong on my side. Could you say that again?");
      }
    }
  }

  async handle(msg: any): Promise<void> {
    if (this.closed) return;
    switch (msg.type) {
      case "setup": return this.onSetup(msg);
      case "prompt": return this.onPrompt(msg);
      case "interrupt": return this.onInterrupt(msg);
      case "dtmf": return this.onDtmf(msg);
      case "info":
        bus.emit({ type: "info", channel: this.channel, callSid: this.callSid, name: msg.name });
        return;
      case "error":
        bus.emit({ type: "twilio_error", channel: this.channel, callSid: this.callSid, detail: String(msg.description ?? "unknown") });
        return;
      default:
        bus.emit({ type: "protocol_error", channel: this.channel, callSid: this.callSid, detail: `Unknown message type "${String(msg.type).slice(0, 30)}" ignored` });
    }
  }

  private onSetup(msg: any): void {
    this.callSid = String(msg.callSid ?? `SIM-${Date.now()}`);
    this.sessionId = msg.sessionId;
    this.from = msg.from;
    const custom = msg.customParameters ?? {};
    this.agent?.close();
    this.agent = new AgentSession({ callSid: this.callSid, callerPhone: this.from, providers: this.providers });
    if (msg.connectionType !== "reconnect" || store.safetyCallSid !== this.callSid) store.startSafetyCall(this.callSid);
    bus.emit({
      type: "call_started", channel: this.channel, callSid: this.callSid, direction: msg.direction ?? "inbound",
      caller: maskPhone(this.from), knownResident: this.agent.knownResident ?? null, reconnect: msg.connectionType === "reconnect",
    });
    // On a real call Twilio speaks welcomeGreeting from TwiML. The simulator asks us for the greeting instead.
    this.lastAgentText = "";
    if (this.channel === "simulator" || custom.greetInApp === "true") {
      this.say(this.agent.greeting());
    } else {
      // Remember the greeting Twilio already played, without speaking it a second time.
      this.lastAgentText = this.agent.hindi ? this.agent.greeting() : WELCOME;
    }
  }

  private enqueue(fn: () => void | Promise<void>): Promise<void> {
    const next = this.queue.then(async () => {
      if (this.closed || this.ending) return;
      await fn();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async onPrompt(msg: any): Promise<void> {
    const piece = typeof msg.voicePrompt === "string" ? msg.voicePrompt : "";
    if (msg.last === false) {
      // Partial transcript: show it live, act only when the turn is complete.
      this.partial.parts.push(piece);
      bus.emit({ type: "partial", channel: this.channel, callSid: this.callSid, text: piece });
      return;
    }
    const text = piece.trim();
    this.partial = { parts: [] };
    if (!text) {
      if (this.channel === "simulator") this.send({ type: "ignored", callSid: this.callSid, requestId: msg.requestId });
      return;
    }
    return this.enqueue(() => this.runTurn(text, typeof msg.lang === "string" ? msg.lang : undefined, msg.requestId));
  }

  private onInterrupt(msg: any): void {
    const heard = String(msg.utteranceUntilInterrupt ?? "");
    const wasSpeaking = this.speaking || !!this.abort;
    // The browser sends playbackOnly when the caller adds another message:
    // stop the audio, but keep processing earlier turns in order.
    if (msg.playbackOnly !== true || !this.abort) {
      if (this.abort) this.abort.abort();
    }
    // Explicit interruption during generation cancels it; playback-only interruption does not.
    this.speaking = false;
    if (msg.playbackOnly !== true) this.agent?.noteInterruption(heard);
    bus.emit({ type: "interrupt", channel: this.channel, callSid: this.callSid, heardUntil: heard, duringResponse: wasSpeaking, ms: msg.durationUntilInterruptMs, local: msg.local === true });
  }

  private async onDtmf(msg: any): Promise<void> {
    // Normalise keypad input: "9", 9, " 9 ", "nine" all mean key 9.
    const rawDigit = String(msg.digit ?? msg.digits ?? "").trim().toLowerCase();
    const digit = ({ one: "1", nine: "9", zero: "0" } as Record<string, string>)[rawDigit] ?? rawDigit;
    return this.enqueue(async () => {
      bus.emit({ type: "dtmf", channel: this.channel, callSid: this.callSid, digit });
      if (!this.agent) this.onSetup({ callSid: this.callSid });
      if (digit === "0") return this.runTurn("I want to talk to the night supervisor, a real person.", undefined, msg.requestId);
      if (digit === "1") return this.runTurn(this.agent?.hindi ? "मेरी टिकट का स्टेटस क्या है?" : "Can I get a status update on my ticket?", undefined, msg.requestId);
      if (digit === "9") {
        this.say((this.agent?.latestRepeatText() || this.lastAgentText || "") || (this.agent?.hindi ? "माफ़ कीजिए, दोहराने के लिए अभी कुछ नहीं है।" : "Sorry, there's nothing to repeat yet."), msg.requestId);
        return;
      }
      this.say(this.agent?.hindi
        ? `आपने ${digit} दबाया है। स्थिति जानने के लिए 1, फिर से सुनने के लिए 9, या नाइट सुपरवाइज़र के लिए 0 दबाएँ।`
        : "You pressed " + digit + ". Press 1 for a status update, 9 to repeat, or 0 for the night supervisor.", msg.requestId);
    });
  }

  private async runTurn(text: string, lang?: string, requestId?: unknown): Promise<void> {
    if (!this.agent) this.onSetup({ callSid: this.callSid });
    const agent = this.agent!;
    // Turns are processed in order. Only an explicit interruption or closing the call cancels one.
    const controller = new AbortController();
    this.abort = controller;
    const seq = ++this.turnSeq;
    const turnStart = Date.now();
    const messageId = `${this.callSid}:${++this.replySeq}`;

    bus.emit({ type: "transcript", channel: this.channel, callSid: this.callSid, role: "caller", text: text.slice(0, 4000), lang });

    let firstChunkMs: number | undefined;
    let streamed = "";
    let reply;
    try {
      reply = await agent.respond(text, lang, {
        signal: controller.signal,
        onChunk: (chunk) => {
          if (this.closed || controller.signal.aborted || seq !== this.turnSeq) return;
          if (!chunk.trim()) return;
          if (firstChunkMs === undefined) {
            firstChunkMs = Date.now() - turnStart;
            bus.emit({ type: "latency", channel: this.channel, callSid: this.callSid, firstAudioMs: firstChunkMs });
          }
          streamed += chunk;
          this.speaking = true;
          this.sendToken(chunk);
        },
      });
    } catch (err) {
      if (this.abort === controller) this.abort = undefined;
      throw err;
    }

    if (this.closed || controller.signal.aborted || seq !== this.turnSeq || reply.interrupted) {
      if (this.abort === controller) this.abort = undefined;
      bus.emit({ type: "response_cancelled", channel: this.channel, callSid: this.callSid, requestId });
      return;
    }
    this.abort = undefined;

    // Ensure the transcript and spoken output agree even if a fallback corrected streamed content.
    if (!streamed.trim() && reply.text) this.sendToken(reply.text);
    else if (streamed.trim().replace(/\s+/g, " ") !== reply.text.trim().replace(/\s+/g, " ")) {
      if (this.channel === "twilio" && !reply.text.includes(streamed.trim())) {
        this.sendToken(" " + reply.text);
      }
    }

    this.speaking = true;
    this.lastAgentText = reply.text;
    this.latencies.push(reply.totalMs);
    this.finishReply({
      id: messageId, text: reply.text, engine: reply.engine, totalMs: reply.totalMs,
      language: agent.language, requestId,
    });

    if (reply.handoff) {
      this.ending = true;
      this.send({ type: "end", callSid: this.callSid, handoffData: JSON.stringify({ reasonCode: "live-agent-handoff", reason: "Caller asked for the night supervisor", callSid: this.callSid }) });
    } else if (reply.endCall) {
      this.ending = true;
      this.send({ type: "end", callSid: this.callSid, handoffData: JSON.stringify({ reasonCode: "completed", ticketId: agent.ticketId ?? null }) });
    }
  }

  private sendToken(token: string): void {
    if (this.channel === "simulator") {
      this.send({ type: "text", token, last: false, interruptible: true, callSid: this.callSid });
    } else {
      const language = /[\u0900-\u097F]/.test(token) ? "hi-IN" : "en-IN";
      this.send({ type: "text", token: formatFlatsForSpeech(formatTicketsForSpeech(naturalNames(token))), last: false, interruptible: true, lang: language });
    }
  }

  /** Simulator-only dashboard snapshot, delivered in order on the simulator WebSocket. */
  private pushState(): void {
    if (this.channel !== "simulator") return;
    this.send({
      type: "state",
      callSid: this.callSid,
      state: { ...store.snapshot(), actions: bus.actions.slice(-100), epoch: bus.epoch },
    });
  }

  private finishReply(reply: { id: string; text: string; engine: string; totalMs: number; language: string; requestId?: unknown }): void {
    const event = {
      type: "transcript", channel: this.channel, callSid: this.callSid, role: "agent",
      messageId: reply.id, text: reply.text, engine: reply.engine, totalMs: reply.totalMs, language: reply.language,
    };
    // Atomic sync: the dashboard state goes out immediately before the final reply frame.
    this.pushState();
    this.send(this.channel === "simulator"
      ? { type: "text", token: "", last: true, callSid: this.callSid, messageId: reply.id, reply: reply.text,
          state: { ...store.snapshot(), actions: bus.actions.slice(-100), epoch: bus.epoch },
          engine: reply.engine, totalMs: reply.totalMs, language: reply.language, requestId: reply.requestId }
      : { type: "text", token: "", last: true });
    bus.emit(event);
  }

  private say(text: string, requestId?: unknown): void {
    this.speaking = true;
    this.lastAgentText = text;
    if (this.agent) this.agent.lastAgentMessage = text;
    this.sendToken(text);
    this.finishReply({
      id: `${this.callSid}:${++this.replySeq}`,
      text, engine: "rules", totalMs: 0, language: this.agent?.language ?? "en-IN", requestId,
    });
  }

  private send(msg: Record<string, unknown>): void {
    if (this.closed) return;
    this.transport.send(msg);
  }

  onClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort?.abort();
    this.unsubscribe?.();
    if (this.agent) {
      this.agent.close();
      const avg = this.latencies.length ? Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length) : undefined;
      bus.emit({ type: "call_ended", channel: this.channel, callSid: this.callSid, turns: this.agent.turns, ticketId: this.agent.ticketId ?? null, avgResponseMs: avg, engine: this.agent.engineUsed });
    }
  }
}

export function maskPhone(p?: string): string {
  if (!p) return "unknown";
  const d = p.replace(/\D/g, "");
  return d.length >= 4 ? "••••" + d.slice(-4) : "••••";
}

export { store };
