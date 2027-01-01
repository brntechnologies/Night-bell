// Lakeview Residency community knowledge, loaded once at startup and cached in memory.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface KnowledgeTopic {
  id: string;
  title: string;
  section: string;
  keywords: string[];
  answerEn: string;
  answerHi: string;
  details: string;
}
export interface KnowledgeSection {
  id: string;
  title: string;
  content: string;
  topics: KnowledgeTopic[];
}
export interface KnowledgeBase {
  path: string;
  markdown: string;
  sections: KnowledgeSection[];
  topics: KnowledgeTopic[];
}
export interface KnowledgeMatch {
  topic: KnowledgeTopic;
  score: number;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function normalizeQuery(text: string): string {
  return text.toLowerCase().replace(/[’']/g, "")
    .replace(/wi[\s-]?fi/g, "wifi")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ").trim();
}

export function parseKnowledge(markdown: string, source = "knowledge"): KnowledgeBase {
  if (!markdown.trim()) throw new Error("Knowledge file is empty: " + source);
  const sections: KnowledgeSection[] = [];
  const topics: KnowledgeTopic[] = [];
  let section: KnowledgeSection | undefined;
  let topic: KnowledgeTopic | undefined;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("## ")) {
      const title = line.slice(3).trim();
      section = { id: slug(title), title, content: "", topics: [] };
      sections.push(section);
      topic = undefined;
      continue;
    }
    if (!section) continue;
    section.content += line + "\n";
    if (line.startsWith("### ")) {
      const title = line.slice(4).trim();
      topic = { id: slug(title), title, section: section.title, keywords: [], answerEn: "", answerHi: "", details: "" };
      section.topics.push(topic);
      topics.push(topic);
      continue;
    }
    if (!topic) continue;
    const m = /^- (id|keywords|answer-en|answer-hi|details):\s*(.*)$/.exec(line);
    if (!m) {
      if (line.trim()) topic.details += (topic.details ? "\n" : "") + line.trim();
      continue;
    }
    const value = m[2].trim();
    if (m[1] === "id") topic.id = value;
    else if (m[1] === "keywords") topic.keywords = value.split(",").map(normalizeQuery).filter(Boolean);
    else if (m[1] === "answer-en") topic.answerEn = value;
    else if (m[1] === "answer-hi") topic.answerHi = value;
    else topic.details += (topic.details ? "\n" : "") + value;
  }
  if (!sections.length || !topics.length) throw new Error("Knowledge file has no structured sections: " + source);
  const ids = new Set<string>();
  for (const t of topics) {
    if (ids.has(t.id)) throw new Error("Duplicate knowledge topic: " + t.id);
    ids.add(t.id);
    if (!t.answerEn) throw new Error("Knowledge topic has no answer: " + t.id);
  }
  for (const s of sections) s.content = s.content.trim();
  return { path: source, markdown, sections, topics };
}

let cached: KnowledgeBase | undefined;

export function loadKnowledge(): KnowledgeBase {
  if (cached) return cached;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.NIGHTBELL_KNOWLEDGE_PATH,
    path.resolve(here, "../knowledge/lakeview-residency.md"),
    path.resolve(process.cwd(), "knowledge/lakeview-residency.md"),
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) throw new Error("Lakeview Residency knowledge file not found (knowledge/lakeview-residency.md).");
  cached = parseKnowledge(fs.readFileSync(found, "utf8"), found);
  return cached;
}

export function getKnowledgeSection(idOrTitle: string): KnowledgeSection | undefined {
  const key = slug(idOrTitle);
  return loadKnowledge().sections.find(s => s.id === key);
}

export function knowledgeAnswer(topic: KnowledgeTopic, hindi = false): string {
  return hindi && topic.answerHi ? topic.answerHi : topic.answerEn;
}

/**
 * Community knowledge for grounding the language model.
 * compact: drops the offline lookup keywords and ids (the model does not need them) and the Hindi
 * answers (the model writes Hindi itself from the English facts) so the prompt fits small
 * per-minute token budgets such as Groq's free tier.
 */
export function knowledgePrompt(opts: { compact?: boolean } = {}): string {
  const kb = loadKnowledge();
  const markdown = opts.compact
    ? kb.markdown.split(/\r?\n/).filter(l => !/^- (keywords|id|answer-hi):/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n")
    : kb.markdown;
  return [
    "LAKEVIEW RESIDENCY COMMUNITY KNOWLEDGE",
    "Use the following community knowledge as the source of truth for community facts. Never invent community schedules, fees or policies; if something is not covered, say you don't have that information and offer to put the caller in touch with the night supervisor or association office.",
    markdown,
    "END OF COMMUNITY KNOWLEDGE",
  ].join("\n\n");
}


/** Compact quick-facts card (~260 tokens) always included in per-turn prompts. */
export const QUICK_FACTS = [
  "LAKEVIEW RESIDENCY QUICK FACTS:",
  "- Location & layout: Bellandur (off Outer Ring Road), Bengaluru. 3 towers (Blocks A, B, C), 14 floors each, 168 flats; clubhouse & RWA office beside central garden.",
  "- Desk & office hours: NightBell night desk 9 PM-7 AM; RWA / estate office 9:30 AM-6:30 PM Mon-Sat (closed Sun); daytime maintenance booking 8 AM-8 PM.",
  "- Quiet hours: 10 PM-7 AM (night security can speak discreetly with noisy neighbours).",
  "- Amenities: Gym 6 AM-10 PM daily; swimming pool 6-9 AM & 4-8 PM; clubhouse/play area/walking track/badminton court open daily.",
  "- Gates, MyGate & deliveries: Visitors/cabs/deliveries approved via MyGate or intercom (dial 9 for security). After 10 PM, Swiggy/Zomato/parcels are collected at the main gate and security calls the resident.",
  "- Utilities: DG backup starts in 10-15s on power cut; overhead tank refill 5-7 AM & 4-6 PM; waste pickup 7-10 AM; EV charging in Basement B1 near Block B lift (up to 4 hrs).",
  "- Night crew on shift: Manjunath (plumbing), Imran (electrical), Ravi (carpentry/locks), Kiran (lift), plus Night Supervisor for escalations.",
  "- Lockout rule: Technician and security desk must verify caller's photo ID against the resident registry before unlocking any door.",
  "- Emergency numbers: Fire 101, Ambulance 108, Police/All-in-one 112. Nearest 24x7 hospitals: Manipal Hospital (Old Airport Rd) & Sakra World Hospital (ORR).",
].join("\n");

/**
 * Compact per-turn community knowledge for small TPM budgets (e.g., Groq free tier 8,000 TPM).
 * Always includes QUICK_FACTS plus only the top matching knowledge topics for the caller's recent turns.
 */
export function relevantKnowledgePrompt(userText: string, maxTopics = 4): string {
  const matches = lookupKnowledge(userText, maxTopics).slice(0, maxTopics);
  const topicBlocks = matches.map(({ topic }) => {
    const firstDetail = topic.details ? topic.details.split(/\r?\n/)[0]?.trim() : "";
    const detail = firstDetail && firstDetail.length <= 160 ? " " + firstDetail : "";
    return `- ${topic.title}: ${topic.answerEn}${detail}`;
  });
  const parts = [
    "LAKEVIEW RESIDENCY COMMUNITY KNOWLEDGE",
    "Use these facts as the source of truth. Never invent schedules, fees or policies; if something is not covered, say so politely and offer to connect the caller with the night supervisor or estate office.",
    QUICK_FACTS,
  ];
  if (topicBlocks.length) {
    parts.push("RELEVANT TOPICS FOR THIS TURN:\n" + topicBlocks.join("\n\n"));
  }
  parts.push("END OF COMMUNITY KNOWLEDGE");
  return parts.join("\n\n");
}

/** Remove descriptions of accumulated water, which do not refer to the swimming amenity. */
export function removeWaterAccumulation(text: string): string {
  const accumulation = /\b(?:pools?\s+of\s+(?:(?:standing|dirty|stagnant)\s+)?(?:water|rainwater)|water\s+(?:(?:is|was|has\s+been|keeps|started|starts)\s+)?pool(?:s|ing|ed)?(?:\s+up)?|pool(?:s|ing|ed)?\s+(?:on|near|under|underneath|in|inside|around|below|beside|outside)|pool(?:ing|ed)|puddles?)\b|पानी का पूल/gi;
  return text.replace(accumulation, (match, offset: number, whole: string) => {
    const rest = whole.slice(offset + match.length);
    // "pool on Sunday" and "pool in the morning" ask about the amenity schedule.
    if (/\b(?:on|in)$/i.test(match)
        && /^\s+(?:the\s+)?(?:sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|weekends?|weekdays?|mornings?|evenings?|afternoons?|holidays?)\b/i.test(rest)) return match;
    // An explicitly named swimming pool remains the amenity.
    if (/^pool/i.test(match) && !/^pools?\s+of\b/i.test(match)
        && /\bswimming\s+$/i.test(whole.slice(0, offset))) return match;
    return " ";
  });
}

export function mentionsSwimmingPool(text: string): boolean {
  return /\bpools?\b|पूल/i.test(removeWaterAccumulation(text));
}

/** A secondary clause must request information; a status report never adds a community answer. */
export function isSecondaryInformationRequest(text: string): boolean {
  const raw = informationalRemainder(text.replace(/[’‘]/g, "'"));
  const cleaned = removeWaterAccumulation(raw).replace(/\s+/g, " ").trim();
  const q = normalizeQuery(cleaned);
  if (!q) return false;

  const question = /[?？؟]/.test(cleaned)
    || /^(?:please\s+)?(?:what|whats|when|where|which|who|why|how|can|could|may|is|are|do|does|will|would|should|any)\b/.test(q)
    || /\b(?:what time|when does|when is|where is|tell me|let me know|want to know|wanted to know|would like to know|wondering|asking|kab|kya|kahan|kaise|kitne|kitni|batao|bataiye|bata do)\b/.test(q)
    || /क्या|कब|कहाँ|कहां|कैसे|कितने|कितना|बताइए|बताओ|बताएं|कौन/.test(cleaned);

  // Declarative status reports do not request information.
  const declarative = /\b(?:is|was|are|were|has|have|had|went|saw|seen|visited|cleaned|gone|finished|stopped|fixed|dried|remains|remained|still|there)\b/.test(q);
  const maintenance = /\b(?:leak\w*|dripp?\w*|damp\w*|seepage|puddles?|pooling|overflow\w*|flood\w*|broken|wet)\b|लीक|टूट/i.test(raw)
    || removeWaterAccumulation(raw) !== raw;

  if (question) {
    // "Is there still a leak..." is a maintenance statement/question, but other explicit
    // information questions can share its clause only when they ask for community details.
    if (maintenance && !/\b(?:what time|when|where|hours|timings?|schedule|tell me|swimming|open|close|kab|kya|kahan)\b|कब|समय|तैर/i.test(cleaned)
        && !mentionsSwimmingPool(cleaned)) {
      return lookupKnowledge(cleaned, 1).some(m => !["amenities", "amenity-timings"].includes(m.topic.id))
        && /^(?:what|when|where|which|who|how|tell me)\b/.test(q);
    }
    return true;
  }
  if (maintenance || declarative) return false;

  if (/\b(?:hours|timings?|time|schedule|opens?|opening|closes?|closing|rules|polic(?:y|ies)|info|information|details|contact|number|location|nearby|allowed|fees?|charges?|samay)\b|समय|टाइमिंग/i.test(q)) return true;
  if (mentionsSwimmingPool(cleaned)) return true;

  // Short noun-phrase requests from speech recognition, without punctuation.
  const filler = new Set("the a an please my our your for on at of to in sunday sundays monday monday s weekend weekends today tonight tomorrow morning evening".split(" "));
  const meaningful = q.split(" ").filter(w => w && !filler.has(w));
  if (meaningful.length && meaningful.length <= 3) {
    return lookupKnowledge(cleaned, 1).some(m => m.topic.keywords.some(kw => {
      const phrase = meaningful.join(" ");
      return phrase === kw || (meaningful.length <= 2 && phrase.includes(kw));
    }));
  }
  return false;
}

function contains(haystack: string, phrase: string): boolean {
  return (" " + haystack + " ").includes(" " + phrase + " ");
}

const STOP = new Set("a an the is are was were be to of in on at for and or do does did i we you my our your it this that with about me can how what when where which who please tell give need want any there their his her its from as by if so then will would could should have has just now tonight today know much many".split(" "));

/** Lightweight keyword lookup. Longer matching phrases score higher than single generic words. */
export function lookupKnowledge(text: string, limit = 3): KnowledgeMatch[] {
  const q = normalizeQuery(text);
  if (!q) return [];
  if (/\b(?:wifi\s+password|clubhouse\s+wifi|agm\s+date|next\s+agm)\b/.test(q)) return [];
  const matches: KnowledgeMatch[] = [];
  for (const topic of loadKnowledge().topics) {
    let score = 0;
    const found: string[] = [];
    const topicQuery = ["amenities", "amenity-timings"].includes(topic.id)
      ? normalizeQuery(removeWaterAccumulation(text)) : q;
    const keywords = [...topic.keywords].sort((a, b) => b.length - a.length);
    for (const k of keywords) {
      if (!contains(topicQuery, k)) continue;
      // Avoid counting a short keyword already covered by a longer matching phrase.
      if (found.some(f => contains(f, k))) continue;
      found.push(k);
      score += k.split(" ").length > 1 ? 3 + Math.min(3, k.split(" ").length - 1) : 3;
    }
    if (score) {
      const titleWords = normalizeQuery(topic.title).split(" ").filter(w => w.length > 2 && !STOP.has(w));
      for (const w of titleWords) if (contains(topicQuery, w)) score += 0.5;
      matches.push({ topic, score });
    }
  }
  return matches.sort((a, b) => b.score - a.score);
}

const QUESTION = /^(?:(?:hi|hello|hey|namaste|sorry|excuse me|ok|okay|also|and|so|just|um|uh)\s+)*(?:what|whats|when|where|which|who|whom|why|how|can|could|may|is|are|am|do|does|did|will|would|should|shall|any chance|tell me|i want to know|i wanted to know|id like to know|i would like to know|i was wondering|wondering|just wondering|do you know|know anything)\b|\b(?:tell me about|tell me|want to know|wanted to know|wondering|curious about|what are|what is|when is|when does|when do|where is|where can|how do|how does|how can|rules|policy|timings)\b|\b(?:kab|kya|kahan|kaise|kitne|kitna|batao|bataiye|bata do)\b|क्या|कब|कहाँ|कहां|कैसे|कितने|कितना|बताइए|बताओ|बताएं|कौन/;

/** Clear reports of a fault or explicit requests for a technician keep the normal dispatch path. */
const FAULT_OR_REQUEST = /\b(?:leak\w*|dripp?\w*|damp\w*|seepage|broken|broke|jammed|burst|overflow\w*|not working|doesnt work|dont work|isnt working|arent working|stopped working|stopped|not cooling|isnt cooling|no hot water|not heating|no water|no electricity|power cut|power outage|power trip|tripped|blackout|flicker\w*|clogged|blocked drain|send (?:me |someone|somebody|a|the)|please send|dispatch|need (?:a |an )?(?:plumber|electrician|carpenter|technician)|fix (?:my|it|the)|repair (?:my|it|the)|locked out|lost my keys?|can you help me fix|nahi|nahin|band ho)\b|लीक|टूट|खराब|नहीं आ रहा|नहीं चल|काम नहीं|भेज|दिक्कत हो रही/;

/** Generic problem statements such as "my water is cold" should not be swallowed by an FAQ match. */
const PROBLEM = /\b(?:problem|issue|trouble|fault|faulty|smell|smells|noisy|noise complaint|urgent|asap|immediately|emergency)\b|समस्या|परेशानी/;

/**
 * Informational community question for the offline engine or the LLM.
 * Safety checks always run before this; callers must never pass an active emergency here.
 */
export function communityQuestion(text: string): KnowledgeMatch | undefined {
  // Minor appliance or connectivity complaints get safe troubleshooting advice when no dispatch trade applies.
  const minor = normalizeQuery(text);
  const minorMatch = lookupKnowledge(text, 1)[0];
  if (minorMatch && ["air-conditioning", "wifi", "intercom"].includes(minorMatch.topic.id)
      && /\b(?:not|isnt|arent|doesnt|stopped|no|slow|off)\b|नहीं|नही/.test(minor)
      && !/\b(?:send|dispatch|leak\w*|broken|spark\w*|burn\w*|ticket)\b/.test(minor)
      && !/\b(?:door|water|power|electric\w*|switch\w*|socket\w*)\b/.test(minor)) {
    return minorMatch;
  }

  const q = normalizeQuery(text);
  if (!q || q.length > 600) return undefined;
  // Existing ticket status questions stay with the status handler.
  if (/\b(?:ticket|tickets|nb ?\d+|technician status)\b|टिकट/.test(q)) return undefined;
  const isQuestion = text.includes("?") || text.includes("؟") || QUESTION.test(q);
  if (/\b(?:wi[\s-]?fi\s+password|clubhouse\s+wi[\s-]?fi|agm\s+date|next\s+agm)\b/i.test(q)) return undefined;
  const matches = lookupKnowledge(text, 1);
  const best = matches[0];
  if (!best || best.score < 3) return undefined;
  if (best.topic.id === "emergency-numbers" && isQuestion) return best;

  // Troubleshooting questions are informational even if they mention a mild symptom.
  const troubleshooting = ["air-conditioning", "geyser", "wifi", "intercom"].includes(best.topic.id)
    && /^(?:how (?:do|can|should|could) i|how to|what (?:can|should) i (?:do|try)|any tips|tips|troubleshooting)\b/.test(q);

  const safetyFault = /\b(?:leak\w*|dripp?\w*|damp\w*|seepage|broken|jammed|burst|overflow\w*|send|dispatch)\b/.test(q);
  if (!troubleshooting && FAULT_OR_REQUEST.test(q)) {
    // "What is the DG backup timing when power cuts happen?" is still a question about policy.
    const policyAboutOutage = best.topic.id === "dg-backup"
      && /\b(?:dg|diesel|generator|backup|बैकअप|जेनरेटर|जनरेटर|डीजी)\b/.test(q)
      && isQuestion && !safetyFault
      && !/\b(?:my|our) (?:flat |house |home )?(?:power|electricity)\b/.test(q);
    if (!policyAboutOutage) return undefined;
  }
  if (troubleshooting && safetyFault) return undefined;
  if (PROBLEM.test(q) && !troubleshooting) {
    // A question like "What are the rules if my neighbour plays loud music?" remains informational.
    if (!(best.topic.id === "quiet-hours" && isQuestion && /\b(?:rules|hours|timings|policy)\b/.test(q))) return undefined;
  }

  // v28: a rattling / wobbling appliance (ceiling fan, fridge, washing machine, AC) is a maintenance fault,
  // not a neighbour noise complaint, even when the caller asks whether someone can look at it tomorrow.
  if (["noise-complaint", "quiet-hours"].includes(best.topic.id)
      && /\b(?:fans?|fridge|refrigerator|washing\s+machine|a\.?c|air\s+conditioner|motor|pump|exhaust|cooler|geyser|lift|elevator)\b/.test(q)
      && /\b(?:rattl\w*|wobbl\w*|vibrat\w*|grind\w*|buzz\w*|humm\w*|squeak\w*|shak\w*|making\s+(?:a\s+)?(?:loud\s+)?noise)\b/.test(q)
      && !/\b(?:neighbou?rs?|padosi|upstairs|downstairs|next\s+door|party|music)\b|पड़ोस/.test(q)) {
    return undefined;
  }
  if (isQuestion) return best;
  // Short topic-only utterances: "quiet hours", "EV charging", "water tank schedule".
  const words = q.split(" ").filter(w => !STOP.has(w));
  if (words.length <= 5 && best.score >= 4) return best;
  return undefined;
}

/** Remove filler from a clause left after negated hazards were suppressed. */
export function informationalRemainder(text: string): string {
  return text.trim()
    .replace(/^(?:[\s,.!?;:+-]|\b(?:and|but|also|just|only|sirf|bas)\b\s*)+/i, "")
    .replace(/^(?:(?:i\s+am|i'm|i\s+was|we\s+are|we're)\s+)?(?:(?:just|only)\s+)?(?:asking|wondering|enquiring|inquiring|calling\s+to\s+ask)(?:\s+(?:about|if|whether))?\s*/i, "")
    .replace(/^(?:sirf|bas)\s+/i, "")
    .replace(/\s*(?:पूछ रहा हूँ|पूछ रही हूँ|पूछना था)\s*$/u, "")
    .trim();
}

/** Recognise a community topic even when phrased as a short noun phrase. */
export function topicQuestion(text: string): KnowledgeMatch | undefined {
  const cleaned = informationalRemainder(text);
  if (!cleaned) return undefined;
  const direct = communityQuestion(cleaned);
  if (direct) return direct;
  if (mentionsSwimmingPool(cleaned) && !/\b(?:leak\w*|broken|dirty|flood\w*)\b/i.test(cleaned)) {
    const pool = loadKnowledge().topics.find(t => t.id === "amenities");
    if (pool) return { topic: pool, score: 3 };
  }
  if (removeWaterAccumulation(cleaned) !== cleaned && !mentionsSwimmingPool(cleaned)
      && !lookupKnowledge(cleaned, 1).length) return undefined;
  // Treat the remainder as a question while retaining the normal fault/dispatch exclusions.
  return communityQuestion(cleaned.replace(/[.!\s]+$/, "") + "?");
}

/** Concise answer for a single community topic, making the requested day explicit when relevant. */
export function conciseKnowledgeAnswer(topic: KnowledgeTopic, question: string, hindi = false): string {
  const pool = mentionsSwimmingPool(question);
  const gym = /\bgym\b|जिम/i.test(question);
  if (["amenities", "amenity-timings"].includes(topic.id) && pool && !gym) {
    const sunday = /\bsundays?\b|रविवार/i.test(question);
    if (hindi) return (sunday ? "रविवार को " : "") + "पूल सुबह 6 से 9 बजे और शाम 4 से 8 बजे तक खुला रहता है।";
    return (sunday ? "On Sundays, the" : "The") + " swimming pool is open from 6 to 9 AM and 4 to 8 PM.";
  }
  if (["amenities", "amenity-timings"].includes(topic.id) && gym && !pool) {
    return hindi ? "जिम रोज़ सुबह 6 से रात 10 बजे तक खुला रहता है।" : "The gym is open from 6 AM to 10 PM daily.";
  }
  return knowledgeAnswer(topic, hindi);
}

const ACTION_CLAUSE = /\b(?:cancel\w*|status|update|any news|fixed it|resolved|no longer needed|no thanks|no thank you|leave it|not now|don'?t log)\b|रद्द|स्टेटस|स्थिति/i;

/**
 * Find informational questions attached to a deterministic action.
 * The action clause itself is excluded so words describing the ticket do not trigger extra answers.
 */
export function secondaryKnowledgeQuestions(text: string): { match: KnowledgeMatch; text: string }[] {
  // Keep question marks attached to the clause they belong to.
  const clauses = text.replace(/[’‘]/g, "'")
    .split(/([?？؟]|[+;,.!।\n]+|\s+(?:and also|and|also|but|plus|aur|as well as)\s+|\s+(?:और|साथ ही|लेकिन)\s+)/i)
    .reduce<string[]>((acc, piece, i) => {
      if (i % 2 === 0) {
        if (piece.trim()) acc.push(piece.trim());
      } else if (/^[?？؟]$/.test(piece) && acc.length && !acc[acc.length - 1].endsWith("?")) {
        acc[acc.length - 1] += "?";
      }
      return acc;
    }, []);

  const parts: string[] = [];
  for (const clause of clauses) {
    const action = ACTION_CLAUSE.test(clause);
    if (!action) {
      if (clauses.length > 1) parts.push(clause);
      continue;
    }
    // Unpunctuated compound: "Cancel NB-9999 what time does the pool open?"
    const embedded = clause.replace(/\?$/, "").search(/\b(?:what|when|where|which|tell me|only asking|just asking)\b|\b(?:swimming\s+pool|pool|gym|rwa|swiggy|mygate)\b|पूल/i);
    if (embedded > 0) {
      const prefix = clause.slice(0, embedded);
      const suffix = clause.slice(embedded);
      if (ACTION_CLAUSE.test(prefix) && !/^(?:what|when|where|which)\b/i.test(clause)) {
        // "What is the status..." starts with a question word, so embedded is zero or belongs to the status question.
        if (!/\b(?:pool|gym)\b/i.test(prefix)) parts.push(suffix);
      }
    }
  }

  const result: { match: KnowledgeMatch; text: string }[] = [];
  for (const part of parts) {
    if (/^(?:no|no thanks|nah|nope|yes|yeah|please|thanks|thank you)[?]?$/i.test(part)) continue;
    if (!isSecondaryInformationRequest(part)) continue;
    if (/\b(?:wi[\s-]?fi\s+password|clubhouse\s+wi[\s-]?fi|agm\s+date|next\s+agm)\b/i.test(part)) continue;
    if (/\b(?:ticket|tickets|nb[\s-]?\d+)\b|टिकट/i.test(part)) continue;
    const m = topicQuestion(part);
    if (!m) continue;
    // Ignore generic words that commonly continue an action ("cancel it, it's in the basement").
    const key = mentionsSwimmingPool(part) ? "pool" : /\bgym\b|जिम/i.test(part) ? "gym" : m.topic.id;
    const duplicate = result.some(r => {
      const rk = mentionsSwimmingPool(r.text) ? "pool" : /\bgym\b|जिम/i.test(r.text) ? "gym" : r.match.topic.id;
      return rk === key;
    });
    const cleanPart = part.replace(/\?+$/, "").trim();
    if (!duplicate) result.push({ match: m, text: /\bsundays?\b|रविवार/i.test(text) && !/\bsundays?\b|रविवार/i.test(cleanPart) ? cleanPart + " Sunday" : cleanPart });
  }
  return result.slice(0, 3);
}

// Load during module initialisation so a missing or malformed file fails at server startup.
loadKnowledge();
