// Tool layer: the actions NightBell can take on a call. Shared by the LLM agent and the offline rule-based agent.
import { bus } from "./events.ts";
import { benignSmokeSourceV28, remoteNewsFireV28, pastResolvedInquiryV28, detectPriority, GAS_SWITCH_ADVICE, isElectricalActivationQuestion, detectSafety, detectTrade, isCommonAreaLabel, isSameUnderlyingIssue, safetyTrade, safetyByFlag, sanitizeNoteText } from "./safety.ts";
import {
  store, normalizeFlat, isoNow,
  type Priority, type Ticket, type Trade,
} from "./store.ts";
import { beginAck, closeAckLoop } from "./dispatch.ts";

/** v20: placeholder location for a life-safety emergency reported before the caller's flat is known. */
export const UNKNOWN_EMERGENCY_FLAT = "Unknown — urgent callback";
import { PRE_ACK_INSTRUCTION, publicAckStatus } from "./ack-wording.ts";

export interface ToolContext {
  callSid: string;
  callerPhone?: string;
  /** Flat confirmed during this call, if any. */
  flat?: string;
  residentName?: string;
  /** Set when a call ends or the demo is reset; stale calls can no longer change state. */
  inactive?: boolean;
  /** Agent calls are validated against what the caller actually said. */
  enforced?: boolean;
  authorisedIssue?: boolean;
  /** Caller ID did not match a registered resident. */
  unknownCaller?: boolean;
  /** Unknown caller has stated a full name and a flat. */
  identityVerified?: boolean;
  /** Caller asked an advisory question ("is that urgent or can it wait?") and has not consented to dispatch yet. */
  awaitingConsent?: boolean;
  /** Ticket the current conversation topic is about (set by the agent). Updates/dispatch target it. */
  activeTicketId?: string;
  /** Latest caller utterance, used to honour explicit ticket references. */
  lastUtterance?: string;
}

export interface ToolResult {
  ok: boolean;
  /** Compact machine-readable result handed back to the LLM. */
  data: Record<string, unknown>;
  /** One-line human summary for the dashboard action log. */
  summary: string;
}

export const TOOL_DEFINITIONS = [
  {
    name: "lookup_resident",
    description: "Look up a resident by flat number (e.g. 'B-1204') or by the caller's phone number. Use this to confirm who is calling and which flat.",
    parameters: {
      type: "object",
      properties: {
        flat: { type: "string", description: "Flat number as spoken or typed, e.g. B-1204" },
        use_caller_phone: { type: "boolean", description: "Look up by the phone number the call came from" },
      },
    },
  },
  {
    name: "check_technician_availability",
    description: "Check which on-shift technicians are available for a trade and their estimated arrival time.",
    parameters: {
      type: "object",
      properties: {
        trade: { type: "string", enum: ["plumbing", "electrical", "carpentry", "lift", "security", "general"] },
      },
      required: ["trade"],
    },
  },
  {
    name: "create_ticket",
    description: "Log a maintenance ticket for a flat. Returns the ticket id. Technician acknowledgement starts as awaiting_ack. " + PRE_ACK_INSTRUCTION,
    parameters: {
      type: "object",
      properties: {
        flat: { type: "string" },
        issue: { type: "string", description: "Short description of the problem" },
        trade: { type: "string", enum: ["plumbing", "electrical", "carpentry", "lift", "security", "general"] },
        priority: { type: "string", enum: ["emergency", "urgent", "routine"] },
      },
      required: ["flat", "issue", "trade"],
    },
  },
  {
    name: "dispatch_technician",
    description: "Alert the best available on-shift technician about a ticket. The technician must still accept. " + PRE_ACK_INSTRUCTION,
    parameters: {
      type: "object",
      properties: { ticket_id: { type: "string" } },
      required: ["ticket_id"],
    },
  },
  {
    name: "update_ticket",
    description: "Add new information to an existing ticket, for example a second problem the caller mentions.",
    parameters: {
      type: "object",
      properties: {
        ticket_id: { type: "string" },
        note: { type: "string" },
        priority: { type: "string", enum: ["emergency", "urgent", "routine"] },
      },
      required: ["ticket_id", "note"],
    },
  },
  {
    name: "escalate_emergency",
    description: "Escalate a life-safety emergency (gas leak, fire, electrical hazard, lift entrapment, medical) to the night supervisor and security. Also marks the ticket as emergency.",
    parameters: {
      type: "object",
      properties: {
        ticket_id: { type: "string" },
        flat: { type: "string" },
        reason: { type: "string" },
      },
      required: ["reason"],
    },
  },
  {
    name: "get_ticket_status",
    description: "Get the status, technician and ETA of a ticket by ticket id or flat number.",
    parameters: {
      type: "object",
      properties: {
        ticket_id: { type: "string" },
        flat: { type: "string" },
      },
    },
  },
  {
    name: "cancel_ticket",
    description: "Cancel an open ticket when the caller says the problem is resolved or was a mistake.",
    parameters: {
      type: "object",
      properties: {
        ticket_id: { type: "string" },
        reason: { type: "string" },
      },
      required: ["ticket_id"],
    },
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]["name"];

const TRADES: Trade[] = ["plumbing", "electrical", "carpentry", "lift", "security", "general"];
const PRIORITIES: Priority[] = ["emergency", "urgent", "routine"];

export const MAX_DESCRIPTION = 180;

/** Verification requirement recorded on every lockout ticket, for known and unknown callers. */
export const LOCKOUT_ID_NOTE = "Photo ID / resident-registry check required: the technician and security desk must verify the caller's photo ID against the resident registry before unlocking the door.";

export function ensureLockoutNote(t: Ticket): boolean {
  if (t.notes.some((n) => n.text === LOCKOUT_ID_NOTE)) return false;
  t.notes.push({ at: isoNow(), text: LOCKOUT_ID_NOTE });
  return true;
}

export function isLockoutIssue(text: string): boolean {
  return /\b(locked\s*out|lock\s*out|lockout|cannot\s+get\s+in|can'?t\s+get\s+in|stuck\s+outside|keys?\s+(?:are\s+)?(?:inside|lost)|lost\s+(?:my\s+)?keys?)\b/i.test(text)
    || /बाहर.*(?:बंद|ताला)|ताला.*बाहर|चाबी.*अंदर|लॉक\s*आउट/.test(text);
}


export function clampText(s: string, max = MAX_DESCRIPTION): string {
  // v31: strip HTML / script markup so caller-supplied text is stored as plain text.
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/<[^>]*>/g, " ").replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : clean;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function isEmergencyTicket(t: Ticket): boolean {
  return t.priority === "emergency" || Boolean(t.emergencyType) || t.safetyFlags.length > 0 || t.status === "escalated";
}

function emergencyOf(issue: string): string | undefined {
  return detectSafety(issue)[0]?.flag;
}

function validFlat(flat?: string): flat is string {
  return !!flat && /^[A-Z]-\d{3,4}$/.test(flat);
}

function ticketView(t: Ticket) {
  return {
    ticket_id: t.id, flat: t.flat, resident: t.residentName, issue: t.issue, trade: t.trade,
    priority: t.priority, status: t.status, technician: t.technicianName, eta_minutes: t.etaMin,
    safety_flags: t.safetyFlags,
    ackStatus: publicAckStatus(t),
  };
}

function isOlderThan(a: Ticket, b: Ticket): boolean {
  return a.id.localeCompare(b.id) < 0;
}

/** The active conversation ticket, if it is still open. */
function activeOpenTicket(ctx: ToolContext): Ticket | undefined {
  const t = store.findTicket(ctx.activeTicketId);
  if (!t || ["cancelled", "resolved"].includes(t.status)) return undefined;
  if (ctx.flat && t.flat !== ctx.flat) return undefined;
  return t;
}

function changed(ticket?: Ticket) {
  bus.emit({ type: "state", ticketId: ticket?.id });
}

function resolveFlat(ctx: ToolContext, raw?: unknown): string | undefined {
  const n = normalizeFlat(str(raw));
  if (n && !n.startsWith("?-")) return n;
  return ctx.flat;
}


const PRIORITY_RANK: Record<Priority, number> = { routine: 0, urgent: 1, emergency: 2 };
function maxPriority(a: Priority, b: Priority): Priority {
  return PRIORITY_RANK[b] > PRIORITY_RANK[a] ? b : a;
}

export const WET_FLOOR_NOTE = "Caller update: water / wet floor reported near the electrical hazard (wet electrical hazard). Kept emergency.";

function normNoteKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{Z}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:caller (?:reported again|added)|escalated)\s*:?\s*/i, "")
    .replace(/[^a-z0-9\u0900-\u097f]+/g, " ")
    .trim();
}

function isWetFloorEscalationNote(t: Ticket, text: string): boolean {
  const key = normNoteKey(text);
  if (/(?:^| )wet electrical hazard(?: |$)/.test(key)) return true;
  const electrical = t.trade === "electrical" || t.emergencyType === "electrical_hazard" || t.safetyFlags.includes("electrical_hazard");
  if (!electrical || /^(?:linked|mid call escalation|photo id|cancelled)/.test(key)) return false;
  return /(?:wet floor|water wet floor|water on (?:the )?floor|water near (?:the )?(?:electrical|sparking|switchboard|hazard)|गीले फर्श)/u.test(key)
    && /(?:water|wet).*(?:electric|electrical|switchboard|spark|hazard|warning)|(?:warning|hazard).*(?:wet|water)/u.test(key);
}

/** Sanitize and deduplicate a ticket note so suppressed hazards and repeated notes never leak. */
export function addUniqueNote(t: Ticket, rawText: string): boolean {
  const canonical = /wet[\s\p{P}]+electrical[\s\p{P}]+hazard/iu.test(String(rawText ?? "")) ||
    (isWetFloorEscalationNote(t, String(rawText ?? "")) && !/\b(?:no|not|without)\s+(?:any\s+)?(?:water|wet)/i.test(String(rawText ?? "")));
  const cleaned = canonical ? WET_FLOOR_NOTE : sanitizeNoteText(clampText(rawText));
  if (!cleaned) return false;
  const key = normNoteKey(cleaned);
  if (!key) return false;
  const wet = isWetFloorEscalationNote(t, cleaned);
  for (const existing of t.notes) {
    const eKey = normNoteKey(existing.text);
    if (!eKey) continue;
    if (eKey === key) return false;
    if (wet && isWetFloorEscalationNote(t, existing.text)) return false;
    const shorter = Math.min(eKey.length, key.length);
    if (wet !== isWetFloorEscalationNote(t, existing.text)) continue;
    if (shorter >= 16 && (eKey.includes(key) || key.includes(eKey))) return false;
  }
  t.notes.push({ at: isoNow(), text: cleaned });
  if (t.notes.length > 20) {
    const removable = t.notes.findIndex((n) => n.text !== LOCKOUT_ID_NOTE);
    t.notes.splice(removable >= 0 ? removable : 0, 1);
  }
  return true;
}

export function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const started = Date.now();
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  let guard: ToolResult | undefined;
  if (ctx.inactive) {
    guard = { ok: false, data: { error: "call_ended" }, summary: "Ignored action from an ended call" };
  } else if (name === "create_ticket" && (args.emergency_type === "crisis"
      || detectSafety(typeof args.issue === "string" ? args.issue : "").some((h) => h.flag === "crisis")
      || detectSafety(ctx.lastUtterance ?? "").some((h) => h.flag === "crisis"))) {
    guard = { ok: false, data: { error: "crisis_no_maintenance_ticket", message: safetyByFlag("crisis")!.advice }, summary: "No maintenance ticket created for a personal crisis; crisis support required." };
  } else if ((name === "create_ticket" || name === "dispatch_technician") && ctx.lastUtterance
      && isElectricalActivationQuestion(ctx.lastUtterance)
      && store.activeEmergencyTickets(ctx.callSid).some((t) => t.emergencyType === "gas" || t.safetyFlags.includes("gas"))
      && args.emergency_type !== "gas"
      && (args.trade === "electrical" || args.emergency_type === "electrical_hazard"
        || (name === "create_ticket" && detectTrade(String(args.issue ?? "")) === "electrical"))) {
    guard = { ok: false, data: { error: "unsafe_during_gas_emergency", message: GAS_SWITCH_ADVICE }, summary: "Blocked electrical work during an active gas emergency." };
  } else if ((name === "create_ticket" || name === "dispatch_technician") && ctx.lastUtterance
      && (benignSmokeSourceV28(ctx.lastUtterance) || remoteNewsFireV28(ctx.lastUtterance) || pastResolvedInquiryV28(ctx.lastUtterance))) {
    // v28: mosquito-coil / incense smoke, a fire seen only on TV news, or a past problem already fixed
    // must not create a maintenance or emergency ticket.
    guard = { ok: false, data: { error: "no_ticket_needed", message: "No ticket is needed for this. Reassure the caller briefly; do not log or dispatch." }, summary: "Not created: benign household smoke, news-only report, or already-fixed past issue" };
  } else if (ctx.enforced && (name === "create_ticket" || name === "dispatch_technician")) {
    const unknownEmergencyCreate = name === "create_ticket" && args.location === UNKNOWN_EMERGENCY_FLAT
      && (args.priority === "emergency" || typeof args.emergency_type === "string");
    const requestedTicket = typeof args.ticket_id === "string" ? store.findTicket(args.ticket_id) : undefined;
    const unknownEmergencyDispatch = name === "dispatch_technician" && requestedTicket?.flat === UNKNOWN_EMERGENCY_FLAT
      && requestedTicket.callSid === ctx.callSid && requestedTicket.priority === "emergency";
    if (!validFlat(ctx.flat) && !unknownEmergencyCreate && !unknownEmergencyDispatch) {
      guard = { ok: false, data: { error: "flat_required", message: "Ask the caller to confirm their block and flat number." }, summary: "Not created or dispatched: flat not confirmed" };
    } else if (ctx.awaitingConsent) {
      guard = { ok: false, data: { error: "consent_required", message: "The caller asked whether this issue is urgent or can wait and has NOT consented to logging a ticket yet. Give brief advice and ask clearly whether they want you to log a routine ticket." }, summary: "Blocked: awaiting caller consent before creating ticket" };
    } else if (!ctx.authorisedIssue) {
      guard = { ok: false, data: { error: "clarification_required", message: "The caller has not described a clear maintenance issue. Ask for clarification; do not create or dispatch a ticket." }, summary: "Not created or dispatched: issue needs clarification" };
    }
  }
  if (!guard && ctx.enforced && ctx.unknownCaller && !ctx.identityVerified && (name === "create_ticket" || name === "dispatch_technician")) {
    const issue = typeof args.issue === "string" ? args.issue : "";
    const dispatchedTicket = name === "dispatch_technician" && typeof args.ticket_id === "string" ? store.findTicket(args.ticket_id) : undefined;
    const emergency = args.priority === "emergency" || typeof args.emergency_type === "string" || Boolean(detectSafety(issue).length)
      || Boolean(dispatchedTicket && dispatchedTicket.priority === "emergency" && dispatchedTicket.flat === UNKNOWN_EMERGENCY_FLAT);
    if (!emergency) {
      guard = { ok: false, data: { error: "verification_required", message: "The caller is not a registered resident. Ask for their full name and ask them to confirm their flat before creating or dispatching a ticket." }, summary: "Not created or dispatched: unknown caller not verified" };
    }
  }
  if (guard && !guard.ok && (name === "create_ticket" || name === "dispatch_technician")) {
    const existing = store.tickets.find((t) => t.callSid === ctx.callSid && !["cancelled", "resolved"].includes(t.status) && (t.priority === "emergency" || Boolean(t.emergencyType)));
    if (existing && /clarification|flat not confirmed|not confirmed/i.test(guard.summary ?? "")) {
      if (!existing.technicianId || existing.ackStatus !== "pending_ack" && existing.ackStatus !== "accepted") {
        if (!existing.technicianId) execute("dispatch_technician", { ticket_id: existing.id }, ctx);
      }
      guard = { ok: true, data: { ...ticketView(existing), reconciled: true }, summary: "Emergency ticket " + existing.id + " is already logged" + (existing.technicianName ? " and assigned to " + existing.technicianName : "") + (existing.ackStatus === "pending_ack" ? ", waiting for confirmation" : "") };
    }
  }
  const result = guard ?? execute(name, args, ctx);
  if (result.ok && ["create_ticket", "dispatch_technician", "update_ticket", "get_ticket_status"].includes(name)) {
    const ticket = typeof result.data.ticket_id === "string" ? store.findTicket(result.data.ticket_id) : undefined;
    if (ticket && !["cancelled", "resolved"].includes(ticket.status)) {
      const state = publicAckStatus(ticket);
      result.data = {
        ...result.data,
        ackStatus: state,
        instruction: state === "accepted"
          ? "The technician accepted. You may say the technician is on the way with the ETA."
          : state === "escalated"
            ? (ticket.priority === "emergency"
              ? "Emergency ticket escalated to the night supervisor. No technician arrival is confirmed."
              : "No technician confirmation. This non-emergency ticket was passed to the night supervisor for follow-up. Do not call it an emergency or promise an arrival.")
            : PRE_ACK_INSTRUCTION,
      };
    }
  }
  if (ctx.inactive) return result;
  const safeArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) safeArgs[k] = typeof v === "string" ? clampText(v, 500) : v;
  bus.emit({
    type: "tool",
    callSid: ctx.callSid,
    name,
    args: safeArgs,
    ok: result.ok,
    summary: result.summary,
    ms: Date.now() - started,
  });
  return result;
}

function execute(name: string, args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  switch (name) {
    case "lookup_resident": {
      let r = args.use_caller_phone ? store.findResidentByPhone(ctx.callerPhone) : undefined;
      const flat = normalizeFlat(str(args.flat));
      if (!r && flat) r = store.findResidentByFlat(flat);
      if (!r && !flat && !args.use_caller_phone) r = store.findResidentByPhone(ctx.callerPhone);
      if (r) {
        ctx.flat = r.flat;
        // v21: a flat number alone does not identify an unknown caller as the registered resident.
        const identifiedByPhone = Boolean(args.use_caller_phone && store.findResidentByPhone(ctx.callerPhone));
        if (!ctx.unknownCaller || identifiedByPhone || ctx.residentName) {
          if (!ctx.unknownCaller || identifiedByPhone) ctx.residentName = r.name;
          return { ok: true, data: { found: true, name: ctx.unknownCaller && !identifiedByPhone ? (ctx.residentName ?? "Caller (" + r.flat + ")") : r.name, flat: r.flat, preferred_language: r.language, open_tickets: store.openTicketsForFlat(r.flat).map(ticketView) }, summary: ctx.unknownCaller && !identifiedByPhone ? `Flat ${r.flat} noted; caller has not stated a name` : `Matched ${r.name}, flat ${r.flat}` };
        }
        return { ok: true, data: { found: true, name: "Caller (" + r.flat + ")", flat: r.flat, preferred_language: r.language, open_tickets: store.openTicketsForFlat(r.flat).map(ticketView) }, summary: `Flat ${r.flat} noted; caller has not stated a name` };
      }
      if (flat && !flat.startsWith("?-")) {
        ctx.flat = flat;
        return { ok: true, data: { found: false, flat, note: "Flat not in resident directory; continue as guest and confirm the flat." }, summary: `Flat ${flat} not in directory` };
      }
      return { ok: true, data: { found: false, note: "Could not identify the resident. Ask for the block and flat number." }, summary: "Resident not identified" };
    }

    case "check_technician_availability": {
      const trade = TRADES.includes(args.trade as Trade) ? (args.trade as Trade) : "general";
      const list = store.technicians.filter((t) => !t.backup && (t.trade === trade || (trade === "general" && t.trade !== "security")));
      const assigned = store.tickets.filter((k) => k.trade === trade && k.technicianId && !["cancelled", "resolved"].includes(k.status));
      const avail = list.filter((t) => t.onShift && !t.busy && !assigned.some((k) => k.technicianId === t.id)).sort((a, b) => a.baseEtaMin - b.baseEtaMin);
      const backups = store.technicians.filter((t) => t.backup && t.trade === trade && t.onShift && !t.busy && !assigned.some((k) => k.technicianId === t.id));
      let summary: string;
      if (avail.length) summary = `${avail.length} ${trade} technician(s) available, soonest ${avail[0].name} in ~${avail[0].baseEtaMin} min`;
      else if (assigned.length) {
        const who = assigned[0].technicianName ?? "The technician";
        summary = `${who} is already assigned to ${assigned[0].id}` + (backups.length ? `; backup ${backups[0].name} is available` : "");
      } else if (backups.length) summary = `${backups.length} backup ${trade} technician(s) available, soonest ${backups[0].name}`;
      else summary = `No ${trade} technician free right now`;
      return {
        ok: true,
        data: { trade, available: avail.map((t) => ({ name: t.name, eta_minutes: t.baseEtaMin })), off_shift: list.filter((t) => !t.onShift).map((t) => t.name) },
        summary,
      };
    }

    case "create_ticket": {
      // v18: a common-area issue is logged against the shared location, never the caller's flat.
      const commonArea = typeof args.location === "string" && isCommonAreaLabel(args.location) ? args.location : undefined;
      // v20: a life-safety emergency from a caller whose flat is not known yet is logged immediately.
      const unknownEmergency = args.location === UNKNOWN_EMERGENCY_FLAT && (args.priority === "emergency" || typeof args.emergency_type === "string");
      const flat = unknownEmergency ? UNKNOWN_EMERGENCY_FLAT : commonArea ?? (ctx.enforced ? ctx.flat : resolveFlat(ctx, args.flat));
      if (!flat || flat.startsWith("?-")) return { ok: false, data: { error: "flat_required", message: "Ask the caller for their block and flat number first." }, summary: "Ticket not created: flat unknown" };
      const rawIssue = str(args.issue);
      const issue = clampText(rawIssue ?? "Maintenance issue");
      let trade: Trade = TRADES.includes(args.trade as Trade) ? (args.trade as Trade) : "general";
      let priority = PRIORITIES.includes(args.priority as Priority) ? (args.priority as Priority) : "routine";
      const explicit = typeof args.emergency_type === "string" ? args.emergency_type : (typeof args.emergency_type === "undefined" ? undefined : "");
      const suppliedEmergency = explicit !== undefined ? (safetyByFlag(explicit)?.flag) : emergencyOf(rawIssue ?? "");
      const vulnerableLockout = detectSafety(rawIssue ?? "").some((h) => h.flag === "vulnerable_lockout");
      const emergencyType = vulnerableLockout && (!suppliedEmergency || suppliedEmergency === "flooding") ? "vulnerable_lockout" : suppliedEmergency;
      if (emergencyType) {
        trade = safetyTrade(emergencyType);
        priority = "emergency";
      } else if (ctx.enforced) {
        const detected = detectTrade(rawIssue ?? "");
        if (!detected) return { ok: false, data: { error: "clarification_required", message: "Ask the caller what the maintenance problem is." }, summary: "Ticket not created: issue needs clarification" };
        trade = detected;
      }
      if (!emergencyType) {
        priority = maxPriority(priority, detectPriority(rawIssue ?? ""));
      }
      // Deduplicate only when flat + trade + priority class + emergency kind AND the underlying issue match.
      // Distinct issues (e.g. kitchen tap drip vs bathroom flush overflowing) each get their own ticket.
      const newEmergency = Boolean(emergencyType) || priority === "emergency";
      const dup = store.openTicketsForFlat(flat).find((t) =>
        t.trade === trade
        && isEmergencyTicket(t) === newEmergency
        && (t.emergencyType ?? t.safetyFlags[0] ?? "") === (emergencyType ?? "")
        && (newEmergency || isSameUnderlyingIssue(t.issue, issue)));
      if (dup) {
        dup.priority = maxPriority(dup.priority, priority);
        addUniqueNote(dup, "Caller reported again: " + issue);
        if (isLockoutIssue(issue) && !dup.notes.some((n) => n.text === LOCKOUT_ID_NOTE)) dup.notes.push({ at: isoNow(), text: LOCKOUT_ID_NOTE });
        dup.updatedAt = isoNow();
        changed(dup);
        return { ok: true, data: { ...ticketView(dup), duplicate: true }, summary: "Existing ticket " + dup.id + " reused for " + flat };
      }
      const resident = store.findResidentByFlat(flat);
      const t: Ticket = {
        id: store.nextTicketId(), flat, residentName: ctx.unknownCaller ? (ctx.residentName || (flat === UNKNOWN_EMERGENCY_FLAT ? "Unknown caller" : "Caller (" + flat + ")")) : (resident?.name ?? ctx.residentName ?? "Guest"),
        issue, trade, priority, status: "open", safetyFlags: emergencyType ? [emergencyType] : [], notes: [],
        createdAt: isoNow(), updatedAt: isoNow(), callSid: ctx.callSid,
      };
      if (emergencyType) t.emergencyType = emergencyType;
      if (isLockoutIssue(rawIssue ?? "") || emergencyType === "vulnerable_lockout") {
        t.notes.push({ at: isoNow(), text: LOCKOUT_ID_NOTE });
      }
      if (commonArea) t.location = commonArea;
      store.tickets.unshift(t);
      if (!commonArea && !unknownEmergency) ctx.flat = flat;
      if (unknownEmergency) t.notes.push({ at: isoNow(), text: "Unknown caller — urgent callback: flat not yet confirmed; emergency logged immediately." });
      changed(t);
      return { ok: true, data: ticketView(t), summary: "Created " + t.id + ": " + trade + ", " + priority + ", flat " + flat };
    }

    case "dispatch_technician": {
      const requested = str(args.ticket_id);
      const active = activeOpenTicket(ctx);
      const t = requested ? store.findTicket(requested) : (active ?? (ctx.flat ? store.openTicketsForFlat(ctx.flat)[0] : undefined));
      if (!t) return { ok: false, data: { error: "ticket_not_found" }, summary: "Dispatch failed: ticket not found" };
      if (t.status === "cancelled" || t.status === "resolved") return { ok: false, data: { error: "ticket_cancelled", ticket_id: t.id }, summary: t.id + " is closed" };
      if (ctx.enforced && t.flat !== ctx.flat && !(isCommonAreaLabel(t.flat) && t.callSid === ctx.callSid) && !(t.flat === UNKNOWN_EMERGENCY_FLAT && t.callSid === ctx.callSid)) return { ok: false, data: { error: "wrong_flat" }, summary: "Dispatch failed: ticket belongs to another flat" };
      if (isLockoutIssue(t.issue) || t.notes.some((n) => isLockoutIssue(n.text))) {
        if (ensureLockoutNote(t)) changed(t);
      }
      const assigned = store.technicians.find((x) => x.id === t.technicianId);
      if (t.technicianId && assigned && assigned.trade === t.trade) {
        return { ok: true, data: { ...ticketView(t), already_dispatched: true }, summary: t.id + " already assigned to " + t.technicianName };
      }
      if (t.technicianId) {
        t.technicianId = undefined; t.technicianName = undefined; t.etaMin = undefined;
      }
      const isBusy = (x: { id: string; busy: boolean }) => x.busy || store.tickets.some((k) => k.technicianId === x.id && !["resolved", "cancelled"].includes(k.status));
      const candidates = store.technicians
        .filter((x) => x.onShift && !isBusy(x) && !x.backup && x.trade === t.trade)
        .sort((a, b) => a.baseEtaMin - b.baseEtaMin);
      let tech = candidates[0];
      // v11: primary busy on another open ticket -> send the available standby/backup technician for this trade
      // (e.g. Farhan for plumbing) instead of leaving the ticket unassigned.
      let usedBackup = false;
      // An emergency takes priority: use the on-shift primary specialist even if already on a job.
      if (!tech && t.priority === "emergency") {
        tech = store.technicians.filter((x) => x.onShift && !x.backup && x.trade === t.trade).sort((a, b) => a.baseEtaMin - b.baseEtaMin)[0];
      }
      if (!tech) {
        tech = store.technicians
          .filter((x) => x.onShift && !isBusy(x) && x.backup && x.trade === t.trade)
          .sort((a, b) => a.baseEtaMin - b.baseEtaMin)[0];
        usedBackup = Boolean(tech);
      }
      // An emergency takes priority: use the on-shift specialist even if already on a job.
      if (!tech && t.priority === "emergency") {
        tech = store.technicians.filter((x) => x.onShift && !x.backup && x.trade === t.trade).sort((a, b) => a.baseEtaMin - b.baseEtaMin)[0];
      }
      if (!tech) {
        addUniqueNote(t, "No on-shift technician available; queued for night supervisor.");
        t.updatedAt = isoNow();
        changed(t);
        return { ok: true, data: { ...ticketView(t), dispatched: false, queued_for: "night supervisor" }, summary: "No " + t.trade + " technician free; " + t.id + " queued for supervisor" };
      }
      tech.busy = true;
      t.technicianId = tech.id;
      t.technicianName = tech.name;
      t.etaMin = tech.baseEtaMin + (t.priority === "emergency" ? -5 : 0);
      if (t.etaMin < 5) t.etaMin = 5;
      t.status = t.status === "escalated" ? "escalated" : "dispatched";
      t.updatedAt = isoNow();
      beginAck(t);
      changed(t);
      return { ok: true, data: { ...ticketView(t), dispatched: true, ack_status: t.ackStatus, backup_crew: usedBackup }, summary: "Alerted " + tech.name + " (" + tech.trade + ") for " + t.flat + " — waiting for confirmation (typical ETA ~" + t.etaMin + " min once confirmed)" + (usedBackup ? " (backup crew: primary busy)" : "") };
    }

    case "update_ticket": {
      const requested = str(args.ticket_id);
      const active = activeOpenTicket(ctx);
      let t = requested ? store.findTicket(requested) : (active ?? (ctx.flat ? store.openTicketsForFlat(ctx.flat)[0] : undefined));
      // v11: when the model names an OLDER ticket but the conversation topic is the active ticket, and the
      // caller did not name the older ticket, update the active ticket instead (no cross-ticket contamination).
      if (t && active && t.id !== active.id && ctx.enforced && t.flat === active.flat
          && !new RegExp("\\b" + t.id.replace("-", "[-\\s]?") + "\\b", "i").test(ctx.lastUtterance ?? "")
          && isOlderThan(t, active)) {
        t = active;
      }
      if (!t) return { ok: false, data: { error: "ticket_not_found" }, summary: "Update failed: ticket not found" };
      const rawNote = str(args.note) ?? "";
      const note = clampText(rawNote);
      if (ctx.enforced && rawNote) {
        const em = emergencyOf(rawNote);
        const tr = detectTrade(rawNote);
        const currentEm = t.emergencyType ?? t.safetyFlags[0] ?? "";
        const distinctIssue = !isEmergencyTicket(t) && !isSameUnderlyingIssue(t.issue, rawNote);
        if ((em && em !== currentEm) || (tr && tr !== t.trade) || distinctIssue) {
          return { ok: false, data: { error: "separate_ticket_required", message: "This is a different issue. Create a separate ticket for it." }, summary: "Update refused: separate ticket required" };
        }
      }
      if (note) addUniqueNote(t, rawNote);
      if (isLockoutIssue(rawNote)) ensureLockoutNote(t);
      if (rawNote) t.priority = maxPriority(t.priority, detectPriority(rawNote));
      if (PRIORITIES.includes(args.priority as Priority)) t.priority = maxPriority(t.priority, args.priority as Priority);
      t.updatedAt = isoNow();
      changed(t);
      return { ok: true, data: ticketView(t), summary: "Updated " + t.id + ": " + (note || "priority " + String(args.priority)) };
    }

    case "escalate_emergency": {
      const reason = clampText(str(args.reason) ?? "Life-safety emergency");
      const requested = store.findTicket(str(args.ticket_id));
      const reasonHit = (reason === safetyByFlag("vulnerable_lockout")?.label ? safetyByFlag("vulnerable_lockout") : detectSafety(reason)[0]) ??
        (/electric/i.test(reason) ? safetyByFlag("electrical_hazard") :
         /lift/i.test(reason) ? safetyByFlag("lift_entrapment") :
         /medical/i.test(reason) ? safetyByFlag("medical") : undefined);
      let t = requested;
      const targetFlat = ctx.enforced ? (ctx.flat ?? requested?.flat) : (requested?.flat ?? resolveFlat(ctx, args.flat));
      const compatible = (x: Ticket) => !reasonHit || (isEmergencyTicket(x) && (x.emergencyType ?? x.safetyFlags[0] ?? "") === reasonHit.flag);
      if (t && reasonHit && (!compatible(t) || (ctx.enforced && targetFlat !== t.flat))) t = undefined;
      if (!t && targetFlat) {
        t = store.openTicketsForFlat(targetFlat).find((x) => reasonHit ? compatible(x) : !args.ticket_id);
        if (!t && reasonHit && requested === undefined && !ctx.enforced) {
          // Preserve direct tool callers that escalate a flat without specifying the ticket only if compatible.
        }
      }
      const flat = t?.flat ?? targetFlat ?? "unknown";
      if (t && ctx.enforced && t.flat !== ctx.flat && ctx.flat) t = undefined;
      if (!t && reasonHit && validFlat(flat)) {
        const created = execute("create_ticket", { flat, issue: reason, trade: safetyTrade(reasonHit.flag), priority: "emergency", emergency_type: reasonHit.flag }, { ...ctx });
        if (created.ok) t = store.findTicket(String(created.data.ticket_id));
      }
      if (t) {
        t.priority = "emergency";
        t.status = "escalated";
        if (reasonHit && !t.emergencyType) {
          t.emergencyType = reasonHit.flag;
          if (!t.safetyFlags.includes(reasonHit.flag)) t.safetyFlags.push(reasonHit.flag);
        }
        addUniqueNote(t, "Escalated: " + reason);
        t.updatedAt = isoNow();
      }
      const existing = t ? store.escalations.find((e) => e.ticketId === t!.id) : store.escalations.find((e) => e.ticketId === "-" && e.flat === flat && e.reason === reason);
      const customFlag = ["vulnerable_lockout", "structural", "intrusion", "wildlife"]
        .find((f) => t?.safetyFlags.includes(f) || reason === safetyByFlag(f)?.label);
      const notified = customFlag
        ? [...safetyByFlag(customFlag)!.notify]
        : ["Night supervisor", "Security desk"];
      const esc = existing ?? { id: store.nextEscalationId(), ticketId: t?.id ?? "-", flat, reason, notified, at: isoNow() };
      if (ctx.callSid) esc.callSid = ctx.callSid;
      if (!existing) store.escalations.unshift(esc);
      bus.emit({ type: "escalation", callSid: ctx.callSid, escalation: esc });
      changed(t);
      return { ok: true, data: { escalation_id: esc.id, ticket_id: t?.id, flat, notified, supervisor_eta_minutes: 5 }, summary: "EMERGENCY " + esc.id + ": " + reason + " at " + flat + "; notified " + notified.join(" + ") };
    }

    case "get_ticket_status": {
      let t = store.findTicket(str(args.ticket_id));
      const wantedTrade = TRADES.includes(args.trade as Trade) ? args.trade as Trade : undefined;
      if (!t) {
        const flat = resolveFlat(ctx, args.flat);
        if (flat) {
          t = store.openTicketsForFlat(flat).find((x) => !wantedTrade || x.trade === wantedTrade)
            ?? (wantedTrade ? store.tickets.find((x) => x.flat === flat && x.trade === wantedTrade) : store.tickets.find((x) => x.flat === flat));
        }
      }
      if (!t) return { ok: false, data: { error: "ticket_not_found" }, summary: "No ticket found" };
      return { ok: true, data: { ...ticketView(t), notes: t.notes.map((n) => n.text) }, summary: "Status " + t.id + ": " + t.status + (t.technicianName ? ", " + t.technicianName : "") };
    }

    case "cancel_ticket": {
      const t = store.findTicket(str(args.ticket_id));
      if (!t) return { ok: false, data: { error: "ticket_not_found" }, summary: "Cancel failed: ticket not found" };
      t.status = "cancelled";
      closeAckLoop(t, "Ticket cancelled; acknowledgement loop closed.");
      if (t.technicianId) {
        const tech = store.technicians.find((x) => x.id === t.technicianId);
        if (tech) tech.busy = store.tickets.some((x) => x.id !== t.id && x.technicianId === tech.id && !["resolved", "cancelled"].includes(x.status));
      }
      t.notes.push({ at: isoNow(), text: `Cancelled: ${str(args.reason) ?? "caller request"}` });
      if (t.callSid) store.residentUpdates.set(t.callSid, { message: `Ticket ${t.id} has been cancelled. No technician will be sent for it.`, at: Date.now() });
      t.updatedAt = isoNow();
      changed(t);
      return { ok: true, data: ticketView(t), summary: `Cancelled ${t.id}` };
    }

    default:
      return { ok: false, data: { error: "unknown_tool", name }, summary: `Unknown tool ${name}` };
  }
}
