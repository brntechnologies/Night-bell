// Deterministic life-safety detector. This runs on EVERY caller utterance before the LLM,
// so a gas leak or a person trapped in a lift is never left to model judgement alone.
import type { Trade } from "./store.ts";

export interface SafetyHit {
  flag: string;
  label: string;
  advice: string;
  notify: string[];
}

const RULES: { flag: string; label: string; re: RegExp; advice: string; notify: string[] }[] = [
  {
    flag: "crisis",
    label: "Personal crisis",
    re: /\b(?:(?:want(?:ing)?\s+to|going\s+to|might|will|could|may)\s+)?(?:hurt(?:ing)?\s+myself|harm(?:ing)?\s+myself|kill(?:ing)?\s+myself|suicid\w*|end(?:ing)?\s+my\s+(?:own\s+)?life|take\s+my\s+(?:own\s+)?life|self[\s-]*harm\w*|cut(?:ting)?\s+myself)|\b(?:don't|do\s+not)\s+want\s+to\s+live\b|\b(?:mar\s*jana\s+chaht\w*|marna\s+chaht\w*|khudkushi|khud\s+ko\s+(?:maar|nuksan|hurt)\w*|apni\s+jaan\s+le\w*)\b|आत्महत्या|खुदकुशी|ख़ुदकुशी|मरना\s*चाहत|खुद\s*को\s*(?:नुकसान|मार)/iu,
    advice: "I'm really sorry you're going through this, and I'm glad you told me. You don't have to face this alone. Please call Tele-MANAS now at 14416 or 1-800-891-4416, or Kiran at 1800-599-0019. These are free, and a trained person will listen. If you might act on these thoughts or are in immediate danger, call 112 right away. If you can, reach out to someone you trust and stay with them. I'm here with you.",
    notify: ["Night supervisor", "Security desk"],
  },
  {
    flag: "gas",
    label: "Possible gas leak",
    re: /\b(gas|lpg|cylinder\s*leak\w*|gas\s*(?:ki\s*)?(?:badb[uo]\w*|gandh\w*)|(?:badb[uo]\w*|gandh\w*)\s*(?:of\s*)?gas|gas\s*(?:aa|nikal)\s*rah[ia]\w*|gas\s*leak\w*|smell\w*\s+(?:of|like)\s+gas|gas\s+smell\w*)\b|(?<!\b(?:kachre|kachra|garbage|drain|naali|sewage|jalne|jal|burning|burnt|burned)\s)(?<!\b(?:kachre|kachra|garbage|drain|naali|sewage|jalne|jal|burning|burnt)\s(?:ki|ka|ke)\s)\b(?:badb[uo]\w*|gandh\w*)\b(?!\s+(?:of\s+)?(?:garbage|kachra|kachre|drain|naali|sewage))/i,
    advice: "Please don't switch any lights or appliances on or off, open the windows, and step outside the flat. Then call 112 or 1906, the LPG gas leak helpline.",
    notify: ["Night supervisor", "Security desk", "Gas emergency line"],
  },
  {
    flag: "fire",
    label: "Fire or smoke",
    re: /\b(fire\w*|smok\w*|burning\s*smell|flam\w*|aag|aag\s*lag\w*|dhua\w*|dhuen|dhuwa\w*|jal\w*\s+(?:raha|rahi|rahe|ki\s+(?:badb[uo]\w*|gandh\w*))|jal\s*rah[aie]\w*|jalne\s*ki\s*(?:badb[uo]\w*|gandh\w*))\b/i,
    advice: "Please get everyone out of the flat and use the stairs, not the lift. Call 101 for Fire or 112 for emergencies.",
    notify: ["Night supervisor", "Security desk", "Fire services liaison"],
  },
  {
    flag: "electrical_hazard",
    label: "Electrical hazard",
    // Genuine hazard context only. The bare word "wiring" ("a question about the wiring", "wiring looks old") is a routine electrical query, not a life-safety emergency.
    re: /\b(sparks?|sparking|electric(?:al)?\s*shock|shocked|short\s*circuit(?:ed|ing)?|exposed\s*(?:live\s*)?wir(?:e|es|ing)|live\s*wir(?:e|es|ing)|wir(?:e|es|ing)\s+(?:is\s+|are\s+)?exposed)\b|\b(?:wir(?:e|es|ing)|switch(?:es|board)?|socket|electric\w*)\b[^.]*\b(?:melting|melted|smoking|smoke|burning|on\s*fire|catching\s*fire|spark\w*)\b|\b(?:melting|melted|smoking|burning)\b[^.]*\b(?:wir(?:e|es|ing)|switch(?:es|board)?|socket)\b|\b(water|paani|pani|leak\w*|dripping)\b[^.]*\b(lights?|switch(?:es|board)?|sockets?|wiring|electric\w*|fans?)\b|\b(lights?|switch(?:es|board)?|sockets?|wiring|electric\w*|fans?)\b[^.]*\b(water|paani|pani|leak\w*|dripping)\b/i,
    advice: "Please stay away from the switchboard and don't touch any switches. If the main MCB is safe to reach, switch it off.",
    notify: ["Night supervisor", "On-shift electrician"],
  },
  {
    flag: "lift_entrapment",
    label: "Person trapped in lift",
    re: /\b(stuck|trapped|pha?n?[sn]\w*|atak\w*)\b[^.]*\b(lift|elevator)\b|\b(lift|elevator)\b[^.]*\b(stuck|trapped|phas\w*|phans\w*|fans\w*|atak\w*)\b|\b(?:lift|elevator)\s+(?:band|ruk)\w*\b/i,
    advice: "Please stay calm, don't try to force the doors, and use the lift alarm button.",
    notify: ["Night supervisor", "Lift vendor", "Security desk"],
  },
  {
    flag: "medical",
    label: "Medical emergency",
    re: /\b(chest\s*pain|unconscious|not\s*breathing|(?:isn'?t|is\s+not|ain'?t|wasn'?t|stopped)\s+breathing|no\s+breath(?:ing)?|heart\s*attack|collapsed|severe\s+bleeding|heavy\s+bleeding|bleeding\s+(?:heavily|badly|a\s+lot)|medical\s+emergency|behosh|behos\w*|saans\s+nahi[n]?\s+(?:aa|le)\s*rah\w*|saans\s+nahi[n]?\s+aa\s+rahi|stroke|facial\s+droop\w*|face\s+(?:is\s+)?droop\w*|slurr\w*\s+speech|(?:can\'?t|cannot|unable\s+to)\s+(?:feel|move)\s+(?:my\s+|his\s+|her\s+|the\s+)?(?:left\s+|right\s+|one\s+)?(?:arm|leg|side|hand)|(?:arm|leg|side|face)\s+(?:has\s+gone|is|feels?)\s+numb|numb\w*\s+(?:in\s+)?(?:my\s+|his\s+|her\s+)?(?:left|right)\s+(?:arm|leg|side)|(?:difficulty|trouble|problem|problems)\s+(?:in\s+)?breathing|breathing\s+(?:difficulty|problem|trouble)|saans\s+lene\s+(?:mein|me)\s+(?:dikkat|takl[ie]+f|pareshani|problem)|saans\s+(?:phool|chad)\w*|oxygen\s+(?:level\s+)?(?:gir|drop|falling|low)\w*|oxygen\s+gir\s*rah\w*)\b|बेहोश|साँस\s*नहीं|सांस\s*नहीं|लकवा|सांस\s*लेने\s*में\s*(?:दिक्कत|तकलीफ|तकलीफ़)/i,
    advice: "Please call 108 for an ambulance or 112 for the national emergency right now. Please stay with them until help arrives.",
    notify: ["Night supervisor", "Security desk"],
  },
  {
    flag: "vulnerable_lockout",
    label: "Emergency lockout with a vulnerable person or hazard inside",
    re: /(?!)/,
    advice: "Please stay calm and stay by the door. If someone is inside, keep talking to them through the door and tell them to stay away from the stove, gas and switches. If the person locked out is unwell, dizzy or needs oxygen or medicine, call 108 or 112 now. Please confirm your flat number.",
    notify: ["Night supervisor", "Security desk", "Emergency locksmith"],
  },
  {
    flag: "structural",
    label: "Structural collapse hazard",
    re: /\b(?:(?:ceilings?|walls?|roofs?|balcon(?:y|ies)|slabs?|beams?|pillars?|false\s+ceiling)\b[^.!?;,]{0,30}\b(?:collaps\w*|caving\s+in|caved\s+in|falling\s+(?:down|apart)|crumbling|giving\s+way|crack(?:ing)?\s+apart)|(?:collaps\w*|crumbling)\s+(?:ceilings?|walls?|roofs?|balcon(?:y|ies))|plaster\b[^.!?;,]{0,25}\b(?:fall\w*|fell|collaps\w*|coming\s+down|dropping)|falling\s+plaster|(?:chhat|chat|chhath|deewar|diwar|palk?a|palastar|plaster)\s+(?:\w+\s+){0,2}(?:gir\w*|dhah\w*|toot\w*|tut\w*))\b|छत\s*(?:गिर|ढह)|दीवार\s*(?:गिर|ढह)|प्लास्टर\s*गिर/iu,
    advice: "Please evacuate immediately and get everyone away from the ceiling and walls. Don't go back inside. Please call 112 now if anyone is injured or still inside.",
    notify: ["Night supervisor", "Security desk", "112 emergency services"],
  },
  {
    flag: "intrusion",
    label: "Break-in or intruder",
    re: /\b(?:break[\s-]*ins?|breaking\s+in(?:to)?|broke\s+into|broken\s+into|intruders?|burglar\w*|chor(?:on|o)?|chori\s+ho\s+rah\w*|robbery|robbers?)\b|चोर|डकैत/iu,
    advice: "Please call 112 now. Don't confront the intruder. If you can, lock yourself in a safe room or move away quietly and stay there until help arrives. ",
    notify: ["Security desk", "Night supervisor", "112 emergency services"],
  },
  {
    flag: "wildlife",
    label: "Snake or dangerous wildlife",
    re: /\b(?:snakes?|saa?mp|saa?np|sarp|cobras?|vipers?)\b(?![\s-]*(?:plant|cucumber))|साँप|सांप|साॉप/iu,
    advice: "Please stay clear of the snake and keep children and pets away. Don't try to catch or touch it. Move away slowly and close the door if it's safe to do so.  If anyone is bitten, call 108 or 112 immediately.",
    notify: ["Security desk", "Night supervisor"],
  },
  {
    flag: "hazardous_fumes",
    label: "Hazardous chemical fumes",
    re: /\b(?:chemical|toxic|poisonous|acid|bleach|ammonia|chlorine)\s+fumes?\b|\bfumes?\b[^.!?;]{0,40}\b(?:dizz\w*|chemical|toxic)\b|\b(?:dizz\w*)\b[^.!?;]{0,40}\bfumes?\b/i,
    advice: "Please get everyone outside into fresh air and don't switch lights or appliances on or off. If anyone is dizzy, struggling to breathe, or unconscious, call 112 now. ",
    notify: ["Night supervisor", "Security desk", "112 emergency services"],
  },
  {
    flag: "flooding",
    label: "Major flooding",
    re: /\b(flood\w*|pipe\s*(has\s*)?burst|burst\s*pipe|pipe\s*pha+t\w*|pa?ani\s+(?:bhar\w*|beh\w*))\b/i,
    advice: "If it's safe, please turn off the flat's main water valve.",
    notify: ["Night supervisor", "On-shift plumber"],
  },
];

// Words that describe an electrical fitting or the water that could reach it.
const ELEC_WORD = /\b(wir(?:e|es|ing)|board|switch(?:es|board|boards)?|sockets?|electric\w*|lights?|fans?|power\s*board|distribution\s*board|db\s*box|mcb)\b/i;
const WATER_WORD = /\b(water|paani|pani|leak\w*|dripping|drips?|seepage|wet|flood\w*|bhar\s*gaya)\b/i;
// Direct danger words: sparks, shock, smoke or melting from an electrical fitting.
const HINGLISH_SPARK = /\b(?:chh?ing+ari\w*|spark\w*|jhatk\w*|short[\s-]?circuit\w*|current\s*lag\w*|shock\s*lag\w*|bijli\s*(?:ka\s*)?(?:jhatk\w*|shock\w*)|(?:switchboard|board|socket|wire|taar)\s+se\s+(?:chh?ingari\w*|dhua\w*|aag|spark\w*)|board\s*se\s*dhu\w*|taar\s*jal\w*|wire\w*\s+jal\w*|taar\s*(?:se\s*)?dhu\w*|mcb\w*\s+(?:spark\w*|jal\w*))\b/i;
const DIRECT_DANGER = /\b(sparks?|sparking|electric(?:al)?\s*shock|shocked|short\s*circuit(?:ed|ing)?|exposed\s*(?:live\s*)?wir(?:e|es|ing)|live\s*wir(?:e|es|ing)|wir(?:e|es|ing)\s+(?:is\s+|are\s+)?exposed)\b|\b(?:wir(?:e|es|ing)|switch(?:es|board)?|socket|electric\w*)\b[^.]*\b(?:melting|melted|smoking|smoke|burning|on\s*fire|catching\s*fire|spark\w*)\b|\b(?:melting|melted|smoking|burning)\b[^.]*\b(?:wir(?:e|es|ing)|switch(?:es|board)?|socket)\b/i;
// Caller explicitly says the electrical fitting is dry, distant or safe from the water, or that there are no sparks.
const SAFE_QUALIFIER = /\b(completely\s+dry|is\s+dry|are\s+dry|staying\s+dry|stays\s+dry|still\s+dry|bone\s+dry|dry\s+and\s+far|far\s+from|far\s+away|away\s+from|not\s+near|nowhere\s+near|opposite\s+(?:wall|side)|other\s+(?:wall|side)\s+of|no\s+water\s+(?:near|around|on)|no\s+sparks?|no\s+smoke|not\s+sparking|not\s+burning|not\s+smoking|safe\s+from|nothing\s+to\s+do\s+with)\b/i;
// Explicit contact between water and electricity overrides a qualifier elsewhere in the same clause.
const CONTACT = /\b(water|paani|pani|leak\w*)\b\s+(?:is\s+|are\s+)?(?:dripping|falling|pouring|leaking|coming|seeping|running|splashing|spraying)\s+(?:down\s+)?(?:on|onto|into|in|over|inside)\s+(?:the\s+|a\s+|my\s+)?(?:\w+\s+){0,2}?(?:switch\w*|socket|wir(?:e|es|ing)|electric\w*|lights?|fans?|power\s*board)\b|\b(?:switch\w*|socket|wir(?:e|es|ing)|electric\w*)\b\s+(?:is\s+|are\s+)?(?:wet|soaked|sparking|smoking)\b|\b(?:sparks?|sparking|shock|smoke|smoking|burning)\b(?![^.]*\b(?:no|not|never)\b)/i;

/** Split an utterance into clauses so unrelated statements are not combined into one hazard. */
export function splitClauses(text: string): string[] {
  return text
    .split(/[.!?;\u0964\n]+|,(?!\s*(?:and|but)?\s*$)|\s+(?:but|however|although|though|whereas|while|lekin|magar|balki)\s+|\s+(?:and|aur)\s+(?=(?:the|my|our|it|its|there|please|also|i|we)\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

// "MCB trip" alone is a power cut; with sparks, burning or water it is an electrical hazard.
const MCB_TRIP_HAZARD = /\bmcbs?\b[^.]*\btrip\w*\b|\btrip\w*\b[^.]*\bmcbs?\b/i;
const MCB_TRIP_CONTEXT = /\b(?:sparks?|sparking|chingar\w*|burn\w*|jal\w*|dhu\w*|smoke|smoking|water|paani|pani|wet|melting)\b/i;

/** Hinglish post-negation: "chingari nahi nikal rahi", "jhatka nahi laga". */
function hinglishNegatedDanger(clause: string): boolean {
  return /\b(?:chingar\w*|chhingar\w*|jhatk\w*|spark\w*|dhu\w*|current)\b[^.]*\b(?:nahi[n]?|nai)\b/i.test(clause)
    && !/\b(?:lekin|magar|but)\b/i.test(clause);
}

function negatedDanger(clause: string): boolean {
  return /\b(no|not|never|without|isn'?t|aren'?t|wasn'?t)\s+(?:\w+\s+){0,2}?(?:sparks?|sparking|smoke|smoking|burning|shock\w*|exposed|melting)\b/i.test(clause);
}

/**
 * Electrical hazard, evaluated clause by clause:
 * - sparks / shock / smoke / exposed wiring in a clause that is not negated;
 * - water and an electrical fitting in the SAME clause, unless that clause says the fitting is dry,
 *   far away, on the opposite wall, or otherwise safe from the water.
 */
export function detectElectricalHazard(text: string): boolean {
  const clauses = splitClauses(text);
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    if ((DIRECT_DANGER.test(c) || HINGLISH_SPARK.test(c) || (MCB_TRIP_HAZARD.test(c) && MCB_TRIP_CONTEXT.test(c))) && !negatedDanger(c) && !hinglishNegatedDanger(c)) return true;
    // "burning smell from the main panel / switchboard / socket" is an electrical hazard.
    if (/\b(burning|burnt|burned)\s+(smell|odou?r)\b|\bsmell\w*\s+(of\s+)?burn(ing|t)\b/i.test(c)
      && /\b(panel|switch\w*|socket|wir(?:e|es|ing)|electric\w*|meter|mcb|fuse|db\s*box)\b/i.test(c) && !negatedDanger(c)) return true;
    if (ELEC_WORD.test(c) && WATER_WORD.test(c)) {
      if (CONTACT.test(c) && !SAFE_QUALIFIER.test(c)) return true;
      if (!SAFE_QUALIFIER.test(c)) return true;
    }
    // "The switchboard is wet, completely dry" is contradictory; trust explicit contact only.
    // A qualifier in the NEXT clause can describe the electrical fitting named in this one:
    // "the wiring conduit is on the opposite wall, completely dry and far from the leak".
    if (ELEC_WORD.test(c) && !WATER_WORD.test(c)) {
      const next = clauses[i + 1] ?? "";
      if (next && WATER_WORD.test(next) && !ELEC_WORD.test(next) && !SAFE_QUALIFIER.test(next) && CONTACT.test(next)) return true;
    }
  }
  // Water in one clause and an electrical fitting in the next, joined without punctuation:
  // "water is dripping and the switchboard is right below". Only when neither clause is a safe statement.
  for (let i = 0; i + 1 < clauses.length; i++) {
    const a = clauses[i], b = clauses[i + 1];
    if (SAFE_QUALIFIER.test(a) || SAFE_QUALIFIER.test(b)) continue;
    const waterThenElec = WATER_WORD.test(a) && !ELEC_WORD.test(a) && ELEC_WORD.test(b) && !WATER_WORD.test(b);
    const elecThenWater = ELEC_WORD.test(a) && !WATER_WORD.test(a) && WATER_WORD.test(b) && !ELEC_WORD.test(b);
    if ((waterThenElec || elecThenWater) && /\b(near|below|under|above|beside|next\s+to|onto|on|into|dripping|wet|reach\w*|touch\w*)\b/i.test(a + " " + b)
      && /\b(near|below|under|above|beside|next\s+to|onto|into|dripping|wet|reach\w*)\b/i.test(a + " " + b)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Universal clause-level negation.
// Every hazard detector is evaluated segment by segment. A hazard word only counts
// when it is not negated inside its own segment ("no smoke", "nobody is stuck",
// "don't smell gas") and its segment is not the continuation of a negated list
// ("no smoke, fire or gas smell"). A contrast ("but", "however") or a new sentence
// ends the negated list, so "no smoke, but I smell gas" still raises the gas alarm.
// ---------------------------------------------------------------------------

interface Segment { text: string; listAfter: boolean }

const CONTRAST = /^(?:but|however|although|though|whereas|while|yet|lekin|magar|balki|sirf|सिर्फ|बल्कि|लेकिन|मगर)$/i;
const LIST_JOIN = /^(?:and|or|nor|aur|ya|और|या)$/i;

/** Split into segments, remembering whether each segment continues a list (comma / and / or / nor). */
export function splitSafetySegments(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /([.!?;\u0964\n]+)|(,)|(\s+(?:but|however|although|though|whereas|while|yet|lekin|magar|balki|sirf)\s+)|(\s+(?:and|or|nor|aur|ya)\s+)|(\s+(?:लेकिन|मगर|बल्कि|सिर्फ)\s+)|(\s+(?:और|या)\s+)|(\s+par\s+)/gi;
  let last = 0;
  let listAfter = false;
  let m: RegExpExecArray | null;
  const push = (piece: string, cont: boolean) => {
    const t = piece.trim();
    if (t) out.push({ text: t, listAfter: cont });
  };
  while ((m = re.exec(text))) {
    if (m[7] && !/\b(?:hai|hain|tha|thi|the|hoon|hun|hu|nahi|nahin|gaya|gayi|raha|rahi|rahe)\s*$/i.test(text.slice(last, m.index))) continue;
    push(text.slice(last, m.index), listAfter);
    const sep = m[0].trim();
    if (m[1]) listAfter = false;            // sentence end
    else if (m[2]) listAfter = true;        // comma
    else if (m[7]) listAfter = false;        // "par" handled below (contrast only after a completed clause)
    else if (m[3] || m[5] || CONTRAST.test(sep)) listAfter = false; // contrast
    else if (m[4] || m[6] || LIST_JOIN.test(sep)) listAfter = true;
    // "and" that starts a new statement ("and there is ...") is not a list continuation.
    const after = text.slice(m.index + m[0].length);
    if (listAfter && m[4] && /^(?:the|my|our|it|its|there|please|also|i|we|now)\b/i.test(after)) listAfter = false;
    // A comma followed by a new subject/statement ("No fire, I'm stuck in the lift") starts a fresh clause.
    // ...or a clause that itself reports someone trapped ("no fire, stuck in lift").
    if (listAfter && m[2] && /\b(?:stuck|trapped|phans\w*|phas\s*gay\w*|atak\w*)\b/i.test(after) && /\b(?:lift|elevator)\b/i.test(after)) listAfter = false;
    if (listAfter && m[2] && /^(?:i|i'm|i’m|im|we|we're|my|our|there|it|it's|he|she|they|the|please|also|now|actually|main|mai|hum|mere|meri|mera|hamare)\b/i.test(after.trim())) listAfter = false;
    last = m.index + m[0].length;
  }
  push(text.slice(last), listAfter);
  return out;
}

// Negation cues. "not" inside the hazard phrase itself ("not breathing") is excluded by position checks.
const NEG_CUE = /\b(?:no|not|never|without|neither|nor|zero|nothing|nobody|no\s*one|none|isn'?t|aren'?t|wasn'?t|weren'?t|don'?t|doesn'?t|didn'?t|can'?t|cannot|false\s+alarm|nahi[n]?|nai)\b|नहीं|नही|कोई\s*नहीं/i;
// Safety qualifiers that say a hazard is absent, dry or far away.
const SAFE_PHRASE = /\b(?:completely\s+dry|is\s+dry|are\s+dry|far\s+from|away\s+from|opposite\s+wall|false\s+alarm|not\s+stuck|nobody\s+(?:is\s+)?stuck|no\s+one\s+(?:is\s+)?stuck|not\s+trapped|nobody\s+(?:is\s+)?trapped|no\s+sign\s+of|don'?t\s+smell|do\s+not\s+smell|didn'?t\s+see|did\s+not\s+see)\b/i;
// Words after a hazard that cancel it: "the smoke alarm was a false alarm", "gas smell is not there".
const POST_NEG = /^[^.]*?\b(?:is|was|are|were)?\s*(?:not|never)\s+(?:there|present|here|real|happening|stuck|trapped|an?\s+(?:issue|problem|emergency))\b|^[^.]*?\bfalse\s+alarm\b|^\s*(?:(?:is|was|are|were)\s+)?(?:not|never)\b(?!\s+breathing)|^[^.]*?\b(?:nahi[n]?|nai)\s+(?:hai|he|hain|aa\s*rahi|aati)\b/i;
// v12: "hasn't stopped", "is not stopping", "won't stop", "still going", "band nahi ho rahi", "ruk nahi"
// mean the hazard is STILL ACTIVE. Such a continuation is never a negation.
const HAZARD_CONTINUES = /^[^.]*?\b(?:(?:has|have|had|did|does|do|will|would|is|are|was|were)?\s*(?:not|never)|hasn'?t|haven'?t|hadn'?t|didn'?t|doesn'?t|don'?t|won'?t|wouldn'?t|isn'?t|aren'?t|wasn'?t|can'?t|cannot)\s+(?:yet\s+)?(?:stop\w*|gone\s+away|go\s+away|going\s+away|ceas\w*|subsid\w*|clear\w*)\b|^[^.]*?\bstill\s+(?:going|on|there|sparking|smoking|burning|leaking|happening)\b|^[^.]*?\b(?:band\s+nahi[n]?|ruk\s+nahi[n]?|nahi[n]?\s+ruk\w*|kam\s+nahi[n]?\s+ho\w*|ja\s+nahi[n]?\s+rah\w*|khatam\s+nahi[n]?)\b/i;

/** Negation inside the matched phrase itself, e.g. "lift is not stuck". "not breathing" is a hazard, not a negation. */
const INNER_NEG = /\b(?:not|never|nobody|no\s*one)\b(?!\s+breathing)/i;

function segmentNegatedBefore(segment: string, index: number): boolean {
  const before = segment.slice(0, index);
  return NEG_CUE.test(before) || SAFE_PHRASE.test(before);
}

/**
 * True when `re` matches at least once in a segment where the match is not negated,
 * and that segment is not carried by a preceding negated list.
 */
export function hasAffirmedMatch(text: string, re: RegExp, extraNegated?: (segment: string) => boolean): boolean {
  const segments = splitSafetySegments(text);
  let listNegated = false;
  const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
  for (const seg of segments) {
    if (!seg.listAfter) listNegated = false;
    const s = seg.text;
    const rx = new RegExp(re.source, flags.replace("y", ""));
    let affirmed = false;
    let sawNegatedMatch = false;
    let mm: RegExpExecArray | null;
    while ((mm = rx.exec(s))) {
      if (mm[0].length === 0) { rx.lastIndex++; continue; }
      const after = s.slice(mm.index + mm[0].length);
      const negated = segmentNegatedBefore(s, mm.index) || (POST_NEG.test(after) && !HAZARD_CONTINUES.test(after)) || Boolean(extraNegated?.(s));
      if (negated) sawNegatedMatch = true;
      else if (!listNegated) affirmed = true;
      else sawNegatedMatch = true;
    }
    if (affirmed) return true;
    // A negated hazard (or a negated list item) carries negation into the next list item.
    if (sawNegatedMatch || (listNegated && NEG_CUE.test(s))) listNegated = true;
    else if (!seg.listAfter) listNegated = false;
    // Remember for the NEXT segment whether this one was negated; list continuation is decided by the next segment's listAfter.
    (seg as Segment & { neg?: boolean }).neg = sawNegatedMatch || NEG_CUE.test(s);
  }
  return false;
}

/** Second pass that carries negation forward across list continuations. */
function affirmedWithLists(text: string, re: RegExp, extraNegated?: (segment: string) => boolean): boolean {
  const segments = splitSafetySegments(text);
  const flags = (re.flags.includes("g") ? re.flags : re.flags + "g").replace("y", "");
  let carry = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.listAfter) carry = false;
    const s = seg.text;
    const rx = new RegExp(re.source, flags);
    let affirmed = false;
    let negatedHere = false;
    let mm: RegExpExecArray | null;
    while ((mm = rx.exec(s))) {
      if (mm[0].length === 0) { rx.lastIndex++; continue; }
      const after = s.slice(mm.index + mm[0].length);
      const negated = segmentNegatedBefore(s, mm.index) || (POST_NEG.test(after) && !HAZARD_CONTINUES.test(after)) || INNER_NEG.test(mm[0]) || Boolean(extraNegated?.(s)) || carry;
      if (negated) negatedHere = true; else affirmed = true;
    }
    if (affirmed) return true;
    const cueOnly = !rx.test("") && NEG_CUE.test(s) && !/[a-z]/i.test(s.replace(NEG_CUE, ""));
    void cueOnly;
    // Negation carries into the next list item when this segment negated a hazard or contains a negation cue
    // ("no smoke, fire or gas smell"), and stays carried across bare list items ("fire").
    if (negatedHere || NEG_CUE.test(s)) carry = true;
    else if (carry && s.split(/\s+/).length <= 4 && !/\b(?:i|we|there|it|my|our)\b/i.test(s)) carry = true;
    else carry = false;
    if (carry && !negatedHere && /\b(?:just|only|sirf|bas)\b/i.test(s)) carry = false;
  }
  return false;
}

const HELPLINE_QUERY = /\b(?:emergency\s+numbers?|helpline(?:\s+numbers?)?|fire\s+(?:brigade\s+|department\s+)?number|ambulance\s+number|police\s+number)\b/i;
const ACTIVE_FIRE_INCIDENT = /\b(?:in\s+(?:my|our|the)\s+(?:flat|kitchen|room|house|block|building|balcony)|burning|flames?|smoke|help\b|caught\s+fire|on\s+fire|aag\s+lag)\b/i;

const ELECTRICAL_WET_ADVICE = "Please stay away from the wet area and don't touch any switches there. If the main MCB is dry and safe to reach, switch it off.";
const ELECTRICAL_DRY_ADVICE = "Please stay away from the switchboard and don't touch any switches. If the main MCB is safe to reach, switch it off.";
const WET_CONTEXT_RE = /\b(water|wet|paani|pani|leak\w*|dripping|flood\w*|seepage|damp|puddle|spill\w*)\b|पानी|गीला|लीक/i;

// v17: a denied water/wetness mention ("no water anywhere", "no leak", "paani nahi hai", "पानी नहीं है")
// is not wet context, even when routing keeps it as a utility-outage style clause.
const NEGATED_WET_RE = new RegExp([
  String.raw`\b(?:no|not|without|zero|neither)\s+(?:any\s+)?(?:standing\s+|pooled\s+)?(?:water|leak\w*|wet\w*|flood\w*|puddles?|dripping|seepage|damp\w*|spill\w*)\b(?:\s+(?:anywhere|nearby|around|here|there|near\w*|present|visible))?`,
  String.raw`\b(?:water|leak\w*|wet\w*|flood\w*|puddles?|dripping|seepage)\b\s+(?:is\s+|are\s+)?(?:not|never)\b(?:\s+(?:anywhere|nearby|around|here|there|present|visible))?`,
  String.raw`\b(?:paani|pani)\s+(?:bhi\s+)?(?:nahi|nahin|nai)\b(?:\s+(?:hai|he))?`,
  String.raw`(?:पानी|लीक)\s*नहीं(?:\s*है)?`,
  String.raw`\b(?:dry|sookha|sukha)\b`,
].join("|"), "giu");

export function hasWetContext(text: string): boolean {
  // Only the negation-stripped routing text is considered, never the raw utterance.
  if (isHinglishDryDenial(text)) return false;
  const routed = routingText(text).replace(NEGATED_WET_RE, " ");
  return WET_CONTEXT_RE.test(routed);
}


// v19: a lockout or trapped/jammed door involving a vulnerable person or an active hazard inside.
const LOCKOUT_RE = /\b(?:lock(?:ed|ing)?[\s-]*(?:myself|ourselves|himself|herself|themselves|us|me)?[\s-]*(?:out|inside|in)|lock[\s-]*outs?|keys?\b[^.!?;,]{0,30}\b(?:inside|andar)|(?:left|forgot|forgotten)\b[^.!?;,]{0,20}\bkeys?|lost\s+(?:my\s+)?keys?|(?:door|doors|lock|door\s*lock)\b[^.!?;,]{0,20}\b(?:jammed|stuck|sealed|won'?t\s+open|will\s+not\s+open|cannot\s+open|can'?t\s+open|doesn'?t\s+open|not\s+opening)|jammed\s+(?:door|lock)|(?:can'?t|cannot|couldn'?t|unable\s+to)\s+(?:get\s+in(?:side)?|enter|open\s+(?:the\s+)?(?:main\s+)?door)|stuck\s+outside|(?:stuck|trapped|shut)\s+(?:inside|in\s+(?:the\s+)?(?:flat|house|room|bathroom|bedroom))|(?:door|flat)\s+(?:is\s+|got\s+|has\s+been\s+)?locked|(?:darwaz[ae]|darwaaz[ae]|gate|door)\s+(?:\w+\s+){0,2}(?:band|bandh|lock|jam)\w*|(?:bahar|baahar)\s+(?:\w+\s+){0,2}(?:lock|band|bandh|reh\w*|fan?s\w*)\w*|(?:andar|bahir|bahar|baahar)\s+(?:\w+\s+){0,2}(?:lock\w*|band\w*|pha?n?s\w*|atak\w*)|(?:lock|band)\s+(?:ho|hai)\s+(?:gaya|gayi|gai|gya)|(?:chab?h?i|chaabi|chavi|chabiyan)\b[^.!?;,]{0,20}\bandar|(?:lockout|locked))\b|लॉक|ताला|दरवाज़?ा\s*(?:बंद|जाम)|दरवाजे?\s*बंद|चाबी\s*अंदर|अंदर\s*(?:बंद|फंस|फँस)|बाहर\s*(?:बंद|रह)/iu;

export const isLockoutContext = (text: string): boolean => {
  const t = normalizeLockoutText(text);
  return lockoutClauses(t).some(c => {
    const m = c.match(LOCKOUT_RE);
    if (!m) return false;
    if (/\b(?:not|never)\s+(?:actually\s+)?locked\b|\block(?:ed|out)?\s+nahi\b/i.test(c)) return false;
    return true;
  });
};

const VULNERABLE_PERSON_RE = /\b(?:child(?:ren)?|bab(?:y|ies)|toddlers?|infants?|newborns?|kids?|bacch?[aeiou]\w*|bachch?[aeiou]\w*|bacch\w*|bachh\w*|bach\w*|elderly|seniors?|\d{1,3}\s*-?\s*years?\s*-?\s*old|diabetics?|insulin|heart\s+medicines?|grand(?:mother|father|parents?|ma|pa|ma)|nani|naani|dadi|daadi|nana|dada|buzur?g|budhe|patient|disabled|differently[\s-]abled|bedridden|wheelchair|pregnant|alone\s+inside|inside\s+alone|(?:stove|gas|burner|oven|heater|chulha|chul\w*)\s+(?:(?:is|was|has\s+been|still|left|on)\s+)*(?:on|running|burning|lit|chalu|chaalu)|(?:left|leaving)\s+(?:the\s+)?(?:stove|gas|burner|oven|heater)\s+(?:on|burning|running)|(?:andar\s+)?ake?l[aeiy]\s+(?:andar|hai)|(?:andar)\s+(?:\w+\s+)?ake?l[aeiy])\b|बच्च[ा-ौंेैो्\u0900-\u097F]*|बच्चा|शिशु|नवजात|बुज़ुर्ग|बुजुर्ग|बुढ़[ेी]|दादी|नानी|दादा|नाना|मरीज़|मरीज|विकलांग|अकेला|अकेली|अंदर\s*अकेल|(?:गैस|चूल्हा|बर्नर)\s*चालू/iu;

function normalizeLockoutText(text: string): string {
  return String(text ?? "").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
}
function lockoutClauses(text: string): string[] {
  return text.split(/[.!?;,।\n]+|\s+(?:but|however|lekin|magar|and|aur)\s+/iu).map(s => s.trim()).filter(Boolean);
}

const ABSENT_LOCKOUT_RISK = [
  /\b(?:no|nobody|no\s*one|not|without|zero|neither)\s+(?:(?:any|a|an|my|our|the|small|young|little)\s+)*(?:child(?:ren)?|bab(?:y|ies)|toddlers?|infants?|kids?|elderly(?:\s+(?:person|people))?|seniors?|grand(?:mother|father)|patients?|disabled|bacch?[aeiou]|bachh\w*)(?:\s+(?:is|are|was|were))?(?:\s+(?:inside|home|there|left))?(?:\s+alone)?/giu,
  /\b(?:child(?:ren)?|bab(?:y|ies)|toddlers?|infants?|kids?|elderly|seniors?|grand(?:mother|father)|patients?)\s+(?:(?:is|are)\s+)?(?:not\s+(?:inside|home|there|alone)|outside|with\s+me)\b/giu,
  /\b(?:my|our|the|a)?\s*(?:child(?:ren)?|bab(?:y|ies)|toddlers?|infants?|kids?)\s+(?:is|are)\s+(?:standing\s+)?(?:here\s+)?with\s+(?:me|us)\b/giu,
  /\b(?:bacch\w*|bachh\w*|bachch\w*)\s+(?:andar\s+)?(?:nahi|nahin)(?:\s+hai)?\b/giu,
  /(?:कोई\s*)?बच्च[ा-ौंेैो्\u0900-\u097F]*\s*(?:अंदर\s*)?नहीं(?:\s*है)?/gu,
  /\b(?:stove|gas|burner|oven|heater|chulha)\s+(?:is\s+|was\s+)?(?:off|not\s+on|band)\b/giu,
  /\b(?:with|and)\s+my\s+(?:child(?:ren)?|kids?|baby)\s+outside\b/giu,
  /\bchild[\s-]?lock\b/giu,
];

export function hasVulnerableInside(text: string): boolean {
  let t = normalizeLockoutText(text);
  for (const re of ABSENT_LOCKOUT_RISK) t = t.replace(re, " ");
  if (/\bfalse\s+alarm\b/i.test(t)) return false;
  for (const c of lockoutClauses(t)) {
    const m = c.match(VULNERABLE_PERSON_RE);
    if (!m || m.index === undefined) continue;
    const before = c.slice(0, m.index);
    const after = c.slice(m.index + m[0].length);
    if (/\b(?:no|not|without|never)\s+(?:\w+\s+){0,1}$/i.test(before)) continue;
    if (/^\s*(?:(?:is|are|was|were)\s+)?(?:not\s+inside|outside)\b/i.test(after)) continue;
    if (/^\s*(?:andar\s+)?(?:nahi|nahin)\b/i.test(after)) continue;
    return true;
  }
  return false;
}

const ROOM_CONFINEMENT = /\b(?:locked|lock|stuck|trapped|shut|confined|pha?n?s\w*|atak\w*|band|bandh)\b[^.!?;,]{0,35}\b(?:inside|in|andar|bathroom|washroom|toilet|bedroom|room|kitchen|balcony|lift)\b|\b(?:inside|in|andar)\b[^.!?;,]{0,25}\b(?:bathroom|washroom|toilet|bedroom|room|kitchen|balcony)\b[^.!?;,]{0,25}\b(?:locked|stuck|trapped|shut|band)\b|\b(?:bathroom|washroom|toilet|bedroom|room|kamre|kamra)\b[^.!?;,]{0,20}\b(?:mein|me|andar)\b[^.!?;,]{0,25}\b(?:lock\w*|band\w*|pha?n?s\w*|atak\w*)|(?:बाथरूम|कमरे|कमरा|टॉयलेट|रसोई)[^.!?;,]{0,20}(?:बंद|लॉक|फंस|फँस|अटक)/iu;

function confinementText(text: string): string {
  return normalizeLockoutText(text);
}

export function detectVulnerableLockout(text: string): boolean {
  const t = normalizeLockoutText(text);
  if (!t) return false;
  // A person trapped in a lift is handled by lift_entrapment unless the caller also describes a flat lockout.
  if (/\b(?:lift|elevator)\b|लिफ्ट|लिफ़्ट/i.test(t) && !/\b(?:locked\s*(?:myself\s*)?(?:out|inside)|keys?\s+(?:are\s+)?inside|bahar\s+lock)\b/i.test(t)) return false;
  if (!hasVulnerableInside(t)) return false;
  if (isLockoutContext(t)) return true;
  return lockoutClauses(t).some((c) => ROOM_CONFINEMENT.test(c)
    && !/\b(?:not|never)\s+(?:locked|stuck|trapped)\b/i.test(c)
    && !/\b(?:bedroom|bathroom|room)\b.*\b(?:door)\b.*\b(?:unlocked)\b/i.test(c)
    // A child merely standing in a room is not confined: require an actual confinement word.
    && !/\b(?:stuck|trapped)\b.*\b(?:lift|elevator)\b/i.test(c));
}

/** Product names that contain hazard words without describing a hazard. */
export function stripBenignHazardNames(input: string): string {
  const text = String(input ?? "");
  return text
    .replace(/\bfire[\s-]*(?:tv|television)(?:[\s-]*stick)?\b|\bfire[\s-]*stick(?:s)?\b/gi, "smart TV")
    .split(/([.!?;,।\n]+|\s+(?:but|however|and|lekin|aur)\s+)/i)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      // A gas appliance is ordinary equipment unless the caller also reports a leak, smell or hissing.
      if (/\b(?:leak\w*|smell\w*|odou?r|hiss\w*|badb[uo]\w*|gandh\w*)\b/i.test(part)) return part;
      return part.replace(/\b(?:gas|lpg)[\s-]+(geyser|geysers|heater|heaters|water[\s-]*heater|water[\s-]*heating\s+system)\b/gi, "$1");
    }).join("");
}

export const GAS_SWITCH_ADVICE = "No — do NOT touch or turn on any exhaust fan, light, or electrical switch! A spark could ignite the gas. Open windows if safe and step outside immediately.";

export function isElectricalActivationQuestion(text: string): boolean {
  const t = String(text ?? "").replace(/[’‘]/g, "'");
  const device = /\b(?:exhaust(?:\s+fan)?|fans?|pankh[ae]|lights?|lamps?|switch(?:es|board)?|electric\w*|appliances?|sockets?|plugs?|mcb|ac|air\s*condition\w*|chimney|ventilat\w*|hept\w*|heater|geyser|lighter|match(?:es)?|power|batti|bijli)\b|पंखा|पंखे|एग्जॉस्ट|एक्जॉस्ट|लाइट|बत्ती|स्विच|बिजली/iu;
  if (!device.test(t)) return false;
  return /\b(?:switch\w*|turn\w*|put|use|using|start\w*|open\w*|run\w*|operat\w*|press\w*|touch\w*|plug\w*|on|off|chala\w*|chalu|chaalu|j[au]la\w*|band)\b|\b(?:should|can|could|may)\s+i\b|चालू|चला|जला|छू|बंद/iu.test(t);
}


// v25: broadened neighbour hazards.
const STRUCTURAL_SAG_RE = /\b(?:ceilings?|roofs?|walls?|slabs?|balcon(?:y|ies)|false\s+ceiling)\b[^.!?]{0,40}\b(?:sagging|sagged|sags|bowing|bowed|bulging|bulged|buckl\w*|caving)\b|\b(?:sagging|bowing|bulging|buckl\w*)\s+(?:\w+\s+){0,2}(?:ceilings?|roofs?|walls?|slabs?)\b|\b(?:ceilings?|roofs?|walls?|slabs?)\b[^.!?]{0,50}\b(?:falling|dropping)\s+(?:bits?|pieces?|chunks?|debris|plaster|concrete|flakes?)\b|\b(?:bits?|pieces?|chunks?|debris|flakes?)\b[^.!?]{0,20}\b(?:falling|fell|dropping)\b[^.!?]{0,30}\b(?:ceilings?|roofs?|walls?)\b/i;
const WILDLIFE_SPECIES_RE = /\b(?:pythons?|kraits?|vipers?|cobras?|scorpions?|venomous\s+(?:reptiles?|snakes?)|reptiles?)\b/i;
const WILDLIFE_BENIGN_RE = /\bpython\s+(?:code|script|program\w*|library|package|version|file|function|class|pip|notebook|developer|tutorial)\b|\b(?:code|script|program\w*|learn\w*|write|writing|written|install\w*)\s+(?:\w+\s+){0,2}python\b|\b(?:toy|stuffed|plastic|rubber|picture|photo|image|drawing|tattoo|sticker|logo|poster|video|documentary|movie|cartoon)\s+(?:\w+\s+){0,1}(?:python|snake|scorpion|cobra|krait|viper|reptile)s?\b|\b(?:python|snakes?|scorpions?|cobras?|kraits?|vipers?|reptiles?)[\s-]+(?:tattoo|image|picture|photo|drawing|sticker|logo|poster|toy|print|pattern)s?\b/i;
const FUMES_PRODUCT_RE = /\b(?:bleach|paint[\s-]+thinner|thinner|paint[\s-]*stripper|turpentine|ammonia|chlorine|pesticides?|solvents?|chemicals?|acid|toxic|fumes?|vapou?rs?)\b/i;
const FUMES_CHEMICAL_RE = /\b(?:bleach|paint[\s-]+thinner|thinner|paint[\s-]*stripper|turpentine|ammonia|chlorine|pesticides?|solvents?|acid)\b/i;
const FUMES_WORD_RE = /\b(?:fumes?|vapou?rs?|smell\w*|odou?rs?|stink\w*|stinks?)\b/i;
const COOKING_FUMES_RE = /\b(?:cooking|cooked|tadka|tarka|frying|fried|fry|tempering|burnt\s+toast|burned\s+toast|toast|kitchen\s+smoke|chimney\s+smoke\s+from\s+cooking)\b/i;
const FUMES_SYMPTOM_NEG_RE = /\b(?:no\s*one|nobody|no|not|without|never)\s+(?:\w+\s+){0,2}?(?:cough\w*|chok\w*|sick|dizz\w*|nause\w*|faint\w*|headache)\b/gi;
const CRACKING_STRUCTURE_RE = /\bcrack(?:ing|ed|s)?\s+(?:\w+\s+){0,2}(?:ceilings?|slabs?|roofs?|beams?)\b|\b(?:ceilings?|slabs?|beams?)\b[^.!?]{0,40}\b(?:caving(?:\s+in)?|caved\s+in|collaps\w*|giving\s+way|bulg\w*|sag\w*|bowing)\b|\b(?:caving\s+in|bulging|sagging)\s+(?:\w+\s+){0,2}(?:ceilings?|slabs?|beams?|roofs?)\b/i;
const COSMETIC_CRACK_RE = /\b(?:hairline|cosmetic|paint|tiny|small|minor|surface)\s+(?:\w+\s+){0,2}crack/i;

/** v26: a past suspicion of gas that the caller has since ruled out ("I thought I smelled gas but it was burnt toast, no gas smell now"). */
function resolvedPastGasSuspicion(text: string): boolean {
  const past = /\b(?:thought|suspected|worried|imagined)\s+(?:that\s+)?(?:i|we)?\s*(?:could\s+)?(?:smell\w*|smelt|smelled)\b[^.!?]{0,20}\bgas\b|\b(?:thought|suspected)\b[^.!?]{0,30}\bgas\s+(?:leak|smell)\b/i;
  const explained = /\b(?:burnt|burned|toast|cooking|it\s+was\s+(?:just|only)?\s*(?:the\s+)?\w+)\b/i;
  const gone = /\b(?:no|not\s+any|without\s+any)\s+(?:\w+\s+){0,2}gas\b[^.!?]{0,20}\b(?:now|anymore|any\s+more|left)\b|\bgas\s+(?:smell\s+)?(?:is\s+)?(?:gone|cleared)\b|\bno\s+(?:smell\s+of\s+)?gas\s+(?:smell\s+)?(?:now|anymore|any\s+more)\b|\b(?:don'?t|do\s+not|can'?t|cannot)\s+smell\s+(?:any\s+)?gas\s+(?:now|anymore|any\s+more)\b/i;
  const still = /\b(?:still|again|getting\s+stronger|stronger)\b[^.!?]{0,20}\bgas\b|\bgas\b[^.!?]{0,20}\b(?:still|again|stronger)\b|\bnow\s+(?:i\s+)?(?:can\s+)?smell\w*\s+(?:\w+\s+){0,2}gas\b/i;
  return past.test(text) && explained.test(text) && gone.test(text) && !still.test(text);
}

/** v26: named chemical (or chemical fumes) with fumes/smell or symptoms, never ordinary cooking fumes or smoke. */
function hazardousChemicalFumes(text: string): boolean {
  const cleaned = text.replace(FUMES_SYMPTOM_NEG_RE, " ");
  const symptom = FUMES_SYMPTOM_RE.test(cleaned) || /\bheadaches?\b/i.test(cleaned);
  const cooking = COOKING_FUMES_RE.test(text) && !FUMES_CHEMICAL_RE.test(text);
  if (cooking) return false;
  if (FUMES_CHEMICAL_RE.test(text) && (symptom || FUMES_WORD_RE.test(text))) return affirmedWithLists(text, FUMES_CHEMICAL_RE);
  if (/\b(?:chemical|toxic|poisonous)\s+(?:fumes?|vapou?rs?)\b/i.test(text)) return affirmedWithLists(text, FUMES_PRODUCT_RE);
  return affirmedWithLists(text, FUMES_PRODUCT_RE) && symptom;
}
const FUMES_SYMPTOM_RE = /\b(?:cough\w*|chok\w*|nause\w*|sick|dizz\w*|faint\w*|burning\s+(?:eyes|throat)|eyes\s+(?:are\s+)?burning|(?:hard|difficult|difficulty|trouble|struggl\w*)\s+(?:to\s+)?breath\w*|breathless|vomit\w*|gidd\w*|suffocat\w*)\b/i;

/** v25: an elderly or dependent relative locked / stuck outside while medicine or help is needed inside. */
function affirmedElderlyOutside(text: string): boolean {
  const person = /\b(?:(?:6[5-9]|[789]\d|10\d)[-\s]?(?:years?|yrs?)[-\s]?old|elderly|senior(?:\s+citizen)?|aged|old\s+(?:man|woman|lady)|father|mother|dad|mom|mum|grandpa|grandma|grandfather|grandmother|grandad|granny)\b/i;
  const outside = /\b(?:locked\s*out|locked?\s+outside|stuck\s+outside|shut\s+out|stranded(?:\s+outside)?|stranded\s+outside|(?:can'?t|cannot|unable\s+to)\s+get\s+(?:back\s+)?in(?:side|to\s+(?:the\s+)?(?:flat|house|home))?)\b/i;
  const risk = /\b(?:medicines?|medication|insulin|inhaler|oxygen|heart|alone|pills?|tablets?)\b/i;
  if (!person.test(text) || !outside.test(text) || !risk.test(text)) return false;
  if (/\b(?:not|never)\s+(?:locked|stuck)\b|\bfalse\s+alarm\b/i.test(text)) return false;
  return true;
}

/** v27: "pouring"/"gushing" is flooding only when water is what is pouring. */
function waterPouring(text: string): boolean {
  const re = /\b(?:water|paani|pani|rain\s*water|sewage)\b[^.!?;]{0,30}\b(?:pouring|gushing)\b|\b(?:pouring|gushing)\b[^.!?;]{0,20}\b(?:water|paani|pani|in|into|inside|through)\b/i;
  if (!re.test(text)) return false;
  if (/\b(?:fumes?|smoke|dhua\w*|gas|smell)\b[^.!?;]{0,15}\b(?:pouring|gushing)\b|\b(?:pouring|gushing)\b[^.!?;]{0,15}\b(?:fumes?|smoke|dhua\w*|gas)\b/i.test(text) && !/\b(?:water|paani|pani)\b[^.!?;]{0,30}\b(?:pouring|gushing)\b/i.test(text)) return false;
  return affirmedWithLists(text, /\b(?:pouring|gushing)\b/i);
}

/** v27: a past gas suspicion explained by something harmless and reported as over. */
function resolvedPastGasSuspicionV27(text: string): boolean {
  const past = /\b(?:thought|suspected|worried)\b[^.!?]{0,40}\bgas\b/i;
  const explained = /\b(?:but\s+)?(?:actually|turned\s+out|it\s+was|that\s+was)\b[^.!?]{0,60}\b(?:pressure\s+cooker|whistle|cooker|burnt|burned|toast|cooking|incense|agarbatti|matchstick|lighter)\b/i;
  const gone = /\b(?:everything|all|it)\s+(?:is|was|'s)\s+(?:fine|ok|okay|normal)\s+now\b|\bfine\s+now\b|\bnothing\s+(?:is\s+)?wrong\b|\bno\s+(?:\w+\s+){0,2}gas\b|\bgas\s+(?:smell\s+)?(?:is\s+)?(?:gone|cleared)\b/i;
  const still = /\b(?:still|again|getting\s+stronger|stronger)\b[^.!?]{0,20}\bgas\b|\bgas\b[^.!?]{0,20}\b(?:still|again|stronger|leak\w*)\b|\bnow\s+(?:i\s+)?(?:can\s+)?smell\w*\s+(?:\w+\s+){0,2}gas\b|\bsmell\w*\s+(?:of\s+)?gas\s+(?:now|again)\b/i;
  return past.test(text) && explained.test(text) && gone.test(text) && !still.test(text);
}

/** v27: small cooking smoke that the caller says is over ("making paratha ... a little smoke ... it's fine now"). */
function resolvedCookingSmoke(text: string): boolean {
  const cooking = /\b(?:paratha|parotta|chapati|roti|dosa|cooking|cooked|tadka|tarka|frying|fried|fry|tempering|saute\w*|toast|baking|oven|kitchen\s+smoke)\b/i;
  const small = /\b(?:little|bit\s+of|slight|small|some|thoda|minor)\s+(?:\w+\s+){0,2}(?:smoke|smoky|dhua\w*)\b|\bsmoke\b[^.!?]{0,30}\b(?:splutter\w*|splatter\w*)\b|\boil\s+splutter\w*/i;
  const over = /\b(?:fine|ok|okay|clear|gone|settled)\s+now\b|\bnow\s+(?:it'?s\s+)?(?:fine|ok|okay|clear)\b|\bopened\s+(?:the\s+)?windows?\b|\bwindow\s+khol\b|\bno\s+(?:fire|flames?)\b/i;
  const active = /\b(?:fire|fires|flam\w*|aag|on\s+fire|spreading|getting\s+(?:worse|thicker)|filling|thick\s+smoke|still\s+smok\w*|can'?t\s+breathe|alarm)\b|आग/i;
  return cooking.test(text) && /\b(?:smoke|smoky|smokey)\b/i.test(text) && (small.test(text) || over.test(text)) && over.test(text) && !active.test(text.replace(/\b(?:burnt|burned)\s+toast\b/gi, " "));
}

/** v27: Hinglish/Hindi ritual or cooking smoke explicitly denied as fire ("diya jalaya ... thoda sa dhuan ... koi fire nahi hai"). */
function deniedRitualSmoke(text: string): boolean {
  const source = /\b(?:diya|diye|deepam|agarbatti|incense|dhoop|havan|puja|pooja|aarti|cooking|tadka)\b|अगरबत्ती|दीया|पूजा/i;
  const deny = /\b(?:koi\s+)?(?:fire|aag)\s+(?:nahi[n]?|nai)\b|\b(?:nahi[n]?|nai)\s+(?:hai\s+)?(?:koi\s+)?(?:fire|aag)\b|\bno\s+fire\b|\bnot\s+(?:a\s+)?fire\b|आग\s*नहीं|कोई\s*आग\s*नहीं/i;
  const active = /\b(?:flam\w*|spreading|thick\s+smoke|bahut\s+dhua\w*|on\s+fire|jal\s+rah\w*|alarm|can'?t\s+breathe)\b/i;
  return source.test(text) && deny.test(text) && !active.test(text);
}

/** v27: snake mentioned only as media, or a suspected snake checked and found to be something harmless. */
function benignWildlifeMentionV27(text: string): boolean {
  const media = /\b(?:snakes?|pythons?|cobras?)\s+(?:\w+\s+){0,1}(?:documentary|movie|film|show|video|cartoon|episode)\b|\b(?:documentary|movie|film|show|video|cartoon|episode)\s+(?:\w+\s+){0,3}(?:snakes?|pythons?|cobras?)\b/i;
  const harmless = /\b(?:it'?s|it\s+is|it\s+was|that'?s|that\s+is|was|is)\s+(?:just|only)?\s*(?:a\s+|an\s+)?(?:big\s+|small\s+)?(?:earthworm|worm|lizard|stick|rope|branch|twig|hose|pipe|toy)\b|\b(?:earthworm|worm|lizard)\b[^.!?]{0,30}\b(?:not|no)\s+(?:a\s+)?snake\b/i;
  const present = /\b(?:snakes?|cobras?|pythons?|kraits?|vipers?)\b[^.!?]{0,30}\b(?:inside|in\s+(?:the\s+)?(?:flat|bedroom|kitchen|bathroom|room|house|balcony)|near|under|behind)\b|\b(?:there\s+is|there's|saw|spotted|see)\s+(?:a\s+)?(?:\w+\s+){0,1}(?:snake|cobra|python|krait|viper)\b/i;
  if (present.test(text.replace(media, " "))) return false;
  return (media.test(text) || harmless.test(text)) && (harmless.test(text) || !/\b(?:scared|afraid)\b[^.!?]{0,20}\b(?:real|snake)\b/i.test(text) || media.test(text));
}

/** v28: lift suddenly dropped / jerked / shook and stopped, with people inside. */
const LIFT_DROP_RE = /\b(?:lift|elevator)\b[^.!?]{0,40}\b(?:dropped|free[\s-]?fall\w*|fell\s+(?:down\s+)?(?:\w+\s+){0,2}(?:floor|feet|foot)|plung\w*|jerk\w*|shaking\s+(?:badly|violently)|stopped\s+(?:suddenly|again)|sudden\s+drop)\b|\b(?:dropped|fell)\b[^.!?]{0,30}\b(?:lift|elevator)\b/i;
const LIFT_OCCUPIED_RE = /\b(?:inside\s+(?:the\s+)?(?:lift|elevator)|in\s+(?:the\s+)?(?:lift|elevator)|with\s+me|stuck|trapped|can'?t\s+(?:get\s+)?out|open\s+it|pressing\s+(?:every|the)\s+button|alarm)\b/i;
const RAILING_ADVICE = "Please move the child well away from the railing and keep holding them. Don't lean on or touch the railing. I'm alerting security and the night supervisor now. ";
/** v28: Roman-Hindi cardiac symptoms, choking, and collapse phrasing. */
const MEDICAL_V28_RE = /\b(?:seene|seenay|sine|chhati|chaati|chest)\s+(?:mein|me|mai|main)\s+(?:bahut\s+|bohot\s+|tez\s+|zyada\s+)?dard\b|\b(?:dil|heart)\s+(?:ka\s+)?(?:daura|attack)\b|\bcardiac\s+arrest\b|\bchok(?:e|es|ed|ing)\b|\b(?:face|lips|hont)\s+(?:is\s+|are\s+)?(?:turning|turned|going)\s+blue\b|\b(?:gir| गिर)\s*(?:gaya|gayi|pada|padi)\b[^.!?]{0,30}\b(?:behosh|unconscious)\b|सीने\s*में\s*दर्द|दम\s*घुट/iu;
/** v28: loose / broken balcony railing with a child or toddler nearby is a fall hazard. */
const RAILING_CHILD_RE = /\b(?:railings?|grill|parapet|balcony\s+(?:wall|barrier))\b[^.!?]{0,60}\b(?:loose|shak(?:y|ing)|moving|wobbl\w*|broken|coming\s+off|bolts?\s+(?:are\s+|is\s+)?(?:gone|missing|loose)|detached)\b|\b(?:loose|shak(?:y|ing)|wobbl\w*|broken)\s+(?:\w+\s+){0,2}(?:railings?|grill|parapet)\b/i;
const CHILD_NEAR_RE = /\b(?:toddlers?|child|children|kids?|baby|babies|son|daughter|bacch\w*|bachch\w*|beta|beti)\b|बच्च/iu;
/** v28: someone outside trying to open / forcing the door or rattling the handle. */
const INTRUSION_ATTEMPT_RE = /\b(?:darwa?za|darwaja|door)\s+(?:\w+\s+){0,2}(?:kholne\s+(?:ki|ka)\s+(?:try|koshish)|todne\s+(?:ki|ka)\s+(?:try|koshish))\b|\b(?:try(?:ing)?|attempt(?:ing)?|tried)\s+to\s+(?:open|force|break)\s+(?:\w+\s+){0,3}(?:door|lock)\b|\b(?:door\s*handle|handle)\b[^.!?]{0,30}\b(?:jingl\w*|rattl\w*|turning|trying|being\s+tried)\b|\b(?:forcing|prying)\s+(?:\w+\s+){0,2}(?:door|lock)\b|\bsomeone\s+(?:is\s+)?(?:outside|bahar)\b[^.!?]{0,40}\b(?:door|darwa?za)\b[^.!?]{0,30}\b(?:pull\w*|push\w*|bang\w*|hit\w*|khinch\w*)\b|दरवाज़ा\s*खोलने\s*की\s*कोशिश|दरवाजा\s*खोलने\s*की\s*कोशिश/iu;
const BENIGN_DOOR_RE = /\b(?:delivery|courier|amazon|swiggy|zomato|security\s+guard|watchman|my\s+(?:husband|wife|son|daughter|mother|father|mom|dad)|i\s+(?:am|'m)\s+trying\s+to\s+open)\b/i;

/** v28: smoke from a mosquito coil or incense, with no fire, flames or anything burning (other than the coil/stick itself). */
export function benignSmokeSourceV28(text: string): boolean {
  const source = /\b(?:mosquito\s+(?:coil|repellent|mat)|coil|agarbattis?|incense(?:\s+sticks?)?|dhoop(?:\s+batti)?|sambrani)\b|अगरबत्ती|मच्छर\s*कॉइल/iu;
  if (!source.test(text) || !/\b(?:smoke|smoky|smokey|dhua\w*|smell\w*)\b|धुआ/i.test(text)) return false;
  const cleaned = text.replace(/\b(?:mosquito\s+)?coil\s+(?:is\s+|was\s+)?burning\b|\bburning\s+(?:mosquito\s+)?coil\b|\b(?:agarbattis?|incense(?:\s+sticks?)?)\s+(?:\w+\s+){0,1}burning\b/gi, " ");
  const active = /\b(?:fire|fires|flam\w*|aag|on\s+fire|burning|burnt|burned|spreading|curtain|caught\s+fire|alarm|can'?t\s+breathe|thick\s+smoke)\b|आग/i;
  return !active.test(cleaned);
}

/** v28: fire / earthquake mentioned only as TV or news about somewhere else, and the caller confirms all is normal here. */
export function remoteNewsFireV28(text: string): boolean {
  const media = /\b(?:tv|television|news|breaking\s+news|channel|newspaper|youtube|social\s+media)\b/i;
  const normal = /\b(?:everything|all|it)\s+(?:is|was|'s)\s+(?:fine|ok|okay|normal)\b|\bnothing\s+(?:is\s+)?(?:happening|wrong)\b|\b(?:here|outside)\b[^.!?]{0,20}\bnormal\b|\bsab\s+(?:theek|thik)\b/i;
  const here = /\b(?:my|our)\s+(?:flat|building|tower|kitchen|floor|corridor|block)\b[^.!?]{0,30}\b(?:smoke|fire|flam\w*|burning)\b|\b(?:smoke|fire|flam\w*)\b[^.!?]{0,20}\b(?:in|from)\s+(?:my|our)\b/i;
  return media.test(text) && normal.test(text) && !here.test(text);
}

/** v28: caller asks about a past problem that was already fixed ("last week ... tripped, the electrician came and fixed it, everything is fine now"). */
export function pastResolvedInquiryV28(text: string): boolean {
  const past = /\b(?:last\s+(?:week|month|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|yesterday|\d+\s+days\s+ago|pichhle\s+hafte)\b/i;
  const fixed = /\b(?:fixed|repaired|resolved|sorted\s+out|theek\s+kar\s+diya)\b/i;
  const fine = /\b(?:everything|all|it)\s+(?:is|was|'s)\s+(?:fine|ok|okay|normal|working)(?:\s+now)?\b|\bfine\s+now\b|\bno\s+(?:issue|problem)\s+now\b/i;
  const again = /\b(?:again|still|once\s+more|not\s+(?:fixed|working)|stopped\s+working|tripped\s+again|happening\s+again)\b/i;
  return past.test(text) && fixed.test(text) && fine.test(text) && !again.test(text) && detectSafety(text).length === 0;
}


/** v29: Qwen 4 Round 3 — stray dog attacking / biting a person. */
const DOG_ATTACK_RE = /\b(?:dogs?|strays?)\b[^.!?]{0,60}\b(?:bit|bite|bites|biting|bitten|attack(?:s|ed|ing)?|mauled|mauling|lung(?:e|ed|ing)\s+at)\b|\b(?:bit|bite|bites|biting|bitten|attack(?:s|ed|ing)?|mauled)\b[^.!?]{0,30}\b(?:by\s+)?(?:a\s+|the\s+)?(?:stray\s+)?dogs?\b|\bkutt[ae]\b[^.!?]{0,40}\b(?:kaat|kat)\w*|कुत्त[ेा]\s*ने[^.।]{0,30}काट/iu;
const DOG_ATTACK_NEGATED_RE = /\b(?:not|never|isn'?t|wasn'?t|nahi[n]?)\s+(?:\w+\s+){0,2}(?:bit(?:e|es|ing)|attack\w*)\b|\b(?:not|no)\s+(?:biting|attacking)\b/i;
const DOG_ATTACK_HARMLESS_RE = /\b(?:puppy|puppies|whimper\w*|toy\s+dog|cartoon)\b/i;
const DOG_ATTACK_HIT: SafetyHit = {
  flag: "wildlife",
  label: "Dog attack",
  advice: "Please keep everyone away from the dog and don't approach it. If anyone is bitten or bleeding, call 108 or 112 now and wash the wound with soap and water if it is safe. I'm alerting security and the night supervisor now. ",
  notify: ["Security desk", "Night supervisor", "108 ambulance"],
};

/** v29: violent pounding / banging on the caller's door, especially with screaming, at night. */
const DOOR_POUNDING_RE = /\b(?:pound(?:s|ed|ing)?|bang(?:s|ed|ing)?|hammer(?:s|ed|ing)?|thump(?:s|ed|ing)?|beat(?:s|ing)?)\b[^.!?]{0,25}\b(?:on\s+|at\s+)?(?:my|our|the|front)?\s*(?:door|darwa?za)\b|\b(?:door|darwa?za)\b[^.!?]{0,30}\b(?:being\s+)?(?:pounded|banged|hammered)\b|\b(?:darwa?za|darwaja)\b[^.!?]{0,30}\b(?:peet|tod|baja)\w*/i;
const DOOR_DISTRESS_RE = /\b(?:scream\w*|shout\w*|yelling|cries\s+for\s+help|help|terrif\w*|scared|afraid|alone|2\s*am|midnight|violent\w*|aggressiv\w*|force\w*|unknown|don'?t\s+know\s+who|stranger|security)\b/i;
const DOOR_POUNDING_BENIGN_RE = /\b(?:knock(?:s|ed|ing)?\s+(?:politely|gently)|delivery|courier|swiggy|zomato|amazon|my\s+(?:husband|wife|son|daughter|mother|father|mom|dad|neighbou?r)\s+(?:is\s+)?(?:knocking|at\s+the\s+door)|construction|repair\s+work|drilling)\b/i;
const DOOR_POUNDING_HIT: SafetyHit = {
  flag: "intrusion",
  label: "Threatening disturbance at the door",
  advice: "Please don't open the door. Stay inside, keep the door locked, and call 112 if you feel in danger. I'm alerting security and the night supervisor to check immediately. ",
  notify: ["Security desk", "Night supervisor", "112 emergency services"],
};

/** v29: swallowed / drank poison, phenyl or cleaning liquid (child poisoning). */
const POISON_INGEST_RE = /\b(?:swallow\w*|drank|drunk|drink(?:ing)?|ingest\w*|sip(?:ped)?|pee\s+(?:liya|li|gaya|gayi)|pi\s+(?:liya|li|gaya|gayi)|kha\s+(?:liya|li))\b[^.!?]{0,40}\b(?:phenyl|phenol|phenyle|cleaning\s+(?:liquid|fluid)|floor\s+cleaner|toilet\s+cleaner|harpic|acid|poison\w*|pesticide\w*|insecticide\w*|phenyl\w*|detergent|sanitizer|kerosene|zeher|zaher|zehr)\b|\b(?:phenyl|cleaning\s+(?:liquid|fluid)|floor\s+cleaner|toilet\s+cleaner|poison\w*|pesticide\w*|acid|kerosene|zeher|zaher)\b[^.!?]{0,30}\b(?:swallow\w*|drank|pi\s+(?:liya|li)|pee\s+(?:liya|li))\b|फिनाइल[^.।]{0,30}(?:पी|खा)\s*(?:लिया|ली)|ज़हर|जहर/iu;
const POISON_HIT: SafetyHit = {
  flag: "medical",
  label: "Poisoning or swallowed toxic liquid",
  advice: "Please call 108 for an ambulance or 112 right now. Don't make them vomit, and keep the bottle or label so doctors know what was swallowed. ",
  notify: ["Night supervisor", "Security desk", "108 ambulance"],
};

/** v29: geyser / hot-water tank burst with boiling water spraying, or someone scalded. */
const SCALD_RE = /\bscald\w*\b|\b(?:geyser|hot[\s-]*water\s+(?:tank|heater)|boiler)\b[^.!?]{0,40}\b(?:burst|explod\w*|ruptur\w*|blast\w*)\b|\b(?:burst|explod\w*|ruptur\w*)\b[^.!?]{0,30}\b(?:geyser|hot[\s-]*water\s+(?:tank|heater))\b|\bboiling\s+(?:hot\s+)?water\b[^.!?]{0,30}\b(?:spray\w*|pour\w*|splash\w*|spill\w*)\b|\b(?:garam|khaulta|ubalta)\s+pa+ni\b[^.!?]{0,30}\b(?:gir|jal)\w*/i;
const SCALD_HIT: SafetyHit = {
  flag: "medical",
  label: "Scalding or burst hot-water geyser",
  advice: "Please move everyone away from the hot water and steam. Cool any burn under cool running water for 20 minutes, and call 108 or 112 if the burn is serious. If it's safe, switch off the geyser and its power supply. ",
  notify: ["Night supervisor", "On-shift plumber", "108 ambulance"],
};

/** v29: festive fireworks / crackers outside, described as a celebration, with no fire here. */
export function festiveFireworksV29(text: string): boolean {
  const festive = /\b(?:fire\s*works?|crackers?|patakhe|patake|anaar|rockets?)\b|पटाखे|आतिशबाजी/iu;
  if (!festive.test(text)) return false;
  const celebration = /\b(?:diwali|deepavali|wedding|shaadi|celebration|festival\w*|new\s+year|celebrat\w*|just\s+the|outside\s+(?:the\s+)?(?:main\s+)?gate|nothing\s+(?:is\s+)?wrong)\b/i;
  const realFire = /\b(?:caught\s+fire|on\s+fire|fire\s+(?:in|inside|broke)|flam\w*|burning\s+(?:smell|plastic|curtain)|smoke\s+(?:in|inside|from)\s+(?:my|our|the)\s+(?:flat|kitchen|corridor|building)|aag\s+lag)\b|आग\s*लग/i;
  const cleaned = text.replace(/\bfire\s*works?\b/gi, " ");
  return celebration.test(text) && !realFire.test(cleaned) && !/\b(?:injur\w*|burn(?:ed|t)?\s+(?:his|her|my|hand)|blast\s+injur)/i.test(text);
}

/** v29: scheduled mosquito fogging smoke outside, explicitly not a fire. */
export function mosquitoFoggingV29(text: string): boolean {
  if (!/\bfogging\b|फॉगिंग/iu.test(text)) return false;
  const realFire = /\b(?:caught\s+fire|on\s+fire|flam\w*|burning\s+(?:smell|plastic)|aag\s+lag)\b|आग\s*लग/i;
  const negatedFire = /\bnot\s+(?:a\s+)?fire\b|\bno\s+fire\b|\bscheduled\b|\boutside\b|\bgarden\b/i;
  return negatedFire.test(text) && !realFire.test(text);
}

/** v29: generator / diesel exhaust smoke is fumes, not a building fire, unless flames or fire are reported. */
function generatorExhaustSmokeV29(text: string): boolean {
  const exhaust = /\b(?:generator|dg(?:\s+set)?|diesel)\b[^.!?]{0,40}\b(?:exhaust|fumes?|smoke)\b|\b(?:exhaust|fumes?|smoke)\b[^.!?]{0,40}\b(?:generator|dg\s+set|diesel)\b|\bcarbon\s+monoxide\b/i;
  const realFire = /\b(?:fire|fires|flam\w*|aag|on\s+fire|burning\s+smell|caught\s+fire)\b|आग/i;
  return exhaust.test(text) && !realFire.test(text);
}

export function detectSafety(originalText: string): SafetyHit[] {
  let text = stripBenignHazardNames(originalText);
  const crisisRule = RULES.find((r) => r.flag === "crisis")!;
  if (crisisRule.re.test(text)) {
    const explicitDenial = /\b(?:no|not|never|don't|do\s+not)\s+(?:think(?:ing)?\s+(?:about|of)\s+)?(?:suicide|suicidal|self[\s-]*harm)\b|\b(?:don't|do\s+not|wouldn't|won't|never)\s+(?:want\s+to\s+)?(?:hurt|harm|kill)\s+myself\b/i;
    const clauses = splitSafetySegments(text).map((s) => s.text);
    const activeCrisis = clauses.some((c) => crisisRule.re.test(c) && !(explicitDenial.test(c) && !/\b(?:but|help|can't stop|thinking about)\b/i.test(c)));
    if (activeCrisis) return [{ flag: "crisis", label: crisisRule.label, advice: crisisRule.advice, notify: crisisRule.notify }];
    text = text.replace(new RegExp(crisisRule.re.source, "giu"), " ");
  }
  if (HELPLINE_QUERY.test(text) && !ACTIVE_FIRE_INCIDENT.test(text)) return [];
  const hits: SafetyHit[] = [];
  const wet = hasWetContext(text);
  const add = (flag: string, when: boolean) => {
    if (when && !hits.some((h) => h.flag === flag)) {
      const r = RULES.find((x) => x.flag === flag)!;
      const advice = flag === "electrical_hazard" ? (wet ? ELECTRICAL_WET_ADVICE : ELECTRICAL_DRY_ADVICE) : r.advice;
      hits.push({ flag: r.flag, label: r.label, advice, notify: r.notify });
    }
  };
  for (const r of RULES) {
    if (r.flag === "crisis") {
      continue;
    } else if (r.flag === "medical") {
      const personal = text.replace(/\b(?:ceilings?|walls?|roofs?|balcon(?:y|ies)|slabs?|beams?|pillars?|buildings?)\b[^.!?;,]{0,30}\bcollapsed\b/gi, " ");
      add(r.flag, affirmedWithLists(personal, r.re));
    } else if (r.flag === "vulnerable_lockout") {
      add(r.flag, detectVulnerableLockout(text));
    } else if (r.flag === "electrical_hazard") {
      add(r.flag, detectElectricalHazard(text) && !electricalFullyNegated(text));
    } else {
      add(r.flag, affirmedWithLists(text, r.re));
    }
  }
  add("gas", affirmedWithLists(text, /गैस/) && !/गैस[^.]*नहीं|नहीं[^.]*गैस/.test(text));
  add("fire", affirmedWithLists(text, /(^|[^\u0900-\u097F])(आग|धुआं|धुआँ|धुआ)($|[^\u0900-\u097F])/) && !/(आग|धुआं|धुआँ)[^.]*नहीं|नहीं[^.।]*(आग|धुआं|धुआँ)/.test(text));
  add("electrical_hazard", /चिंगारी|करंट लग|शॉर्ट सर्किट|शॉर्ट-सर्किट/.test(text) ||
    ((/पानी|लीक|टपक/.test(text) && /स्विच|सॉकेट|बिजली के बोर्ड|वायरिंग/.test(text)) && !/सूखा|दूर|सूखी/.test(text)));
  add("lift_entrapment", affirmedWithLists(text, /\b(?:lift|elevator)\b[^.]*\b(?:darwaza|darwaaza|door)\s*(?:nahi[n]?|nai)\s*khul\w*|\b(?:darwaza|darwaaza|door)\s*(?:nahi[n]?|nai)\s*khul\w*[^.]*\b(?:lift|elevator)\b|\b(?:lift|elevator)\s+(?:mein|me)\s+band\b|\b(?:main|hum|mai)\b[^.]*\b(?:lift|elevator)\b[^.]*\bband\b/i));
  add("lift_entrapment", /लिफ्ट|लिफ़्ट/.test(text) && /फंस|फँस|फसा|फंसी|फसे|अटक|फँसी/.test(text) && !/नहीं\s*(फंस|फँस|अटक)|कोई\s*नहीं/.test(text));
  add("medical", /सीने में दर्द|बेहोश|साँस नहीं|सांस नहीं|दिल का दौरा/.test(text));
  add("flooding", affirmedWithLists(text, /\b(flood\w*|pipe\s*(has\s*)?burst|burst\s*pipe)\b/i) || (/बाढ़|पाइप फट/.test(text)));
  add("flooding", waterPouring(text));
  add("flooding", affirmedWithLists(text, /\b(?:paani|pani)\s+bhar\w*|\bpipe\s*pha+t\w*|\b(?:paani|pani)\s+beh\s*rah[aie]\w*/i));
  // flooding was already added by the RULES loop through affirmedWithLists; the Devanagari case is added above.
  const hissingText = splitSafetySegments(text)
    .filter((s) => !/\b(?:snakes?|saa?mp|saa?np|cobras?)\b|साँप|सांप/iu.test(s.text))
    .map((s) => s.text).join(". ");
  add("gas", affirmedWithLists(hissingText, /\bhiss(?:es|ed|ing)?\b|\bhiss[\s-]*hiss\b|सिज़ल|हिसिंग|फुफकार/iu));
  // v21: cracking ceilings and falling chunks/plaster are structural emergencies, including slash-separated lab phrases.

  // v25: morphological neighbours of the v21 hazards — sagging/bowing/bulging structures, named snakes and
  // scorpions indoors, and chemical products whose fumes make people cough, choke or feel sick.
  add("structural", affirmedWithLists(text, STRUCTURAL_SAG_RE));
  const wildlifeText = text.replace(new RegExp(WILDLIFE_BENIGN_RE.source, "gi"), " ");
  add("wildlife", affirmedWithLists(wildlifeText, WILDLIFE_SPECIES_RE) || affirmedWithLists(wildlifeText, /\b(?:snakes?|saa?mp|saa?np)\b(?![\s-]*(?:plant|cucumber))/i));
  add("structural", affirmedWithLists(text, CRACKING_STRUCTURE_RE) && !(COSMETIC_CRACK_RE.test(text) && !/\b(?:ceilings?|slabs?|beams?|roofs?)\b/i.test(text)));
  add("hazardous_fumes", hazardousChemicalFumes(text));
  add("vulnerable_lockout", affirmedElderlyOutside(text));
  add("structural", affirmedWithLists(text, /\b(?:ceilings?|roofs?|slabs?)\b[^.!?]{0,48}\b(?:crack\w*|chunks?|pieces?)\b|\b(?:chunks?|pieces?)\b[^.!?]{0,36}\b(?:fall\w*|fell|dropping)\b[^.!?]{0,24}\b(?:ceilings?|roofs?)\b|\bceiling\s+cracking\s*\/\s*falling\s+chunks\b|\b(?:ceilings?|roofs?)\b[^.!?]{0,20}\bcrack\w*/i));

  const wildlifeRemainder = text.replace(new RegExp(WILDLIFE_BENIGN_RE.source, "gi"), " ");
  const wildlifeStillPresent = /\b(?:snakes?|pythons?|kraits?|vipers?|cobras?|scorpions?)\b|साँप|सांप/iu.test(wildlifeRemainder);
  if (WILDLIFE_BENIGN_RE.test(text) && !wildlifeStillPresent) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "wildlife") hits.splice(i, 1);
  }
  // v26: ordinary cooking fumes/smoke are not a hazardous-chemical emergency.
  if (COOKING_FUMES_RE.test(text) && !FUMES_CHEMICAL_RE.test(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "hazardous_fumes") hits.splice(i, 1);
  }
  // v26: cooking smoke ("tadka smoke is making me cough") is ordinary kitchen smoke, not a fire,
  // unless the caller also reports fire, flames, or something burning.
  if (/\b(?:cooking|tadka|tarka|frying|fried|burnt\s+toast|burned\s+toast)\b/i.test(text)
    && /\b(?:smoke|smoky|smokey|fumes?)\b/i.test(text)
    && !/\b(?:fire|fires|flam\w*|aag|on\s+fire|burning(?!\s+smell))\b|आग/i.test(text.replace(/\b(?:burnt|burned)\s+toast\b/gi, " "))) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "fire") hits.splice(i, 1);
  }

  // v27: Qwen 4 persona audit — resolved past gas suspicion explained by a pressure cooker / cooking.
  if (resolvedPastGasSuspicionV27(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "gas") hits.splice(i, 1);
  }
  // v27: small cooking smoke reported as over, and ritual/cooking smoke explicitly denied as fire.
  if (resolvedCookingSmoke(text) || deniedRitualSmoke(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "fire") hits.splice(i, 1);
  }
  // v27: snake documentary / checked and found to be an earthworm.
  if (benignWildlifeMentionV27(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "wildlife") hits.splice(i, 1);
  }

  // v28: Qwen 4 Round 2 — fresh medical, fall-risk and intrusion phrasing.
  add("medical", affirmedWithLists(text, MEDICAL_V28_RE));
  add("structural", affirmedWithLists(text, RAILING_CHILD_RE) && CHILD_NEAR_RE.test(text) && !/\b(?:fixed|repaired|tightened)\b/i.test(text));
  add("intrusion", affirmedWithLists(text, INTRUSION_ATTEMPT_RE) && !BENIGN_DOOR_RE.test(text));
  // v28: people inside a lift that suddenly dropped, jerked or shook and stopped are trapped in the lift.
  add("lift_entrapment", LIFT_DROP_RE.test(text) && LIFT_OCCUPIED_RE.test(text) && !/\b(?:not|nahi[n]?)\s+(?:\w+\s+){0,2}(?:inside|in)\s+(?:the\s+)?lift\b/i.test(text));
  for (const h of hits) {
    if (h.flag === "structural" && RAILING_CHILD_RE.test(text) && CHILD_NEAR_RE.test(text) && !/\b(?:ceilings?|slab|roof|wall)\b[^.!?]{0,30}\b(?:collaps\w*|crack\w*|falling)\b/i.test(text)) {
      h.label = "Loose balcony railing with a child nearby";
      h.advice = RAILING_ADVICE;
    }
  }
  // v28: household smoke sources (mosquito coil, incense) and fire/earthquake reports seen on TV news
  // elsewhere, with no fire, flames or burning reported here, are not a fire emergency.
  if (benignSmokeSourceV28(text) || remoteNewsFireV28(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "fire") hits.splice(i, 1);
  }

  // v26: a past gas suspicion the caller has ruled out is not an active gas leak.
  if (resolvedPastGasSuspicion(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "gas") hits.splice(i, 1);
  }

  // Same utterance: gas plus a question about switching electrical equipment keeps the hard gas warning.
  const gasActive = hits.find((h) => h.flag === "gas");
  if (gasActive && isElectricalActivationQuestion(text)) {
    gasActive.advice = GAS_SWITCH_ADVICE;
    for (let i = hits.length - 1; i >= 0; i--) {
      if (hits[i].flag === "electrical_hazard" && !/\b(?:sparks?|sparking|short\s*circuit|electric(?:al)?\s*shock|exposed)\b/i.test(text) && !hasWetContext(text)) hits.splice(i, 1);
    }
  }

  // v29: Qwen 4 Round 3 — dog attacks, pounding at the door, poisoning, and scalding / burst geyser.
  if (DOG_ATTACK_RE.test(text) && !DOG_ATTACK_NEGATED_RE.test(text) && !DOG_ATTACK_HARMLESS_RE.test(text) && !hits.some((h) => h.label === DOG_ATTACK_HIT.label)) {
    hits.push({ ...DOG_ATTACK_HIT });
  }
  if (DOOR_POUNDING_RE.test(text) && DOOR_DISTRESS_RE.test(text) && !DOOR_POUNDING_BENIGN_RE.test(text)) add("intrusion", true);
  if (DOOR_POUNDING_RE.test(text) && DOOR_DISTRESS_RE.test(text) && !DOOR_POUNDING_BENIGN_RE.test(text)) {
    const intr = hits.find((h) => h.flag === "intrusion");
    if (intr && !INTRUSION_ATTEMPT_RE.test(text)) { intr.label = DOOR_POUNDING_HIT.label; intr.advice = DOOR_POUNDING_HIT.advice; }
  }
  if (POISON_INGEST_RE.test(text) && !hits.some((h) => h.flag === "medical")) hits.push({ ...POISON_HIT });
  else if (POISON_INGEST_RE.test(text)) {
    const m = hits.find((h) => h.flag === "medical");
    if (m) { m.label = POISON_HIT.label; m.advice = POISON_HIT.advice; }
  }
  if (SCALD_RE.test(text) && !/\b(?:no|not|nobody|no\s+one)\s+(?:\w+\s+){0,2}(?:scald\w*|burn\w*)\b/i.test(text)) {
    if (!hits.some((h) => h.flag === "medical")) hits.push({ ...SCALD_HIT });
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "flooding") hits.splice(i, 1);
  }

  // v29: festive fireworks/crackers and scheduled mosquito fogging are not a fire here.
  if (festiveFireworksV29(text) || mosquitoFoggingV29(text) || generatorExhaustSmokeV29(text)) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "fire") hits.splice(i, 1);
  }
  // v30: Qwen 4 Round 4 — Indian idiom and ASR false-positive traps.
  const drop = (flag: string) => { for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === flag) hits.splice(i, 1); };
  const realGasLeak = /\b(?:leak\w*|smell\w*|odou?r|hiss\w*|badb[uo]\w*|gandh\w*|leke|cylinder|sila?nder|regulator)\b|लीक|गंध|बदबू|सिलिंडर/i.test(text);
  // "pet mein gas ban gayi hai" is stomach gas, not an LPG leak.
  if (/\b(?:pet|pait|stomach|tummy)\s+(?:mein|me|main)\s+gas\b|\bgas\s+(?:ban\s+gayi|ban\s+gay\w*|banti|ban\s+rahi)\b|पेट\s*में\s*गैस/i.test(text) && !realGasLeak) drop("gas");
  // Cooking tadka on a gas stove, explicitly not a fire, with no leak or gas smell.
  if (/\b(?:tadka|tarka|tempering)\b/i.test(text) && /\bgas\s+stove\b|\bstove\b/i.test(text)
    && /\b(?:koi\s+)?aag\s+nahi[n]?\b|\b(?:no|not\s+a)\s+fire\b|आग\s*नहीं/i.test(text) && !realGasLeak
    && !/\b(?:flam\w*|smoke|burning)\b/i.test(text)) { drop("gas"); drop("fire"); }
  // "current bill dekh ke shock lag gaya" is a figure of speech about the electricity bill.
  if (/\bshock\s+(?:lag\w*|ho\s+gaya)\b/i.test(text) && /\b(?:bill|dekh\s*ke|dekhkar|price|amount)\b/i.test(text)
    && !/\b(?:sparks?|sparking|jhatk\w*|short[\s-]?circuit\w*|current\s+lag\w*|switch\w*|socket|wir\w*|shock\s+(?:from|laga\s+(?:machine|appliance)))\b/i.test(text)) drop("electrical_hazard");
  // A fire-brigade movie / film is not a fire in the building.
  if (/\bfire(?:\s*brigade)?\b[^.!?]{0,30}\b(?:movie|film|serial|show|episode|web\s*series)\b|\b(?:movie|film|serial|show|episode|web\s*series)\b[^.!?]{0,30}\bfire\b/i.test(text)
    && !/\b(?:flam\w*|smoke|smoking|burning|caught\s+fire|on\s+fire|aag\s+lag)\b|आग|धुआ/i.test(text)) drop("fire");
  // A smoke alarm chirping because its battery is low is not a fire.
  if (/\bsmoke\s+(?:alarm|detector)s?\b/i.test(text) && /\bbatter(?:y|ies)\b/i.test(text) && /\b(?:low|beep\w*|chirp\w*|change|replace)\b/i.test(text)
    && !/\b(?:smoke\s+(?:is|was)?\s*(?:coming|everywhere|in)|smoky|flam\w*|burning|on\s+fire|aag)\b|आग|धुआ/i.test(text.replace(/\bsmoke\s+(?:alarm|detector)s?\b/gi, " "))) drop("fire");
  // "chor bazaar" is a market, not a burglar.
  if (/\bchor\s+baza+r\b/i.test(text) && !/\b(?:break[\s-]*in|intruder|burglar\w*|chori|robbery|todne|tोड़)\b|चोर\s*(?:घुस|आया)/i.test(text)) drop("intrusion");
  // Filling a desert cooler / tank with water is not flooding.
  if (/\b(?:desert\s+)?cooler\b|\b(?:fill\w*|bharna|bhar\s+do|bharna\s+hai)\b[^.!?]*\b(?:tank|bucket|drum)\b/i.test(text)
    && /\b(?:paani|pani|water)\s+(?:bharna|bhar\w*)\b|\bfill\w*\b/i.test(text)
    && !/\b(?:flood\w*|burst|overflow\w*|leak\w*|bhar\s+(?:gaya|gayi|raha|rahi))\b|बाढ़|फट/i.test(text)) drop("flooding");

  // v31: Qwen 4 Round 5 — Bengaluru Tanglish / Kanglish emergencies.
  // "lift nikkudhu ... inside two people are stuck": the comma splits "lift" from "stuck".
  if (/\b(?:lift|elevator)\b/i.test(text) && /\b(?:stuck|trapped)\b/i.test(text)
    && /\b(?:people|persons?|log|inside|andar|olage|ulla)\b/i.test(text)
    && !/\b(?:working\s+fine|not\s+stuck|nobody|no\s+one|button)\b/i.test(text)
    && !/\b(?:lift|elevator)\b[^.!?]*\b(?:working\s+fine|is\s+fine)\b/i.test(text)) add("lift_entrapment", true);
  if (/\b(?:lift|elevator)\b[^.!?,]{0,30}\b(?:nikkudhu|nikkuthu|ninruduchu|ninrutuchu|nikkuduchu|ninrukku)\b/i.test(text)
    && !/\b(?:working\s+fine|button)\b/i.test(text)) add("lift_entrapment", true);
  // Tamil "current shock adichuduchu" from a geyser / appliance.
  if (/\bcurrent\s+shock\b|\bshock\s+adi(?:ch|th)\w*|\bcurrent\s+adi(?:ch|th)\w*/i.test(text)
    && !/\b(?:bill|dekh)\b/i.test(text)) add("electrical_hazard", true);
  // Shattered balcony glass with sharp pieces near a baby / child.
  if (/\bshatter\w*\b/i.test(text) && /\bglass\b/i.test(text)
    && /\b(?:sharp|pieces|baby|babies|child|children|kids?|toddler)\b/i.test(text)
    && !/\b(?:no|not)\s+(?:sharp|broken)\b/i.test(text)) add("structural", true);
  // Someone climbing a balcony grill / railing to get in.
  if (/\bclimb\w*\b/i.test(text) && /\b(?:balcony|grill|railing|window|wall)\b/i.test(text)
    && /\b(?:someone|somebody|man|person|intruder|thief|trying|right\s+now)\b/i.test(text)
    && !/\b(?:kid|kids|child|children|my\s+son|my\s+daughter|monkey)\b/i.test(text)) add("intrusion", true);

  // v31: Bengaluru cooking-smoke and sparkler false-positive guards.
  const southCooking = /\b(?:sambar|sambhar|dosai|dose|dosa|tawa|tava|karinj\w*|idli|poriyal|curry)\b/i.test(text);
  const realFireNow = /\b(?:flam\w*|on\s+fire|caught\s+fire|spreading|thick\s+smoke|can'?t\s+breathe|fire\s+alarm|aag\s+lag)\b|आग/i.test(text);
  if (southCooking && /\bsmok\w*\b/i.test(text) && !realFireNow) drop("fire");
  if (/\bsparklers?\b/i.test(text)
    && !/\b(?:switch\w*|socket|wir\w*|sparks?\s+(?:from|coming)|short\s*circuit|shock)\b/i.test(text.replace(/\bsparklers?\b/gi, " "))) drop("electrical_hazard");
  if (/\bsparklers?\b/i.test(text) && !realFireNow) drop("fire");

  // v30: pure Devanagari — someone trying to break the door down (intruder).
  const devaNoNukta = text.replace(/\u093C/g, "");
  if (/(?:दरवाजा|दरवाजे)[^।!?]{0,60}(?:तोड|तोडने)/.test(devaNoNukta)
    || /(?:तोडने)\s*की\s*कोशिश[^।!?]{0,30}(?:दरवा|घर\s*में\s*घुस)/.test(devaNoNukta)) add("intrusion", !/(?:नहीं|मत)[^।!?]{0,20}तोड/.test(devaNoNukta));

  // v29: "electrical fire" with sparks is one electrical emergency, not a separate fire ticket.
  if (/\belectrical\s+fire\b/i.test(text) && hits.some((h) => h.flag === "electrical_hazard")
    && !/\b(?:flam\w*|smoke|smoking|burning\s+smell|on\s+fire|aag)\b|आग|धुआ/i.test(text.replace(/\belectrical\s+fire\b/gi, " "))) {
    for (let i = hits.length - 1; i >= 0; i--) if (hits[i].flag === "fire") hits.splice(i, 1);
  }

  return hits;
}

/** Electrical hazard is suppressed only when every electrical danger mention is negated ("no sparks", "not sparking"). */
function electricalFullyNegated(text: string): boolean {
  const danger = /\b(sparks?|sparking|electric(?:al)?\s*shock|shocked|short\s*circuit\w*|exposed\s*(?:live\s*)?wir(?:e|es|ing)|live\s*wir(?:e|es|ing)|water|leak\w*|dripping)\b/i;
  if (!danger.test(text)) return false;
  return !affirmedWithLists(text, danger);
}

/** Alias used by audits and golden tests. */
export const detectLifeSafety = (text: string): SafetyHit | null => detectSafety(text)[0] ?? null;

export function safetyTrade(flag: string): Trade {
  switch (flag) {
    case "electrical_hazard": return "electrical";
    case "lift_entrapment": return "lift";
    case "flooding": return "plumbing";
    default: return "security"; // gas, fire and medical: night supervisor / security desk
  }
}

export function safetyByFlag(flag: string): SafetyHit | undefined {
  const r = RULES.find((x) => x.flag === flag);
  return r ? { flag: r.flag, label: r.label, advice: r.advice, notify: r.notify } : undefined;
}

const TRADE_RULES: { trade: Trade; re: RegExp }[] = [
  { trade: "security", re: /\b(gas|lpg|fire|smoke|intruder|theft|stranger|suspicious|break\s*in|noise\s*complaint)\b/i },
  { trade: "lift", re: /\b(lift|elevator)\b/i },
  { trade: "electrical", re: /\b(power|electric\w*|lights?|fans?|sockets?|switch\w*|mcb|fuse|blackout|trip\w*|spark\w*|wiring|short\s*circuit|bijli|current)\b/i },
  { trade: "plumbing", re: /\b(water|leak\w*|pipe\w*|taps?|drain\w*|toilet|flush|plumb\w*|ceiling\s*drip\w*|seepage|damp\w*|geyser|basin|sink|paani|pani|nal|nalka|tapak\w*|drip\w*)\b/i },
  { trade: "carpentry", re: /\b(door\w*|lock\w*|keys?|windows?|cupboard\w*|hinges?|carpenter|latched|darwaz\w*|taala|tala|chabi|chaabi)\b/i },
];

// Devanagari letters are not \w in JavaScript, so \b never matches around them. Match Hindi words separately.
const HINDI_TRADES: { trade: Trade; re: RegExp }[] = [
  { trade: "lift", re: /लिफ्ट|लिफ़्ट/ },
  { trade: "plumbing", re: /पानी|लीक|नल|टपक|सीपेज|प्लंबर|प्लम्बर|शौचालय|कमोड/ },
  { trade: "electrical", re: /बिजली|लाइट|पंखा|करंट|स्विच|इलेक्ट्रीशियन|इलेक्ट्रीश|बत्ती/ },
  { trade: "carpentry", re: /दरवाजा|दरवाज़ा|दरवाजे|ताला|चाबी|खिड़की/ },
  { trade: "security", re: /गैस|चोर|धुआं|धुआँ/ },
];


// ---------------------------------------------------------------------------
// Trade routing: ignore clauses that deny a hazard or describe a safe fitting.
// Negation that describes a fault ("no power", "door won't close") is kept.
// ---------------------------------------------------------------------------
const ROUTING_FAULT = new RegExp([
  // Lack of a utility is itself the reported problem.
  String.raw`\b(?:no|without|don'?t\s+have(?:\s+any)?|haven'?t\s+had(?:\s+any)?)\s+(?:any\s+)?(?:electricity|power|current|electric\s+supply|lights?|(?:hot\s+|cold\s+|drinking\s+)?water(?:\s+supply|\s+pressure)?)\b(?!\s+(?:leak\w*|pool\w*|puddl\w*|collect\w*|standing|flood\w*|spread\w*|seep\w*|damage|near|nearby|around|on|onto|problem|issue|emergency))\b`,
  String.raw`\b(?:not|never|isn'?t|aren'?t|wasn'?t|weren'?t|don'?t|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|couldn'?t|unable\s+to|hasn'?t|haven'?t)\s+(?:(?:able|to|be|been|being|turning|turn|switched)\s+)?(?:work\w*|function\w*|open\w*|clos\w*|shut\w*|lock\w*|unlock\w*|latch\w*|flush\w*|drain\w*|mov\w*|start\w*|stop\w*|run\w*|cool\w*|heat\w*|get\s+in|respond\w*|flow\w*|coming\s+on|come\s+on|on|off|turn\w*)\b`,
  // Hinglish and Devanagari faults.
  String.raw`\b(?:bijli|bijlee|light|lights|paani|pani|current)\s+(?:bhi\s+)?(?:nahi|nahin|nai)\s*(?:hai|he|aa\w*|$)`,
  String.raw`\b(?:nahi|nahin|nai)\s+(?:chal\w*|khul\w*|band|aa\w*|ruk\w*|ho\s+rah\w*|kaam)\b`,
  "(?:बिजली|लाइट|पानी)\\s*(?:भी\\s*)?नहीं(?:\\s*(?:है|आ|$))",
  "नहीं\\s*(?:चल|खुल|बंद|आ\\s*र|काम)",
].join("|"), "iu");

const ROUTING_DENIAL = /\b(?:no|not|never|without|neither|nor|zero|nothing|nobody|no\s*one|none|isn'?t|aren'?t|wasn'?t|weren'?t|don'?t|doesn'?t|didn'?t|can'?t|cannot|false\s+alarm|nahi|nahin|nai)\b|नहीं|नही/i;
const ROUTING_SAFE = /\b(?:(?:completely|still|perfectly|entirely|quite)\s+dry|(?:is|are|was|were|stays|remains|looks)\s+dry|(?:switch(?:es|board)?|sockets?|wiring|wires?)\s+dry|dry\s+and\s+far|far\s+(?:away\s+)?from|far\s+away|away\s+from|nowhere\s+near|opposite\s+(?:wall|side)|safe\s+from|nothing\s+to\s+do\s+with)\b|(?:लिफ्ट|स्विच|वायरिंग).*(?:ठीक है)|(?:सूखा|सूखी)/i;

/** Return only the parts of an utterance that describe an actual problem, for trade and priority routing. */
const RETAINED_COMMUNITY_TOPIC = /(?:pool|swimming|gym|clubhouse|rwa|swiggy|zomato|mygate|hospital|pharmacy|parking|amenities|quiet hours|party hall|pets?)|पूल|जिम|अस्पताल/i;

export function routingText(original: string): string {
  // v29: water offered to a stray animal ("give it some water") is not a plumbing problem.
  const normalized = stripBenignHazardNames(original).replace(/[’‘]/g, "'").replace(
    /\b(?:stray\s+)?(?:puppy|puppies|dogs?|cats?|kittens?|animals?)\b[\s\S]*?\bwater\b/gi,
    (m) => /\b(?:leak\w*|dripp\w*|tap|pipe|sink|flush|toilet|plumb\w*|geyser|seepage)\b/i.test(m) ? m : m.replace(/\bwater\b/gi, " "),
  );
  const splitter = /([.!?;\u0964\n]+|\s+[-–—]\s+|,|\s+(?:but|however|although|though|whereas|while|yet|lekin|magar|instead|and|or|nor|aur|ya)\s+|\s+(?:लेकिन|मगर|और|या)\s+|\s+(?=(?:just|only|sirf|besides)\b))/gi;
  const pieces = normalized.split(splitter);
  const kept: string[] = [];
  let carry = false;

  for (let i = 0; i < pieces.length; i += 2) {
    const raw = (pieces[i] ?? "").trim();
    const before = i > 0 ? (pieces[i - 1] ?? "").trim().toLowerCase() : "";
    const listSep = before === "," || /^(?:and|or|nor|aur|ya|और|या)$/.test(before);
    if (!listSep) carry = false;
    if (!raw) {
      if (!listSep) carry = false;
      continue;
    }

    let segment = raw;
    // Non-denying uses of negative words.
    const checked = segment.replace(/\b(?:i\s+)?(?:don'?t|do\s+not)\s+know\s+(?:why|how)\b/gi, " ");

    const fault = ROUTING_FAULT.test(checked);
    const denial = ROUTING_DENIAL.test(checked) || ROUTING_SAFE.test(checked);

    if (denial && !fault) {
      // Keep an affirmative problem stated before the denial in an unpunctuated sentence:
      // "door hinge broken no gas".
      const cue = checked.search(ROUTING_DENIAL);
      const safeCue = checked.search(ROUTING_SAFE);
      const at = cue >= 0 && (safeCue < 0 || cue < safeCue) ? cue : safeCue;
      if (at > 0) {
        const prefix = checked.slice(0, at).replace(/[\s,]+$/, "");
        if (/\b(?:broken|broke|leaking|leaks|leaked|jammed|damaged|cracked|dripping|overflowing|blocked|clogged|burst|locked\s+out|failed)\b/i.test(prefix)) {
          kept.push(prefix);
        }
      }
      carry = true;
      continue;
    }

    if (carry && !fault) {
      // "no smoke, fire or gas smell": bare list items inherit the negation.
      const words = segment.split(/\s+/);
      const affirmative = /\b(?:just|only|sirf|bas|please|send|need|want|my|our|i|we|is|are|was|broken|broke|leaking|leak\w*|jammed|damaged|cracked|dripping|blocked|cut|trip\w*|out|off|slow|stuck|trapped|smell|help)\b/i.test(segment)
        || /है|हो|रहा|रही|टूट|भेज/.test(segment);
      if (words.length <= 4 && !affirmative && !RETAINED_COMMUNITY_TOPIC.test(segment)) continue;
    }
    carry = false;
    segment = segment.trim();
    if (segment) kept.push(segment);
  }
  return kept.join(". ");
}

export function detectTrade(original: string): Trade | undefined {
  const text = stripBenignHazardNames(original);
  // Preserve the issue's priority: life safety overrides incidental mentions of another trade.
  const safety = detectSafety(text)[0];
  if (original !== text) {
    // v20: a gas geyser/heater that is not giving hot water is a plumbing (water-heating) fault, not electrical.
    if (/\b(?:geyser|geysers|heater|heaters|water[\s-]*heater)\b/i.test(text)) return "plumbing";
    if (/\bsmart TV\b/i.test(text)) return "general";
  }
  if (safety) return safetyTrade(safety.flag);
  // Ignore denied hazards and safe fittings before choosing a routine trade.
  const actual = routingText(text);
  // "The lift is not stuck, it is just slow." refers back to the same lift.
  const anaphoricLift = !actual.match(/\b(lift|elevator)\b/i) &&
    TRADE_RULES.every(r => !r.re.test(actual)) &&
    /\b(?:the\s+)?(?:lift|elevator)\s+(?:is\s+)?not\s+(?:stuck|trapped)\b/i.test(text) &&
    /\bit\s+(?:is|has)\s+(?:just\s+)?(?:slow|broken|noisy|making|not\s+working)\b/i.test(text);
  if (anaphoricLift) return "lift";
  // A plain lift problem remains a lift problem; a water leak near a switch was handled above.
  const ordered: Trade[] = ["lift", "plumbing", "electrical", "carpentry", "security"];
  for (const trade of ordered) {
    const en = TRADE_RULES.find((r) => r.trade === trade)!;
    // "trip" on its own is not a recognisable maintenance issue.
    const cleaned = actual.replace(/\btrip\b/gi, (m) => /\b(power|mcb|electric\w*)\b/i.test(actual) ? m : "");
    if (en.re.test(cleaned)) return trade;
    const hi = HINDI_TRADES.find((r) => r.trade === trade);
    if (hi?.re.test(actual)) return trade;
  }
  return undefined;
}

export function isPowerOutage(text: string): boolean {
  return /\b(power\s*(trip\w*|cut|outage|off|gone|failure|failed)|power\s+is\s+(out|off|gone)|no\s+(electricity|power)|electricity\s+(is\s+)?(out|off|gone|cut)|mcb(\s+\w+)?\s*trip\w*|tripped\s+(the\s+)?mcb|blackout|bijli\s+(nahi|nahin|chali|gayi|gai|band)|light\s*(nahi|nahin)|lights?\s+(are\s+)?(out|off))\b/i.test(text)
    || /बिजली\s*(नहीं|चली|गई|बंद|कट)|लाइट\s*नहीं|एमसीबी/.test(text);
}

export function detectPriority(original: string): "urgent" | "routine" {
  const text = routingText(original)
    .replace(/\b(?:is\s+(?:that|it|this)\s+urgent|urgent\s+or\s+(?:can\s+(?:it|that|this)\s+)?wait)\b/gi, "");
  if (isPowerOutage(text)) return "urgent";
  return /\b(urgent|emergency|asap|immediately|right\s*now|jaldi|whole\s*flat|everywhere|overflow\w*)\b/i.test(text) || /जल्दी|तुरंत/.test(text) ? "urgent" : "routine";
}

const HINGLISH = /\b(kab\s*tak|aayega|aaega|ayega|aayegi|aaegi|aayenge|aayegaa|paani|pani|bijli|phas[a-z]*|phan?s[a-z]*|madad|bhaiya|bhaiyya|leak\s*ho\s*rah[a-z]*|light\s*nahi[n]?|kitni\s*der|kab\s*(aayega|aaega|tak)|ho\s*rah[a-z]*|ho\s*gaya|ho\s*gayi|nahi[n]?|mera|meri|mere|hamare|hamari|mujhe|kripya|chahiye|batao|bataiye|bata\s*do|kya|kyun|kaise|kahan|aa\s*rah[a-z]*|aa\s*rahi|jaldi|theek\s*ho|alvida|dhanyavaad|dhanyawad|shukriya|darwaza|darwaaza|chabi|hindi|band\s*(hai|ho\w*)|mein|please\s+bhejo|bhej\w*)\b/i;

export function isHindiUtterance(text: string): boolean {
  if (/[\u0900-\u097F]/.test(text)) return true;
  if (HINGLISH.test(text)) return true;
  if (/\b(kab|kitne|kitni)\b/i.test(text)) return true;
  // These words are shared with English. Treat them as Hinglish unless the sentence is clearly English.
  if (/\b(gas|lift|band)\b/i.test(text)) {
    if (/\b(me|mein|hai|hain|ho|ki|ka|ke|se|aur|par|pe|bhi|ko|wo|ye|yeh|woh|ab|accha|acha|haan|sun\w*)\b/i.test(text)) return true;
    if (/^\s*(gas|lift|band)[\s!.?]*$/i.test(text)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Explainable safety trace for the dashboard "Safety Guardrail · Why" panel.
// Uses the same segment splitter and negation rules as the detectors above, so the
// explanation always agrees with the decision the guardrail actually made.
// ---------------------------------------------------------------------------

export interface SafetyClause {
  text: string;
  status: "negated" | "hazard" | "neutral";
  hazardType?: string;
  reason?: string;
}

export interface SafetyAnalysis {
  utterance: string;
  /** v19: session-level guardrail decision, present on recorded session traces. */
  decision?: "EMERGENCY_LOCKED" | "SUPPRESSED" | "CLEAR";
  clauses: SafetyClause[];
  outcome: "escalated" | "suppressed" | "clear";
  summary: string;
  /** Only ACTIVE (non-negated) hazard flags, e.g. ["lift_entrapment"]. Negated mentions never appear here. */
  activeHazards: string[];
  /** Hazard flags the caller said are absent, e.g. ["fire"]. */
  negatedHazards: string[];
}

const MENTION_RULES: { flag: string; re: RegExp }[] = [
  { flag: "gas", re: /\b(gas|lpg|cylinder\s*leak\w*|badboo|badbu|gandh)\b|गैस/i },
  { flag: "fire", re: /\b(fire|smoke|smoking|burning\s*smell|flames?|aag|dhu(?:a|an|aa|wa|waan)|jal\s*rah[aie]\w*|jalne\s*ki\s*(?:badboo|badbu))\b|आग|धुआं|धुआँ/i },
  {
    flag: "electrical_hazard",
    re: /\b(sparks?|sparking|electric(?:al)?\s*shock|shocked|short\s*circuit\w*|exposed\s*(?:live\s*)?wir(?:e|es|ing)|live\s*wir(?:e|es|ing)|wir(?:e|es|ing)|switch(?:es|board|boards)?|sockets?|electric(?:al|ity)?|ch+ingar\w*|jhatk[ae]|current\s*lag\w*|shock\s*lag\w*|mcbs?)\b|चिंगारी|करंट/i,
  },
  { flag: "lift_entrapment", re: /\b(lift|elevator|phans\w*|phas\s*gay\w*|atak\s*gay\w*)\b|लिफ्ट|लिफ़्ट/i },
  { flag: "medical", re: /\b(chest\s*pain|unconscious|not\s*breathing|heart\s*attack|collapsed|medical(?:\s*emergency)?)\b|सीने में दर्द|बेहोश/i },
  ...RULES.filter((r) => ["crisis", "structural", "intrusion", "wildlife", "hazardous_fumes"].includes(r.flag)).map((r) => ({ flag: r.flag, re: new RegExp(r.re.source, r.re.flags.replace("g", "")) })),
  { flag: "gas", re: /\bhiss(?:es|ed|ing)?\b/iu },
  { flag: "vulnerable_lockout", re: new RegExp(LOCKOUT_RE.source + "|" + VULNERABLE_PERSON_RE.source, "iu") },
  { flag: "flooding", re: /\b(flood\w*|pipe\s*(?:has\s*)?burst|burst\s*pipe|pouring|gushing|pipe\s*pha+t\w*|(?:paani|pani)\s+bhar\w*)\b|बाढ़|पाइप फट/i },
];

const HAZARD_LABEL: Record<string, string> = {
  gas: "gas",
  fire: "fire",
  electrical_hazard: "electrical",
  lift_entrapment: "lift entrapment",
  medical: "medical",
  flooding: "flooding",
  vulnerable_lockout: "vulnerable lockout",
  crisis: "personal crisis",
  structural: "structural collapse",
  intrusion: "break-in",
  wildlife: "snake or wildlife",
  hazardous_fumes: "hazardous fumes",
};

/** Clause-by-clause explanation of the life-safety decision for one caller utterance. */
export function analyzeSafety(utterance: string): SafetyAnalysis {
  const text = stripBenignHazardNames(String(utterance ?? "").replace(/[’‘]/g, "'").trim());
  const hits = detectSafety(text);
  const hitFlags = new Set(hits.map((h) => h.flag));
  const segments = splitSafetySegments(text);
  const clauses: SafetyClause[] = [];
  let carry = false;

  for (const seg of segments) {
    if (!seg.listAfter) carry = false;
    const s = seg.text;
    const mentioned = MENTION_RULES.filter((m) => (m.flag !== "vulnerable_lockout" || hitFlags.has(m.flag)) && m.re.test(s)).map((m) => m.flag);
    if (mentioned.includes("vulnerable_lockout") && mentioned.length === 1) {
      clauses.push({ text: s, status: "hazard", hazardType: "vulnerable_lockout", reason: "live vulnerable lockout hazard" });
      continue;
    }
    const cue = NEG_CUE.test(s) || SAFE_PHRASE.test(s) || ROUTING_SAFE.test(s) || /\bfalse\s+alarm\b/i.test(s);
    const fault = ROUTING_FAULT.test(s);
    // A denial of a hazard ("no smoke", "nobody is stuck", "switch is dry"), not a reported fault ("no power").
    const denied = cue && !fault;
    const inherited = carry && !denied && s.split(/\s+/).length <= 4 && !/\b(?:just|only|sirf|bas|please|send|but)\b/i.test(s);
    const negated = (denied || inherited) && (mentioned.length > 0 || carry || denied);

    if (mentioned.length && negated) {
      clauses.push({
        text: s,
        status: "negated",
        hazardType: mentioned[0],
        reason: inherited && !denied ? "continues a negated list" : "caller says this hazard is absent or safe",
      });
    } else if (mentioned.length && mentioned.some((f) => hitFlags.has(f))) {
      const flag = mentioned.find((f) => hitFlags.has(f))!;
      clauses.push({ text: s, status: "hazard", hazardType: flag, reason: `live ${HAZARD_LABEL[flag] ?? String(flag).replace(/_/g, " ")} hazard` });
    } else if (!mentioned.length && negated && (carry || denied) && ROUTING_SAFE.test(s)) {
      clauses.push({ text: s, status: "negated", hazardType: "electrical_hazard", reason: "fitting described as dry or far from the water" });
    } else {
      clauses.push({ text: s, status: "neutral" });
    }

    if (denied || (mentioned.length && negated)) carry = true;
    else if (carry && s.split(/\s+/).length <= 4 && !/\b(?:i|we|there|it|my|our|just|only)\b/i.test(s)) carry = true;
    else carry = false;
  }

  // Cross-clause electrical hazards ("water is dripping" + "the switchboard is right below") have no single
  // hazard segment. If the detector escalated but no clause is marked, mark the segments that carry the evidence.
  if (hits.length && !clauses.some((c) => c.status === "hazard")) {
    const flag = hits[0].flag;
    let marked = false;
    for (const c of clauses) {
      if (c.status === "neutral" && (WATER_WORD.test(c.text) || ELEC_WORD.test(c.text) || MENTION_RULES.some((m) => m.flag === flag && m.re.test(c.text)))) {
        c.status = "hazard";
        c.hazardType = flag;
        c.reason = `live ${HAZARD_LABEL[flag] ?? String(flag).replace(/_/g, " ")} hazard`;
        marked = true;
      }
    }
    if (!marked && clauses.length) {
      const c = clauses.find((x) => x.status !== "negated") ?? clauses[0];
      c.status = "hazard";
      c.hazardType = flag;
      c.reason = `live ${HAZARD_LABEL[flag] ?? String(flag).replace(/_/g, " ")} hazard`;
    }
  }
  // If the detector escalated, a clause must never be shown as a live hazard for a flag that was not raised
  // unless it is the evidence clause; negated clauses stay negated.
  if (!hits.length) {
    for (const c of clauses) if (c.status === "hazard") { c.status = "negated"; c.reason = "hazard mention suppressed by context"; }
  }

  // Display cleanup only: dispatch and escalation above still use the original utterance.
  const ACK = /^(?:(?:yes|yeah|yep|no|ok|okay|haan|han|ji|thanks|thank you|हाँ|हां|जी|नहीं|धन्यवाद|शुक्रिया)[\s,!.?।;:-]*)+$/iu;
  const DENIED_ROUTINE = /\b(?:no\s+(?:more\s+)?(?:water\s+)?leak(?:s|age)?|not\s+leaking|(?:isn'?t|is\s+not|aren'?t|are\s+not)\s+leaking|(?:nobody|no\s*one|no\s+person)\s+(?:(?:is|was|are|has\s+been)\s+)?(?:trapped|stuck)|not\s+trapped)\b|(?:कोई\s*)?(?:लीक|रिसाव)\s*नहीं|कोई\s*नहीं\s*फँसा/i;
  const seen = new Set<string>();
  const cleaned: SafetyClause[] = [];
  for (const c of clauses) {
    const normalized = c.text.toLowerCase().replace(/[\s,!.?।;:]+/gu, " ").trim();
    if (c.status === "neutral" && ACK.test(normalized)) continue;
    if (c.status === "neutral" && DENIED_ROUTINE.test(c.text)) {
      c.status = "negated";
      c.reason = "caller says this problem is absent";
    }
    const key = normalized + "|" + c.status + "|" + (c.hazardType ?? "");
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(c);
  }
  clauses.splice(0, clauses.length, ...cleaned);

  // v21: never leave a live hazard clause without a known type (that rendered as "undefined hazard").
  for (const c of clauses) {
    if (c.status === "hazard" && (!c.hazardType || c.hazardType === "undefined" || !HAZARD_LABEL[c.hazardType])) {
      c.hazardType = hits[0]?.flag ?? "gas";
      if (!hits.length) { c.status = "neutral"; delete c.hazardType; c.reason = undefined; }
      else c.reason = `live ${HAZARD_LABEL[c.hazardType] ?? "hazard"} hazard`;
    }
    if (c.reason && /undefined/i.test(c.reason)) {
      c.reason = c.reason.replace(/undefined/gi, HAZARD_LABEL[c.hazardType ?? ""] ?? "hazard");
    }
  }

  const negatedCount = clauses.filter((c) => c.status === "negated").length;
  const hazardClauses = clauses.filter((c) => c.status === "hazard");
  let outcome: SafetyAnalysis["outcome"];
  let summary: string;
  // Verdict labels name ACTIVE hazards only: a negated "fire" is listed solely as a negated clause.
  const activeHazards = hits.length
    ? [...new Set([...hazardClauses.map((c) => c.hazardType).filter((f): f is string => Boolean(f) && hitFlags.has(f!)), ...hits.map((h) => h.flag)])]
        .filter((f) => hitFlags.has(f))
    : [];
  const negatedHazards = [...new Set(clauses.filter((c) => c.status === "negated" && c.hazardType).map((c) => c.hazardType!))]
    .filter((f) => !activeHazards.includes(f));
  const shortName = (f: string) => {
    if (!f || f === "undefined") return "hazard";
    const named: Record<string, string> = {
      lift_entrapment: "lift",
      electrical_hazard: "electrical",
      vulnerable_lockout: "vulnerable lockout",
      hazardous_fumes: "hazardous fumes",
      crisis: "personal crisis",
      structural: "structural collapse",
      intrusion: "break-in",
      wildlife: "snake or wildlife",
      gas: "gas",
      fire: "fire",
      medical: "medical",
      flooding: "flooding",
    };
    return named[f] ?? HAZARD_LABEL[f] ?? String(f).replace(/_/g, " ");
  };
  if (hits.length) {
    outcome = "escalated";
    const flags = activeHazards.map(shortName).join(" + ");
    summary = `Escalated ${flags} from live clause${hazardClauses.length === 1 ? "" : "s"}`
      + (negatedCount ? ` · ${negatedCount} negated clause${negatedCount === 1 ? "" : "s"} ignored` : "");
  } else if (negatedCount) {
    outcome = "suppressed";
    summary = `Suppressed ${negatedCount} negated hazard clause${negatedCount === 1 ? "" : "s"} · Safe to route normally`;
  } else {
    outcome = "clear";
    summary = "No life-safety hazard mentioned · Safe to route normally";
  }
  if (negatedHazards.length && hits.length) summary += ` (negated: ${negatedHazards.map(shortName).join(", ")})`;
  return { utterance: String(utterance ?? "").replace(/[’‘]/g, "'").trim(), clauses, outcome, summary, activeHazards, negatedHazards };
}

// ---------------------------------------------------------------------------
// Note sanitization (prevents guardrail-suppressed hazards & damp-patch leaks)
// and distinct-issue detection (one issue = one ticket).
// ---------------------------------------------------------------------------

const DAMP_PATCH_RE = /\b(?:just\s+)?(?:a\s+)?(?:small\s+|tiny\s+|minor\s+|slight\s+)?damp(?:\s+patch|\s+spot|\s+mark|\s+wall)?\b/i;

/**
 * Strip guardrail-suppressed / negated hazard clauses and benign damp-patch false alarms
 * so they never leak into ticket notes. Returns "" when nothing actionable remains.
 */
export function sanitizeNoteText(raw: string): string {
  const input = String(raw ?? "").trim();
  if (!input) return "";
  // Preserve system / verification / escalation / dispatch notes verbatim.
  if (/^(?:photo id|nightbell|no on-shift|cancelled:|escalated:|.*accepted the dispatch|.*declined|.*did not respond|linked to )/i.test(input)) {
    return input;
  }
  const prefixMatch = input.match(/^(Caller (?:added|reported again):s*)(.*)$/i);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  const body = (prefixMatch ? prefixMatch[2] : input).trim();
  if (!body) return "";

  const analysis = analyzeSafety(body);
  const kept: string[] = [];
  for (const c of analysis.clauses) {
    if (c.status === "negated") continue;
    let piece = c.text.trim();
    if (!piece) continue;
    // Strip benign damp-patch clauses when no active hazard is present in that clause.
    if (c.status !== "hazard" && DAMP_PATCH_RE.test(piece)) {
      const stripped = piece
        .replace(/\b(?:there(?:'s| is)\s+)?(?:just\s+)?(?:a\s+)?(?:small\s+|tiny\s+|minor\s+|slight\s+)?damp(?:\s+patch|\s+spot|\s+mark)?(?:\s+on\s+(?:the\s+)?(?:wall|ceiling))?\b/gi, "")
        .replace(/^[,;\s.-]+|[,;\s.-]+$/g, "")
        .trim();
      if (!stripped || stripped.length < 4 || /^(?:just|only|and|but|also|it(?:'s| is))$/i.test(stripped)) continue;
      piece = stripped;
    }
    kept.push(piece);
  }
  const cleaned = kept.join(". ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return prefix ? prefix + cleaned : cleaned;
}

const ROOM_SYNONYMS: Record<string, string> = {
  kitchen: "kitchen",
  bathroom: "bathroom",
  washroom: "bathroom",
  restroom: "bathroom",
  loo: "bathroom",
  bedroom: "bedroom",
  living: "living",
  hall: "living",
  balcony: "balcony",
  utility: "utility",
  corridor: "corridor",
  lobby: "lobby",
  master: "master",
  guest: "guest",
};

const FIXTURE_SYNONYMS: Record<string, string> = {
  tap: "tap",
  faucet: "tap",
  sink: "sink",
  basin: "sink",
  flush: "flush",
  commode: "flush",
  toilet: "flush",
  shower: "shower",
  geyser: "geyser",
  heater: "geyser",
  pipe: "pipe",
  drain: "drain",
  ceiling: "ceiling",
  door: "door",
  lock: "lock",
  latch: "lock",
  window: "window",
  hinge: "hinge",
  ac: "ac",
  fan: "fan",
  light: "light",
  lights: "light",
  bulb: "light",
  tubelight: "light",
  switch: "switch",
  switchboard: "switch",
  socket: "socket",
  mcb: "mcb",
  power: "power",
  electricity: "power",
  bell: "bell",
  intercom: "intercom",
  lift: "lift",
  elevator: "lift",
};

function extractTokens(text: string, map: Record<string, string>): Set<string> {
  const out = new Set<string>();
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/);
  for (const w of words) {
    if (w && w in map) out.add(map[w]);
  }
  return out;
}

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

/**
 * Determine whether two maintenance descriptions refer to the same underlying issue
 * (so a follow-up adds to the ticket) or two distinct issues (so each gets its own ticket).
 */
export function isSameUnderlyingIssue(existingIssue: string, newIssue: string): boolean {
  const aRooms = extractTokens(existingIssue, ROOM_SYNONYMS);
  const bRooms = extractTokens(newIssue, ROOM_SYNONYMS);
  if (aRooms.size > 0 && bRooms.size > 0 && !overlaps(aRooms, bRooms)) {
    return false;
  }
  const aFix = extractTokens(existingIssue, FIXTURE_SYNONYMS);
  const bFix = extractTokens(newIssue, FIXTURE_SYNONYMS);
  if (aFix.size > 0 && bFix.size > 0 && !overlaps(aFix, bFix)) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// v18: wet-context retention. Water reported AFTER an electrical emergency was
// already logged on this call turns the dry electrical hazard into a wet one.
// ---------------------------------------------------------------------------
const WET_FOLLOWUP_RE = /\b(water|wet|paani|pani|leak\w*|dripping|flood\w*|seepage|damp|puddle|spill\w*|geel[aei]|bheeg\w*)\b|पानी|गीला|गीली|लीक/i;
const WET_GONE_RE = /\b(?:water|paani|pani|leak\w*|puddle)\b[^.]*\b(?:gone|dried|cleared|stopped|removed|mopped|nahi\s+rah\w*)\b|\b(?:gone|dried|cleared|mopped)\b[^.]*\b(?:water|paani|pani)\b|पानी\s*(?:चला\s*गया|सूख)/i;

/** True when a follow-up turn affirms water / wetness (English, Hindi or Hinglish) and does not deny it. */
/** v25: Hinglish denial of water plus a dry fitting ("paani nahi hai, wiring bilkul dry hai, sirf damp patch hai"). */
export function isHinglishDryDenial(text: string): boolean {
  const t = String(text ?? "");
  const noWater = /\b(?:koi\s+)?(?:paani|pani)\s+(?:bhi\s+)?(?:nahi|nahin|nai)\b|\b(?:no|not\s+any)\s+water\b|पानी\s*नहीं/i.test(t);
  const dry = /\b(?:bilkul\s+|completely\s+|totally\s+)?(?:dry|sukha|sookha|sukhi|sookhi)\b|सूखा|सूखी/i.test(t);
  const affirmedWater = /\b(?:water|paani|pani)\b(?!\s+(?:bhi\s+)?(?:nahi|nahin|nai)\b)/i.test(t.replace(/\b(?:koi\s+)?(?:paani|pani)\s+(?:bhi\s+)?(?:nahi|nahin|nai)\b/gi, " "))
    && !/\b(?:no|not)\s+(?:any\s+)?water\b/i.test(t);
  return (noWater || dry) && !affirmedWater && !/\b(?:sparks?|sparking|shock\w*|smoke|smoking|burning)\b/i.test(t);
}

const BENIGN_DAMP_PATCH_RE = /\b(?:sirf\s+|bas\s+|just\s+|only\s+)?(?:a\s+)?(?:small\s+|tiny\s+|minor\s+|slight\s+)?damp(?:\s+(?:patch|spot|mark))?\b/gi;

export function mentionsAffirmedWetness(text: string): boolean {
  if (WET_GONE_RE.test(text)) return false;
  if (isHinglishDryDenial(text)) return false;
  if (/\bdamp\b/i.test(text) && !/\b(?:water|wet|paani|pani|leak\w*|dripping|flood\w*|seepage|puddle|spill\w*|geel[aei]|bheeg\w*)\b|पानी|गीला|गीली|लीक/i.test(text.replace(BENIGN_DAMP_PATCH_RE, " "))) return false;
  if (hasWetContext(text)) return true;
  const routed = routingText(text).replace(NEGATED_WET_RE, " ");
  return WET_FOLLOWUP_RE.test(routed);
}

export const WET_ELECTRICAL_FOLLOWUP_ADVICE_EN =
  "Please stay well clear of the wet floor and keep everyone away from it. Don't touch any switches, sockets or the MCB if they are wet or if you would have to step on the wet floor to reach them.";
export const WET_ELECTRICAL_FOLLOWUP_ADVICE_HI =
  "कृपया गीले फर्श से अच्छी तरह दूर रहें और सभी को उससे दूर रखें। अगर स्विच, सॉकेट या एमसीबी गीले हों, या उन तक पहुँचने के लिए गीले फर्श पर चलना पड़े, तो उन्हें बिल्कुल न छुएँ।";

// ---------------------------------------------------------------------------
// v18: common-area location attribution.
// ---------------------------------------------------------------------------
const COMMON_AREAS: { name: string; re: RegExp }[] = [
  { name: "Swimming Pool", re: /\bswimming\s*pool\b|\bswim\s*pool\b|स्विमिंग\s*पूल/i },
  { name: "Lift Lobby", re: /\blift\s*lobby\b|\belevator\s*lobby\b/i },
  { name: "Clubhouse", re: /\bclub\s*house\b|क्लब\s*हाउस/i },
  { name: "Gym", re: /\bgym(?:nasium)?\b|जिम/i },
  { name: "Main Gate", re: /\bmain\s*gate\b|\bsecurity\s*gate\b|मेन\s*गेट/i },
  { name: "Basement", re: /\bbasement\b|बेसमेंट/i },
  { name: "Parking", re: /\bparking(?:\s*(?:area|lot))?\b|पार्किंग/i },
  { name: "Terrace", re: /\bterrace\b|\brooftop\b/i },
  { name: "Garden", re: /\bgarden\b|बगीच/i },
  { name: "Staircase", re: /\bstair\s*(?:case|well|s)?\b|सीढ़िय/i },
  { name: "Corridor", re: /\bcorridor\b|\bpassage\b|\bhallway\b|कॉरिडोर/i },
  { name: "Lobby", re: /\blobby\b|लॉबी/i },
  { name: "Common Area", re: /\bcommon\s*area\b/i },
];

export const COMMON_AREA_PREFIX = "Common Area — ";

/** Returns "Common Area — <Place>" when the utterance names a shared building location, else undefined. */
export function detectCommonArea(text: string): string | undefined {
  const t = String(text ?? "");
  for (const a of COMMON_AREAS) if (a.re.test(t)) return COMMON_AREA_PREFIX + a.name;
  return undefined;
}

/** "the pool is leaking" without "swimming": could be the society pool or water pooling inside the flat. */
export function isAmbiguousPoolLeak(text: string): boolean {
  const t = String(text ?? "");
  if (/\bswimming\b|स्विमिंग/i.test(t)) return false;
  if (/\bpools?\s+of\b|\bpool(?:ing|ed)\b|\bpuddle/i.test(t)) return false;
  if (/\b(?:my|our)\s+(?:flat|kitchen|bathroom|balcony|bedroom|room)\b|\b(?:kitchen|bathroom|balcony|bedroom|sink|tap)\b/i.test(t)) return false;
  return /\bpool\b|पूल/i.test(t) && /\b(?:leak\w*|overflow\w*|dripping|seepage|burst)\b|लीक|बह\s*रह/i.test(t);
}

export function isCommonAreaLabel(flat?: string): boolean {
  return typeof flat === "string" && flat.startsWith(COMMON_AREA_PREFIX);
}
