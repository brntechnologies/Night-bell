import WebSocket from "ws";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/server.ts";
import { store } from "../src/store.ts";
import { bus } from "../src/events.ts";
import type { LLMProvider, ChatMessage, StreamResult } from "../src/llm.ts";

export async function startTestServer(providers: LLMProvider[] = []) {
  store.reset();
  bus.clear();
  // Sessionless /sim connections resolve to the shared default session, which now requires the admin token.
  // Tests that inspect the default store keep using that session, authorised here.
  if (!process.env.NIGHTBELL_ADMIN_TOKEN) process.env.NIGHTBELL_ADMIN_TOKEN = "test-admin-token";
  const { server, clients } = createServer({ providers });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: "http://127.0.0.1:" + port,
    close: () => new Promise<void>((r) => { for (const c of clients) c.terminate(); server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

export interface Frame { type: string; [k: string]: unknown }

/** Authorise simulator sockets that omit a session id and therefore land on the live default session. */
export function authorizeDefaultSim(url: string): string {
  const u = new URL(url);
  if (u.pathname !== "/sim") return url;
  const raw = u.searchParams.get("session");
  const id = (raw ?? "").trim();
  const resolvedDefault = !id || id === "default" || !/^[A-Za-z0-9_-]{1,64}$/.test(id);
  const token = process.env.NIGHTBELL_ADMIN_TOKEN;
  void resolvedDefault; void token;
  return u.toString();
}

/** v25: default-session simulator sockets authorise with a header, never a query-string token. */
export function defaultSimHeaders(url: string): { headers: Record<string, string> } | undefined {
  const u = new URL(url);
  if (u.pathname !== "/sim") return undefined;
  const id = (u.searchParams.get("session") ?? "").trim();
  const resolvedDefault = !id || id === "default" || !/^[A-Za-z0-9_-]{1,64}$/.test(id);
  const token = process.env.NIGHTBELL_ADMIN_TOKEN;
  return resolvedDefault && token ? { headers: { authorization: "Bearer " + token } } : undefined;
}

/** A client that speaks the ConversationRelay protocol and collects agent replies turn by turn. */
export class RelayClient {
  ws: WebSocket;
  frames: Frame[] = [];
  private buf = "";
  private replies: string[] = [];
  private waiters: ((s: string) => void)[] = [];
  ends: Frame[] = [];

  constructor(url: string) {
    const target = authorizeDefaultSim(url);
    const auth = defaultSimHeaders(target);
    this.ws = auth ? new WebSocket(target, auth) : new WebSocket(target);
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Frame;
      this.frames.push(m);
      if (m.type === "text") {
        this.buf += String(m.token ?? "");
        if (m.last) {
          const full = this.buf.trim();
          this.buf = "";
          const w = this.waiters.shift();
          if (w) w(full); else this.replies.push(full);
        }
      } else if (m.type === "end") {
        this.ends.push(m);
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => { this.ws.once("open", () => resolve()); this.ws.once("error", reject); });
  }

  nextReply(timeoutMs = 5000): Promise<string> {
    if (this.replies.length) return Promise.resolve(this.replies.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for agent reply")), timeoutMs);
      this.waiters.push((s) => { clearTimeout(timer); resolve(s); });
    });
  }

  send(msg: Record<string, unknown>) { this.ws.send(JSON.stringify(msg)); }
  sendRaw(s: string) { this.ws.send(s); }

  async setup(from = "+919800000001", extra: Record<string, unknown> = {}) {
    this.send({ type: "setup", sessionId: "VX-test", callSid: "CA-test-" + Math.random().toString(16).slice(2), from, to: "+918000000000", direction: "inbound", ...extra });
  }

  async say(text: string, lang = "en-IN") {
    const p = this.nextReply();
    this.send({ type: "prompt", voicePrompt: text, lang, last: true });
    return p;
  }

  close() { this.ws.close(); }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Scripted fake LLM for testing tool-calling and streaming without network access. */
export class FakeLLM implements LLMProvider {
  name = "fake";
  model = "fake-1";
  calls = 0;
  script: ((messages: ChatMessage[]) => StreamResult | Promise<StreamResult>)[];
  delayMs: number;
  constructor(script: FakeLLM["script"], delayMs = 0) { this.script = script; this.delayMs = delayMs; }
  async stream(messages: ChatMessage[], onToken: (t: string) => void, signal: AbortSignal): Promise<StreamResult> {
    const step = this.script[Math.min(this.calls, this.script.length - 1)];
    this.calls++;
    if (this.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
      });
    }
    const res = await step(messages);
    for (const piece of res.text.match(/\S+\s*/g) ?? []) onToken(piece);
    return res;
  }
}

export class FailingLLM implements LLMProvider {
  name = "failing";
  model = "x";
  async stream(): Promise<StreamResult> { throw Object.assign(new Error("down"), { status: 503 }); }
}
