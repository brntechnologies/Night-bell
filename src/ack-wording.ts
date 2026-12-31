// v14: truthful technician acknowledgement wording for every engine and transport.
import type { Ticket } from "./store.ts";

export const PRE_ACK_INSTRUCTION =
  'Before the technician accepts ACK, NEVER say "will reach", "will arrive", "on the way", "on his way", or "has been dispatched". ' +
  'Instead say: "I\'ve logged [ID] and alerted [Tech] — waiting for confirmation (typical ETA ~X minutes once accepted)." ' +
  'Only after the technician has accepted may you say that the technician is on the way. ' +
  'An acknowledgement timeout on a routine or urgent ticket is supervisor follow-up, not an emergency.';

export function technicianShortName(name?: string): string {
  return String(name ?? "the technician").replace(/\s*\(.*?\)\s*/g, " ").trim() || "the technician";
}

export function ticketConfirmed(t: Ticket): boolean {
  if (["cancelled", "resolved"].includes(t.status)) return false;
  const ack = String(t.ackStatus ?? "");
  if (ack === "accepted" || ack === "en_route") return true;
  return !ack && t.status === "en_route";
}

export function publicAckStatus(t: Ticket): string {
  if (["cancelled", "resolved"].includes(t.status)) return t.status;
  if (ticketConfirmed(t)) return "accepted";
  if (t.ackStatus === "escalated_supervisor") return "escalated";
  return "awaiting_ack";
}

const HI: Record<string, string> = {
  Manjunath: "मंजुनाथ", Farhan: "फ़रहान", Imran: "इमरान", Deepak: "दीपक", Ravi: "रवि",
  Suresh: "सुरेश", Kiran: "किरण", Security: "सुरक्षा टीम", Night: "नाइट सुपरवाइज़र",
};

export function preAckStatement(t: Ticket, hindi = false, mentionEta = true): string {
  const eta = t.etaMin;
  if (["cancelled", "resolved"].includes(t.status)) {
    return hindi ? `टिकट ${t.id} ${t.status === "cancelled" ? "रद्द" : "पूरी"} हो चुकी है।`
      : `Ticket ${t.id} is ${t.status}.`;
  }
  if (t.ackStatus === "escalated_supervisor") {
    if (hindi) return t.priority === "emergency"
      ? `${t.id}: आपातकालीन टिकट — नाइट सुपरवाइज़र को तुरंत अलर्ट किया गया है।`
      : `${t.id}: पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है।`;
    return `Ticket ${t.id} received no technician confirmation and has been passed to the night supervisor for follow-up.`;
  }
  if (!t.technicianName) {
    return hindi ? `मैंने टिकट ${t.id} दर्ज कर दी है — तकनीशियन की पुष्टि का इंतज़ार है।`
      : `I've logged ${t.id} — waiting for confirmation from a technician.`;
  }
  const name = technicianShortName(t.technicianName);
  if (hindi) {
    return `मैंने टिकट ${t.id} दर्ज की है और ${HI[name.split(" ")[0]] ?? name} को सूचित किया है — पुष्टि का इंतज़ार है` +
      (mentionEta && eta ? ` (पुष्टि के बाद सामान्य समय लगभग ${eta} मिनट)।` : "।");
  }
  return `I've logged ${t.id} and alerted ${name} — waiting for confirmation` +
    (mentionEta && eta ? ` (typical ETA ~${eta} min once confirmed).` : ".");
}

const NAMES = "Manjunath|Farhan|Imran|Deepak|Ravi|Suresh|Kiran|Security(?: desk)?|the (?:backup )?(?:technician|plumber|electrician|carpenter)|a (?:backup )?(?:technician|plumber|electrician|carpenter)|backup technician";

const PREMATURE = new RegExp([
  "\\bwill\\s+(?:soon\\s+|also\\s+)?(?:reach|arrive|be\\s+there|come\\s+(?:over|to|by)|be\\s+with\\s+you)",
  "\\b(?:should|shall|could|can|would)\\s+(?:soon\\s+)?(?:reach|arrive)",
  "\\b(?:on|onto)\\s+(?:the|his|her|their|our)\\s+way\\b",
  "\\bheading\\s+(?:over|to|towards|your|there)",
  "\\b(?:has|have|had)\\s+(?:now\\s+|already\\s+)?been\\s+(?:dispatched|sent)",
  "\\b(?:is|are|was|were|being)\\s+(?:now\\s+|already\\s+)?(?:being\\s+)?(?:dispatched|sent)",
  "\\bdispatch(?:ed|ing)\\b",
  "\\b(?:reaching|arriving|coming)\\b",
  "\\b(?:I|we)(?:'ve| have)?\\s+(?:just\\s+|also\\s+)?sent\\b",
  "\\b(?:is|are)\\s+going\\s+to\\s+(?:arrive|reach|come)",
  "\\ben\\s+route\\b",
  "\\bETA\\b(?!\\s*:)\\s*~?\\s*\\d+",
  "\\b(?:in|within)\\s+(?:about\\s+|around\\s+|approximately\\s+)?~?\\d+\\s*(?:min|mins|minutes)\\b",
  "पहुँचेंगे|पहुंचेंगे|पहुँच जाएगा|पहुंच जाएगा|पहुँच जाएगी|पहुंच जाएगी|रास्ते में|रवाना|भेज दिया|भेजे गए हैं|भेज दिए|आ रहे हैं|आ रहा है|आ जाएगी|आएंगे|आएगा|आएगी",
  "\\b(?:aa\\s+rah[ae]|pahunch\\w*|pahuch\\w*|bhej\\s+diya)\\b",
].join("|"), "i");

/** Community facts about deliveries, water or guests are not technician arrival promises. */
function isInformationalFact(sentence: string): boolean {
  return /\b(?:delivery|deliveries|delivery partners?|couriers?|parcels?|visitors?|guests?|water supply|flats normally get water|diesel generator|generator|tanker)\b/i.test(sentence)
    && !new RegExp("\\b(?:" + NAMES + "|technician|plumber|electrician|carpenter)\\b|NB[-\\s]?\\d+", "i").test(sentence);
}

function mentions(sentence: string, t: Ticket): "id" | "name" | undefined {
  if (new RegExp("\\b" + t.id.replace("-", "[-\\s]?") + "\\b", "i").test(sentence)) return "id";
  const name = technicianShortName(t.technicianName);
  if (t.technicianName) {
    const hi = HI[name.split(" ")[0]];
    if (new RegExp("\\b" + name.split(" ")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(sentence)) return "name";
    if (hi && sentence.includes(hi)) return "name";
  }
  return undefined;
}

export function hasPrematurePromise(text: string): boolean {
  // Conditional estimates explicitly tied to acceptance are truthful.
  const unqualified = text.replace(/[’‘]/g, "'")
    .replace(/typical ETA\s*:?\s*~?\s*\d+\s*(?:min|mins|minutes)\s+once\s+(?:accepted|confirmed)/gi, "")
    .replace(/\(पुष्टि के बाद सामान्य समय लगभग \d+ मिनट\)/g, "");
  return PREMATURE.test(unqualified);
}

/**
 * Rewrite every sentence that promises arrival or dispatch unless its own ticket was accepted.
 * Selecting per sentence keeps mixed-status, multi-ticket replies accurate.
 */
export function sanitizePreAckReply(text: string, tickets: Ticket[], preferred?: Ticket, hindi = /[\u0900-\u097F]/.test(text), dedupe?: Set<string>): string {
  if (!text || !tickets.length) return text;
  const open = tickets.filter(t => !["cancelled", "resolved"].includes(t.status));
  const scope = open.length ? open : tickets;
  // Check each item of a multi-ticket status summary against that ticket's own state.
  const summary = text.match(/^You have (\d+) open tickets: ([\s\S]*)$/);
  if (summary) {
    const pieces = summary[2].split(/,\s+(?=NB-\d{3,6}\s*\()|\s+and\s+(?=NB-\d{3,6}\s*\()/);
    const checked = pieces.map(piece => sanitizePreAckReply(piece.trim(), tickets, preferred, hindi));
    if (checked.every((c, i) => c === pieces[i].trim())) return text;
    const cleaned = checked.map((c, i) => i < checked.length - 1 ? c.replace(/[.]$/, "") : c.replace(/[.]$/, ""));
    const joined = cleaned.length > 1 ? cleaned.slice(0, -1).join(", ") + " and " + cleaned[cleaned.length - 1] : cleaned[0];
    return "You have " + summary[1] + " open tickets: " + joined + ".";
  }
  const sentences = text.match(/[^.!?।]+(?:[.!?।]+|$)|[.!?।]+/g) ?? [text];
  const seen = dedupe ?? new Set<string>();
  let changed = false;
  const result: string[] = [];
  let previousTicket: Ticket | undefined;

  for (const sentence of sentences) {
    const byId = tickets.filter(t => mentions(sentence, t) === "id");
    const byName = tickets.filter(t => !["cancelled", "resolved"].includes(t.status) && mentions(sentence, t) === "name");
    let targets = byId.length ? byId : byName.length ? byName : [];
    if (!targets.length && previousTicket && /\b(?:he|she|they)\b|वे |वह /i.test(sentence)) targets = [previousTicket];
    if (!targets.length) {
      if (preferred && tickets.some(t => t.id === preferred.id)) targets = [preferred];
      else targets = [scope[0]];
    }
    if (byId.length || byName.length) previousTicket = targets[0];

    if (!hasPrematurePromise(sentence) || isInformationalFact(sentence)) {
      result.push(sentence);
      continue;
    }
    // A caller-facing instruction such as "send a photo" is not a dispatch promise.
    const unconfirmed = targets.filter(t => !ticketConfirmed(t));
    if (!unconfirmed.length) {
      result.push(sentence);
      continue;
    }
    // Ignore generic negative statements like "No technician will be sent" only if they contain no other promise.
    if (/^\s*(?:no technician will be sent for it|no technician has been dispatched)[.!]?\s*$/i.test(sentence)) {
      result.push(sentence);
      continue;
    }

    changed = true;
    // Preserve a leading safety instruction when the same sentence also contains a dispatch promise.
    let preserved = "";
    const clauses = sentence.split(/([,;]\s+|\s+[—–]\s+)/);
    if (clauses.length > 2) {
      const first = clauses[0].trim();
      if (/^(?:please|don'?t|do not|stay|leave|move|keep|call|avoid|step|turn|use|open)\b/i.test(first)
          && !hasPrematurePromise(first)) preserved = first + ". ";
    }
    for (const t of targets) {
      if (ticketConfirmed(t)) {
        const key = t.id + ":accepted";
        if (!seen.has(key)) {
          seen.add(key);
          result.push(` ${preserved}${hindi
            ? `${t.id}: ${HI[technicianShortName(t.technicianName).split(" ")[0]] ?? technicianShortName(t.technicianName)} — पुष्टि हो चुकी है, रास्ते में हैं।`
            : `${technicianShortName(t.technicianName)} accepted ${t.id} and is on the way, ETA ${t.etaMin ?? 20} minutes.`} `);
          preserved = "";
        }
        continue;
      }
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const etaMention = /\d+\s*(?:min|mins|minutes|मिनट)|\bETA\b|\b(?:five|ten|fifteen|twenty|thirty)\s+minutes/i.test(sentence);
      result.push(" " + preserved + preAckStatement(t, hindi, etaMention) + " ");
      preserved = "";
    }
  }
  if (!changed) return text;
  for (let i = 1; i < result.length; i++) {
    const previous = result.slice(0, i).join(" ");
    const m = result[i].match(/^\s*I've logged (NB-\d+) and alerted /);
    if (m && previous.includes(m[1])) result[i] = result[i].replace(m[0], " I've alerted ");
  }
  const joined = result.map(s => s.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return joined;
}
