// NightBell HTTP + WebSocket server.
//   POST /voice            Twilio Voice webhook -> TwiML <Connect><ConversationRelay>
//   POST /voice/complete   <Connect> action callback (handoff / hangup)
//   POST /voice/outbound   Trigger an outbound call (needs TWILIO_* env vars; disabled otherwise)
//   WS   /ws               Twilio ConversationRelay socket
//   WS   /sim              Browser Live Demo Simulator socket (same ConversationRelay protocol)
//   GET  /events           Server-Sent Events for the live dashboard
//   GET  /api/state        Operations snapshot
//   POST /api/reset        Reset demo data
//   POST /api/tts          Natural Indian voice for the browser simulator (Sarvam / Gemini / Edge neural)
//   GET  /api/tts/voices   Voice choices and provider chain (no secrets)
//   GET  /health
//   POST /api/tickets/:id/ack        Closed-loop dispatch: { action: "accept" | "decline" | "timeout" }
//   POST /twilio/tech-ack-twiml     Outbound technician call: TwiML <Gather> "Press 1 to accept, or 2 to decline"
//   POST /twilio/tech-ack           Technician keypad response (Digits=1 accept, Digits=2 decline, none = timeout)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { bus } from "./events.ts";
import { RelaySession, type Channel } from "./relay.ts";
import { AgentSession } from "./agent.ts";
import { loadKnowledge } from "./knowledge.ts";
import { selectProviders, type LLMProvider } from "./llm.ts";
import { completeTwiml, relayTwiml } from "./twiml.ts";
import { consumeStreamTicket, isOutboundAdminAuthorized, mintStreamTicket, validateSignature, validateWsSignature } from "./security.ts";
import { store, defaultStore as defaultStoreRef, isActiveTicket } from "./store.ts";
import { cleanSessionId, getOps, onSessionsPruned, runInSession, type OpsSession } from "./sessions.ts";
import { synthesize, ttsInfo, TtsError, type TtsDeps } from "./tts.ts";
import { applyAck, isStaleAckAttempt, STALE_ACK_MESSAGE, techAckResultTwiml, techAckTwiml, twilioOutboundConfigured, type AckAction } from "./dispatch.ts";
import { mentionsAffirmedWetness, analyzeSafety, detectPriority, detectSafety, detectTrade, routingText } from "./safety.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

export interface ServerOptions {
  port?: number;
  providers?: LLMProvider[];
  /** Test hooks for the simulator TTS (mocked providers keep tests offline). */
  tts?: TtsDeps;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function parseForm(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  return out;
}

/** Accept only http or https from X-Forwarded-Proto. Ignore forged or unexpected values. */
export function forwardedProto(header: string | string[] | undefined): "http" | "https" {
  const raw = Array.isArray(header) ? header[0] : header;
  const first = String(raw ?? "").split(",")[0].trim().toLowerCase();
  return first === "https" || first === "http" ? first : "http";
}

function publicBase(req: http.IncomingMessage): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const proto = forwardedProto(req.headers["x-forwarded-proto"]);
  return proto + "://" + (req.headers.host ?? "localhost");
}

function wsUrlFor(req: http.IncomingMessage): string {
  const base = publicBase(req);
  return base.replace(/^http/, "ws") + "/ws";
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

const chatAgents = new Map<string, AgentSession>();
const sessionQueue = new Map<string, Promise<unknown>>();
onSessionsPruned((ids) => {
  for (const id of ids) {
    chatAgents.get(id)?.close();
    chatAgents.delete(id);
    sessionQueue.delete(id);
  }
});
/** Per-session mutex: concurrent turns for one session run strictly one after another, in arrival order. */
export function enqueueSessionTurn<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = sessionQueue.get(sessionId) ?? Promise.resolve();
  const next = prev.then(() => fn(), () => fn());
  sessionQueue.set(sessionId, next.catch(() => undefined));
  return next;
}


const rateBuckets = new Map<string, number[]>();

/** v26: forwarding headers are trusted only behind a configured proxy (TRUST_PROXY=true or 1). */
export function trustProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.TRUST_PROXY ?? "").trim().toLowerCase();
  return v === "true" || v === "1";
}

export function clientIp(req: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  if (trustProxy(env)) {
    const cf = req.headers["cf-connecting-ip"];
    const cfRaw = Array.isArray(cf) ? cf[0] : cf;
    if (typeof cfRaw === "string" && cfRaw.trim()) return cfRaw.trim();
    const fwd = req.headers["x-forwarded-for"];
    const raw = Array.isArray(fwd) ? fwd[0] : fwd;
    if (typeof raw === "string" && raw.trim()) return raw.split(",")[0].trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

function rateLimitMax(kind: "chat" | "outbound"): number {
  if (process.env.NODE_ENV === "test" || process.env.NIGHTBELL_RATE_LIMIT === "0") return Number.POSITIVE_INFINITY;
  const envKey = kind === "outbound" ? "RATE_LIMIT_OUTBOUND_PER_MIN" : "RATE_LIMIT_CHAT_PER_MIN";
  const fallback = kind === "outbound" ? 10 : 120;
  const n = Number(process.env[envKey]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function allowRate(req: http.IncomingMessage, kind: "chat" | "outbound"): boolean {
  const max = rateLimitMax(kind);
  if (!Number.isFinite(max)) return true;
  const key = kind + ":" + clientIp(req);
  const now = Date.now();
  const windowMs = 60_000;
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    rateBuckets.set(key, hits);
    return false;
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  return true;
}

function adminTokenFrom(req: http.IncomingMessage, _url: URL, _allowQuery = false): boolean {
  const expected = process.env.NIGHTBELL_ADMIN_TOKEN;
  if (!expected || !expected.trim()) return false;
  // v25: header-only. ?admin_token= is never accepted on any route, so the reusable admin secret
  // cannot leak through URLs, reverse-proxy logs or browser history.
  return isOutboundAdminAuthorized(req.headers);
}

/** v25: GET /events on the default session may instead present a single-use stream ticket. */
function defaultEventsTicketOk(req: http.IncomingMessage, url: URL, p: string): boolean {
  if (req.method !== "GET" || p !== "/events") return false;
  if (url.searchParams.has("admin_token")) return false;
  const expected = process.env.NIGHTBELL_ADMIN_TOKEN;
  if (!expected || !expected.trim()) return false;
  return consumeStreamTicket(url.searchParams.get("stream_token"), "default");
}

/** True when the request resolves onto the shared live Twilio session, including omitted, empty, or invalid ids. */
function targetsDefaultSession(url: URL): boolean {
  return cleanSessionId(url.searchParams.get("session")) === "default";
}

const DEFAULT_SESSION_PATHS = new Set(["/api/state", "/events", "/api/reset", "/api/chat", "/api/demo/start", "/api/demo/run", "/api/safety/analyze", "/api/tts"]);

function defaultSessionBlocked(req: http.IncomingMessage, url: URL, p: string): boolean {
  if (!targetsDefaultSession(url)) return false;
  const ack = /^\/api\/tickets\/[^/]+\/ack$/.test(p);
  if (!DEFAULT_SESSION_PATHS.has(p) && !ack && p !== "/sim") return false;
  if (adminTokenFrom(req, url)) return false;
  if (defaultEventsTicketOk(req, url, p)) return false;
  return true;
}

/** v31: HTTPS when the socket is TLS, or a trusted proxy (TRUST_PROXY) forwarded X-Forwarded-Proto: https. */
export function isHttpsRequest(req: http.IncomingMessage, env: NodeJS.ProcessEnv = process.env): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  return trustProxy(env) && forwardedProto(req.headers["x-forwarded-proto"]) === "https" && Boolean(req.headers["x-forwarded-proto"]);
}

/** v31: CSP connect-src limited to same origin plus ws/wss for this request's own host and PUBLIC_BASE_URL host. */
export function connectSrc(req: http.IncomingMessage): string {
  const hosts = new Set<string>();
  const host = String(req.headers.host ?? "").trim().toLowerCase();
  // Only trust the Host header for local/dev hosts, or when it matches the configured public host;
  // a forged Host must not widen connect-src.
  let publicHost = "";
  if (process.env.PUBLIC_BASE_URL) { try { publicHost = new URL(process.env.PUBLIC_BASE_URL).host.toLowerCase(); } catch { /* ignore */ } }
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host);
  if (/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host) && (localHost || (publicHost && host === publicHost) || !publicHost)) hosts.add(host);
  if (process.env.PUBLIC_BASE_URL) {
    try { const u = new URL(process.env.PUBLIC_BASE_URL); if (u.host) hosts.add(u.host.toLowerCase()); } catch { /* ignore bad PUBLIC_BASE_URL */ }
  }
  const parts = ["'self'"];
  for (const h of hosts) parts.push("ws://" + h, "wss://" + h);
  return parts.join(" ");
}

export function createServer(opts: ServerOptions = {}) {
  loadKnowledge();
  const providers = opts.providers ?? selectProviders();

  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; media-src 'self' blob:; connect-src " + connectSrc(req) + "; frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    // v31: HSTS only on HTTPS requests (direct TLS, or X-Forwarded-Proto from a trusted proxy).
    if (isHttpsRequest(req)) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    if (defaultSessionBlocked(req, url, p)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      json(res, 401, { ok: false, error: "Unauthorized: the live Twilio session requires a valid admin token." });
      return;
    }
    if ((p === "/api/chat" || p === "/api/tts") && req.method === "POST" && !allowRate(req, "chat")) {
      json(res, 429, { ok: false, error: "Too many requests. Please wait a moment and try again." });
      return;
    }
    if (p === "/voice/outbound" && req.method === "POST" && !allowRate(req, "outbound")) {
      json(res, 429, { ok: false, error: "Too many outbound call requests. Please wait a moment and try again." });
      return;
    }
    const ops = getOps(cleanSessionId(url.searchParams.get("session")));
    try {
      await runInSession(ops, () => handleHttp(req, res, url, p, ops));
    } catch (err) {
      console.error(JSON.stringify({ level: "error", msg: "unexpected server error", error: err instanceof Error ? err.message : String(err) }));
      if (!res.headersSent) json(res, 500, { ok: false, error: "internal error" });
    }
  });

  async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string, ops: OpsSession) {
    try {
      if ((p === "/voice" || p === "/voice/incoming") && (req.method === "POST" || req.method === "GET")) {
        const params = req.method === "POST" ? parseForm(await readBody(req)) : {};
        if (!checkHttpSignature(req, params, p)) return forbidden(res);
        res.writeHead(200, { "content-type": "text/xml; charset=utf-8" });
        const from = String(params.From ?? url.searchParams.get("From") ?? "");
        const resident = store.findResidentByPhone(from);
        res.end(relayTwiml(wsUrlFor(req), { language: resident?.language ?? "en-IN", welcomeGreeting: resident ? new AgentSession({ callSid: "welcome", callerPhone: from, providers: [] }).greeting() : undefined }));
        return;
      }

      if (p === "/voice/complete" && req.method === "POST") {
        const params = parseForm(await readBody(req));
        if (!checkHttpSignature(req, params, p)) return forbidden(res);
        res.writeHead(200, { "content-type": "text/xml; charset=utf-8" });
        res.end(completeTwiml(params.HandoffData, process.env.SUPERVISOR_PHONE_NUMBER));
        return;
      }

      if (p === "/voice/outbound" && req.method === "POST") {
        if (!isOutboundAdminAuthorized(req.headers)) {
          res.setHeader("WWW-Authenticate", "Bearer");
          return json(res, 401, { ok: false, error: "Unauthorized: outbound calling requires a valid admin token." });
        }
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        const fromNumber = process.env.TWILIO_PHONE_NUMBER;
        if (!sid || !token || !fromNumber) {
          return json(res, 503, { ok: false, error: "Outbound calling needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER." });
        }
        const body = await readBody(req);
        let to = "";
        try { to = String(JSON.parse(body || "{}").to ?? ""); } catch { to = parseForm(body).to ?? ""; }
        if (!/^\+\d{8,15}$/.test(to)) return json(res, 400, { ok: false, error: "Provide 'to' in E.164 format, e.g. +91XXXXXXXXXX." });
        const callbackBase = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
        if (!callbackBase) return json(res, 503, { ok: false, error: "Set PUBLIC_BASE_URL to your public https URL first." });
        const form = new URLSearchParams({ To: to, From: fromNumber, Url: callbackBase + "/voice", Method: "POST" });
        const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
          method: "POST",
          headers: { authorization: "Basic " + Buffer.from(sid + ":" + token).toString("base64"), "content-type": "application/x-www-form-urlencoded" },
          body: form,
        });
        const data: any = await r.json().catch(() => ({}));
        return json(res, r.ok ? 200 : 502, r.ok ? { ok: true, callSid: data.sid, status: data.status } : { ok: false, error: `Twilio returned HTTP ${r.status}` });
      }

      if (p === "/api/admin/stream-token" && req.method === "POST") {
        if (!isOutboundAdminAuthorized(req.headers)) {
          res.setHeader("WWW-Authenticate", "Bearer");
          return json(res, 401, { ok: false, error: "Unauthorized: minting a stream ticket requires the admin token in an Authorization or X-Admin-Token header." });
        }
        return json(res, 200, { ok: true, ...mintStreamTicket("default") });
      }

      if (p === "/events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no", connection: "keep-alive" });
        res.flushHeaders();
        res.write(": connected\n\n");
        res.write("event: hello\ndata: " + JSON.stringify({ ok: true }) + "\n\n");
        for (const e of bus.history.slice(-100)) res.write("data: " + JSON.stringify(e) + "\n\n");
        const off = bus.on((e) => { if (!res.destroyed) res.write("data: " + JSON.stringify(e) + "\n\n"); });
        const ping = setInterval(() => { if (!res.destroyed) res.write(": ping\n\n"); }, 15000);
        ping.unref?.();
        const cleanup = () => { off(); clearInterval(ping); };
        req.on("close", cleanup);
        res.on("close", cleanup);
        res.on("error", cleanup);
        return;
      }

      if (p === "/api/chat" && req.method === "POST") {
        // v12: text chat endpoint. Turns for the same session are serialized through a per-session promise
        // chain (mutex) so rapid concurrent requests never race or clobber session history / tickets.
        let body: any = {};
        try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return json(res, 400, { ok: false, error: "Body must be JSON." }); }
        const text = typeof body?.text === "string" ? body.text.slice(0, 4000) : "";
        if (!text.trim()) return json(res, 400, { ok: false, error: "'text' is required." });
        const from = typeof body?.from === "string" && body.from ? body.from : "+919800000001";
        const key = ops.id;
        const result = await enqueueSessionTurn(key, () => runInSession(ops, async () => {
          let agent = chatAgents.get(key);
          if (!agent || agent.ended || (body?.reset === true)) {
            agent?.close();
            agent = new AgentSession({ callSid: "CHAT-" + key, callerPhone: from, providers });
            chatAgents.set(key, agent);
            if (store.safetyCallSid !== agent.callSid) store.startSafetyCall(agent.callSid);
          }
          const reply = await agent.respond(text);
          return {
            ok: true, reply: reply.text, engine: reply.engine, ended: Boolean(reply.endCall || agent.ended), handoff: Boolean(reply.handoff),
            totalMs: reply.totalMs, decision: store.snapshot().guardrailDecision, safetyTrace: store.safetyTrace,
            tickets: store.tickets, activeTicketCount: store.tickets.filter((t) => isActiveTicket(t)).length,
          };
        }));
        return json(res, 200, result);
      }

      if (p === "/api/safety/analyze" && req.method === "POST") {
        let body: any = {};
        try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return json(res, 400, { ok: false, error: "Body must be JSON." }); }
        const text = typeof body?.text === "string" ? body.text.slice(0, 1000) : "";
        if (!text.trim()) return json(res, 400, { ok: false, error: "'text' is required." });
        const t0 = performance.now();
        const analysis = analyzeSafety(text);
        const hits = detectSafety(text);
        const routed = routingText(text);
        const trade = detectTrade(text) ?? null;
        const priority = hits.length ? "emergency" : detectPriority(text);
        const ms = Math.max(0.1, Math.round((performance.now() - t0) * 100) / 100);
        let decision = hits.length ? "EMERGENCY_LOCKED" : analysis.outcome === "suppressed" ? "SUPPRESSED" : "CLEAR";
        // v18: water reported while this session's call still has an active electrical emergency stays locked.
        let sessionContext: string | undefined;
        const activeElectrical = store.tickets.find((t) => isActiveTicket(t) && (t.priority === "emergency" || Boolean(t.emergencyType))
          && (t.emergencyType === "electrical_hazard" || t.safetyFlags.includes("electrical_hazard")));
        if (body?.includeSessionLock === true && !hits.length && activeElectrical && mentionsAffirmedWetness(text)) {
          decision = "EMERGENCY_LOCKED";
          sessionContext = "water reported near active electrical emergency " + activeElectrical.id;
          analysis.outcome = "escalated";
          analysis.activeHazards = ["electrical_hazard"];
          analysis.summary = "Escalated electrical · water reported near active electrical emergency " + activeElectrical.id + " · kept EMERGENCY_LOCKED";
          for (const c of analysis.clauses) if (c.status !== "negated") { c.status = "hazard"; c.hazardType = "electrical_hazard"; c.reason = "water reported while an electrical emergency is active"; }
        }
        // v19: every analysis made while this session has an active emergency reports the same locked guardrail.
        const activeEmergencies = store.activeEmergencyTickets();
        const activeEmergency = activeEmergencies[0];
        const activeCallLocked = Boolean(activeEmergency || store.pendingSafetyHazards.length);
        // v22: Guardrail Lab is stateless by default so a judge testing a negated phrase is not shown
        // the active call's EMERGENCY_LOCKED. Pass includeSessionLock: true to inspect the live-call lock.
        const includeSessionLock = body?.includeSessionLock === true;
        const sessionLocked = includeSessionLock && activeCallLocked;
        if (!includeSessionLock) sessionContext = undefined;
        if (sessionLocked) {
          decision = "EMERGENCY_LOCKED";
          if (!hits.length) {
            const flags = [...new Set([
              ...activeEmergencies.flatMap((t) => t.safetyFlags.length ? t.safetyFlags : t.emergencyType ? [t.emergencyType] : []),
              ...store.pendingSafetyHazards,
            ])];
            analysis.outcome = "escalated";
            analysis.activeHazards = [...new Set([...analysis.activeHazards, ...flags])];
            if (!sessionContext) {
              analysis.summary = "EMERGENCY_LOCKED · " + (activeEmergency ? "active emergency " + activeEmergencies.map((t) => t.id).join(", ") + " remains open" : "active emergency remains under supervision") + " · priority unchanged";
            }
          }
        }
        analysis.decision = decision as "EMERGENCY_LOCKED" | "SUPPRESSED" | "CLEAR";
        const retained = !hits.length && sessionLocked;
        return json(res, 200, { ok: true, decision, analysis, hits, routingText: routed,
          trade: sessionContext ? "electrical" : retained && activeEmergency ? activeEmergency.trade : trade,
          priority: retained ? "emergency" : priority, ms,
          ...(activeCallLocked ? { activeCallLocked: true } : {}),
          ...(sessionContext ? { sessionContext } : retained ? { sessionContext: analysis.summary } : {}) });
      }

      if (p === "/api/state" && req.method === "GET") {
        return json(res, 200, { ...store.snapshot(), actions: bus.actions.slice(-100), epoch: bus.epoch, engines: providers.map((x) => ({ provider: x.name, model: x.model })), fallback: "rules" });
      }

      if (p === "/api/reset" && req.method === "POST") {
        // Reset only this browser session's calls and data; other judges keep their own state.
        for (const [client, entry] of sessions) {
          if (entry.ops !== ops) continue;
          entry.session.onClose();
          try { client.close(1000, "reset"); } catch { client.terminate(); }
          sessions.delete(client);
        }
        chatAgents.get(ops.id)?.close();
        chatAgents.delete(ops.id);
        store.reset();
        bus.clear();
        bus.emit({ type: "reset" });
        return json(res, 200, { ok: true, epoch: bus.epoch, session: ops.id, tickets: [], activeTicketCount: 0, safetyTrace: null, guardrailDecision: "CLEAR" });
      }

      if (p === "/api/tts/voices" && req.method === "GET") {
        return json(res, 200, ttsInfo(opts.tts?.env ?? process.env));
      }

      if (p === "/api/tts") {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "Use POST with JSON { text, lang?, voice? }." });
        let body: any = {};
        try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return json(res, 400, { ok: false, error: "Body must be JSON." }); }
        if (!body || typeof body.text !== "string") return json(res, 400, { ok: false, error: "'text' (string) is required." });
        // Stop upstream synthesis if the browser cancels (barge-in, hang up, new turn).
        const ctrl = new AbortController();
        res.on("close", () => { if (!res.writableEnded) ctrl.abort(); });
        try {
          const out = await synthesize({ text: body.text, lang: typeof body.lang === "string" ? body.lang : undefined, voice: typeof body.voice === "string" ? body.voice : undefined }, opts.tts ?? {}, ctrl.signal);
          if (res.destroyed) return;
          res.writeHead(200, {
            "content-type": out.mime,
            "content-length": out.audio.length,
            "cache-control": "no-store",
            "x-tts-provider": out.provider,
            "x-tts-voice": out.voice,
            "x-tts-model": out.model,
            "x-tts-cached": out.cached ? "1" : "0",
          });
          res.end(out.audio);
        } catch (err: any) {
          if (ctrl.signal.aborted || res.destroyed) return;
          if (err instanceof TtsError) return json(res, err.status, { ok: false, error: err.message, attempts: err.attempts });
          return json(res, 502, { ok: false, error: "tts failed" });
        }
        return;
      }

      const ackMatch = p.match(/^\/api\/tickets\/([^/]+)\/ack$/);
      if (ackMatch) {
        if (req.method !== "POST") return json(res, 405, { ok: false, error: "Use POST with JSON { action }." });
        let body: any = {};
        const raw = await readBody(req);
        try { body = raw.trim().startsWith("{") ? JSON.parse(raw) : parseForm(raw); } catch { return json(res, 400, { ok: false, error: "Body must be JSON." }); }
        const expectedAttemptId = typeof body?.expectedAttemptId === "string" ? body.expectedAttemptId : typeof body?.attemptId === "string" ? body.attemptId : url.searchParams.get("attemptId") ?? undefined;
        const expectedTechId = typeof body?.techId === "string" ? body.techId : url.searchParams.get("techId") ?? undefined;
        if ((expectedAttemptId || expectedTechId) && isStaleAckAttempt(decodeURIComponent(ackMatch[1]), expectedAttemptId || undefined, expectedTechId || undefined)) {
          const current = store.findTicket(decodeURIComponent(ackMatch[1]));
          return json(res, 409, { ok: false, error: "stale_attempt", message: STALE_ACK_MESSAGE, ticket: current ?? null });
        }
        const action = String(body?.action ?? url.searchParams.get("action") ?? "").toLowerCase();
        if (!["accept", "decline", "timeout"].includes(action)) return json(res, 400, { ok: false, error: "action must be accept, decline or timeout." });
        const ticketId = decodeURIComponent(ackMatch[1]);
        // Dashboard retries are bound to the dispatch attempt the viewer actually saw.
        // A lost response or an emergency reroute must never apply the same action to the next technician.
        if (body && (body.expectedAttempt !== undefined || body.expectedEpoch !== undefined)) {
          const current = store.findTicket(ticketId);
          const changed = (body.expectedEpoch !== undefined && body.expectedEpoch !== bus.epoch)
            || !current
            || ["cancelled", "resolved"].includes(current.status)
            || current.ackStatus !== "pending_ack"
            || (body.expectedAttempt !== undefined && body.expectedAttempt !== (current.dispatchAttempts ?? 0))
            || (body.expectedTechnicianId !== undefined && body.expectedTechnicianId !== (current.technicianId ?? null));
          if (changed) return json(res, 200, { ok: true, reconciled: true, outcome: "ignored", ticket: current ?? null });
        }
        const result = applyAck(ticketId, action as AckAction, "dashboard");
        const status = result.ok ? 200 : result.error === "ticket_not_found" ? 404 : 409;
        return json(res, status, { ok: result.ok, ...(result.error ? { error: result.error } : {}), ...(result.outcome ? { outcome: result.outcome } : {}), ...(result.message ? { message: result.message } : {}), ticket: result.ticket ?? null });
      }

      if (p === "/twilio/tech-ack-twiml" && (req.method === "POST" || req.method === "GET")) {
        const params = req.method === "POST" ? parseForm(await readBody(req)) : {};
        if (!checkHttpSignature(req, params, p)) return forbidden(res);
        const ticketId = url.searchParams.get("ticketId") ?? params.ticketId ?? "";
        res.writeHead(200, { "content-type": "text/xml; charset=utf-8" });
        res.end(techAckTwiml(store.findTicket(ticketId), ticketId, ops.id));
        return;
      }

      if (p === "/twilio/tech-ack" && (req.method === "POST" || req.method === "GET")) {
        const params = req.method === "POST" ? parseForm(await readBody(req)) : {};
        if (!checkHttpSignature(req, params, p)) return forbidden(res);
        const ticketId = url.searchParams.get("ticketId") ?? params.ticketId ?? "";
        const attemptId = url.searchParams.get("attemptId") ?? params.attemptId ?? "";
        const techId = url.searchParams.get("techId") ?? params.techId ?? "";
        const digits = String(params.Digits ?? url.searchParams.get("Digits") ?? "").trim();
        const t = store.findTicket(ticketId);
        res.writeHead(200, { "content-type": "text/xml; charset=utf-8" });
        if (digits && digits !== "1" && digits !== "2" && t && t.ackStatus === "pending_ack") {
          // Unrecognised key: repeat the prompt instead of guessing.
          res.end(techAckTwiml(t, ticketId, ops.id));
          return;
        }
        if ((attemptId || techId) && isStaleAckAttempt(ticketId, attemptId || undefined, techId || undefined)) {
          res.end('<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say voice="Polly.Aditi">' + STALE_ACK_MESSAGE + '</Say>\n  <Hangup/>\n</Response>');
          return;
        }
        const action: AckAction = digits === "1" ? "accept" : digits === "2" ? "decline" : "timeout";
        const result = applyAck(ticketId, action, "twilio");
        res.end(techAckResultTwiml(result, digits));
        return;
      }

      if (p === "/api/benchmark" && req.method === "GET") {
        // v26: latency labels come from the committed offline benchmark, so UI, README and Devpost cannot drift.
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "benchmarks", "results.json"), "utf8"));
          const lat = raw?.metrics?.latencyMs ?? {};
          return json(res, 200, { ok: true, calls: raw.calls, passed: raw.passed, p50: lat.p50, p95: lat.p95, generatedAt: raw.generatedAt });
        } catch {
          return json(res, 404, { ok: false, error: "Benchmark results unavailable." });
        }
      }

      if (p === "/health") {
        return json(res, 200, { ok: true, service: "nightbell", engines: providers.map((x) => x.name), twilioConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN), twilioOutboundConfigured: twilioOutboundConfigured() });
      }

      // Static dashboard
      if (req.method === "GET") {
        const rel = p === "/" ? "/index.html" : p;
        const file = path.normalize(path.join(PUBLIC_DIR, rel));
        if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          if (path.basename(file) === "index.html") {
            // v26: stamp the offline p50 from benchmarks/results.json so the first paint matches the committed benchmark.
            let html = fs.readFileSync(file, "utf8");
            try {
              const bench = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "benchmarks", "results.json"), "utf8"));
              const p50 = Number(bench?.metrics?.latencyMs?.p50);
              if (Number.isFinite(p50)) html = html.replace(/[\d.]+ ms p50 offline/, p50.toFixed(1) + " ms p50 offline");
            } catch { /* keep the static label if the benchmark file is unavailable */ }
            res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
            res.end(html);
            return;
          }
          res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
          fs.createReadStream(file).pipe(res);
          return;
        }
      }

      json(res, 404, { ok: false, error: "not found" });
    } catch (err: any) {
      console.error(JSON.stringify({ level: "error", msg: "unexpected request error", error: err instanceof Error ? err.message : String(err) }));
      if (!res.headersSent) json(res, 500, { ok: false, error: "internal error" });
    }
  }

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const channel: Channel | undefined = url.pathname === "/ws" ? "twilio" : url.pathname === "/sim" ? "simulator" : undefined;
    // The simulator carries its page's session id; real Twilio sockets always use the default session.
    const ops = getOps(url.pathname === "/sim" ? cleanSessionId(url.searchParams.get("session")) : "default");
    if (!channel) {
      socket.destroy();
      return;
    }
    // v25: the default-session simulator socket accepts the admin token only via header, never via query string.
    if (url.pathname === "/sim" && cleanSessionId(url.searchParams.get("session")) === "default" && (url.searchParams.has("admin_token") || !adminTokenFrom(req, url))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (channel === "twilio" && twilioSignatureRequired()) {
      const token = process.env.TWILIO_AUTH_TOKEN ?? "";
      const sig = req.headers["x-twilio-signature"] as string | undefined;
      const wssUrl = wsUrlFor(req);
      if (!token || !validateWsSignature(token, sig, wssUrl)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, channel, ops));
  });

  const clients = new Set<WebSocket>();
  const sessions = new Map<WebSocket, { session: RelaySession; ops: OpsSession }>();
  wss.on("connection", (ws: WebSocket, _req: http.IncomingMessage, channel: Channel, ops: OpsSession) => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    const session = runInSession(ops, () => new RelaySession({
      send: (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); },
      close: () => ws.close(),
    }, channel, providers, ops));
    sessions.set(ws, { session, ops });
    // Serialise message handling per connection so turns never interleave.
    let chain = Promise.resolve();
    ws.on("message", (data) => {
      const raw = data.toString();
      // Barge-in must be handled immediately, not queued behind the turn it is interrupting.
      if (isInterruptFrame(raw)) {
        runInSession(ops, () => session.handleRaw(raw)).catch(() => undefined);
        return;
      }
      chain = chain.then(() => runInSession(ops, () => session.handleRaw(raw))).catch(() => undefined);
    });
    // Close immediately: an ended call must never finish a pending turn or touch later state.
    ws.on("close", () => { sessions.delete(ws); runInSession(ops, () => session.onClose()); });
    ws.on("error", () => undefined);
  });

  server.on("close", () => {
    defaultStoreRef.clearAckTimers();
    for (const { session, ops } of sessions.values()) runInSession(ops, () => session.onClose());
    sessions.clear();
  });

  return { server, providers, clients };
}

function twilioConfigured(): boolean {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);
}

/** v21: validate by default whenever Twilio credentials are configured, unless explicitly disabled outside production. */
export function twilioSignatureRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  // v26: production always validates Twilio signatures and fails closed when TWILIO_AUTH_TOKEN is missing.
  if (env.NODE_ENV === "production") return true;
  if (env.VALIDATE_TWILIO_SIGNATURE === "true") return true;
  if (env.VALIDATE_TWILIO_SIGNATURE === "false" && env.NODE_ENV !== "production") return false;
  return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
}

function checkHttpSignature(req: http.IncomingMessage, params: Record<string, string>, p: string): boolean {
  if (!twilioSignatureRequired()) return true;
  const token = process.env.TWILIO_AUTH_TOKEN ?? "";
  if (!token) return false;
  const fullUrl = publicBase(req) + p + (req.url?.includes("?") ? req.url.slice(req.url.indexOf("?")) : "");
  return validateSignature(token, req.headers["x-twilio-signature"] as string | undefined, fullUrl, req.method === "POST" ? params : {});
}

function forbidden(res: http.ServerResponse) {
  res.writeHead(403, { "content-type": "text/plain" });
  res.end("Invalid Twilio signature");
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function isInterruptFrame(raw: string): boolean {
  try { return JSON.parse(raw)?.type === "interrupt"; } catch { return false; }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const { server, providers } = createServer();
  server.listen(port, () => {
    const engines = providers.length ? providers.map((x) => x.name + ":" + x.model).join(" -> ") + " -> rules" : "rules (offline)";
    console.log(`NightBell listening on http://localhost:${port}`);
    console.log(`Live Demo Simulator + dashboard: http://localhost:${port}/`);
    console.log(`Conversation engine: ${engines}`);
    console.log(`Twilio voice webhook: POST /voice   ConversationRelay socket: /ws`);
  });
}
