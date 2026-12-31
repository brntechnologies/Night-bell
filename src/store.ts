import type { SafetyAnalysis } from "./safety.ts";
import { currentOps, sessionView } from "./sessions.ts";

// In-memory operations data for the demo community "Lakeview Residency".
// Everything here is fictional demo data. Swap this module for a real CMMS / database in production.

export type Trade = "plumbing" | "electrical" | "carpentry" | "lift" | "security" | "general";
export type Priority = "emergency" | "urgent" | "routine";
export type TicketStatus = "open" | "dispatched" | "en_route" | "escalated" | "resolved" | "cancelled";

/** Closed-loop dispatch acknowledgement state for a ticket. */
export type AckStatus = "pending_ack" | "accepted" | "declined" | "escalated_supervisor";
export type CallbackStatus = "none" | "queued" | "sent";
export interface AckEvent { time: string; event: string; actor: string; note: string }

export interface Resident {
  name: string;
  flat: string; // canonical form, e.g. "B-1204"
  phone: string;
  language: "en-IN" | "hi-IN";
}

export interface Technician {
  id: string;
  name: string;
  trade: Trade;
  onShift: boolean;
  busy: boolean;
  baseEtaMin: number;
  /** Backup crew member: only called when the primary technician declines or does not respond. */
  backup?: boolean;
  /** Optional phone for real Twilio outbound dispatch calls (falls back to TECH_PHONE_NUMBER). */
  phone?: string;
}

export interface TicketNote { at: string; text: string }

/** v12: a ticket counts as active unless it is cancelled, resolved or closed. */
export function isActiveTicket(t: { status: string }): boolean {
  return !["cancelled", "canceled", "resolved", "closed"].includes(String(t.status).toLowerCase());
}

export interface Ticket {
  id: string;
  flat: string;
  /** v18: common-area location ("Common Area — Swimming Pool") when the issue is not inside the caller's flat. */
  location?: string;
  residentName: string;
  issue: string;
  trade: Trade;
  priority: Priority;
  status: TicketStatus;
  technicianId?: string;
  technicianName?: string;
  etaMin?: number;
  safetyFlags: string[];
  emergencyType?: string;
  notes: TicketNote[];
  createdAt: string;
  updatedAt: string;
  callSid?: string;
  /** Closed-loop dispatch: technician acknowledgement, escalation and resident callback. */
  ackStatus?: AckStatus;
  ackRequestedAt?: string;
  ackDeadlineMs?: number;
  ackDeadlineAt?: string;
  ackHistory?: AckEvent[];
  callbackStatus?: CallbackStatus;
  callbackMessage?: string;
  escalatedTo?: string;
  /** Technicians who declined or did not respond for this ticket. */
  declinedTechnicianIds?: string[];
  dispatchAttempts?: number;
  /** v21: cryptographically random id for the current technician acknowledgement attempt. */
  ackAttemptId?: string;
  outboundCall?: "simulated" | "placed" | "failed";
}

export interface SafetyTrace extends SafetyAnalysis {
  at: string;
  seq: number;
  callSid?: string;
  /** Original decision for this utterance alone, restored if every emergency is subsequently closed. */
  turnAnalysis?: Pick<SafetyAnalysis, "outcome" | "summary" | "activeHazards">;
}

export interface Escalation {
  callSid?: string;
  id: string;
  ticketId: string;
  flat: string;
  reason: string;
  notified: string[];
  at: string;
}

const now = () => new Date().toISOString();

function seedResidents(): Resident[] {
  return [
    { name: "Priya Nair", flat: "B-1204", phone: "+919800000001", language: "en-IN" },
    { name: "Rahul Menon", flat: "A-0302", phone: "+919800000002", language: "en-IN" },
    { name: "Sunita Sharma", flat: "C-0701", phone: "+919800000003", language: "hi-IN" },
    { name: "Joseph D'Souza", flat: "B-0505", phone: "+919800000004", language: "en-IN" },
    { name: "Ananya Rao", flat: "A-1108", phone: "+919800000005", language: "en-IN" },
  ];
}

function seedTechnicians(): Technician[] {
  return [
    { id: "T1", name: "Manjunath", trade: "plumbing", onShift: true, busy: false, baseEtaMin: 20 },
    { id: "T2", name: "Imran", trade: "electrical", onShift: true, busy: false, baseEtaMin: 15 },
    { id: "T3", name: "Ravi", trade: "carpentry", onShift: true, busy: false, baseEtaMin: 30 },
    { id: "T4", name: "Suresh", trade: "plumbing", onShift: false, busy: false, baseEtaMin: 45 },
    { id: "T5", name: "Kiran (lift vendor)", trade: "lift", onShift: true, busy: false, baseEtaMin: 25 },
    { id: "T6", name: "Security desk", trade: "security", onShift: true, busy: false, baseEtaMin: 5 },
    { id: "T7", name: "Farhan (backup plumber)", trade: "plumbing", onShift: true, busy: false, baseEtaMin: 35, backup: true },
    { id: "T8", name: "Deepak (backup electrician)", trade: "electrical", onShift: true, busy: false, baseEtaMin: 30, backup: true },
  ];
}

export class Store {
  residents: Resident[] = seedResidents();
  technicians: Technician[] = seedTechnicians();
  tickets: Ticket[] = [];
  escalations: Escalation[] = [];
  /** Latest "Safety Guardrail · Why" explanation, plus a short history of recent utterances. */
  safetyTrace: SafetyTrace | null = null;
  safetyHistory: SafetyTrace[] = [];
  private ticketSeq = 1000;
  private safetySeq = 0;
  private escSeq = 0;
  /** Pending acknowledgement timers, keyed by ticket id. Cleared on reset so nothing leaks. */
  ackTimers = new Map<string, ReturnType<typeof setTimeout>>();

  clearAckTimers(): void {
    for (const t of this.ackTimers.values()) clearTimeout(t);
    this.ackTimers.clear();
  }

  reset(): void {
    this.clearAckTimers();
    this.residents = seedResidents();
    this.technicians = seedTechnicians();
    this.tickets = [];
    this.escalations = [];
    this.safetyTrace = null;
    this.safetyHistory = [];
    this.pendingSafetyHazards = [];
    this.safetyCallSid = null;
    this.ticketSeq = 1000;
    this.safetySeq = 0;
    this.escSeq = 0;
    this.residentUpdates.clear();
  }

  nextTicketId(): string {
    this.ticketSeq += 1;
    return `NB-${this.ticketSeq}`;
  }

  nextEscalationId(): string {
    this.escSeq += 1;
    return `ESC-${this.escSeq}`;
  }

  findResidentByPhone(phone?: string): Resident | undefined {
    if (!phone) return undefined;
    const digits = phone.replace(/\D/g, "").slice(-10);
    if (!digits) return undefined;
    return this.residents.find((r) => r.phone.replace(/\D/g, "").slice(-10) === digits);
  }

  findResidentByFlat(flat?: string): Resident | undefined {
    const f = normalizeFlat(flat);
    if (!f) return undefined;
    return this.residents.find((r) => r.flat === f);
  }

  findTicket(id?: string): Ticket | undefined {
    if (!id) return undefined;
    const norm = id.toUpperCase().replace(/\s+/g, "");
    return this.tickets.find((t) => t.id === norm || t.id.replace("-", "") === norm.replace("-", ""));
  }

  openTicketsForFlat(flat: string): Ticket[] {
    const f = normalizeFlat(flat);
    return this.tickets.filter((t) => t.flat === f && !["resolved", "cancelled"].includes(t.status));
  }

  safetyCallSid: string | null = null;
  /** v12: latest resident callback / status update per call, so keypad 9 repeats the current status, never a stale message. */
  residentUpdates = new Map<string, { message: string; at: number }>();

  startSafetyCall(callSid: string): void {
    this.safetyCallSid = callSid;
    this.safetyTrace = null;
    this.safetyHistory = [];
    this.pendingSafetyHazards = [];
  }

  /** v19: emergencies reported before the caller supplied a flat number. */
  pendingSafetyHazards: string[] = [];

  activeEmergencyTickets(callSid: string | null = this.safetyCallSid): Ticket[] {
    return this.tickets.filter((t) => isActiveTicket(t)
      && (t.priority === "emergency" || Boolean(t.emergencyType) || (t.safetyFlags?.length ?? 0) > 0)
      && (!callSid || !t.callSid || t.callSid === callSid));
  }

  pinSafetyTrace(): void {
    let trace = this.safetyTrace;
    const emergencies = this.activeEmergencyTickets();
    const locked = emergencies.length > 0 || this.pendingSafetyHazards.length > 0;
    if (!trace) {
      if (!locked) return;
      trace = { utterance: "", clauses: [], outcome: "clear", summary: "", activeHazards: [], negatedHazards: [],
        at: now(), seq: ++this.safetySeq, ...(this.safetyCallSid ? { callSid: this.safetyCallSid } : {}) };
      this.safetyTrace = trace;
      this.safetyHistory.push(trace);
      if (this.safetyHistory.length > 8) this.safetyHistory.shift();
    }
    if (locked) {
      const flags = [...new Set([
        ...emergencies.flatMap((t) => t.safetyFlags.length ? t.safetyFlags : t.emergencyType ? [t.emergencyType] : []),
        ...this.pendingSafetyHazards,
      ])];
      if (trace.outcome !== "escalated") {
        trace.turnAnalysis ??= { outcome: trace.outcome, summary: trace.summary, activeHazards: [...trace.activeHazards] };
        trace.outcome = "escalated";
        const ids = emergencies.map((t) => t.id).join(", ");
        trace.summary = "EMERGENCY_LOCKED · " + (ids ? "active emergency " + ids + " remains open" : "active emergency remains under supervision")
          + " · priority unchanged";
      }
      trace.activeHazards = [...new Set([...trace.activeHazards, ...flags])];
      trace.decision = "EMERGENCY_LOCKED";
    } else {
      if (trace.turnAnalysis) {
        trace.outcome = trace.turnAnalysis.outcome;
        trace.summary = trace.turnAnalysis.summary;
        trace.activeHazards = trace.turnAnalysis.activeHazards;
        delete trace.turnAnalysis;
      }
      trace.decision = trace.outcome === "escalated" ? "EMERGENCY_LOCKED" : trace.outcome === "suppressed" ? "SUPPRESSED" : "CLEAR";
    }
  }

  recordSafetyTrace(analysis: SafetyAnalysis): SafetyTrace {
    const trace: SafetyTrace = { ...analysis, at: now(), seq: ++this.safetySeq,
      ...(this.safetyCallSid ? { callSid: this.safetyCallSid } : {}) };
    this.safetyTrace = trace;
    this.pinSafetyTrace();
    this.safetyHistory.push(trace);
    if (this.safetyHistory.length > 8) this.safetyHistory.shift();
    return trace;
  }

  snapshot() {
    this.pinSafetyTrace();
    return {
      guardrailDecision: this.safetyTrace?.decision ?? "CLEAR",
      community: "Lakeview Residency",
      safetyCallSid: this.safetyCallSid,
      safetyTrace: this.safetyTrace,
      safetyHistory: this.safetyHistory,
      tickets: this.tickets,
      activeTicketCount: this.tickets.filter((t) => isActiveTicket(t)).length,
      // v11: crew availability is computed live from actual open tickets, so the dashboard is never stale.
      technicians: this.technicians.map((tech) => ({
        ...tech,
        busy: this.tickets.some((k) => k.technicianId === tech.id && isActiveTicket(k)),
        activeTickets: this.tickets.filter((k) => k.technicianId === tech.id && isActiveTicket(k)).map((k) => k.id),
      })),
      escalations: this.escalations,
      residents: this.residents.map((r) => ({ name: r.name, flat: r.flat })),
      generatedAt: now(),
    };
  }
}

export const defaultStore = new Store();

/**
 * Per-judge / per-tab isolation. Each browser page load gets its own session id and therefore its own
 * Store (and event bus). Real Twilio calls and API requests without ?session= use the "default" store.
 * The exported `store` is a view that resolves to the store of the session currently being handled.
 */
export const store: Store = sessionView(() => currentOps().store, defaultStore);

/** Registered flat lookup that works the same in every session (the directory is seeded identically). */
export function isRegisteredFlat(flat: string): boolean {
  return defaultStore.residents.some((r) => r.flat === flat);
}

const BLOCK_WORDS: Record<string, string> = {
  a: "A", ay: "A", eh: "A",
  b: "B", be: "B", bee: "B",
  c: "C", see: "C", sea: "C",
  d: "D", dee: "D",
};

/** Keep the spoken digit length unless the zero-padded form is a registered flat ("A 302" -> "A-0302", but "B 999" -> "B-999", never "B-0999"). */
function flatId(block: string, digits: string): string {
  if (digits.length === 3) {
    const padded = `${block}-${digits.padStart(4, "0")}`;
    if (isRegisteredFlat(padded)) return padded;
  }
  return `${block}-${digits}`;
}

const BLOCK_LETTER = "(?:[a-d]|ay|eh|be|bee|see|sea|dee)";

/** Normalise spoken or typed flat numbers: "b 1204", "B-1204", "bee twelve oh four", "Block B flat 999", "Tower A 402" -> "B-1204" / "B-999" / "A-402". */
export function normalizeFlat(input?: string | null): string | undefined {
  if (!input) return undefined;
  let s = String(input).toLowerCase();
  s = s.replace(/\bNB[-\s]?\d+\b/gi, " ");
  s = wordsToDigits(s);
  // Drop block/tower words and punctuation so "block b, flat 999" reads as "b 999".
  s = s.replace(/\b(?:block|tower|wing)\b/g, " ").replace(/[,;:]/g, " ");
  s = s.replace(/\b(?:flat|apartment|unit|number|no\.?|#)\s*(?=[a-d]\b|ay\b|be\b|bee\b|see\b|sea\b|dee\b|\d)/g, " ");
  s = s.replace(/\b(?:flat|apartment|unit|number|no\.?|#)/g, " ");
  // "b block 999" / "b flat 999" after removals is "b 999".
  const m = s.match(new RegExp(`\\b(${BLOCK_LETTER})\\s*-?\\s*(\\d{3,4})\\b`));
  if (m) {
    const block = BLOCK_WORDS[m[1]] ?? m[1].toUpperCase();
    return flatId(block, m[2]);
  }
  const digitsOnly = s.match(/\b(\d{3,4})\b/);
  if (digitsOnly) {
    // No block spoken: resolve only if exactly one resident has that number.
    const d = digitsOnly[1];
    const forms = new Set([d, d.padStart(4, "0")]);
    const matches = defaultStore.residents.filter((r) => [...forms].some((f) => r.flat.endsWith("-" + f)));
    if (matches.length === 1) return matches[0].flat;
    return `?-${d}`;
  }
  return undefined;
}

const NUM_WORDS: Record<string, string> = {
  zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9",
};

/** Turn runs of spoken digit words into digits: "twelve oh four" -> "1204", "one two zero four" -> "1204". */
export function wordsToDigits(s: string): string {
  const tens: Record<string, number> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const tokens = s.replace(/[.,!?;:]/g, " ").split(/(\s+|-)/);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].toLowerCase();
    if (t in tens) {
      // "twelve" followed by "oh four" => 1204 ; "twenty" + "three" => 23
      let val = tens[t];
      let j = i + 1;
      while (j < tokens.length && /^(\s+|-)$/.test(tokens[j])) j++;
      const nxt = tokens[j]?.toLowerCase();
      if (val >= 20 && nxt && nxt in NUM_WORDS && NUM_WORDS[nxt] !== "0") {
        val += Number(NUM_WORDS[nxt]);
        i = j;
      }
      out.push(String(val));
    } else if (t in NUM_WORDS && t !== "o") {
      out.push(NUM_WORDS[t]);
    } else if (t === "o" || t === "oh") {
      // only treat "o" as zero when surrounded by digits/number words
      const prev = out[out.length - 1] ?? "";
      if (/\d$/.test(prev.trim()) || t === "oh") out.push("0"); else out.push(tokens[i]);
    } else {
      out.push(tokens[i]);
    }
  }
  // join adjacent digit groups separated by spaces: "1 2 0 4" -> "1204"
  return out.join("").replace(/(\d)[\s-]+(?=\d)/g, "$1");
}

export const isoNow = now;
