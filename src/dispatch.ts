// Closed-loop technician dispatch: acknowledgement, decline, timeout escalation and resident callback.
//
// After dispatch_technician assigns someone, the ticket waits for that technician to accept (press 1)
// or decline (press 2). No response before the deadline is treated as a timeout. A decline or timeout
// re-routes the ticket to the next available backup technician for the same trade, or to the Night
// Supervisor when no backup is free. Acceptance (and a supervisor takeover) notifies the resident.
import crypto from "node:crypto";
import { bus } from "./events.ts";
import { currentOps, runInSession, type OpsSession } from "./sessions.ts";
import { isoNow, store, type Technician, type Ticket } from "./store.ts";

function rememberResidentUpdate(t: Ticket, message: string) {
  if (t.callSid) store.residentUpdates.set(t.callSid, { message, at: Date.now() });
}


export const SUPERVISOR = "Night supervisor";

export type AckAction = "accept" | "decline" | "timeout";
export type AckSource = "dashboard" | "api" | "twilio" | "timer" | "benchmark";

export interface AckResult {
  ok: boolean;
  error?: string;
  ticket?: Ticket;
  outcome?: "accepted" | "redispatched_backup" | "escalated_supervisor" | "ignored";
  message?: string;
}

export function ackTimeoutMs(): number {
  const raw = Number(process.env.ACK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 45_000;
}

/** Timers run in live mode only. Unit tests (node --test) and DISABLE_ACK_TIMERS=1 drive timeouts manually. */
export function ackTimersEnabled(): boolean {
  if (process.env.DISABLE_ACK_TIMERS === "1") return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  return true;
}

export function twilioOutboundConfigured(): boolean {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER);
}

function log(t: Ticket, event: string, actor: string, note: string) {
  t.ackHistory ??= [];
  t.ackHistory.push({ time: isoNow(), event, actor, note });
  if (t.ackHistory.length > 30) t.ackHistory.shift();
}

function clearTimer(t: Ticket) {
  const timer = store.ackTimers.get(t.id);
  if (timer) clearTimeout(timer);
  store.ackTimers.delete(t.id);
}

function shortName(name?: string): string {
  return (name ?? "The technician").replace(/\s*\(.*\)\s*$/, "");
}

function emitLoop(type: "ticket_ack" | "resident_callback" | "tech_dispatch_call", t: Ticket, extra: Record<string, unknown>) {
  bus.emit({ type, ticketId: t.id, flat: t.flat, ...(t.callSid ? { callSid: t.callSid } : {}), ackStatus: t.ackStatus, ...extra });
  bus.emit({ type: "state", ticketId: t.id });
}

function scheduleTimer(t: Ticket) {
  clearTimer(t);
  if (!ackTimersEnabled() || !t.ackDeadlineMs) return;
  const ops: OpsSession = currentOps();
  const attempt = t.dispatchAttempts ?? 0;
  const delay = Math.max(0, t.ackDeadlineMs - Date.now());
  const timer = setTimeout(() => {
    runInSession(ops, () => {
      const live = ops.store.findTicket(t.id);
      if (!live || live.ackStatus !== "pending_ack" || (live.dispatchAttempts ?? 0) !== attempt) return;
      applyAck(live.id, "timeout", "timer");
    });
  }, delay);
  timer.unref?.();
  store.ackTimers.set(t.id, timer);
}

function findBackup(t: Ticket): Technician | undefined {
  const excluded = new Set([...(t.declinedTechnicianIds ?? []), ...(t.technicianId ? [t.technicianId] : [])]);
  return store.technicians
    .filter((x) => x.trade === t.trade && x.onShift && !x.busy && !excluded.has(x.id))
    .sort((a, b) => Number(Boolean(b.backup)) - Number(Boolean(a.backup)) || a.baseEtaMin - b.baseEtaMin)[0];
}

function releaseTech(id?: string, exceptTicket?: string) {
  if (!id) return;
  const tech = store.technicians.find((x) => x.id === id);
  if (!tech) return;
  tech.busy = store.tickets.some((x) => x.id !== exceptTicket && x.technicianId === tech.id && !["resolved", "cancelled"].includes(x.status));
}

/** Called by dispatch_technician right after a technician is assigned. */
export function beginAck(t: Ticket): void {
  const ms = ackTimeoutMs();
  t.ackStatus = "pending_ack";
  t.ackRequestedAt = isoNow();
  t.ackDeadlineMs = Date.now() + ms;
  t.ackDeadlineAt = new Date(t.ackDeadlineMs).toISOString();
  t.ackHistory ??= [];
  t.callbackStatus ??= "none";
  t.declinedTechnicianIds ??= [];
  t.dispatchAttempts = (t.dispatchAttempts ?? 0) + 1;
  t.ackAttemptId = crypto.randomUUID();
  delete t.escalatedTo;
  log(t, "dispatch_requested", "NightBell", "Asked " + (t.technicianName ?? "technician") + " to accept ticket " + t.id + " (press 1) or decline (press 2).");
  scheduleTimer(t);
  emitLoop("ticket_ack", t, { event: "dispatch_requested", priority: t.priority, technician: t.technicianName, message: (t.priority === "emergency" ? "Emergency alert sent · awaiting ACK from " : "Alert sent · awaiting ACK from ") + (t.priority === "emergency" ? shortName(t.technicianName ?? "The technician") : (t.technicianName ?? "technician")) + " for " + t.id + "." });
  void placeTechCall(t);
}

/** Stop the loop when a ticket is cancelled or resolved. */
export function closeAckLoop(t: Ticket, reason: string): void {
  clearTimer(t);
  if (t.ackStatus === "pending_ack") {
    t.ackStatus = undefined;
    log(t, "loop_closed", "NightBell", reason);
  }
}

function residentCallback(t: Ticket, message: string, queued: boolean) {
  t.callbackStatus = queued ? "queued" : "sent";
  t.callbackMessage = message;
  rememberResidentUpdate(t, message);
  // v31: be explicit that, without Twilio outbound, the resident update is a simulated in-app update, not a phone call or SMS.
  log(t, queued ? "resident_callback_queued" : "resident_callback_sent", "NightBell", twilioOutboundConfigured() ? message : message + " (simulated in-app update; Twilio outbound not configured)");
  emitLoop("resident_callback", t, { event: queued ? "queued" : "sent", message, callbackStatus: t.callbackStatus });
  if (queued) {
    // Demo / simulated callback: the queued reassurance is delivered right away on the dashboard.
    t.callbackStatus = "sent";
    emitLoop("resident_callback", t, { event: "sent", message, callbackStatus: "sent" });
  }
}

function reroute(t: Ticket, cause: "declined" | "timeout", source: AckSource): AckResult {
  const previousId = t.technicianId;
  const previousName = t.technicianName ?? "The technician";
  if (previousId) {
    t.declinedTechnicianIds = [...new Set([...(t.declinedTechnicianIds ?? []), previousId])];
  }
  log(t, cause === "declined" ? "declined" : "timeout", source === "twilio" ? previousName + " (phone)" : previousName,
    cause === "declined" ? previousName + " declined " + t.id + "." : previousName + " did not respond before the acknowledgement deadline.");
  const backup = findBackup(t);
  releaseTech(previousId, t.id);
  if (backup) {
    backup.busy = true;
    t.technicianId = backup.id;
    t.technicianName = backup.name;
    t.etaMin = Math.max(5, backup.baseEtaMin + (t.priority === "emergency" ? -5 : 0));
    if (t.status !== "escalated") t.status = "dispatched";
    t.escalatedTo = backup.name;
    t.notes.push({ at: isoNow(), text: (cause === "declined" ? previousName + " declined" : previousName + " did not respond") + "; re-routed to backup " + backup.name + "." });
    t.updatedAt = isoNow();
    beginAck(t);
    emitLoop("ticket_ack", t, { event: cause === "declined" ? "declined_backup" : "timeout_backup", technician: backup.name, previousTechnician: previousName,
      message: (cause === "declined" ? shortName(previousName) + " declined " : shortName(previousName) + " did not respond for ") + t.id + ". Re-routed to backup " + backup.name + ", awaiting acknowledgement." });
    residentCallback(t, "For ticket " + t.id + ", I've alerted backup technician " + shortName(backup.name) + " — waiting for confirmation" + (t.etaMin ? " (typical ETA ~" + t.etaMin + " min once confirmed)" : "") + ".", false);
    return { ok: true, ticket: t, outcome: "redispatched_backup", message: "Re-routed to backup " + backup.name };
  }
  clearTimer(t);
  t.technicianId = undefined;
  t.technicianName = undefined;
  t.etaMin = undefined;
  t.ackStatus = "escalated_supervisor";
  t.escalatedTo = SUPERVISOR;
  delete t.ackDeadlineMs;
  delete t.ackDeadlineAt;
  if (t.status !== "escalated") t.status = "escalated";
  t.notes.push({ at: isoNow(), text: (cause === "declined" ? previousName + " declined" : previousName + " did not respond") + "; no backup " + t.trade + " technician free, escalated to the Night supervisor." });
  t.updatedAt = isoNow();
  const existing = store.escalations.find((e) => e.ticketId === t.id && /acknowledg/i.test(e.reason));
  if (!existing) {
    const esc = { id: store.nextEscalationId(), ticketId: t.id, flat: t.flat, reason: "Technician acknowledgement " + (cause === "declined" ? "declined" : "timed out"), notified: [SUPERVISOR, "Security desk"], at: isoNow(), ...(t.callSid ? { callSid: t.callSid } : {}) };
    store.escalations.unshift(esc);
    bus.emit({ type: "escalation", callSid: t.callSid, escalation: esc });
  }
  emitLoop("ticket_ack", t, { event: cause === "declined" ? "declined_supervisor" : "timeout_supervisor", previousTechnician: previousName, escalatedTo: SUPERVISOR,
    message: (cause === "declined" ? shortName(previousName) + " declined " : shortName(previousName) + " did not respond for ") + t.id + ". No backup available, escalated to the Night Supervisor." });
  residentCallback(t, "Update on ticket " + t.id + ": " + shortName(previousName) + (cause === "declined" ? " could not take" : " did not respond to") + " your request, so the Night Supervisor has taken over and will arrange the next technician.", true);
  return { ok: true, ticket: t, outcome: "escalated_supervisor", message: "Escalated to the Night Supervisor" };
}


/** True when a callback belongs to an earlier dispatch attempt or technician. */
export function isStaleAckAttempt(ticketId: string, attemptId?: string, techId?: string): boolean {
  const t = store.findTicket(ticketId);
  if (!t) return false;
  if (attemptId && t.ackAttemptId && attemptId !== t.ackAttemptId) return true;
  if (techId && t.technicianId && techId !== t.technicianId) return true;
  return false;
}

export const STALE_ACK_MESSAGE = "This dispatch was already reassigned. Your earlier response was not applied.";

export function applyAck(ticketId: string, action: AckAction, source: AckSource = "api"): AckResult {
  const t = store.findTicket(ticketId);
  if (!t) return { ok: false, error: "ticket_not_found" };
  if (["cancelled", "resolved"].includes(t.status)) return { ok: false, error: "ticket_closed", ticket: t };
  if (!t.technicianId && t.ackStatus !== "pending_ack") return { ok: false, error: "not_dispatched", ticket: t };
  if (t.ackStatus !== "pending_ack") {
    if (action === "accept" && t.ackStatus === "accepted") return { ok: true, ticket: t, outcome: "accepted", message: "Already accepted" };
    return { ok: false, error: "not_awaiting_ack", ticket: t, outcome: "ignored" };
  }
  if (action === "accept") {
    clearTimer(t);
    t.ackStatus = "accepted";
    if (t.status !== "escalated") t.status = "en_route";
    t.updatedAt = isoNow();
    const name = t.technicianName ?? "The technician";
    log(t, "accepted", source === "twilio" ? name + " (phone)" : name, name + " accepted " + t.id + ".");
    t.notes.push({ at: isoNow(), text: name + " accepted the dispatch and is on the way." });
    emitLoop("ticket_ack", t, { event: "accepted", priority: t.priority, technician: name, message: t.priority === "emergency" ? "Emergency dispatched · " + shortName(name) + " en route — " + t.id + "." : "Dispatched · en route — " + shortName(name) + " accepted " + t.id + "." });
    residentCallback(t, shortName(name) + " accepted ticket " + t.id + " and is on the way, ETA " + (t.etaMin ?? 20) + " minutes.", false);
    return { ok: true, ticket: t, outcome: "accepted", message: name + " accepted " + t.id };
  }
  if (action === "decline" || action === "timeout") return reroute(t, action === "decline" ? "declined" : "timeout", source);
  return { ok: false, error: "invalid_action", ticket: t };
}

/**
 * Real outbound call to the technician through the Twilio REST API, only when Twilio is configured and a
 * technician phone is known. Otherwise it is recorded as a simulated dispatch call (demo mode), never an error.
 */
export async function placeTechCall(t: Ticket): Promise<"simulated" | "placed" | "failed"> {
  const tech = store.technicians.find((x) => x.id === t.technicianId);
  const to = tech?.phone || process.env.TECH_PHONE_NUMBER || "";
  const base = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
  if (!twilioOutboundConfigured() || !/^\+\d{8,15}$/.test(to) || !base) {
    t.outboundCall = "simulated";
    log(t, "tech_call_simulated", "NightBell", "Simulated outbound call to " + (t.technicianName ?? "technician") + " (Twilio outbound not configured).");
    emitLoop("tech_dispatch_call", t, { mode: "simulated", technician: t.technicianName });
    return "simulated";
  }
  const sid = process.env.TWILIO_ACCOUNT_SID!;
  const token = process.env.TWILIO_AUTH_TOKEN!;
  const session = currentOps().id;
  const q = "ticketId=" + encodeURIComponent(t.id) + (t.ackAttemptId ? "&attemptId=" + encodeURIComponent(t.ackAttemptId) : "") + (t.technicianId ? "&techId=" + encodeURIComponent(t.technicianId) : "") + (session !== "default" ? "&session=" + encodeURIComponent(session) : "");
  try {
    const form = new URLSearchParams({ To: to, From: process.env.TWILIO_PHONE_NUMBER!, Url: base + "/twilio/tech-ack-twiml?" + q, Method: "POST" });
    const r = await fetch("https://api.twilio.com/2010-04-01/Accounts/" + sid + "/Calls.json", {
      method: "POST",
      headers: { authorization: "Basic " + Buffer.from(sid + ":" + token).toString("base64"), "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    t.outboundCall = r.ok ? "placed" : "failed";
  } catch {
    t.outboundCall = "failed";
  }
  log(t, "tech_call_" + t.outboundCall, "NightBell", "Twilio outbound dispatch call to " + (t.technicianName ?? "technician") + " " + t.outboundCall + ".");
  emitLoop("tech_dispatch_call", t, { mode: t.outboundCall, technician: t.technicianName });
  return t.outboundCall;
}

function xml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c] as string));
}

/** TwiML played to the technician: asks for 1 (accept) or 2 (decline). */
export function techAckTwiml(t: Ticket | undefined, ticketId: string, session?: string): string {
  if (!t || t.ackStatus !== "pending_ack") {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say voice="Polly.Aditi">' + xml(t ? "This NightBell ticket is no longer waiting for a response. Thank you." : "Sorry, this NightBell ticket could not be found.") + '</Say>\n  <Hangup/>\n</Response>';
  }
  const q = "ticketId=" + encodeURIComponent(t.id) + (t.ackAttemptId ? "&attemptId=" + encodeURIComponent(t.ackAttemptId) : "") + (t.technicianId ? "&techId=" + encodeURIComponent(t.technicianId) : "") + (session && session !== "default" ? "&session=" + encodeURIComponent(session) : "");
  const summary = t.trade + " issue: " + t.issue.replace(/[.!?\s]+$/, "");
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Gather numDigits="1" timeout="8" action="/twilio/tech-ack?' + xml(q) + '" method="POST">\n    <Say voice="Polly.Aditi">NightBell dispatch for flat ' + xml(t.flat.replace("-", " ")) + ': ' + xml(summary) + '. Press 1 to accept, or 2 to decline.</Say>\n  </Gather>\n  <Redirect method="POST">/twilio/tech-ack?' + xml(q) + '&amp;timeout=1</Redirect>\n</Response>';
}

export function techAckResultTwiml(result: AckResult, digits: string): string {
  let say = "Sorry, we could not record your response.";
  if (result.ok && result.outcome === "accepted" && result.message === "Already accepted") say = "Already confirmed. You have already accepted ticket " + (result.ticket?.id ?? "") + ". No further action is needed.";
  else if (result.ok && result.outcome === "accepted") say = "Thank you. You have accepted ticket " + (result.ticket?.id ?? "") + ". The resident has been notified that you are on the way.";
  else if (result.ok && (result.outcome === "redispatched_backup" || result.outcome === "escalated_supervisor")) say = digits === "2" ? "Noted, you declined. NightBell is re-routing this ticket. Thank you." : "No response received. NightBell is re-routing this ticket.";
  else if (result.error === "not_awaiting_ack") say = "This ticket is no longer waiting for a response. Thank you.";
  else if (result.error === "ticket_not_found") say = "Sorry, this NightBell ticket could not be found.";
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say voice="Polly.Aditi">' + xml(say) + '</Say>\n  <Hangup/>\n</Response>';
}
