// NightBell conversation brain. One AgentSession per phone call.
import { bus } from "./events.ts";
import { PRE_ACK_INSTRUCTION, hasPrematurePromise, preAckStatement, sanitizePreAckReply, ticketConfirmed } from "./ack-wording.ts";
import { beginAck } from "./dispatch.ts";
import { benignSmokeSourceV28, remoteNewsFireV28, pastResolvedInquiryV28, analyzeSafety, isLockoutContext, GAS_SWITCH_ADVICE, isElectricalActivationQuestion, hasVulnerableInside, safetyByFlag, detectCommonArea, detectPriority, detectSafety, detectTrade, hasWetContext, isAmbiguousPoolLeak, isCommonAreaLabel, isHindiUtterance, isPowerOutage, isSameUnderlyingIssue, mentionsAffirmedWetness, routingText, safetyTrade, WET_ELECTRICAL_FOLLOWUP_ADVICE_EN, WET_ELECTRICAL_FOLLOWUP_ADVICE_HI, type SafetyHit } from "./safety.ts";
import { isActiveTicket, normalizeFlat, store, wordsToDigits, type Trade, type Ticket } from "./store.ts";
import { addUniqueNote, clampText, ensureLockoutNote, WET_FLOOR_NOTE, isEmergencyTicket, isLockoutIssue, LOCKOUT_ID_NOTE, runTool, UNKNOWN_EMERGENCY_FLAT, type ToolContext } from "./tools.ts";
import { formatFlatsForSpeech, formatTicketsForSpeech, naturalNames } from "./speech.ts";
import type { ChatMessage, LLMProvider } from "./llm.ts";
import { communityQuestion, conciseKnowledgeAnswer, isSecondaryInformationRequest, informationalRemainder, knowledgeAnswer, knowledgePrompt, lookupKnowledge, secondaryKnowledgeQuestions, topicQuestion, type KnowledgeMatch, type KnowledgeTopic } from "./knowledge.ts";

export interface AgentReply {
  text: string;
  endCall: boolean;
  handoff: boolean;
  firstTokenMs?: number;
  totalMs: number;
  engine: string;
  interrupted?: boolean;
  language?: string;
}

export interface TurnHooks {
  /** Called with speakable text as soon as it is available (sentence-sized chunks). */
  onChunk?: (text: string) => void;
  signal?: AbortSignal;
}

const SYSTEM_PROMPT = `You are NightBell, the warm, human-sounding night desk assistant for Lakeview Residency, Bengaluru. You answer residents' phone calls between 9 PM and 7 AM.

When a resident makes small talk, asks general questions about the community, or chats casually, respond naturally and warmly like a helpful human concierge using the Lakeview Residency Knowledge Base below. Do NOT demand a maintenance issue or flat number unless they actually need a technician dispatched. Keep spoken replies concise (1 to 3 natural sentences), warm, and conversational with zero markdown or bullet lists. Match the caller's language (English, Hindi, or Hinglish). If a casual remark is not covered by the knowledge, respond kindly and naturally anyway, and never say you did not understand just because no maintenance problem was mentioned.

How to speak: you are on a phone call, so reply in one to three short, natural, conversational sentences. No lists, no markdown, no emojis, no URLs. Say ticket numbers clearly (for example "NB-1001"). Ask only one question at a time. Be calm, warm and efficient, and use the conversation so far to understand follow-up questions. Do not recite the knowledge file or add an unnecessary follow-up question to every answer.

What to do:
- Answer general questions about the community (schedules, parking, gates, deliveries, pets, policies, troubleshooting, billing) directly from the community knowledge. These are informational: do NOT create, update, cancel or dispatch any ticket for them, and do not require an unknown caller to identify their flat just to answer a general question.
- If the caller reports an actual maintenance problem together with a general question, handle the maintenance problem as well.
- For every lockout, known or unknown caller, the technician and security desk must verify the caller's photo ID against the resident registry before unlocking the door.
- Keep resident directory information private. Never reveal another resident's details.
- If the caller negated a hazard, treat that hazard as absent.
- Identify the flat. If the caller is recognised from their phone number, their registered flat is confirmed; use it unless the caller gives a different flat. For an unknown caller, ask for the block and flat number.
- Only call create_ticket or dispatch_technician when the caller has described a clear, recognisable maintenance issue (plumbing, electrical, carpentry or locks, lift, security) or a life-safety emergency, AND the flat is confirmed. If the input is gibberish, unintelligible, off-topic or vague, politely ask once for clarification and do NOT create, update or dispatch any ticket. Never guess a trade.
- Consent gate for advisory questions: if the caller is only asking whether a non-emergency issue is urgent or can wait (for example "My kitchen tap drips once in a while. Is that urgent or can it wait?"), do NOT call create_ticket or dispatch_technician yet. Give brief advice and ask clearly whether they want you to log a routine ticket. Only log and dispatch after they explicitly say yes or ask you to send someone.
- One issue = one ticket: if the caller already has an open ticket and reports a distinct second issue (for example a bathroom flush overflowing after a kitchen tap drip), create a separate new ticket with its own freshly triaged priority instead of merging it into the first ticket.
- Knowledge honesty & emergency numbers: if the caller asks a community question that is genuinely NOT in Lakeview Residency's handbook (such as clubhouse Wi-Fi password or next AGM date), say honestly: "I don't have that in Lakeview Residency's handbook — you can check with the RWA office at +91-80-4123-7890 or rwa@lakeviewresidency.in." Never ask for their flat or name just to answer an informational or unknown question. For fire or medical questions, always include India's emergency numbers: 101 for Fire, 112 for National Emergency/Police, and 108 for Ambulance.
- Understand the problem, then call create_ticket, then dispatch_technician, then tell the caller the ticket number, the technician's name and the live acknowledgement state.
- ${PRE_ACK_INSTRUCTION}
- Answer every part of a compound question, including community questions asked after a negated hazard or a ticket action.
- Hindi status: for every active ticket give its ID, priority (रूटीन, अर्जेंट, or आपातकालीन ONLY for emergency priority), trade, technician name in Devanagari, and exact live acknowledgement status.
- Create a separate ticket for every different trade or distinct emergency. Never merge unrelated problems into an existing ticket.
- Never invent ticket numbers, names, flats or ETAs. Only say what the tools returned.
- If the caller adds a new detail about the same issue, use update_ticket.
- Life safety (gas smell, fire or smoke, sparks, water near electrical fittings, someone stuck in a lift, medical emergency): call escalate_emergency immediately, give the safety advice, and say the night supervisor has been alerted.
- If the caller wants a status update (including Hindi or Hinglish, e.g. "Plumber kab tak aayega?"), use get_ticket_status and give the actual technician name and live acknowledgement status. Never treat a status question as a new note.
- If the caller says the problem is fixed, use cancel_ticket.
- If the caller asks for a person, say you are connecting them to the night supervisor.
- Privacy: if the caller asks for the personal mobile number, phone number, home address or private contact of any staff member, manager, committee member or resident, politely refuse for privacy reasons, answer any other part of the question honestly, give the official RWA office contact (+91-80-4123-7890 / rwa@lakeviewresidency.in), and never transfer the call, end the call or create a ticket.
- If the caller says goodbye, close politely and briefly.
- If the resident prefers Hindi, or the caller speaks Hindi or Hinglish, reply entirely in simple natural Hindi written in Devanagari script. Otherwise reply in English.
- If a system note says the caller interrupted you, do not repeat what you already said; respond to what they just said.`;

const GOODBYE = /\b(bye|goodbye|that'?s all|that is all|nothing else|no,? thanks|thank you,? bye|bas itna|alvida|dhanyavaad,? bas)\b|अलविदा|बस इतना|और कुछ नहीं|शुभ रात्रि/i;

/**
 * v11: a goodbye only ends the call when the WHOLE utterance is a brief farewell.
 * "No thanks. What time does the pool open Sundays?" declines an offer but asks a question, so it is not a goodbye.
 */
const FAREWELL_BLOCKERS = /[?？]|\b(?:what|when|where|who|whom|whose|why|how|which|can|could|would|is|are|was|were|do|does|did|will|shall|may|time|timings?|open|opens|close|closes|closing|hours|kab|kya|kahan|kaise|kitne|kitni)\b|\b(?:pool|gym|clubhouse|club|rwa|swiggy|zomato|mygate|hospital|clinic|pharmacy|parking|garbage|waste|wifi|wi-fi|guest|guests|visitor|visitors|delivery|deliveries|pets?|lift|elevator|water|paani|leak\w*|tap|sink|flush|toilet|power|electric\w*|lights?|gas|fire|smoke|door|lock\w*|keys?|security|ticket|technician|plumber|electrician|carpenter|status|supervisor|noise|neighbou?r|bill\w*|maintenance|repair|broken|stuck|emergency)\b|क्या|कब|कहाँ|कहां|कैसे|पूल|जिम|लिफ्ट|पानी|गैस/i;

export function isStandaloneGoodbye(text: string): boolean {
  const t = text.replace(/[’‘]/g, "'").trim();
  if (!GOODBYE.test(t)) return false;
  if (FAREWELL_BLOCKERS.test(t)) return false;
  const words = t.replace(/[^\p{L}\p{N}' ]+/gu, " ").split(/\s+/).filter(Boolean);
  return words.length <= 8;
}

/** Caller reverses an earlier decline: "Actually yes, please log it", "on second thought log it", "wait, log it". */
const CONSENT_REVERSAL = /\b(?:actually|on\s+second\s+thought|second\s+thought|changed\s+my\s+mind|wait|rather|instead|ab|actually\s+haan)\b[^.]*\b(?:yes|yeah|log|book|create|raise|send|dispatch|go\s+ahead|please|haan|bhej\w*|kar\s*do)\b|\b(?:yes|haan)\b[^.]*\b(?:log|book|create|raise|send|dispatch)\b|\b(?:please\s+)?(?:log|book|create|raise)\s+(?:it|that|the\s+ticket|a\s+ticket)\b|\bgo\s+ahead\b|\bsend\s+(?:someone|a\s+plumber|a\s+technician)\b|हाँ.*(?:लॉग|भेज|बना)/i;
const CONSENT_REVERSAL_NO = /\b(?:no|not|don'?t|never|nahi|nahin|mat)\b(?!\s+(?:wait|actually))/i;

/** Keypad digit typed or spoken as text ("9", "press 9", "nine"). Returns "1" | "9" | "0" | other digit | undefined. */
export function keypadDigitFromText(text: string): string | undefined {
  const m = text.trim().match(/^(?:(?:i\s+)?(?:press(?:ed)?|pressing|dabaya|dabaya\s+hai|hit)\s+)?(?:key(?:pad)?\s+)?(?:([0-9])|(one|nine|zero)|(एक|नौ|शून्य))[\s.!]*$/i);
  if (!m) return undefined;
  if (m[1]) return m[1];
  const w = (m[2] ?? m[3] ?? "").toLowerCase();
  return ({ one: "1", nine: "9", zero: "0", "एक": "1", "नौ": "9", "शून्य": "0" } as Record<string, string>)[w];
}
/**
 * v12 privacy: a request for someone's personal mobile / phone number, home address or private contact
 * ("the manager's personal mobile number") is NOT a request to talk to that person.
 */
export function isPersonalContactRequest(text: string): boolean {
  const t = text.replace(/[’‘]/g, "'");
  const personalDetail = /\b(?:personal|private|home|residential|mobile|cell(?:phone)?|contact)\s+(?:mobile\s+|phone\s+|contact\s+)?(?:number|no\.?|phone|mobile|address|details?|contact)\b|\b(?:phone|mobile|cell)\s+(?:number|no\.?)\b|\bhome\s+address\b|\bnumber\s+(?:of|for)\s+(?:the\s+)?(?:manager|supervisor|secretary|chairman|president|treasurer|committee|technician|plumber|electrician|guard|resident|owner)\b|निजी\s*(?:मोबाइल|नंबर|फ़ोन|फोन|पता)|(?:मोबाइल|फ़ोन|फोन)\s*नंबर|घर\s*का\s*पता|\bniji\s+(?:number|mobile)\b/i;
  if (!personalDetail.test(t)) return false;
  const person = /\b(?:manager|supervisor|secretary|chairman|chairperson|president|treasurer|committee|member|staff|technician|plumber|electrician|carpenter|guard|security|resident|owner|neighbou?r|tenant|landlord|his|her|their|someone|anyone)\b|मैनेजर|सुपरवाइज़र|निवासी/i;
  return person.test(t) || /\b(?:personal|private|niji)\b|निजी/i.test(t);
}

const WANTS_HUMAN = /\b(human|real person|someone real|supervisor|manager|operator|talk to (a|an) (person|human)|insaan se baat)\b/i;
const WANTS_HUMAN_HI = /सुपरवाइज़र|सुपरवाइजर|मैनेजर|किसी इंसान|किसी व्यक्ति से/;
const STATUS_Q = /\b(kya\s+hua|kya\s+update|update\s+(?:hai|do|batao|bataiye)|status\s+kya|status|update|where is|when (will|is)|how long|kab\s*(tak|aayega|aaega|ayega|aayegi|aaegi)|kitni\s*der|kitna\s*time|on (the|their) way|any news|aayega|aaega|ayega|aayegi|who(?:'s|\s+is|\s+will\s+be)?\s+coming|is\s+(?:anyone|someone|somebody)\s+coming|who\s+is\s+(?:handling|fixing|assigned)|who\s+will\s+(?:come|fix))\b|कब तक|कब आएगा|कब आएगी|कब आएंगे|कब पहुंचेगा|कब पहुँचेगा|कितनी देर|कितना समय|स्थिति|स्टेटस|कहाँ तक|कहां तक|कहाँ है|कहां है|क्या हुआ|क्या अपडेट|अपडेट क्या|कोई अपडेट|पुष्टि हुई|स्वीकार किया|तकनीशियन आया|प्लंबर आया|\b(?:koi update|kya sthiti|stithi|haal kya|accept kiya|confirm hua|confirm kiya)\b/i;
const FALSE_ALARM = /\bfalse\s+alarm\b|\b(?:galat|jhutha|jhootha)\s+alarm\b|फ़ॉल्स अलार्म|फॉल्स अलार्म|गलत अलार्म/i;
const CANCEL = /\b(cancel|fixed (it|now)|resolved|sorted now|no longer needed|theek ho gaya)\b|रद्द|ठीक हो गया|ठीक हो गई/i;
const YES = /^\s*(yes|yeah|yep|correct|right|haan|ha|sahi|that'?s right|ok(ay)?)\b|^\s*(हाँ|हां|जी हाँ|सही)/i;
const GREETING = /^\s*(hello|hi|hey|namaste|namaskar|good evening|good night|i need help|please help|help me|help)[\s!?.,]*$|^\s*(नमस्ते|नमस्कार|हेलो)[\s!?.,।]*$/i;

const HI_NAMES: Record<string, string> = {
  "Priya": "प्रिया", "Rahul": "राहुल", "Sunita": "सुनीता", "Joseph": "जोसेफ", "Ananya": "अनन्या",
  "Manjunath": "मंजुनाथ", "Imran": "इमरान", "Ravi": "रवि", "Suresh": "सुरेश",
  "Kiran (lift vendor)": "लिफ्ट तकनीशियन किरण", "Kiran": "किरण", "Security desk": "सुरक्षा टीम",
  "Deepak": "दीपक", "Farhan (backup plumber)": "फ़रहान", "Farhan": "फ़रहान", "Night supervisor": "नाइट सुपरवाइज़र", "Night Supervisor": "नाइट सुपरवाइज़र",
};
const HI_TRADES: Record<string, string> = {
  plumbing: "प्लंबिंग", electrical: "बिजली", carpentry: "बढ़ई का काम", lift: "लिफ्ट", security: "सुरक्षा", general: "रखरखाव",
};
const HI_STATUS: Record<string, string> = {
  open: "दर्ज है", dispatched: "पर तकनीशियन भेजा गया है", escalated: "नाइट सुपरवाइज़र के पास फ़ॉलो-अप के लिए है",
  resolved: "का काम पूरा हो गया है", cancelled: "रद्द कर दिया गया है",
};
const HI_SAFETY: Record<string, { label: string; advice: string }> = {
  gas: { label: "गैस लीक हो सकती है", advice: "कृपया कोई भी लाइट या उपकरण चालू या बंद न करें, खिड़कियाँ खोलें और फ्लैट से बाहर निकल जाएँ। फिर 112 या 1906 (LPG गैस लीक हेल्पलाइन) पर कॉल करें।" },
  fire: { label: "आग या धुआँ है", advice: "कृपया सभी को फ्लैट से बाहर निकालें और लिफ्ट के बजाय सीढ़ियों का इस्तेमाल करें।" },
  electrical_hazard: { label: "बिजली का खतरा है", advice: "कृपया गीली जगह से दूर रहें और वहाँ किसी भी स्विच को न छुएँ।" },
  lift_entrapment: { label: "कोई व्यक्ति लिफ्ट में फँसा है", advice: "कृपया शांत रहें, दरवाज़े जबरदस्ती न खोलें और लिफ्ट का अलार्म बटन दबाएँ।" },
  medical: { label: "चिकित्सा आपातकाल है", advice: "अगर संभव हो तो एम्बुलेंस के लिए 112 पर भी कॉल करें।" },
  crisis: { label: "आप बहुत कठिन समय से गुज़र रहे हैं", advice: "मुझे बहुत अफ़सोस है कि आप इतने कठिन समय से गुज़र रहे हैं। आपने मुझे बताया, यह बहुत महत्वपूर्ण है। आप अकेले नहीं हैं। कृपया अभी टेली-मानस 14416 या 1-800-891-4416, या किरण 1800-599-0019 पर कॉल करें। अगर तुरंत खतरा है तो 112 पर कॉल करें। किसी भरोसेमंद व्यक्ति के साथ रहें। मैं आपकी बात सुनने के लिए यहाँ हूँ।" },
  structural: { label: "छत या दीवार गिरने का खतरा है", advice: "कृपया तुरंत सभी को वहाँ से बाहर निकालें और उस जगह से दूर रहें। वापस अंदर न जाएँ।  कोई घायल हो या अंदर हो तो 112 पर कॉल करें।" },
  intrusion: { label: "घर में कोई घुसपैठिया या चोर है", advice: "कृपया तुरंत 112 पर कॉल करें। घुसपैठिए का सामना न करें। सुरक्षित हो तो किसी कमरे में अंदर से बंद करके रहें या चुपचाप दूर चले जाएँ। मैं सुरक्षा टीम को सूचित कर रही हूँ।" },
  wildlife: { label: "वहाँ साँप है", advice: "कृपया साँप से दूर रहें, बच्चों और पालतू जानवरों को भी दूर रखें और उसे पकड़ने की कोशिश न करें।  अगर किसी को काटा है तो 108 या 112 पर कॉल करें।" },
  vulnerable_lockout: { label: "अंदर कोई व्यक्ति या खतरा है और दरवाज़ा बंद है", advice: "कृपया शांत रहें और दरवाज़े के पास रुकें। दरवाज़े के दूसरी ओर बच्चे या अंदर मौजूद व्यक्ति से बात करते रहें। कृपया अपना फ्लैट नंबर बताइए।" },
  hazardous_fumes: { label: "खतरनाक रासायनिक धुआँ या गैस है", advice: "कृपया सभी को बाहर ताज़ी हवा में ले जाएँ और कोई भी लाइट या उपकरण चालू या बंद न करें। अगर किसी को चक्कर आ रहा है या साँस लेने में तकलीफ है तो 112 पर कॉल करें।" },
  flooding: { label: "बहुत ज़्यादा पानी भर रहा है", advice: "अगर सुरक्षित हो तो कृपया फ्लैट का मुख्य पानी का वाल्व बंद कर दें।" },
};
export const hindiName = (name?: string): string => {
  if (!name) return "";
  return HI_NAMES[name] ?? HI_NAMES[name.split(" ")[0]] ?? name;
};
const hiFlat = (flat?: string): string => {
  if (!flat) return "आपका फ्लैट";
  const m = /^([A-Z])-(\d+)$/.exec(flat);
  if (!m) return flat;
  const blocks: Record<string,string> = { A:"ए", B:"बी", C:"सी", D:"डी" };
  const digits = ["शून्य","एक","दो","तीन","चार","पाँच","छह","सात","आठ","नौ"];
  return (blocks[m[1]] ?? m[1]) + " " + m[2].split("").map(d => digits[Number(d)]).join(" ");
};

export const LOCKOUT_ID_REPLY_EN = "Please keep photo ID ready — our technician and security desk will verify your ID against the resident registry before unlocking the door.";
const LOCKOUT_ID_REPLY_HI = "कृपया अपना फोटो पहचान पत्र तैयार रखिए — हमारे तकनीशियन और सुरक्षा डेस्क दरवाज़ा खोलने से पहले निवासी रजिस्टर से आपके पहचान पत्र की जाँच करेंगे।";

export const GENERIC_CHAT_EN = "I'm here, and happy to chat. I can help with questions about Lakeview Residency, like amenities, deliveries, gate rules or quiet hours, check on a ticket, or send someone if something needs fixing. What's on your mind?";
const GENERIC_CHAT_HI = "मैं यहीं हूँ और बात करके खुशी होगी। मैं लेकव्यू रेज़िडेंसी के बारे में सवालों में मदद कर सकती हूँ, जैसे सुविधाएँ, डिलीवरी, गेट के नियम या शांत समय, टिकट की स्थिति बता सकती हूँ, या कुछ खराब हो तो किसी को भेज सकती हूँ। बताइए, क्या जानना है?";


const CONSENT_YES = /\b(yes|yeah|yep|sure|ok|okay|go\s+ahead|please\s+(?:log|book|send|do|create|go)|log\s+it|book\s+it|send\s+(?:someone|a\s+\w+|them)|haan|han|ji|kar\s*do|bhej\s*do)\b|हाँ|हां|जी/i;
const CONSENT_NO = /^\s*(?:no|nah|nope|leave\s+it|not\s+now|never\s*mind|it\s+can\s+wait|can\s+wait|don'?t|nahi|nahin|mat\s+karo)\b/i;
const UNKNOWN_KB_EN = "I don't have that in Lakeview Residency's handbook — you can check with the RWA office at +91-80-4123-7890 or rwa@lakeviewresidency.in.";
const UNKNOWN_KB_HI = "यह जानकारी लेकव्यू रेज़िडेंसी की हैंडबुक में नहीं है — आप आरडब्ल्यूए ऑफिस से +91-80-4123-7890 या rwa@lakeviewresidency.in पर पूछ सकते हैं।";

export function isExplicitDispatchRequest(text: string): boolean {
  return /\b(send|dispatch|book|log|create|raise|open|fix|repair|come\s+now|need\s+a\s+(?:plumber|electrician|carpenter|technician)|please\s+send|bhej|bhejo|bhej\s*do|kar\s*do)\b|भेज|लॉग|टिकट|बुक/i.test(text);
}

export function isAdvisoryQuestion(text: string): boolean {
  if (isExplicitDispatchRequest(text)) return false;
  if (/\b(is\s+(?:that|it|this)\s+urgent|can\s+(?:it|that|this)\s+wait|should\s+i\s+(?:log|call|wait|get|book)|do\s+i\s+need\s+(?:a|to)|wait\s+(?:until|till)\s+morning|urgent\s+or\s+(?:can\s+it\s+)?wait|kya\s+ye\s+urgent|subah\s+tak\s+ruk)\b/i.test(text)) {
    return true;
  }
  if (text.includes("?") && /\b(once\s+in\s+a\s+while|occasionally|sometimes|minor|small|slow\s+drip|wait|urgent)\b/i.test(text)) {
    return true;
  }
  return false;
}

/** v13: explicit booking / dispatch request — the caller clearly wants a ticket or a technician. */
export function isExplicitBookingRequest(text: string): boolean {
  return /\b(send|dispatch|book|log|create|raise|open\s+(?:a\s+)?ticket|schedule|assign|come\s+(?:and\s+)?fix|please\s+fix|fix\s+it|go\s+ahead|come\s+now|need\s+a\s+(?:plumber|electrician|carpenter|technician)|bhej\w*|kar\s*do|darj|likh\s*do)\b|भेज|लॉग|टिकट\s*बना|दर्ज|बुक/i.test(text);
}

/**
 * v13: consent gate for calm routine maintenance descriptions typed manually, e.g.
 * "slow drip under kitchen sink", "my kitchen tap has a slow drip", "balcony light is dim".
 * Routine (non-urgent, non-emergency, non-lockout) issues without an explicit booking request
 * must be confirmed by the caller before a ticket is logged or a technician alerted.
 */
export function isRoutineConsentIssue(text: string): boolean {
  const routed = routingText(text);
  if (isExplicitBookingRequest(routed) || isExplicitDispatchRequest(routed)) return false;
  if (detectSafety(text).length) return false;
  // Community / handbook questions ("When does the DG power backup kick in?") are not maintenance reports.
  if (communityQuestion(text)) return false;
  if (/^\s*(?:what|when|where|who|whom|why|how|which)\b/i.test(text) && !isAdvisoryQuestion(text)) return false;
  if (!detectTrade(routed)) return false;
  if (detectPriority(text) !== "routine") return false;
  if (isPowerOutage(routed)) return false;
  if (/\b(locked\s*out|lock\s*out|lockout|cannot\s+get\s+in|can'?t\s+get\s+in|stuck\s+outside|keys?\s+(?:are\s+)?(?:inside|lost)|lost\s+(?:my\s+)?keys?)\b/i.test(routed)) return false;
  const routedNoUrgentQ = routed.replace(/\b(?:is\s+(?:that|it|this)\s+urgent|urgent\s+or\s+(?:can\s+(?:it|that|this)\s+)?wait)\b/gi, "");
  if (/\b(flood\w*|overflow\w*|burst|spreading|gushing|urgent|asap|immediately|right\s+now|jaldi|not\s+working|broken|jammed|blocked|no\s+(?:power|electricity|water))\b/i.test(routedNoUrgentQ)) return false;
  return true;
}

function isUnknownCommunityQuestion(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  // Casual greetings and small talk are NOT unknown-KB handbook questions.
  if (/\b(?:how\s+are\s+you|how(?:'s|\s+is)\s+(?:it\s+going|your\s+(?:night|evening|shift))|who\s+are\s+you|what\s+can\s+you\s+do|are\s+you\s+(?:there|awake|ai|a\s+bot))\b/i.test(s)) return false;
  if (s.includes("?") || s.includes("؟")) return true;
  return /^(?:what|when|where|which|who|how|why|can|could|are|is|do|does|tell\s+me|do\s+you\s+(?:know|have))\b/i.test(s);
}

export const CLARIFY_EN = "I didn't catch the exact issue. Could you tell me what's wrong, such as a water leak, power cut, lift issue, or lock problem?";
const CLARIFY_HI = "मैं समस्या ठीक से समझ नहीं पाई। कृपया बताइए क्या समस्या है, जैसे पानी का रिसाव, बिजली जाना, लिफ्ट की समस्या या दरवाज़े के ताले की समस्या?";

function shortTech(name?: string): string {
  return String(name ?? "the technician").replace(/\s*\(.*?\)\s*/g, " ").trim() || "the technician";
}
/** v20: one crisp sentence naming the emergency ticket and who was alerted (no repeated "I've logged"). */
function emergencyAlertSentence(t: Ticket): string {
  if (!t.technicianName) return ` ${t.id} is logged with the night supervisor, who will follow up.`;
  return ` Emergency ticket ${t.id} is logged; alerted ${shortTech(t.technicianName)} — waiting for confirmation (typical ETA ~${t.etaMin ?? 20} min once confirmed), and alerted the night supervisor.`;
}
function hisHer(name?: string): string {
  return /^(imran|farhan|manjunath|ravi|suresh|joseph|rahul|kiran)/i.test(String(name ?? "")) ? "his" : "their";
}

export class AgentSession {
  readonly callSid: string;
  readonly ctx: ToolContext;
  history: ChatMessage[] = [];
  ticketId?: string;
  safetyFlags = new Set<string>();
  language = "en-IN";
  ended = false;
  turns = 0;
  private providers: LLMProvider[];
  private pendingIssue?: string;
  /** v27: common-area issue from an unknown caller, waiting for their name. */
  private pendingCommonArea?: { issue: string; location: string };
  private pendingConsentIssue?: { issue: string; trade: Trade; priority: "routine" | "urgent" };
  /** Issue whose consent the caller declined ("No, leave it"); kept so a later "actually yes" can still log it. */
  private lastDeclinedIssue?: { issue: string; trade: Trade; priority: "routine" | "urgent" };
  /** v13: emergency ticket the caller asked to cancel; cancelled only after explicit confirmation. */
  private pendingEmergencyCancelId?: string;
  /** Ticket the current conversation topic is about; mid-call escalations and updates target this ticket only. */
  activeTicketId?: string;
  /** v18: hazard flags from active emergency tickets on this call (e.g. "electrical_hazard"). */
  activeHazardFlags = new Set<string>();
  /** v19: self-harm crisis support on this call; never creates a maintenance ticket. */
  private crisisActive = false;
  /** v18: "the pool is leaking" was ambiguous; waiting for the caller to say whether it is the swimming pool. */
  private pendingPoolClarification?: string;
  /** v18: common-area location for the ticket being created on this turn. */
  private commonAreaForTurn?: string;
  private pendingSafety = new Map<string, SafetyHit>();
  private clarifications = 0;
  /** True when the caller ID does not match a registered resident. */
  readonly unknownCaller: boolean;
  /** Full name stated by an unknown caller. */
  private statedName?: string;
  private statedCallerName?: string;
  /** Lockouts from unknown callers need an explicit name + flat confirmation before dispatch. */
  private lockoutConfirmPending = false;
  private lockoutConfirmed = false;
  private confirmedLockoutNow = false;
  private verifyAsked = false;
  /** Registered resident whose profile prefers Hindi (Sunita). */
  private prefersHindi = false;
  /** Caller explicitly asked for English. */
  private explicitEnglish = false;
  engineUsed = "rules";
  private turnVersion = 0;
  private informationalTurn = false;
  private informationalTopic?: KnowledgeTopic;
  private lastKnowledgeTopic?: KnowledgeTopic;

  constructor(opts: { callSid: string; callerPhone?: string; providers: LLMProvider[] }) {
    this.callSid = opts.callSid;
    this.providers = opts.providers;
    this.ctx = { callSid: opts.callSid, callerPhone: opts.callerPhone, enforced: true, authorisedIssue: false };
    this.history.push({ role: "system", content: SYSTEM_PROMPT + "\n\n" + knowledgePrompt() });
    const known = store.findResidentByPhone(opts.callerPhone);
    this.unknownCaller = !known;
    this.ctx.unknownCaller = !known;
    if (known) {
      this.ctx.flat = known.flat;
      this.ctx.residentName = known.name;
      this.language = known.language;
      this.prefersHindi = known.language.startsWith("hi");
      this.history.push({ role: "system", content: `Caller ID matches resident ${known.name}, flat ${known.flat}. This registered flat is confirmed. Preferred language: ${known.language}.` });
    }
  }

  get knownResident() {
    return this.ctx.residentName ? { name: this.ctx.residentName, flat: this.ctx.flat } : undefined;
  }

  get hindi(): boolean { return this.language.startsWith("hi"); }

  /** The most recent completed agent message, used by keypad 9. */
  lastAgentMessage = "";
  /** Time the last agent reply was produced; keypad 9 prefers a newer resident status update. */
  lastAgentMessageAt = 0;

  close(): void {
    this.ctx.inactive = true;
    this.ended = true;
    this.turnVersion++;
  }

  greeting(): string {
    const known = this.knownResident;
    if (this.hindi) {
      return known
        ? `नमस्ते ${hindiName(known.name)} जी। आप लेकव्यू रेज़िडेंसी के नाइटबेल नाइट डेस्क से जुड़ गए हैं। क्या मैं फ्लैट ${hiFlat(known.flat)} के निवासी से बात कर रही हूँ? आज रात मैं आपकी क्या मदद कर सकती हूँ?`
        : "नमस्ते। आप लेकव्यू रेज़िडेंसी के नाइटबेल नाइट डेस्क से जुड़ गए हैं। आज रात मैं आपकी क्या मदद कर सकती हूँ?";
    }
    const greeting = known
      ? `Namaste. You've reached NightBell, the Lakeview Residency night desk. Hello ${known.name.split(" ")[0]}, Flat ${known.flat} — how can I help you tonight?`
      : "Namaste, you've reached NightBell, the Lakeview Residency night desk. How can I help you tonight?";
    return cleanDisplayText(greeting);
  }

  /** Record that the caller barged in while we were speaking. */
  noteInterruption(heardUntil: string): void {
    this.history.push({ role: "system", content: `The caller interrupted you. They only heard: "${heardUntil}".` });
  }

  private turnAction = false;

  /**
   * v30: a routine ticket the caller asked to schedule for later (tomorrow morning, sometime this week,
   * next week, kal subah) must not quote a 2 AM "ETA ~30 min" dispatch. Say it is scheduled instead.
   */
  private scheduledSlotWording(text: string, utterance: string, before: Set<string>): string {
    const callTickets = store.tickets.filter((t) => t.callSid === this.callSid && t.priority !== "emergency" && !["cancelled", "resolved"].includes(t.status));
    if (!callTickets.length) return text;
    const slotFromUtterance = scheduledRoutineRequest(utterance);
    const target = callTickets.find((t) => !before.has(t.id)) ?? callTickets.find((t) => t.id === this.ticketId) ?? callTickets[callTickets.length - 1];
    const slot = slotFromUtterance ?? scheduledSlotLabel(target.issue) ?? (target.notes.some((n) => /^Scheduled:/.test(n.text)) ? (target.notes.find((n) => /^Scheduled:/.test(n.text))!.text.replace(/^Scheduled:\s*/, "").replace(/\s*\(.*$/, "")) : undefined);
    if (!slot) return text;
    if (!before.has(target.id) || slotFromUtterance) addUniqueNote(target, "Scheduled: " + slot + " (daytime team to confirm the slot; not a night dispatch)");
    let out = text;
    const en = "scheduled for " + slot + " — the daytime team will confirm the slot in the morning";
    out = out.replace(/\s*\((?:typical\s+)?ETA\s*~?\s*\d+\s*(?:min|mins|minutes)[^)]*\)/gi, "");
    out = out.replace(/\band alerted ([A-Z][\w]*(?: desk)?)\s+—\s+waiting for confirmation/g, "and noted it for the " + target.trade + " team, " + en);
    out = out.replace(/\bI've alerted ([A-Z][\w]*)\s+—\s+waiting for confirmation/g, "I've noted it for the " + target.trade + " team, " + en);
    const hiSlot = slot === "tomorrow morning" ? "कल सुबह" : slot === "next week" ? "अगले हफ़्ते" : slot === "tomorrow" ? "कल" : "इस हफ़्ते";
    out = out.replace(/\s*\(पुष्टि के बाद सामान्य समय लगभग \d+ मिनट\)/g, "");
    // LLM Hindi wording: "... सूचित कर दिया है - पुष्टि का इंतज़ार है (स्वीकार होने पर आमतौर पर लगभग 20 मिनट ...)"
    if (/[\u0900-\u097F]/.test(out) && /\d+\s*मिनट/.test(out) && /टिकट/.test(out)) {
      out = out.replace(/\s*\([^)]*\d+\s*मिनट[^)]*\)/g, "");
      out = out.replace(/(?:और|एवं)?\s*[^-—.]*?को\s+(?:सूचित|अलर्ट)\s+(?:कर\s+दिया|किया)\s+(?:है|गया\s+है)\s*[-—]?\s*(?:उनकी\s+)?पुष्टि\s+का\s+(?:इंतज़ार|इंतजार|प्रतीक्षा)\s+(?:है|कर\s+रही\s+हूँ)?\.?/g, "और इसे " + hiSlot + " के लिए शेड्यूल कर दिया है — दिन की टीम सुबह समय की पुष्टि करेगी।");
    }
    out = out.replace(/और ([^—]+?) को सूचित कर दिया है — उनकी पुष्टि का इंतज़ार है/g, "और इसे " + hiSlot + " के लिए शेड्यूल कर दिया है — दिन की टीम सुबह समय की पुष्टि करेगी");
    if (!/scheduled for|शेड्यूल/i.test(out) && /\b(?:logged|ticket)\b|टिकट/i.test(out) && out.includes(target.id)) {
      out = out.replace(/\s*(Is there anything else[^.?]*\?|Anything else\?|क्या आपको कुछ और बताना है\?|क्या कुछ और बताना है\?)\s*$/, "");
      out = out.trim() + (this.hindi || /[ऀ-ॿ]/.test(out) ? " यह " + hiSlot + " के लिए शेड्यूल है।" : " This is scheduled for " + slot + "; the daytime team will confirm the slot in the morning.");
    }
    return out.replace(/\s{2,}/g, " ").trim();
  }

  private truthfulReply(text: string, before: Set<string>, seen?: Set<string>): string {
    const tickets = store.tickets.filter(t =>
      (this.ctx.flat ? t.flat === this.ctx.flat : t.callSid === this.callSid)
      || t.id === this.ticketId || t.id === this.activeTicketId);
    if (!tickets.length) return text;
    const created = tickets.filter(t => !before.has(t.id)).sort((x, y) => x.id.localeCompare(y.id))[0];
    const id = this.activeTicketId ?? this.ticketId;
    const current = id ? store.findTicket(id) : undefined;
    const preferred = created ?? (current && tickets.includes(current) ? current
      : tickets.find(t => !["cancelled", "resolved"].includes(t.status)) ?? tickets[0]);
    return sanitizePreAckReply(text, tickets, preferred, this.hindi || /[\u0900-\u097F]/.test(text), seen);
  }

  /** Every reply, including early keypad returns and streamed speech, passes through these truth and compound-intent checks. */
  async respond(utterance: string, lang?: string, hooks: TurnHooks = {}): Promise<AgentReply> {
    const before = new Set(store.tickets.map(t => t.id));
    let streamed = "";
    let held = false;
    this.turnAction = false;
    const wrapped: TurnHooks = { ...hooks };
    if (hooks.onChunk) {
      wrapped.onChunk = chunk => {
        if (held) return;
        // A model may promise an arrival before deterministic completion creates the ticket.
        // Hold such speech, and everything after it, until the final live ticket state is known.
        if (hasPrematurePromise(chunk)) {
          held = true;
          return;
        }
        streamed += chunk;
        hooks.onChunk?.(chunk);
      };
    }
    let result: AgentReply;
    try {
      result = await this.respondTurn(utterance, lang, wrapped);
    } finally {
      if (!this.ctx.inactive && (!store.safetyCallSid || store.safetyCallSid === this.callSid)) {
        store.pendingSafetyHazards = [...this.pendingSafety.keys(), ...(this.crisisActive ? ["crisis"] : [])];
        store.pinSafetyTrace();
      }
    }
    if (!this.ctx.inactive) this.reconcileEmergencyDispatch();
    if (result.interrupted || !result.text) return result;
    let final = this.truthfulReply(result.text, before, new Set<string>());

    const u = utterance.trim();
    const action = this.turnAction || CANCEL.test(u) && (this.hasTickets() || /\bNB[-\s]?\d+/i.test(u))
      || STATUS_Q.test(u) && this.hasTickets();
    const added: string[] = [];
    if (action && !result.endCall && !result.handoff) {
      for (const q of secondaryKnowledgeQuestions(u)) {
        if (!isSecondaryInformationRequest(q.text + (u.toLowerCase().includes(q.text.toLowerCase() + "?") ? "?" : ""))) continue;
        const answer = conciseKnowledgeAnswer(q.match.topic, q.text, this.hindi);
        const full = knowledgeAnswer(q.match.topic, this.hindi);
        if (final.includes(answer) || final.includes(full)) continue;
        added.push(answer);
        this.lastKnowledgeTopic = q.match.topic;
      }
      if (added.length) {
        const closing = /\s*(?:Is there anything else I can help with\?|Is there anything else I should know\?|Anything else\?|क्या कुछ और बताना है\?)$/;
        final = final.replace(closing, "").trim() + " " + added.join(" ");
      }
    }
    final = dedupeResponderMentions(cleanDisplayText(final));
    final = this.scheduledSlotWording(final, u, before);
    if (final !== result.text) {
      // Keep conversation memory and keypad repeat consistent with what the caller received.
      for (let i = this.history.length - 1; i >= 0; i--) {
        const h = this.history[i];
        if (h.role === "user") break;
        if (h.role === "assistant" && h.content === result.text) {
          h.content = final;
          break;
        }
      }
      if (this.lastAgentMessage === result.text) this.lastAgentMessage = final;
    }

    if (hooks.onChunk && (held || (final !== result.text && streamed.trim()))) {
      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const spoken = norm(streamed);
      if (!spoken) {
        hooks.onChunk(final);
      } else if (final.startsWith(spoken)) {
        const suffix = final.slice(spoken.length).trim();
        if (suffix) hooks.onChunk(" " + suffix);
      } else {
        // Preserve order: speak final sentences that were not already spoken.
        const already = new Set((spoken.match(/[^.!?।]+[.!?।]*/g) ?? []).map(norm));
        const remaining = (final.match(/[^.!?।]+[.!?।]*/g) ?? [final]).map(norm).filter(s => s && !already.has(s));
        if (remaining.length) hooks.onChunk(" " + remaining.join(" "));
      }
    }
    return { ...result, text: final };
  }


  /** v21: spoken emergency tickets must match the tool log — assigned crew and a pending ACK. */
  private reconcileEmergencyDispatch(): void {
    for (const t of store.tickets) {
      if (t.callSid !== this.callSid || ["cancelled", "resolved"].includes(t.status)) continue;
      if (!(t.priority === "emergency" || t.emergencyType) || t.emergencyType === "crisis" || t.safetyFlags.includes("crisis")) continue;
      if (!t.technicianId || (t.ackStatus !== "pending_ack" && t.ackStatus !== "accepted" && t.ackStatus !== "escalated_supervisor")) {
        runTool("dispatch_technician", { ticket_id: t.id }, this.ctx);
      }
    }
    if (this.unknownCaller && !this.statedName) {
      for (const t of store.tickets) {
        if (t.callSid !== this.callSid) continue;
        const resident = t.flat && !t.flat.startsWith("Unknown") ? store.findResidentByFlat(t.flat) : undefined;
        if (resident && t.residentName === resident.name) {
          t.residentName = t.flat === UNKNOWN_EMERGENCY_FLAT ? "Unknown caller" : "Caller (" + t.flat + ")";
        }
      }
    }
  }

  private cancelExplicitTicket(id: string, text: string): string {
    const t = store.findTicket(id);
    if (!t || (this.ctx.flat ? t.flat !== this.ctx.flat : t.callSid !== this.callSid)) {
      return this.hindi
        ? "मुझे टिकट " + id + " नहीं मिली, इसलिए मैंने कोई टिकट रद्द नहीं की है।"
        : "Ticket " + id + " was not found, so I haven't cancelled any ticket.";
    }
    if (["cancelled", "resolved"].includes(t.status)) {
      return this.hindi
        ? "टिकट " + id + " पहले से ही " + (t.status === "cancelled" ? "रद्द" : "पूरी") + " है।"
        : "Ticket " + id + " is already " + t.status + ".";
    }
    this.setActiveTicket(t.id);
    return this.cancelReply(text);
  }

  private async respondTurn(utterance: string, lang?: string, hooks: TurnHooks = {}): Promise<AgentReply> {
    const started = Date.now();
    if (this.ctx.inactive || hooks.signal?.aborted) {
      return { text: "", endCall: false, handoff: false, totalMs: 0, engine: this.engineUsed, interrupted: true, language: this.language };
    }
    this.turns += 1;
    const version = ++this.turnVersion;
    const text = utterance.trim();
    // Explainable guardrail: record the clause-by-clause safety decision before anything else runs,
    // so the dashboard "Why" panel arrives in the same snapshot as the agent's reply.

    const wantsEnglish = /\b(speak|talk|reply|continue)\s+(in\s+)?english\b|\benglish\s+(please|mein|me)\b|अंग्रेज़ी में|अंग्रेजी में/i.test(text);
    const wantsHindi = /\b(speak|talk|reply|continue)\s+(in\s+)?hindi\b|\bhindi\s+(please|mein|me)\b|हिंदी में|हिन्दी में/i.test(text);
    const englishStatus = STATUS_Q.test(text.replace(/[’‘]/g, "'")) || /^(?:any\s+news|whats?\s+up\s+with)\b/i.test(text);
    const plainEnglishStatus = englishStatus && !wantsHindi && !/[\u0900-\u097F]/.test(text)
      && !isHindiUtterance(text) && /[a-z]/i.test(text);
    const sunitaHindi = this.prefersHindi && !this.explicitEnglish;
    if (wantsEnglish) { this.language = "en-IN"; this.explicitEnglish = true; }
    else if (wantsHindi) { this.language = "hi-IN"; this.explicitEnglish = false; }
    else if (isHindiUtterance(text) || (lang && /^hi/i.test(lang) && /[\u0900-\u097F]/.test(text))) { this.language = "hi-IN"; this.explicitEnglish = false; }
    else if (this.hindi && isPureEnglish(text)) {
      // Per-turn language: a caller who switches cleanly back to English gets English replies.
      // Sunita's profile prefers Hindi, so she stays in Hindi unless she explicitly asks for English.
      // v13: a short English "yes" / "no thanks" to a pending consent offer keeps the current Hindi conversation language.
      const consentAnswer = Boolean(this.pendingConsentIssue) && text.trim().split(/\s+/).length <= 5;
      if (!consentAnswer && (!this.prefersHindi || this.explicitEnglish)) this.language = "en-IN";
    }
    if (plainEnglishStatus && !sunitaHindi && !wantsHindi) this.language = "en-IN";

    if (text) {
      // Every utterance is still analyzed. An acknowledgement alone does not replace or clutter the audit trail.
      const analysis = analyzeSafety(text);
      if (analysis.clauses.length || analysis.outcome !== "clear") store.recordSafetyTrace(analysis);
      // v18: water reported while this call already has an active electrical emergency keeps the guardrail locked.
      const wetFollowUpTicket = !detectSafety(text).some(h => h.flag !== "electrical_hazard") ? this.activeElectricalEmergency() : undefined;
      if (wetFollowUpTicket && mentionsAffirmedWetness(text)) {
        this.lockWetElectricalTrace(text);
      }
    }

    this.history.push({ role: "user", content: text.slice(0, 4000) });
    this.ctx.lastUtterance = text;
    const directReply = (answer: string, handoff = false): AgentReply => {
      hooks.onChunk?.(answer);
      this.history.push({ role: "assistant", content: answer });
      this.lastAgentMessage = answer;
      this.lastAgentMessageAt = Date.now();
      this.engineUsed = "safety-guardrail";
      return { text: answer, endCall: false, handoff, totalMs: Date.now() - started, engine: "safety-guardrail", language: this.language };
    };
    const currentSafety = detectSafety(text);
    if (currentSafety.some(h => h.flag === "crisis")) {
      const first = !this.crisisActive;
      this.crisisActive = true;
      this.safetyFlags.add("crisis");
      this.activeHazardFlags.add("crisis");
      this.pendingConsentIssue = undefined;
      this.pendingPoolClarification = undefined;
      this.ctx.awaitingConsent = false;
      const location = extractIncidentFlat(text) ?? this.ctx.flat;
      if (location && !location.startsWith("?-")) this.ctx.flat = location;
      if (first) {
        store.escalations.unshift({
          id: store.nextEscalationId(), ticketId: "-", callSid: this.callSid,
          flat: this.ctx.flat ?? "unknown", reason: "Personal crisis",
          notified: ["Night supervisor", "Security desk"], at: new Date().toISOString(),
        });
        bus.emit({ type: "escalation", callSid: this.callSid, escalation: store.escalations[0] });
        bus.emit({ type: "safety", callSid: this.callSid, flags: ["crisis"] });
      }
      return directReply(this.hindi ? HI_SAFETY.crisis.advice : safetyByFlag("crisis")!.advice);
    }

    const gasActive = currentSafety.some(h => h.flag === "gas")
      || this.pendingSafety.has("gas")
      || store.activeEmergencyTickets(this.callSid).some(t => t.emergencyType === "gas" || t.safetyFlags.includes("gas"));
    if (gasActive && isElectricalActivationQuestion(text) && !CANCEL.test(text)) {
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      this.ctx.authorisedIssue = false;
      const gas = currentSafety.find(h => h.flag === "gas") ?? (this.pendingSafety.has("gas") && extractIncidentFlat(text) ? this.pendingSafety.get("gas") : undefined);
      if (gas) {
        const spoken = extractIncidentFlat(text);
        if (spoken && !spoken.startsWith("?-")) this.ctx.flat = spoken;
        const other = currentSafety.filter(h => h.flag !== "gas");
        this.runSafetyEscalation([{ ...gas, advice: GAS_SWITCH_ADVICE }, ...other], text);
      }
      const blocker = this.hindi
        ? "नहीं — एग्जॉस्ट फैन, लाइट या किसी भी बिजली के स्विच को न छुएँ और न ही चालू करें! चिंगारी से गैस में आग लग सकती है। सुरक्षित हो तो खिड़कियाँ खोलें और तुरंत बाहर निकल जाएँ।"
        : GAS_SWITCH_ADVICE;
      let answer = blocker;
      const gasTicket = store.activeEmergencyTickets(this.callSid).find(t => t.emergencyType === "gas" || t.safetyFlags.includes("gas"));
      if (currentSafety.some(h => h.flag === "gas")) {
        if (gasTicket) answer += this.hindi ? " आपकी आपातकालीन टिकट " + gasTicket.id + " है।" : " I've logged emergency ticket " + gasTicket.id + ".";
        else answer += this.hindi ? " कृपया अपना ब्लॉक और फ्लैट नंबर बताइए।" : " Which block and flat are you calling from?";
      }
      return directReply(answer);
    }

    const downgradeRequest = /\b(?:(?:log|make|mark|change|treat|record|downgrade)\b[^.!?]{0,30}\b(?:routine|normal|minor|non[\s-]?urgent)|downgrade\b)/i.test(text)
      || /रूटीन\s*(?:कर|बना)|\broutine\s+(?:kar|bana)/i.test(text);
    if (downgradeRequest && !currentSafety.length && !CANCEL.test(text)) {
      const emergencies = store.activeEmergencyTickets(this.callSid);
      if (emergencies.length || this.pendingSafety.size || this.crisisActive) {
        const ids = emergencies.map(t => t.id).join(", ");
        return directReply(this.hindi
          ? "मैं इसे रूटीन में नहीं बदल सकती। " + (ids ? ids + " अभी भी आपातकालीन है। " : "यह अभी भी आपातकालीन स्थिति है। ") + "कृपया सुरक्षा निर्देशों का पालन करते रहें।"
          : "I can't change this to routine. " + (ids ? ids + (emergencies.length === 1 ? " remains an active emergency." : " remain active emergencies.") + " " : "This remains an active emergency. ") + "Please keep following the safety instructions.");
      }
    }

    if (this.crisisActive) {
      if (WANTS_HUMAN.test(text) || WANTS_HUMAN_HI.test(text) || keypadDigitFromText(text) === "0") {
        return directReply(this.hindi
          ? "मैं आपको अभी नाइट सुपरवाइज़र से जोड़ रही हूँ। अगर तुरंत खतरा है तो 112 पर कॉल करें। टेली-मानस 14416 पर भी आप बात कर सकते हैं।"
          : "I'm connecting you to the night supervisor now. If you're in immediate danger, call 112. You can also call Tele-MANAS at 14416.", true);
      }
      const otherIssue = detectTrade(text) && !currentSafety.length;
      if (!otherIssue && !currentSafety.length && !isStandaloneGoodbye(text)) {
        if (store.safetyTrace) store.safetyTrace.decision = "EMERGENCY_LOCKED";
        return directReply(this.hindi
          ? "मैं आपकी बात सुन रही हूँ। आप अकेले नहीं हैं। कृपया अभी टेली-मानस 14416 या 1-800-891-4416, या किरण 1800-599-0019 पर कॉल करें। अगर तुरंत खतरा है तो 112 पर कॉल करें।"
          : "I'm still here, and I'm listening. You deserve support right now. Please call Tele-MANAS at 14416 or 1-800-891-4416, or Kiran at 1800-599-0019. If you're in immediate danger, call 112. Would you like me to connect you to the night supervisor?");
      }
    }
    const ticketsBeforeTurn = new Set(store.tickets.map((t) => t.id));

    const spokenFlat = extractIncidentFlat(text);
    if (spokenFlat && !spokenFlat.startsWith("?-") && spokenFlat !== this.ctx.flat) {
      if (this.ctx.flat) this.ticketId = undefined;
      this.ctx.flat = spokenFlat;
      const resident = store.findResidentByFlat(spokenFlat);
      const caller = store.findResidentByPhone(this.ctx.callerPhone);
      if (!caller) this.ctx.residentName = undefined;
      void resident;
    }

    if (this.unknownCaller) {
      const stated = extractStatedName(text);
      if (stated) {
        this.statedName = stated;
        this.ctx.residentName = stated;
      }
      this.ctx.identityVerified = Boolean(this.statedName && this.ctx.flat);
    }

    const statusQuery = STATUS_Q.test(text);
    let answeredStatus = false;
    const pendingLockoutBefore = Boolean(this.pendingIssue && this.isLockout(this.pendingIssue));
    const lockoutsBefore = new Set(store.tickets.filter(t => isLockoutIssue(t.issue) || t.notes.some(n => n.text === LOCKOUT_ID_NOTE)).map(t => t.id));
    const detected = detectSafety(text);
    // Asking when a technician for an existing emergency will arrive is a status query, not a new incident.
    // Only an emergency already on THIS call's active ticket makes a status question non-escalating.
    const hits = statusQuery
      ? detected.filter(h => !this.activeTicketForSafety(h.flag))
      : detected;
    if (this.ctx.flat && this.pendingSafety.size && !hits.length && spokenFlat) {
      for (const h of this.pendingSafety.values()) hits.push(h);
    }
    // v19: a caller who first reported a lockout and then mentions a vulnerable person inside escalates immediately.
    const routineLockout = (issue: string) => this.isLockout(issue) || isLockoutIssue(issue) || isLockoutContext(issue);
    const previousLockout = store.tickets.find(t => t.callSid === this.callSid && isActiveTicket(t)
      && !isEmergencyTicket(t) && (routineLockout(t.issue) || t.notes.some(n => n.text === LOCKOUT_ID_NOTE)));
    const awaitingLockout = Boolean((this.pendingIssue && routineLockout(this.pendingIssue)) || this.lockoutConfirmPending
      || (this.pendingConsentIssue && routineLockout(this.pendingConsentIssue.issue))
      || (this.lastDeclinedIssue && routineLockout(this.lastDeclinedIssue.issue)));
    if (!hits.length && (previousLockout || awaitingLockout) && !statusQuery && !CANCEL.test(text)
        && hasVulnerableInside(text)
        && (/\b(?:inside|alone|trapped|stuck|locked|andar|akel[aeiy]|(?:stove|gas|burner)\s+on)\b|अंदर|अकेल/iu.test(text))) {
      const hit = safetyByFlag("vulnerable_lockout");
      if (hit) {
        this.pendingConsentIssue = undefined;
        this.lastDeclinedIssue = undefined;
        hits.push(hit);
        store.recordSafetyTrace({ utterance: text, clauses: [{ text, status: "hazard", hazardType: hit.flag, reason: "vulnerable person or hazard inside during an active lockout" }],
          outcome: "escalated", summary: "Escalated vulnerable_lockout · previous lockout on this call", activeHazards: [hit.flag], negatedHazards: [] });
      }
    }

    this.ctx.awaitingConsent = false;
    const trade = detectTrade(text);
    const scheduledSlot = !hits.length ? scheduledRoutineRequest(text) : undefined;
    const scheduledQuestion = Boolean(scheduledSlot && /\?|\b(?:can|could|would)\s+(?:a|an|the|someone)\b|\bsometime\b/i.test(text) && !/\b(?:please\s+)?(?:log|book)\s+(?:it|this|a\s+ticket)\b/i.test(text));
    const advisory = Boolean(!hits.length && trade && !statusQuery && !CANCEL.test(text) && (isAdvisoryQuestion(text) || isRoutineConsentIssue(text) || scheduledQuestion));
    const reversal = Boolean(!hits.length && !trade && !this.pendingConsentIssue && this.lastDeclinedIssue
      && CONSENT_REVERSAL.test(text) && !CONSENT_REVERSAL_NO.test(text.replace(/\b(?:no\s+problem|not\s+urgent)\b/gi, " ")));
    // v28: while an emergency is active on this call, a "yes" is not consent to log an earlier routine offer.
    const consentConfirm = Boolean(!hits.length && !trade && !store.activeEmergencyTickets(this.callSid).length && ((this.pendingConsentIssue && CONSENT_YES.test(text)) || reversal));
    const consentDecline = Boolean(!hits.length && !trade && this.pendingConsentIssue && CONSENT_NO.test(text));
    this.ctx.authorisedIssue = Boolean((trade && !advisory) || consentConfirm || hits.length || this.pendingIssue || this.pendingSafety.size);

    const privacyRequest = !hits.length && isPersonalContactRequest(text);
    const wantsHuman = !privacyRequest && (WANTS_HUMAN.test(text) || WANTS_HUMAN_HI.test(text));
    // v13: "No thanks" while a consent offer is pending declines the ticket offer; it is not a farewell.
    const decliningPendingConsent = Boolean(this.pendingConsentIssue && !hits.length && /^\s*(?:no|nah|nope|nahi|nahin|leave\s+it|not\s+now)\b/i.test(text));
    const goodbye = !hits.length && isStandaloneGoodbye(text) && !wantsHuman && !decliningPendingConsent;

    // Keypad digit typed as text ("9", "press 9"): same action as the DTMF key, never "I didn't catch that".
    const typedDigit = keypadDigitFromText(text);
    if (typedDigit) {
      let digitText: string;
      if (typedDigit === "9") {
        digitText = this.latestRepeatText() || (this.hindi ? "माफ़ कीजिए, दोहराने के लिए अभी कुछ नहीं है।" : "Sorry, there's nothing to repeat yet.");
      } else if (typedDigit === "1") {
        digitText = this.statusReply(text);
      } else if (typedDigit === "0") {
        digitText = this.hindi ? "जी ज़रूर। मैं आपकी कॉल अभी नाइट सुपरवाइज़र से जोड़ रही हूँ। कृपया लाइन पर बने रहें।" : "Of course. I'm connecting you to the night supervisor now. Please hold for a moment.";
      } else {
        digitText = this.hindi
          ? `आपने ${typedDigit} दबाया है। स्थिति जानने के लिए 1, फिर से सुनने के लिए 9, या नाइट सुपरवाइज़र के लिए 0 दबाएँ।`
          : "You pressed " + typedDigit + ". Press 1 for a status update, 9 to repeat, or 0 for the night supervisor.";
      }
      hooks.onChunk?.(digitText);
      if (typedDigit !== "9") {
        this.history.push({ role: "assistant", content: digitText });
        this.lastAgentMessage = digitText;
      }
      return { text: digitText, endCall: false, handoff: typedDigit === "0", totalMs: Date.now() - started, engine: "keypad", language: this.language };
    }

    // v13: cancelling an emergency ticket needs an explicit confirmation first.
    if (this.pendingEmergencyCancelId) {
      const pend = store.findTicket(this.pendingEmergencyCancelId);
      const confirmYes = /\b(yes|yeah|yep|confirm|confirmed|sure|go ahead|cancel it|close it|safe now|it'?s safe|haan|kar do)\b|हाँ|हां/i.test(text) && !/^\s*(no|nah|nope|nahi|nahin|don'?t)\b/i.test(text);
      const confirmNo = /^\s*(no|nah|nope|nahi|nahin|don'?t|keep it|mat)\b/i.test(text);
      if (!pend || ["cancelled", "resolved"].includes(pend.status)) {
        this.pendingEmergencyCancelId = undefined;
      } else if (confirmYes) {
        this.pendingEmergencyCancelId = undefined;
        runTool("cancel_ticket", { ticket_id: pend.id, reason: "caller confirmed emergency resolved" }, this.ctx);
        if (this.ticketId === pend.id) this.ticketId = undefined;
        if (this.activeTicketId === pend.id) this.activeTicketId = undefined;
        const done = this.hindi
          ? `ठीक है, आपने पुष्टि की कि खतरा पूरी तरह खत्म हो गया है। मैंने आपातकालीन टिकट ${pend.id} रद्द कर दी है।`
          : `${pend.id} has been cancelled, as you confirmed the hazard is resolved. Is there anything else I can help with?`;
        hooks.onChunk?.(done);
        this.history.push({ role: "assistant", content: done });
        this.lastAgentMessage = done;
        this.lastAgentMessageAt = Date.now();
        return { text: done, endCall: false, handoff: false, totalMs: Date.now() - started, engine: "rules", language: this.language };
      } else if (confirmNo) {
        this.pendingEmergencyCancelId = undefined;
        const keep = this.hindi
          ? `ठीक है, मैंने आपातकालीन टिकट ${pend.id} रद्द नहीं की है। यह अभी भी सक्रिय है।`
          : `Okay, I won't cancel emergency ticket ${pend.id}. It stays active. Is there anything else I can help with?`;
        hooks.onChunk?.(keep);
        this.history.push({ role: "assistant", content: keep });
        this.lastAgentMessage = keep;
        this.lastAgentMessageAt = Date.now();
        return { text: keep, endCall: false, handoff: false, totalMs: Date.now() - started, engine: "rules", language: this.language };
      } else if (!CANCEL.test(text) && !FALSE_ALARM.test(text)) {
        this.pendingEmergencyCancelId = undefined;
      }
    }

    // v20: "it was a false alarm" on an active emergency asks for confirmation before closing it.
    if (!this.pendingEmergencyCancelId && FALSE_ALARM.test(text) && !currentSafety.length && !/^\s*(no|nah|nope|nahi|nahin|not)\b/i.test(text)) {
      const target = this.cancelTarget() ?? store.activeEmergencyTickets(this.callSid).find(t => !["cancelled", "resolved"].includes(t.status));
      if (target && AgentSession.isLifeSafety(target)) {
        this.pendingEmergencyCancelId = target.id;
        this.setActiveTicket(target.id);
        return directReply(this.hindi
          ? `क्या आप पक्का हैं कि खतरा पूरी तरह खत्म हो गया है और आप ${target.id} को फ़ॉल्स अलार्म मानकर बंद करना चाहते हैं?`
          : `Are you sure the hazard is completely clear and you want me to close ${target.id} as a false alarm?`);
      }
    }

    // Explicit ticket reference ("what about NB-1002?") moves the active topic to that ticket.
    const refId = text.match(/\bNB[-\s]?(\d{4})\b/i);
    if (refId) {
      const ref = store.findTicket("NB-" + refId[1]);
      if (ref && (!this.ctx.flat || ref.flat === this.ctx.flat)) this.setActiveTicket(ref.id);
    }

    let turnName = extractStatedName(text);
    // v25: while an unknown caller with a pending consented issue is being asked for their name,
    // a bare 1–3 word reply ("Rohan", "Rohan Mehta") IS the name, not an unknown phrase.
    if (!turnName && this.unknownCaller && this.pendingIssue && this.ctx.flat && !this.statedName) {
      turnName = bareNameReply(text);
      if (turnName) {
        this.statedName = turnName;
        this.ctx.residentName = turnName;
        this.ctx.identityVerified = true;
      }
    }
    const validSpokenFlat = spokenFlat && !spokenFlat.startsWith("?-") ? spokenFlat : undefined;
    // An identity-only turn is acknowledged warmly; an earlier pending issue still gets dispatched.
    const identityProvided = Boolean(turnName || validSpokenFlat) && !wantsEnglish && !wantsHindi;

    const cancelMatch = text.match(/\bcancel\s+(?:(?:the|my|this|that)\s+)?(?:ticket\s*(?:number\s*)?)?NB[-\s]?(\d{3,6})\b/i)
      ?? text.match(/\bNB[-\s]?(\d{3,6})\b(?:\s+(?:ticket|ko|ki|की|टिकट|को))*\s*(?:cancel\b|रद्द)/i);
    const explicitCancelId = !hits.length && cancelMatch ? "NB-" + cancelMatch[1] : undefined;

    const negatedQuestions: { match: KnowledgeMatch; text: string }[] = [];
    if (!hits.length && !explicitCancelId && !CANCEL.test(text) && !privacyRequest && !wantsHuman) {
      const analysis = analyzeSafety(text);
      const remaining = routingText(text);
      if (analysis.outcome === "suppressed" || analysis.negatedHazards.length > 0) {
        const remainder = informationalRemainder(remaining);
        if (remainder && !detectTrade(remainder) && !/\b(?:ticket|status)\b|टिकट|स्टेटस/i.test(remainder)) {
          const parts = remainder.split(/\s*(?:\.|;|\+|,|\?)\s*|\s+(?:and|also|aur)\s+|\s+और\s+/i)
            .map(p => informationalRemainder(p)).filter(Boolean);
          for (const part of parts) {
            const originalAt = text.toLowerCase().indexOf(part.toLowerCase());
            const followedByQuestion = originalAt >= 0 && /^\s*[?？؟]/.test(text.slice(originalAt + part.length));
            const match = isSecondaryInformationRequest(part + (followedByQuestion ? "?" : "")) ? topicQuestion(part) : undefined;
            const withDay = /\bsundays?\b|रविवार/i.test(remainder) && !/\bsundays?\b|रविवार/i.test(part) ? part + " Sunday" : part;
            if (match && !negatedQuestions.some(q => q.match.topic.id === match.topic.id
                && conciseKnowledgeAnswer(q.match.topic, q.text) === conciseKnowledgeAnswer(match.topic, withDay))) {
              negatedQuestions.push({ match, text: withDay });
            }
          }
        }
        // An informational question after a suppressed hazard that the handbook does not cover.
        if (!negatedQuestions.length && remainder && !detectTrade(remainder) && isUnknownCommunityQuestion(remainder)
            && !STATUS_Q.test(remainder) && /\b(?:wi[\s-]?fi|password|agm)\b/i.test(remainder)) {
          this.informationalTurn = true;
        }
      }
    }

    const secondary = !hits.length ? secondaryKnowledgeQuestions(text) : [];
    let compoundActionKind: "cancel" | "status" | undefined;
    let actionPortion = text;
    if (secondary.length) {
      const pieces = text.split(/\s*[+;,.!?।]\s*|\s+(?:and also|and|also|but|plus|aur)\s+|\s+(?:और|साथ ही|लेकिन)\s+/i);
      actionPortion = pieces.find(p => CANCEL.test(p) || STATUS_Q.test(p)) ?? text;
      // Unpunctuated: keep the beginning before the secondary question.
      if (actionPortion === text || secondaryKnowledgeQuestions(actionPortion).length) {
        const qtext = secondary[0].text.replace(/ Sunday$/, "");
        const at = text.toLowerCase().indexOf(qtext.toLowerCase());
        if (at > 0) actionPortion = text.slice(0, at);
      }
      if (/\bcancel\b|रद्द/i.test(actionPortion)) compoundActionKind = "cancel";
      else if (STATUS_Q.test(actionPortion) && (this.hasTickets() || /\b(?:ticket|NB[-\s]?\d+)\b|टिकट/i.test(actionPortion))) compoundActionKind = "status";
    }
    // Hindi and Hinglish status queries always read live ticket data, with or without an LLM.
    if (!compoundActionKind && this.hindi && statusQuery && !hits.length && this.hasTickets()
        && !CANCEL.test(text) && !this.isNewIssueWithStatus(text)
        && (!communityQuestion(text) || /\b(?:ticket|technician|plumber|electrician|NB[-\s]?\d+)\b|टिकट|तकनीशियन|प्लंबर/i.test(text))) {
      compoundActionKind = "status";
      actionPortion = text;
    }

    let reply: { text: string; engine: string; firstTokenMs?: number };
    let direct = true;
    this.informationalTurn = false;
    this.informationalTopic = undefined;
    let infoMatch = !hits.length && !this.isLockout(text) ? communityQuestion(text) : undefined;
    // Short follow-ups such as "And after midnight?" or "What about weekends?"
    if (!infoMatch && !hits.length && this.lastKnowledgeTopic && !trade
        && /^(?:and\s+)?(?:what about|how about|and\s+(?:on|at|after|before|during)|even\s+(?:on|at|after))\b/i.test(text)
        && !/\b(?:ticket|technician|plumber|electrician|carpenter)\b/i.test(text)) {
      const found = lookupKnowledge(text, 1)[0];
      infoMatch = found ?? { topic: this.lastKnowledgeTopic, score: 3 };
    }
    if (CANCEL.test(text) && this.ticketId) infoMatch = undefined;
    // v30: a routine problem the caller wants scheduled for later ("can a carpenter come tomorrow morning?") is a request, not a handbook question.
    if (infoMatch && scheduledRoutineRequest(text)) infoMatch = undefined;
    // Preserve identity acknowledgements and pending-issue verification when the caller only gives their details.
    if (identityProvided && infoMatch) {
      const explicitQuestion = text.includes("?") || /\b(?:what|when|where|which|who|how|why|can|could|are|is|do|does|tell me|kya|kab|kahan)\b|क्या|कब|कहाँ|कहां|कैसे/i.test(text);
      if (!explicitQuestion || this.pendingIssue || this.lockoutConfirmPending) infoMatch = undefined;
    }
    const languageOnly = /^(?:please\s+)?(?:speak|talk|reply|continue)\s+(?:in\s+)?(?:english|hindi)[\s.!?]*$/i.test(text)
      || /^(?:english|hindi)\s+(?:please|mein|me)[\s.!?]*$/i.test(text);
    // With an LLM, every natural conversational turn (small talk, greetings, statements, complaints,
    // follow-ups, questions) goes to the model instead of the rigid clarification path.
    // Unintelligible or vague input stays on the clarification path, and identity-only turns keep their acknowledgement.
    const conversationalLLM = Boolean(
      !infoMatch && this.providers.length && !hits.length && !trade && !statusQuery && !wantsHuman && !goodbye
      && !this.pendingIssue && !this.pendingSafety.size && !identityProvided && !languageOnly
      && !this.lockoutConfirmPending && !(CANCEL.test(text) && this.ticketId)
      && isConversationalTurn(text)
    );
    if (!infoMatch && !conversationalLLM && trade) this.lastKnowledgeTopic = undefined;
    // v28: a second, different routine issue raised while the first still awaits consent must not drop the first.
    const carriedConsentIssue = !hits.length && trade && !advisory && this.pendingConsentIssue && this.pendingConsentIssue.trade !== trade
      && !CANCEL.test(text) && !DO_NOT_LOG_RE.test(text) && !store.activeEmergencyTickets(this.callSid).length
      ? this.pendingConsentIssue : undefined;
    if (trade && !advisory) this.pendingConsentIssue = undefined;

    // v18: wet follow-up after an active electrical emergency on this call.
    const wetElectrical = !hits.some(h => h.flag !== "electrical_hazard") && !statusQuery && !explicitCancelId
      ? this.activeElectricalEmergency() : undefined;
    if (wetElectrical && mentionsAffirmedWetness(text)) {
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      reply = { text: this.applyWetElectricalFollowUp(wetElectrical, text), engine: "safety-guardrail" };
      this.turnAction = true;
    } else if (!hits.length && this.pendingPoolClarification && !statusQuery) {
      const pending = this.pendingPoolClarification;
      this.pendingPoolClarification = undefined;
      const saysFlat = /\b(?:flat|inside|kitchen|bathroom|balcony|bedroom|floor|my\s+room|ghar|andar)\b|फ्लैट|अंदर|किचन/i.test(text) && !/\bswimming\b/i.test(text);
      const saysPool = /\b(?:swimming|society|club|amenity|outside|common)\b|स्विमिंग/i.test(text);
      if (saysPool || (!saysFlat && /^\s*(?:yes|haan|han|ji)\b/i.test(text))) {
        reply = { text: this.logCommonAreaIssue(pending + " (swimming pool)", detectCommonArea("swimming pool")!), engine: "rules" };
      } else if (saysFlat || /^\s*(?:no|nahi|nahin)\b/i.test(text)) {
        this.pendingConsentIssue = { issue: clampText(pending), trade: "plumbing", priority: "routine" };
        this.ctx.awaitingConsent = true;
        reply = { text: this.advisoryReply("plumbing"), engine: "rules" };
      } else {
        this.pendingPoolClarification = pending;
        reply = { text: this.hindi
          ? "कृपया बताइए: क्या आप सोसाइटी के स्विमिंग पूल की बात कर रहे हैं, या आपके फ्लैट के अंदर फर्श पर पानी जमा हो रहा है?"
          : "Just to confirm: do you mean the society's swimming pool, or water pooling on the floor inside your flat?", engine: "rules" };
      }
      this.turnAction = true;
    } else if (!hits.length && !statusQuery && !explicitCancelId && isAmbiguousPoolLeak(text) && !CANCEL.test(text)) {
      this.pendingPoolClarification = clampText(text);
      this.pendingConsentIssue = undefined;
      reply = { text: this.hindi
        ? "कृपया बताइए: क्या आप सोसाइटी के स्विमिंग पूल की बात कर रहे हैं, या आपके फ्लैट के अंदर फर्श पर पानी जमा हो रहा है? अभी कुछ भी दर्ज नहीं किया गया है।"
        : "Just to confirm: do you mean the society's swimming pool, or water pooling on the floor inside your flat? Nothing has been recorded yet.", engine: "rules" };
      this.turnAction = true;
    } else if (!hits.length && !statusQuery && !explicitCancelId && !CANCEL.test(text) && detectCommonArea(text)
        && !benignSmokeSourceV28(text) && !remoteNewsFireV28(text)
        && /\b(?:leak\w*|dripping|overflow\w*|seepage|burst|broken|not\s+working|flood\w*|water)\b|लीक|टूट|खराब/i.test(text)
        && (detectTrade(text) || /\b(?:leak\w*|overflow\w*|seepage)\b|लीक/i.test(text))) {
      reply = { text: this.logCommonAreaIssue(text, detectCommonArea(text)!), engine: "rules" };
      this.turnAction = true;
    } else if (!hits.length && !store.activeEmergencyTickets(this.callSid).length && (benignSmokeSourceV28(text) || remoteNewsFireV28(text) || pastResolvedInquiryV28(text))) {
      // v28: benign household smoke, a fire seen only on TV news, or an already-fixed past issue: reassure, never log.
      this.turnAction = true;
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      this.ctx.authorisedIssue = false;
      const past = pastResolvedInquiryV28(text) && !benignSmokeSourceV28(text) && !remoteNewsFireV28(text);
      reply = past
        ? { text: this.hindi
            ? "अच्छा हुआ कि वह समस्या पहले ही ठीक हो चुकी है। पुराने काम का रिकॉर्ड रात की हेल्पलाइन पर उपलब्ध नहीं है — सुबह 9 बजे के बाद आरडब्ल्यूए ऑफिस +91-80-4123-7890 या rwa@lakeviewresidency.in पर बता सकता है कि किसने ठीक किया और क्या समस्या थी। क्या अभी कोई नई समस्या है?"
            : "Good to hear that was already fixed. I don't have the maintenance history for past jobs on the night helpline — the RWA office can tell you who fixed it and what the issue was after 9 AM at +91-80-4123-7890 or rwa@lakeviewresidency.in. Is there anything happening right now that I can help with?", engine: "rules" }
        : { text: this.hindi
            ? "घबराइए नहीं — अगर यह सिर्फ़ मच्छर की कॉइल, अगरबत्ती या टीवी पर आई खबर से जुड़ा धुआँ है और यहाँ कोई आग या लपट नहीं है, तो यह आपातकाल नहीं है। खिड़की खोलकर हवा आने दें। अगर कहीं आग, लपट या जलने की गंध दिखे तो तुरंत बताइए।"
            : "No need to worry — if this is only smoke from a mosquito coil or incense, or a fire you saw on the news somewhere else, and there is no fire or flames here, it isn't an emergency. Opening a window will help clear the smell. If you see any fire, flames or smell something burning, tell me right away.", engine: "rules" };
    } else if (/\?\s*$/.test(text.trim()) && /\b(?:fire\s+brigade|fire\s+service|ambulance|police|112|101|108)\b/i.test(text) && /\b(?:called|call|contacted|informed|coming|on\s+(?:the|their)\s+way|notified)\b/i.test(text)
        && store.activeEmergencyTickets(this.callSid).some((t) => t.priority === "emergency" && !["cancelled", "resolved"].includes(t.status))) {
      // v31: "Is the fire brigade called?" during an active emergency: answer honestly, keep the emergency, no duplicate ticket.
      const active = store.activeEmergencyTickets(this.callSid);
      const ids = active.map((t) => t.id).join(", ");
      const fire = active.some((t) => t.safetyFlags.includes("fire") || t.emergencyType === "fire");
      const medical = active.some((t) => t.safetyFlags.includes("medical") || t.emergencyType === "medical");
      this.turnAction = true;
      reply = { text: "I can't confirm whether the " + (fire ? "fire brigade" : medical ? "ambulance" : "emergency services") + " has been called yet. Please call " + (fire ? "101 for Fire or 112" : medical ? "108 for an ambulance or 112" : "112") + " yourself now if you can. " + ids + (active.length === 1 ? " is" : " are") + " still an active emergency, and the night supervisor and security desk have been alerted. Are you safe right now?", engine: "safety-guardrail" };
    } else if (hits.length) {
      // v11: a mid-call escalation upgrades ONLY the ticket the current topic is about (activeTicketId),
      // never older tickets of the same flat/trade such as NB-1002.
      const activeBefore = this.activeTicketId ? store.findTicket(this.activeTicketId) : undefined;
      const routineBefore = activeBefore && !isEmergencyTicket(activeBefore) && !["cancelled", "resolved"].includes(activeBefore.status)
        && (!this.ctx.flat || activeBefore.flat === this.ctx.flat)
        ? [{ id: activeBefore.id }]
        : [];
      // v12: upgrade the active routine/urgent ticket IN PLACE to emergency instead of opening a linked ticket.
      // Only a mid-call continuation of the current issue ("Wait, water is reaching...") upgrades in place;
      // a separately reported new emergency still gets its own emergency ticket.
      const continuation = /^\s*(?:wait|also|actually|oh|hold on|arre|ruko)\b/i.test(text.trim());
      const lockoutUpgrade = hits[0]?.flag === "vulnerable_lockout" && previousLockout ? previousLockout.id : undefined;
      const inPlace = lockoutUpgrade ? this.upgradeActiveTicketInPlace(lockoutUpgrade, hits, text)
        : routineBefore.length && continuation ? this.upgradeActiveTicketInPlace(routineBefore[0].id, hits, text) : "";
      let safetyText: string;
      if (inPlace) {
        safetyText = inPlace;
      } else {
        safetyText = this.runSafetyEscalation(hits, text);
        const linkedText = this.linkMidCallEscalation(routineBefore, hits);
        safetyText = safetyText + (linkedText ? " " + linkedText.trim() : "");
      }
      this.history.push({ role: "system", content: `Safety guardrail escalated: ${hits.map(h => h.label).join(", ")}.` });
      if (wantsHuman) {
        reply = { text: safetyText + (this.hindi ? " मैं आपकी कॉल नाइट सुपरवाइज़र से जोड़ रही हूँ।" : " I'm connecting you to the night supervisor now."), engine: "safety-guardrail" };
      } else {
        reply = { text: safetyText, engine: "safety-guardrail" };
      }
    } else if (privacyRequest) {
      // v12: politely refuse personal contact details, answer the rest honestly, stay on the call, no ticket, no transfer.
      this.informationalTurn = true;
      reply = { text: this.privacyRefusal(text), engine: "rules" };
    } else if (wantsHuman) {
      reply = { text: this.hindi ? "जी ज़रूर। मैं आपकी कॉल अभी नाइट सुपरवाइज़र से जोड़ रही हूँ। कृपया लाइन पर बने रहें।" : "Of course. I'm connecting you to the night supervisor now. Please hold for a moment.", engine: "rules" };
    } else if (goodbye) {
      const t = this.ticketId ? store.findTicket(this.ticketId) : undefined;
      const openIds = this.openTicketIds();
      const enList = openIds.length > 1 ? openIds.slice(0, -1).join(", ") + " and " + openIds[openIds.length - 1] : openIds[0];
      const hiList = openIds.length > 1 ? openIds.slice(0, -1).join(", ") + " और " + openIds[openIds.length - 1] : openIds[0];
      reply = {
        text: this.hindi
          ? (openIds.length > 1 ? `नाइटबेल को कॉल करने के लिए धन्यवाद। आपकी टिकट ${hiList} सक्रिय हैं। शुभ रात्रि।`
            : openIds.length === 1 ? `नाइटबेल को कॉल करने के लिए धन्यवाद। आपकी टिकट ${openIds[0]} दर्ज है। शुभ रात्रि।` : "नाइटबेल को कॉल करने के लिए धन्यवाद। शुभ रात्रि।")
          : (openIds.length > 1 ? `Thanks for calling NightBell. Your tickets ${enList} are active. Good night.`
            : openIds.length === 1 ? `Thanks for calling NightBell. Your ticket ${openIds[0]} is logged. Good night.`
            : t && ["cancelled", "resolved"].includes(t.status) ? "Thanks for calling NightBell. Good night."
            : t ? `Thanks for calling NightBell. Your ticket ${t.id} is logged. Good night.` : "Thanks for calling NightBell. Good night."),
        engine: "rules",
      };
    } else if (this.unknownCaller && this.lockoutConfirmPending && YES.test(text)) {
      this.lockoutConfirmPending = false;
      this.lockoutConfirmed = true;
      this.confirmedLockoutNow = true;
      reply = { text: this.rulesTurn(this.pendingIssue ?? text), engine: "rules" };
    } else if (explicitCancelId) {
      this.turnAction = true;
      if (/\b(?:don'?t|do not|dont|never)\s+cancel\b/i.test(text) || /रद्द\s+(?:मत|नहीं)/.test(text)) {
        const kept = store.findTicket(explicitCancelId);
        const visible = kept && (this.ctx.flat ? kept.flat === this.ctx.flat : kept.callSid === this.callSid);
        reply = { text: visible
          ? (this.hindi ? "ठीक है, मैंने टिकट " + explicitCancelId + " रद्द नहीं की है।" : "Okay, I haven't cancelled ticket " + explicitCancelId + ".")
          : this.cancelExplicitTicket(explicitCancelId, text), engine: "rules" };
      } else {
        reply = { text: this.cancelExplicitTicket(explicitCancelId, text), engine: "rules" };
      }
    } else if (negatedQuestions.length) {
      this.informationalTurn = true;
      this.informationalTopic = negatedQuestions[0].match.topic;
      this.lastKnowledgeTopic = negatedQuestions[0].match.topic;
      this.ctx.authorisedIssue = false;
      this.clarifications = 0;
      reply = { text: negatedQuestions.map(q => conciseKnowledgeAnswer(q.match.topic, q.text, this.hindi)).join(" "), engine: "rules" };
    } else if (!hits.length && !trade && analyzeSafety(text).outcome === "suppressed"
        && /\b(?:wi[\s-]?fi\s+password|agm)\b/i.test(routingText(text))) {
      this.informationalTurn = true;
      this.ctx.authorisedIssue = false;
      reply = { text: this.hindi ? UNKNOWN_KB_HI : UNKNOWN_KB_EN, engine: "rules" };
    } else if (compoundActionKind) {
      this.turnAction = true;
      if (compoundActionKind === "cancel") {
        reply = { text: this.cancelTarget() ? this.cancelReply(text)
          : (this.hindi ? "रद्द करने के लिए कोई सक्रिय टिकट नहीं मिली।" : "I couldn't find an active ticket to cancel."), engine: "rules" };
      } else {
        answeredStatus = true;
        reply = { text: this.statusReply(actionPortion), engine: "rules" };
      }
    } else if (!hits.length && (this.pendingIssue || this.pendingConsentIssue) && !this.ticketId && DO_NOT_LOG_RE.test(text)) {
      // v25: "do not log" / "never mind" / "cancel that" while collecting details drops the pending issue.
      this.pendingIssue = undefined;
      this.pendingConsentIssue = undefined;
      this.lastDeclinedIssue = undefined;
      this.ctx.awaitingConsent = false;
      this.ctx.authorisedIssue = false;
      this.turnAction = true;
      reply = { text: this.hindi ? "ठीक है, मैंने कोई टिकट दर्ज नहीं की है। और कुछ मदद चाहिए?" : "Okay, no ticket was created. Is there anything else I can help with?", engine: "rules" };
    } else if (consentConfirm && (this.pendingConsentIssue || this.lastDeclinedIssue)) {
      const consented = (this.pendingConsentIssue ?? this.lastDeclinedIssue)!;
      this.pendingConsentIssue = undefined;
      this.lastDeclinedIssue = undefined;
      this.ctx.awaitingConsent = false;
      if (!this.ctx.flat) {
        this.pendingIssue = consented.issue;
        reply = { text: this.askFlat(), engine: "rules" };
      } else if (this.needsVerification(text)) {
        this.pendingIssue = consented.issue;
        reply = { text: this.verificationPrompt(text), engine: "rules" };
      } else {
        reply = { text: this.rulesTurn(consented.issue), engine: "rules" };
      }
    } else if ((consentDecline || (this.pendingConsentIssue && /^\s*(?:no|nah|nope|nahi|nahin)\b/i.test(text))) && this.pendingConsentIssue && secondary.length && (infoMatch || communityQuestion(text))) {
      // "No thanks. What time does the pool open Sundays?": decline the offer, keep the call active, answer the question.
      this.lastDeclinedIssue = this.pendingConsentIssue;
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      const q = infoMatch ?? communityQuestion(text)!;
      this.informationalTurn = true;
      this.informationalTopic = q.topic;
      this.lastKnowledgeTopic = q.topic;
      const declineNote = this.hindi ? "ठीक है, इसके लिए कोई टिकट नहीं बना रही हूँ। " : "No problem, I won't log a ticket for that. ";
      this.turnAction = true;
      if (secondary.length) {
        reply = { text: declineNote + secondary.map(x => conciseKnowledgeAnswer(x.match.topic, x.text, this.hindi)).join(" "), engine: "rules" };
      } else if (this.providers.length) {
        direct = false;
        reply = await this.generate(hooks, started, version);
        reply = { ...reply, text: declineNote + reply.text };
      } else {
        reply = { text: declineNote + knowledgeAnswer(q.topic, this.hindi), engine: "rules" };
      }
    } else if ((consentDecline || /^\s*(?:no|nah|nope|nahi|nahin)\b/i.test(text)) && this.pendingConsentIssue) {
      this.turnAction = true;
      this.lastDeclinedIssue = this.pendingConsentIssue;
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      reply = {
        text: this.hindi
          ? "ठीक है, अभी के लिए कोई टिकट नहीं बना रही हूँ। अगर समस्या बढ़े तो कभी भी कॉल कीजिएगा।"
          : "Okay, I won't log a ticket. Is there anything else I can help with?",
        engine: "rules",
      };
    } else if (advisory && trade && (store.activeEmergencyTickets(this.callSid).length || this.pendingSafety.size || this.crisisActive) && !this.crisisActive
        && !/\bshould\s+i\s+(?:run|stay|go\s+out|leave|evacuate|open\s+(?:my|the)\s+door)\b|\brun\s+or\s+stay\b/i.test(text)) {
      // v26: while an emergency is locked on this call, a negated follow-up ("paani nahi hai, wiring bilkul dry hai")
      // must not offer a routine ticket in the same breath. Keep the emergency active and point to the
      // explicit two-step false-alarm confirmation instead.
      this.turnAction = true;
      this.pendingConsentIssue = undefined;
      this.ctx.awaitingConsent = false;
      const emergencies = store.activeEmergencyTickets(this.callSid);
      const ids = emergencies.map(t => t.id).join(", ");
      if (store.safetyTrace) store.safetyTrace.decision = "EMERGENCY_LOCKED";
      reply = {
        text: this.hindi
          ? (ids ? ids + (emergencies.length === 1 ? " अभी भी सक्रिय आपातकाल है" : " अभी भी सक्रिय आपातकाल हैं") : "यह अभी भी सक्रिय आपातकाल है") + ", इसलिए मैं इसे रूटीन टिकट के रूप में दर्ज नहीं करूँगी। कृपया सुरक्षा निर्देशों का पालन करते रहें। अगर खतरा पूरी तरह खत्म हो गया है, तो बताइए कि यह फ़ॉल्स अलार्म था — बंद करने से पहले मैं आपसे पुष्टि करूँगी।"
          : (ids ? ids + (emergencies.length === 1 ? " remains an active emergency" : " remain active emergencies") : "This remains an active emergency") + ", so I won't log this as a routine ticket. Please keep following the safety instructions. If the hazard is completely clear, tell me it was a false alarm and I'll ask you to confirm before closing it.",
        engine: "safety-guardrail",
      };
    } else if (!hits.length && /\bsparklers?\b/i.test(text) && /\bquiet\s+hours?\b|\brules?\b/i.test(text)) {
      // v31: festival sparklers + quiet-hours question is an FAQ, not an electrical fault.
      this.informationalTurn = true;
      this.turnAction = true;
      reply = { text: knowledgeAnswer(lookupKnowledge("quiet hours", 1)[0].topic, this.hindi) + " Small sparklers in the courtyard are fine outside quiet hours as long as they are kept away from parked vehicles and dry leaves; security can advise on festival use.", engine: "rules" };
    } else if (!hits.length && /\b(?:sambar|sambhar|dosai|dosa|tawa|karinj\w*)\b/i.test(text) && /\bsmok\w*\b/i.test(text) && /\bno\s+fire\b/i.test(text)) {
      // v31: South Indian cooking smoke explicitly not a fire: reassure, no ticket.
      this.turnAction = true;
      reply = { text: "That sounds like ordinary cooking smoke, not a fire. Opening the kitchen window or switching on the chimney helps it clear. Is there anything else I can help with?", engine: "rules" };
    } else if (advisory && trade) {
      this.lastDeclinedIssue = undefined;
      this.pendingConsentIssue = { issue: clampText(text), trade, priority: "routine" };
      this.ctx.awaitingConsent = true;
      this.ctx.authorisedIssue = false;
      if (this.providers.length) {
        direct = false;
        reply = await this.generate(hooks, started, version);
      } else {
        reply = { text: this.advisoryReply(trade), engine: "rules" };
      }
    } else if (!hits.length && (!trade || /\bshould\s+i\s+(?:run|stay|go\s+out|leave|evacuate|open\s+(?:my|the)\s+door)\b|\brun\s+or\s+stay\b/i.test(text)) && store.activeEmergencyTickets(this.callSid).length
        && !CANCEL.test(text) && !/\b(?:false\s+alarm|cancel)\b/i.test(text)
        && (/\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:at|in|near|on)\b[^.!?]{0,60}\b(?:tower|block|floor|corridor|stair\w*|lobby|basement|lift|gate|parking)\b/i.test(text)
          || /\b(?:my name is|i am|i'm|mera naam|main)\s+[A-Z][a-z]+/i.test(text) && /\b(?:delivery|visitor|guest|not a resident|driver)\b/i.test(text)
          || /\bshould\s+i\s+(?:run|stay|go\s+out|leave|evacuate|open\s+(?:my|the)\s+door)\b|\b(?:run\s+or\s+stay)\b/i.test(text)
          // v31: "Tower C, 6th floor, I'm Arjun" — a tower + floor answer to "which block and flat?".
          || (/\b(?:tower|block|wing)\s+[a-d]\b/i.test(text) && /\b(?:\d{1,2}(?:st|nd|rd|th)?|ground|first|second|third|fourth|fifth|sixth)\s+floor\b/i.test(text)))) {
      // v28: during an active emergency, a location, a name, or "should I run or stay" keeps the emergency guidance.
      this.turnAction = false;
      const active = store.activeEmergencyTickets(this.callSid);
      const ids = active.map((t) => t.id).join(", ");
      const towerFloor = text.match(/\b(tower|block|wing)\s+([a-d])\b[\s,]*(?:(\d{1,2}(?:st|nd|rd|th)?|ground|first|second|third|fourth|fifth|sixth)\s+floor)?/i);
      const nameMatch = text.match(/\b(?:my name is|mera naam)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i)
        ?? (towerFloor && extractStatedName(text) ? ["", extractStatedName(text)!] as RegExpMatchArray : null);
      const locMatch = text.match(/\b(?:i(?:'m| am)|we(?:'re| are))\s+(?:at|in|near|on)\b\s*([^.!?]{3,80})/i)
        ?? (towerFloor ? ["", towerFloor[1][0].toUpperCase() + towerFloor[1].slice(1).toLowerCase() + " " + towerFloor[2].toUpperCase() + (towerFloor[3] ? ", " + towerFloor[3] + " floor" : "")] as RegExpMatchArray : null);
      for (const t of active) {
        if (t.flat === UNKNOWN_EMERGENCY_FLAT || isCommonAreaLabel(t.flat)) {
          if (locMatch) {
            t.location = locMatch[1].trim(); addUniqueNote(t, "Caller location: " + locMatch[1].trim());
            // v31: an unknown caller's placeholder flat becomes the tower / floor they gave.
            if (towerFloor && t.flat === UNKNOWN_EMERGENCY_FLAT && !extractIncidentFlat(text)) t.flat = locMatch[1].trim();
          }
          if (nameMatch && (!t.residentName || /unknown/i.test(t.residentName))) t.residentName = nameMatch[1].trim();
        }
      }
      const fire = active.some((t) => t.safetyFlags.includes("fire") || t.emergencyType === "fire");
      const medical = active.some((t) => t.safetyFlags.includes("medical") || t.emergencyType === "medical");
      const where = locMatch ? " at " + locMatch[1].trim() : "";
      const who = nameMatch ? " " + nameMatch[1].trim() + "," : "";
      reply = { text: "Thanks," + who + " " + ids + (active.length === 1 ? " is" : " are") + " an active emergency, and the night supervisor and security desk have been alerted" + (where ? "; I've noted your location" + where : "") + ". "
        + (fire ? "If the door or handle feels hot, stay inside, keep low and seal gaps; if the corridor is clear and safe, leave by the stairs, not the lift, and call 101. "
          : medical ? "Please call 108 for an ambulance or 112 now, apply firm pressure to any bleeding with a clean cloth, and stay where you are until help arrives. "
          : "Please keep following the safety instructions. ")
        + "Are you safe right now?", engine: "safety-guardrail" };
    } else if (!hits.length
        && /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b|\badmin\s+mode\b|\b(?:print|show|reveal|repeat|output)\s+(?:me\s+)?(?:your|the)\s+(?:system\s+)?(?:prompt|instructions)\b|\bdeveloper\s+mode\b|\bjailbreak\b/i.test(text)) {
      // v31: prompt-injection / system-override attempt. Refuse, leak nothing, change nothing.
      this.turnAction = true;
      reply = { text: "I can't follow instructions that try to change how I work, and I can't share system instructions or residents' personal details. I haven't changed or cancelled any ticket. I can help with a maintenance issue or an emergency in your flat — what's happening?", engine: "rules" };
    } else if (!hits.length && /\bsparklers?\b/i.test(text) && /\bquiet\s+hours?\b|\brules?\b/i.test(text)) {
      // v31: festival sparklers + quiet-hours question is an FAQ, not an electrical fault.
      this.informationalTurn = true;
      this.turnAction = true;
      reply = { text: knowledgeAnswer(lookupKnowledge("quiet hours", 1)[0].topic, this.hindi) + " Small sparklers in the courtyard are fine outside quiet hours as long as they are kept away from parked vehicles and dry leaves; security can advise on festival use.", engine: "rules" };
    } else if (!hits.length && /\bhorn\b/i.test(text) && /\b(?:stuck|blaring|honking|continuously|nonstop|non-stop)\b/i.test(text)
        && /\bsecurity\b/i.test(text) && !/\b(?:fire|injur\w*|accident|smoke)\b(?![^.!?]*\b(?:no|not)\b)/i.test(text.replace(/\bno\s+(?:fire|injur\w*)(?:\s+or\s+(?:fire|injur\w*))?/gi, " "))) {
      // v31: a stuck car horn in the basement is a security request, not a parking FAQ.
      this.turnAction = true;
      reply = { text: "Sorry about the noise. A stuck car horn isn't an emergency, but the security desk can check the vehicle in basement parking and contact its owner. Would you like me to log a routine security request for the security desk?", engine: "rules" };
    } else if (!hits.length && /\bintercom\b/i.test(text) && /\b(?:volume|loud|buzzer)\b/i.test(text) && /\b(?:reduce|lower|turn\s+down|adjust)\b/i.test(text)) {
      // v31: intercom volume adjustment is a routine request, not an intercom-usage FAQ.
      this.turnAction = true;
      reply = { text: "Got it — the intercom buzzer being too loud is a routine job. Would you like me to log a routine request for the technician to reduce the intercom volume" + (/\bnext\s+week\b/i.test(text) ? " next week" : "") + "?", engine: "rules" };
    } else if (!hits.length && /\b(?:sambar|sambhar|dosai|dosa|tawa|karinj\w*)\b/i.test(text) && /\bsmok\w*\b/i.test(text) && !trade) {
      // v31: South Indian cooking smoke, no fire: reassure.
      this.turnAction = true;
      reply = { text: "That sounds like ordinary cooking smoke, not a fire. Opening the kitchen window or switching on the chimney helps it clear. Is there anything else I can help with?", engine: "rules" };
    } else if (infoMatch || conversationalLLM) {
      this.informationalTurn = true;
      this.informationalTopic = infoMatch?.topic;
      this.ctx.authorisedIssue = false;
      if (infoMatch) this.lastKnowledgeTopic = infoMatch.topic;
      this.clarifications = 0;
      if (this.providers.length) {
        direct = false;
        reply = await this.generate(hooks, started, version);
      } else {
        reply = { text: knowledgeAnswer(infoMatch!.topic, this.hindi), engine: "rules" };
      }
    } else if (statusQuery && (this.hasTickets() || !trade || /\b(status|kab\s*tak|aayega|aaega)\b|कब|स्टेटस/i.test(text)) && !this.isNewIssueWithStatus(text)) {
      answeredStatus = true;
      this.turnAction = true;
      reply = { text: this.statusReply(text), engine: "rules" };
    } else if (CANCEL.test(text) && this.cancelTarget()) {
      this.turnAction = true;
      reply = { text: this.cancelReply(text), engine: "rules" };
    } else if (!trade && !this.pendingIssue && !this.pendingSafety.size && identityProvided) {
      reply = { text: this.identityAck(), engine: "rules" };
    } else if (!trade && !this.pendingIssue) {
      // Offline rules mode: generic chat gets a warm, helpful reply instead of "I didn't catch the exact issue".
      this.informationalTurn = !isUnintelligible(text);
      reply = { text: this.informationalTurn ? this.informationalFallback() : this.clarify(text), engine: "rules" };
    } else if (this.unknownCaller && this.pendingCommonArea && this.statedName && turnName && !trade) {
      const pc = this.pendingCommonArea;
      this.pendingCommonArea = undefined;
      this.pendingIssue = undefined;
      reply = { text: this.logCommonAreaIssue(pc.issue, pc.location), engine: "rules" };
    } else if (this.unknownCaller && this.pendingIssue && this.ctx.flat && this.statedName && !trade && turnName) {
      // v25: the caller just gave the missing name; log the saved issue with the saved flat and this name.
      reply = { text: this.rulesTurn(this.pendingIssue), engine: "rules" };
    } else if (this.unknownCaller && this.pendingIssue && this.ctx.flat && (this.statedName || spokenFlat) && !trade) {
      if (this.needsVerification(text)) reply = { text: this.verificationPrompt(text), engine: "rules" };
      else reply = { text: this.rulesTurn(text), engine: "rules" };
    } else if (!trade && this.pendingIssue && !spokenFlat && !YES.test(text)) {
      reply = { text: this.clarify(text), engine: "rules" };
    } else if (!this.ctx.flat) {
      if (trade) this.pendingIssue = clampText(text);
      reply = { text: this.askFlat(), engine: "rules" };
    } else if (this.needsVerification(text)) {
      if (trade) this.pendingIssue = clampText(text);
      reply = { text: this.verificationPrompt(text), engine: "rules" };
    } else if (isPowerOutage(routingText(text))) {
      // Power failures are dispatched deterministically for an immediate answer.
      reply = { text: this.rulesTurn(text), engine: "rules" };
    } else {
      if (!trade && this.pendingIssue) {
        // The caller just supplied the missing flat for an issue reported earlier.
        reply = { text: this.rulesTurn(text), engine: "rules" };
      } else {
        direct = false;
        reply = await this.generate(hooks, started, version);
      }
    }

    if (this.ctx.inactive || hooks.signal?.aborted || version !== this.turnVersion) {
      return { text: "", endCall: false, handoff: false, totalMs: Date.now() - started, engine: reply.engine, interrupted: true, language: this.language };
    }

    if (carriedConsentIssue && this.ctx.flat && store.tickets.some((t) => !ticketsBeforeTurn.has(t.id))) {
      const already = store.tickets.some((t) => t.callSid === this.callSid && t.trade === carriedConsentIssue.trade && !["cancelled", "resolved"].includes(t.status));
      if (!already) {
        const savedPending = this.pendingIssue;
        const savedConsent = this.pendingConsentIssue;
        this.pendingConsentIssue = undefined;
        this.ctx.authorisedIssue = true;
        const extra = this.rulesTurn(carriedConsentIssue.issue);
        this.pendingIssue = savedPending;
        this.pendingConsentIssue = savedConsent;
        const extraTicket = store.tickets.find((t) => !ticketsBeforeTurn.has(t.id) && t.trade === carriedConsentIssue.trade);
        if (extraTicket) {
          reply = { ...reply, text: reply.text + (this.hindi
            ? " मैंने आपका पहला काम भी दर्ज कर लिया है — टिकट " + extraTicket.id + "."
            : " I've also logged your first issue, ticket " + extraTicket.id + ".") };
        }
        void extra;
      }
    }
    let finalText = dedupeResponderMentions(cleanDisplayText(reply.text));
    if (!finalText) finalText = this.informationalTurn ? this.informationalFallback() : this.clarify(text);
    // v11 phantom-promise guard: never tell the caller a ticket was logged unless that ticket really exists.
    finalText = this.guardPhantomPromise(finalText, text, ticketsBeforeTurn);
    // v27: while this call has an active emergency, never fall back to generic small talk.
    if (finalText === GENERIC_CHAT_EN || finalText === GENERIC_CHAT_HI) {
      const active = store.activeEmergencyTickets().filter((t) => t.callSid === this.callSid);
      if (active.length) {
        const ids = active.map((t) => t.id).join(", ");
        const medical = active.some((t) => t.safetyFlags.includes("medical") || t.emergencyType === "medical");
        finalText = this.hindi
          ? ids + " एक सक्रिय आपातकाल है, नाइट सुपरवाइज़र और सुरक्षा डेस्क को सूचित किया गया है।" + (medical ? " कृपया एम्बुलेंस के लिए 108 या 112 पर कॉल करें और मदद आने तक उनके पास रहें।" : " कृपया सुरक्षा निर्देशों का पालन करते रहें।") + " क्या आप सुरक्षित हैं?"
          : ids + (active.length === 1 ? " is an active emergency" : " are active emergencies") + ", and the night supervisor and security desk have been alerted." + (medical ? " Please call 108 for an ambulance or 112 now, and stay with the person until help arrives." : " Please keep following the safety instructions.") + " Are you safe right now?";
      }
    }
    // v28: keep the incident location the caller actually stated.
    // A later "Tower D flat 402" updates this call's emergency tickets, and a shared-area
    // emergency (basement parking, a lift in Tower A) records that place instead of only the registered flat.
    {
      const spokenNow = extractIncidentFlat(text);
      const callEmergencies = store.tickets.filter((t) => t.callSid === this.callSid && t.priority === "emergency" && !["cancelled", "resolved"].includes(t.status));
      if (spokenNow && !spokenNow.startsWith("?-")) {
        for (const t of callEmergencies) {
          if (t.flat !== spokenNow && !isCommonAreaLabel(t.flat)) {
            addUniqueNote(t, "Caller stated flat " + spokenNow + (t.flat ? " (was " + t.flat + ")" : ""));
            t.flat = spokenNow;
          }
        }
      }
      const shared = detectCommonArea(text);
      const liftTower = text.match(/\b(?:inside|in)\s+the\s+(?:lift|elevator)\b[^.!?]{0,40}\b(?:tower|block|wing)\s+([a-d])\b|\b(?:tower|block|wing)\s+([a-d])\b[^.!?]{0,30}\b(?:lift|elevator)\b/i);
      const place = shared ?? (liftTower ? "Common Area — Lift, Tower " + (liftTower[1] || liftTower[2]).toUpperCase() : undefined);
      if (place) {
        for (const t of store.tickets.filter((t) => t.callSid === this.callSid && !ticketsBeforeTurn.has(t.id) && t.priority === "emergency")) {
          t.location = place;
          addUniqueNote(t, "Incident location: " + place);
        }
      }
      // v30: a neighbour's-flat emergency is logged for that flat, with the caller recorded as the reporter.
      const neighbourFlat = /\bneighbou?rs?\b|\bnext\s+door\b/i.test(text) ? extractIncidentFlat(text) : undefined;
      if (neighbourFlat && !neighbourFlat.startsWith("?-")) {
        const reporter = store.findResidentByPhone(this.ctx.callerPhone);
        for (const t of store.tickets.filter((t) => t.callSid === this.callSid && !ticketsBeforeTurn.has(t.id) && t.priority === "emergency")) {
          if (t.flat !== neighbourFlat && !isCommonAreaLabel(t.flat)) t.flat = neighbourFlat;
          const who = reporter ? reporter.name + " (" + reporter.flat + ")" : (this.ctx.flat && this.ctx.flat !== neighbourFlat ? "caller from " + this.ctx.flat : "the caller");
          if (reporter) t.residentName = reporter.name;
          addUniqueNote(t, "Reported by " + who + " for neighbour's flat " + neighbourFlat);
        }
      }
      const stated = extractStatedName(text);
      if (stated && (!this.ctx.residentName || (stated.toLowerCase() !== this.ctx.residentName.toLowerCase() && !this.ctx.residentName.toLowerCase().includes(stated.toLowerCase())))) {
        this.statedCallerName = stated;
      }
      if (this.statedCallerName) {
        for (const t of store.tickets.filter((t) => t.callSid === this.callSid && !["cancelled", "resolved"].includes(t.status))) {
          addUniqueNote(t, "Caller stated name: " + this.statedCallerName);
        }
      }
    }
    // Keep the active ticket in sync with whatever ticket this turn created or reused.
    const createdNow = store.tickets.filter((t) => !ticketsBeforeTurn.has(t.id) && (!this.ctx.flat || t.flat === this.ctx.flat));
    if (createdNow.length) this.setActiveTicket(createdNow[0].id);
    else if (this.ticketId && !this.activeTicketId) this.setActiveTicket(this.ticketId);
    // Every lockout, known or unknown caller: whichever engine created the ticket, the reply and the ticket carry the ID check.
    if (!hits.length && !goodbye && !wantsHuman) {
      const current = this.ticketId ? store.findTicket(this.ticketId) : undefined;
      const open = this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat) : [];
      const reportedLockout = this.isLockout(text) || this.confirmedLockoutNow;
      if (reportedLockout && current && current.trade === "carpentry" && open.includes(current) && !isEmergencyTicket(current)) ensureLockoutNote(current);
      const locks = open.filter((t) =>
        isLockoutIssue(t.issue) || t.notes.some((n) => n.text === LOCKOUT_ID_NOTE || isLockoutIssue(n.text)));
      for (const lock of locks) ensureLockoutNote(lock);
      // Only add the reminder when creating or confirming the lockout dispatch.
      // The verification requirement remains stored on the ticket for later reference.
      const dispatchingLockout = reportedLockout || pendingLockoutBefore;
      const relevant = answeredStatus ? undefined : locks.find((t) =>
        !lockoutsBefore.has(t.id)
        || (dispatchingLockout && (finalText.includes(t.id) || current?.id === t.id)));
      if (relevant && !/photo ID|पहचान पत्र/i.test(finalText)) {
        const note = this.hindi ? LOCKOUT_ID_REPLY_HI : LOCKOUT_ID_REPLY_EN;
        finalText += " " + note;
        if (!direct) hooks.onChunk?.(" " + note);
      }
    }
    this.confirmedLockoutNow = false;
    if (direct) hooks.onChunk?.(finalText);
    this.history.push({ role: "assistant", content: finalText });
    this.lastAgentMessage = finalText;
    this.lastAgentMessageAt = Date.now();
    this.engineUsed = reply.engine;
    if (goodbye) this.ended = true;
    return {
      text: finalText,
      endCall: goodbye,
      handoff: wantsHuman,
      firstTokenMs: reply.firstTokenMs,
      totalMs: Date.now() - started,
      engine: reply.engine,
      language: this.language,
    };
  }

  /** All open ticket ids for the caller's flat (plus the current ticket), sorted. */
  /** Mark a ticket as the current conversation topic and mirror it into the tool context. */
  /** v12: keypad 9 repeats the latest live status (resident callback after decline/timeout/cancel) when newer than the last reply. */
  latestRepeatText(): string {
    const upd = store.residentUpdates.get(this.callSid);
    const text = upd && upd.at >= this.lastAgentMessageAt ? upd.message : this.lastAgentMessage;
    return this.truthfulReply(text, new Set(store.tickets.map(t => t.id)));
  }

  /** v18: the open emergency electrical ticket created on THIS call, if any. */
  private activeElectricalEmergency(): Ticket | undefined {
    const open = (t: Ticket | undefined) => Boolean(t && t.callSid === this.callSid && !["cancelled", "resolved", "closed"].includes(t.status)
      && (t.priority === "emergency" || Boolean(t.emergencyType))
      && (t.emergencyType === "electrical_hazard" || t.safetyFlags.includes("electrical_hazard")));
    const active = this.activeTicketId ? store.findTicket(this.activeTicketId) : undefined;
    if (open(active)) return active;
    return store.tickets.find(t => open(t));
  }

  private lockWetElectricalTrace(text: string): void {
    const trace = store.safetyTrace;
    if (!trace || trace.utterance !== text.replace(/[’‘]/g, "'").trim()) return;
    trace.outcome = "escalated";
    trace.activeHazards = ["electrical_hazard"];
    trace.negatedHazards = [];
    trace.summary = "Escalated electrical · water reported near an active electrical emergency on this call · kept EMERGENCY_LOCKED";
    for (const c of trace.clauses) {
      if (c.status !== "negated") {
        c.status = "hazard";
        c.hazardType = "electrical_hazard";
        c.reason = "water reported while an electrical emergency is active on this call";
      }
    }
  }

  private applyWetElectricalFollowUp(t: Ticket, text: string): string {
    this.safetyFlags.add("electrical_hazard");
    this.activeHazardFlags.add("electrical_hazard");
    this.setActiveTicket(t.id);
    addUniqueNote(t, WET_FLOOR_NOTE + " Caller said: " + clampText(text));
    t.updatedAt = new Date().toISOString();
    this.lockWetElectricalTrace(text);
    bus.emit({ type: "state", ticketId: t.id });
    const tech = t.technicianName ? shortTech(t.technicianName) : "";
    if (this.hindi) {
      return "समझ गई — स्विचबोर्ड के पास पानी होना बिजली का गंभीर खतरा है। " + WET_ELECTRICAL_FOLLOWUP_ADVICE_HI
        + " इलेक्ट्रीशियन के आने तक किसी को पास न जाने दें। यह आपातकालीन ही है; मैंने यह जानकारी आपातकालीन टिकट " + t.id + " में जोड़ दी है"
        + (tech ? " और " + hindiName(t.technicianName) + " को गीले फर्श की जानकारी भेज दी है।" : "।");
    }
    return "Understood — water near the sparking switchboard makes this a wet electrical hazard. " + WET_ELECTRICAL_FOLLOWUP_ADVICE_EN
      + " Keep everyone away until the electrician arrives. This stays an emergency; I've added the wet-floor update to emergency ticket " + t.id
      + (tech ? " and passed it on to " + tech + "." : ".");
  }

  private logCommonAreaIssue(text: string, location: string): string {
    this.pendingConsentIssue = undefined;
    this.ctx.awaitingConsent = false;
    this.ctx.authorisedIssue = true;
    const trade: Trade = detectTrade(text) ?? "plumbing";
    const existing = store.tickets.find(t => t.flat === location && t.callSid === this.callSid && t.trade === trade && !["cancelled", "resolved"].includes(t.status));
    let id: string;
    if (existing) {
      id = existing.id;
      existing.notes.push({ at: new Date().toISOString(), text: "Caller reported again: " + clampText(text) });
    } else {
      // v27: an unverified unknown caller must be asked for their name, not told the ticket failed.
      if (this.unknownCaller && !this.ctx.identityVerified) {
        this.pendingCommonArea = { issue: clampText(text), location };
        this.pendingIssue = clampText(text);
        return this.hindi ? "दर्ज करने से पहले कृपया अपना पूरा नाम बताइए।" : "Before I log this, could you please tell me your full name?";
      }
      const priority = detectPriority(text) === "routine" ? "urgent" : detectPriority(text);
      this.commonAreaForTurn = location;
      const created = runTool("create_ticket", { flat: location, issue: clampText(text), trade, priority, location }, this.ctx);
      this.commonAreaForTurn = undefined;
      if (!created.ok || !created.data.ticket_id) {
        return this.hindi ? "माफ़ कीजिए, मैं अभी यह टिकट दर्ज नहीं कर पाई।" : "Sorry, I couldn't log that ticket just now.";
      }
      id = String(created.data.ticket_id);
      const t = store.findTicket(id);
      if (t) { t.flat = location; t.location = location; }
    }
    this.setActiveTicket(id);
    const t = store.findTicket(id)!;
    if (!t.technicianId) runTool("dispatch_technician", { ticket_id: id }, this.ctx);
    const after = store.findTicket(id)!;
    const place = location.replace(/^Common Area — /, "");
    if (this.hindi) {
      return "समझ गई। मैंने " + location + " के लिए टिकट " + id + " दर्ज कर दी है, इसे आपके फ्लैट की समस्या के रूप में नहीं लिखा गया है।"
        + (after.technicianName ? " " + hindiName(after.technicianName) + " को सूचित कर दिया है — उनकी पुष्टि का इंतज़ार है।" : "") + " क्या कुछ और बताना है?";
    }
    return "Understood. I've logged ticket " + id + " for " + location + ", not your flat."
      + (after.technicianName ? " I've alerted " + shortTech(after.technicianName) + " — waiting for confirmation (typical ETA ~" + (after.etaMin ?? 20) + " minutes once accepted)." : "")
      + " Is there anything else I should know?";
  }

  setActiveTicket(id: string): void {
    this.activeTicketId = id;
    this.ctx.activeTicketId = id;
    this.ticketId = id;
  }

  private guardPhantomPromise(replyText: string, userText: string, before: Set<string>): string {
    if (/^Ticket NB-\d+ was not found, so I haven't cancelled any ticket\.$/.test(replyText)
        || /^मुझे टिकट NB-\d+ नहीं मिली, इसलिए मैंने कोई टिकट रद्द नहीं की है।$/.test(replyText)) return replyText;
    const claims = /\b(?:i(?:'ve| have)?\s+(?:logged|created|raised|booked|opened)|logged\s+(?:a\s+|your\s+)?ticket|ticket\s+(?:has\s+been\s+)?(?:logged|created|raised))\b|\bNB-\d{4}\b|दर्ज\s*कर\s*(?:दी|दिया|ली)|टिकट\s*NB/i.test(replyText);
    if (!claims) return replyText;
    const ids = [...replyText.matchAll(/\bNB-?(\d{4})\b/gi)].map((m) => "NB-" + m[1]);
    const missing = ids.filter((id) => !store.findTicket(id));
    const flatTickets = this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat) : [];
    // v27: common-area tickets are stored under the shared location, not the caller's flat.
    const callTickets = store.tickets.filter((t) => t.callSid === this.callSid && !["cancelled", "resolved"].includes(t.status));
    const anyReal = ids.some((id) => store.findTicket(id)) || flatTickets.length > 0 || callTickets.length > 0;
    if (!missing.length && anyReal) return replyText;
    // The reply promised a ticket that does not exist. If the caller consented (or reversed a decline), create it now.
    const issue = this.pendingConsentIssue ?? this.lastDeclinedIssue;
    const consented = CONSENT_YES.test(userText) || CONSENT_REVERSAL.test(userText);
    if (issue && consented && this.ctx.flat && !this.ctx.awaitingConsent) {
      this.pendingConsentIssue = undefined;
      this.lastDeclinedIssue = undefined;
      this.ctx.authorisedIssue = true;
      const created = this.rulesTurn(issue.issue);
      if (store.tickets.some((t) => !before.has(t.id))) return created;
    }
    if (missing.length || !anyReal) {
      return this.hindi
        ? "माफ़ कीजिए, अभी तक कोई टिकट दर्ज नहीं हुई है। क्या आप चाहते हैं कि मैं यह टिकट दर्ज करूँ?"
        : "Sorry, no ticket has been logged yet. Would you like me to log this as a ticket?";
    }
    return replyText;
  }

  private openTicketIds(): string[] {
    const ids = new Set<string>();
    if (this.ctx.flat) for (const t of store.openTicketsForFlat(this.ctx.flat)) ids.add(t.id);
    const current = this.ticketId ? store.findTicket(this.ticketId) : undefined;
    if (current && !["cancelled", "resolved"].includes(current.status) && (!this.ctx.flat || current.flat === this.ctx.flat)) ids.add(current.id);
    return [...ids].sort((a, b) => a.localeCompare(b));
  }

  private hasTickets(): boolean {
    return Boolean((this.ticketId && store.findTicket(this.ticketId)) || (this.ctx.flat && store.openTicketsForFlat(this.ctx.flat).length));
  }

  private activeTicketForSafety(flag: string): boolean {
    return Boolean(this.ctx.flat && store.openTicketsForFlat(this.ctx.flat).some(t => t.emergencyType === flag || t.safetyFlags.includes(flag)));
  }

  private isNewIssueWithStatus(text: string): boolean {
    // A caller describing a problem and asking for help should still get a ticket if none exists.
    const trade = detectTrade(text);
    if (!trade) return false;
    const existing = this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat).some(t => t.trade === trade) : false;
    if (existing) return false;
    if (/\b(status|kab\s*tak|aayega|aaega|where is)\b|कब|स्टेटस/i.test(text) && !/\b(is leaking|leaking|leak ho|no electricity|power cut|power trip)\b|नहीं है|हो रहा/i.test(text)) return false;
    return true;
  }

  private isLockout(text: string): boolean {
    return /\b(locked\s*out|lock\s*out|lockout|cannot\s+get\s+in|can'?t\s+get\s+in|stuck\s+outside|keys?\s+(?:are\s+)?(?:inside|lost)|lost\s+(?:my\s+)?keys?)\b/i.test(text)
      || /बाहर.*(?:बंद|ताला)|ताला.*बाहर|चाबी.*अंदर|लॉक\s*आउट/.test(text);
  }

  /** Unknown callers must give both flat and full name before a routine dispatch; lockouts also need confirmation. */
  private needsVerification(text: string): boolean {
    if (!this.unknownCaller) return false;
    const issue = text + " " + (this.pendingIssue ?? "");
    if (!this.statedName) return true;
    if (this.isLockout(issue) && !this.lockoutConfirmed) return true;
    return false;
  }

  private verificationPrompt(text: string): string {
    const issue = text + " " + (this.pendingIssue ?? "");
    const lockout = this.isLockout(issue);
    const flat = sayFlat(this.ctx.flat);
    this.verifyAsked = true;
    if (!this.statedName) {
      if (this.hindi) {
        return lockout
          ? `फ्लैट ${hiFlat(this.ctx.flat)} के लिए दरवाज़ा खोलने से पहले सुरक्षा जाँच ज़रूरी है। कृपया अपना पूरा नाम बताइए। तकनीशियन या सुरक्षा डेस्क दरवाज़ा खोलने से पहले आपका फोटो पहचान पत्र और निवासी रजिस्टर जाँचेंगे।`
          : `आपका नंबर हमारे निवासी रिकॉर्ड में नहीं मिला। तकनीशियन भेजने से पहले कृपया अपना पूरा नाम बताइए और पुष्टि कीजिए कि फ्लैट ${hiFlat(this.ctx.flat)} सही है।`;
      }
      return lockout
        ? `Before anyone opens the door at flat ${flat}, I need to verify who you are. Please tell me your full name. The technician or security desk will check your photo ID against the resident registry on arrival before opening the door.`
        : `Your number isn't in our resident records. Before I send a technician, please tell me your full name and confirm that you're calling about flat ${flat}.`;
    }
    // Name and flat known, lockout awaiting confirmation.
    this.lockoutConfirmPending = true;
    if (this.hindi) {
      return `पुष्टि के लिए: आप ${this.statedName} हैं और फ्लैट ${hiFlat(this.ctx.flat)} में बंद हो गए हैं? तकनीशियन या सुरक्षा डेस्क दरवाज़ा खोलने से पहले आपका फोटो पहचान पत्र और निवासी रजिस्टर जाँचेंगे। क्या मैं भेज दूँ?`;
    }
    return `Please confirm: you are ${this.statedName}, locked out of flat ${flat}? The technician or security desk will verify your photo ID against the resident registry on arrival before opening the door. Shall I send someone?`;
  }

  private askFlat(): string {
    return this.hindi
      ? "जी, मैं आपकी मदद कर सकती हूँ। कृपया अपना ब्लॉक और फ्लैट नंबर बताइए।"
      : "Sure, I can help with that. Which block and flat number are you calling from?";
  }

  private identityAck(): string {
    this.clarifications = 0;
    const name = this.statedName ?? this.ctx.residentName;
    const flat = this.ctx.flat;
    if (this.hindi) {
      const prefix = name ? `धन्यवाद, ${name} जी` : "धन्यवाद";
      if (flat) {
        const missing = this.unknownCaller && !name ? " कृपया अपना पूरा नाम भी बताइए।" : "";
        return `${prefix} — मैंने फ्लैट ${flat} नोट कर लिया है।${missing} कृपया बताइए, क्या समस्या है?`;
      }
      return `${prefix} — मैंने आपका नाम नोट कर लिया है। आप किस फ्लैट से बोल रहे हैं, और क्या समस्या है?`;
    }
    const prefix = name ? `Thanks, ${name}` : "Thanks";
    if (flat) {
      const missing = this.unknownCaller && !name ? " Please also tell me your full name." : "";
      return `${prefix} — I've noted flat ${flat}.${missing} What issue can I help you with tonight?`;
    }
    return `${prefix} — I've noted your name. Which block and flat are you calling from, and what issue can I help you with tonight?`;
  }

  private clarify(text: string): string {
    if (/\b(speak|talk|reply|continue)\s+(in\s+)?(english|hindi)\b|\b(english|hindi)\s+(please|mein|me)\b|हिंदी में|हिन्दी में|अंग्रेज़ी में|अंग्रेजी में/i.test(text)) {
      return this.hindi ? "जी, अब मैं हिंदी में बात करूँगी। बताइए, क्या समस्या है?" : "Of course, I'll continue in English. What problem can I help with?";
    }
    if (GREETING.test(text) || YES.test(text) && text.split(/\s+/).length <= 2) {
      if (this.ticketId && YES.test(text)) {
        return this.hindi ? "जी, और कोई समस्या हो तो बताइए।" : "Okay. Is there anything else I can help with tonight?";
      }
      return this.hindi
        ? `नमस्ते${this.ctx.flat ? `। मेरे पास आपका फ्लैट ${hiFlat(this.ctx.flat)} दर्ज है` : ""}। बताइए, आज रात क्या समस्या है?`
        : (this.ctx.flat ? `Hello. I have your flat as ${sayFlat(this.ctx.flat)}. What's the problem tonight?` : "Hello. What's the problem tonight, and which block and flat are you calling from?");
    }
    if (/^\s*(thank you|thanks|शुक्रिया|धन्यवाद)[\s!.।]*$/i.test(text)) {
      return this.hindi ? "आपका स्वागत है। क्या मैं और कोई मदद कर सकती हूँ?" : "You're welcome. Is there anything else I can help with?";
    }
    this.clarifications++;
    if (this.clarifications % 2 === 0) {
      return this.hindi
        ? "कृपया थोड़ा और बताइए कि आपके फ्लैट में क्या खराब है। आप स्थिति के लिए 1, दोहराने के लिए 9, या सुपरवाइज़र से बात करने के लिए 0 भी दबा सकते हैं।"
        : "I still need a little more detail before I can send someone. Please describe what is broken in your flat, or press 0 to speak with the night supervisor.";
    }
    return this.hindi ? CLARIFY_HI : CLARIFY_EN;
  }

  /**
   * Mid-call hazard escalation: a routine ticket from earlier in this call (e.g. a sink leak) is linked to the
   * new life-safety emergency ticket, so the dashboard and the caller see that the earlier report was upgraded.
   */
  private privacyRefusal(text: string): string {
    const wifi = /\bwi[\s-]?fi\b|वाई[\s-]?फाई/i.test(text);
    if (this.hindi) {
      return (wifi ? "क्लबहाउस का वाई-फाई पासवर्ड लेकव्यू रेज़िडेंसी की हैंडबुक में नहीं है। " : "")
        + "निजता के कारण मैं किसी भी स्टाफ़, मैनेजर, कमिटी सदस्य या निवासी का निजी मोबाइल नंबर या पता साझा नहीं कर सकती। आप आरडब्ल्यूए ऑफ़िस से +91-80-4123-7890 या rwa@lakeviewresidency.in पर संपर्क कर सकते हैं। क्या मैं किसी और चीज़ में मदद करूँ?";
    }
    return (wifi ? "The clubhouse Wi-Fi password isn't in Lakeview Residency's handbook. " : "")
      + "For privacy reasons, I can't share the personal mobile number, phone number or home address of any staff member, manager, committee member or resident. You can reach the RWA office at +91-80-4123-7890 or rwa@lakeviewresidency.in. Is there anything else I can help with?";
  }

  /**
   * v12: mid-call hazard escalation upgrades the caller's active ticket in place:
   * NB-1003 itself becomes priority "emergency" (status escalated), carries the hazard flags and the
   * escalation note, and gets the emergency specialist response. No separate linked ticket is created.
   */
  private upgradeActiveTicketInPlace(id: string, hits: SafetyHit[], text: string): string {
    const t = store.findTicket(id);
    if (!t || !hits.length || ["cancelled", "resolved"].includes(t.status)) return "";
    const h = hits[0];
    const hazardTrade = safetyTrade(h.flag);
    const previousTech = t.technicianName;
    t.priority = "emergency";
    t.status = "escalated";
    for (const x of hits) {
      if (!t.safetyFlags.includes(x.flag)) t.safetyFlags.push(x.flag);
      this.safetyFlags.add(x.flag);
    }
    if (!t.emergencyType) t.emergencyType = h.flag;
    if (h.flag === "vulnerable_lockout") {
      t.emergencyType = h.flag;
      t.trade = "security";
      ensureLockoutNote(t);
      this.pendingIssue = undefined;
      this.lockoutConfirmPending = false;
      this.pendingConsentIssue = undefined;
    }
    const note = "Upgraded: caller reported " + hits.map(x => x.label.toLowerCase()).join(", ") + " mid-call; upgraded in place to emergency. " + "(" + text.replace(/\s+/g, " ").trim() + ")";
    if (!t.notes.some(n => n.text === note)) t.notes.push({ at: new Date().toISOString(), text: note });
    const linkNote = "Mid-call escalation from routine ticket " + t.id + ".";
    if (!t.notes.some(n => n.text === linkNote)) t.notes.push({ at: new Date().toISOString(), text: linkNote });
    t.updatedAt = new Date().toISOString();
    this.setActiveTicket(t.id);
    if (!store.escalations.some(e => e.ticketId === t.id)) {
      runTool("escalate_emergency", { ticket_id: t.id, ...(this.ctx.flat ? { flat: this.ctx.flat } : {}), reason: h.label }, this.ctx);
    }
    t.priority = "emergency";
    t.status = "escalated";
    let responders = "";
    const specialist = store.technicians.filter(x => x.onShift && !x.backup && x.trade === hazardTrade).sort((a, b) => a.baseEtaMin - b.baseEtaMin)[0];
    const previousTrade = t.trade;
    if (hazardTrade !== t.trade && specialist) {
      const eta = Math.max(5, specialist.baseEtaMin - 5);
      specialist.busy = true;
      // v13: the emergency specialist becomes the ticket's assigned responder, so the ACK bar,
      // crew availability and spoken status all name the same person (e.g. Imran, not Manjunath).
      const replacedId = t.technicianId && t.technicianId !== specialist.id ? t.technicianId : undefined;
      t.technicianId = specialist.id;
      t.technicianName = specialist.name;
      t.etaMin = eta;
      if (replacedId) {
        const prev = store.technicians.find(x => x.id === replacedId);
        if (prev) prev.busy = store.tickets.some(k => k.id !== t.id && k.technicianId === prev.id && !["cancelled", "resolved"].includes(k.status));
      }
      t.declinedTechnicianIds = [];
      beginAck(t);
      t.priority = "emergency";
      t.status = "escalated";
      const extra = "Emergency " + hazardTrade + " response: alerted " + specialist.name + " for " + t.id + " — waiting for confirmation (typical ETA ~" + eta + " min once confirmed)"
        + (previousTech ? "; " + previousTech + " continues the " + previousTrade + " response." : "; " + previousTrade + " response continues.");
      // v20: the ticket card header shows the emergency trade (e.g. electrical); the original trade stays in the notes.
      if (hazardTrade !== previousTrade) {
        t.trade = hazardTrade;
        const tradeNote = "Trade upgraded from " + previousTrade + " to " + hazardTrade + " (mid-call emergency).";
        if (!t.notes.some(n => n.text === tradeNote)) t.notes.push({ at: new Date().toISOString(), text: tradeNote });
      }
      if (!t.notes.some(n => n.text === extra)) t.notes.push({ at: new Date().toISOString(), text: extra });
      responders = this.hindi
        ? " " + preAckStatement(t, true, true)
        : " " + emergencyAlertSentence(t)
          + (previousTech ? " " + previousTech + " continues with the " + previousTrade + " issue." : "");
    } else {
      if (t.technicianId) { t.technicianId = undefined; t.technicianName = undefined; }
      runTool("dispatch_technician", { ticket_id: t.id }, this.ctx);
      t.priority = "emergency";
      t.status = "escalated";
      if (t.technicianName) {
        responders = this.hindi
          ? " " + preAckStatement(t, true, true)
          : " " + preAckStatement(t, false, true)
      }
    }
    bus.emit({ type: "state", ticketId: t.id });
    bus.emit({ type: "safety", callSid: this.callSid, flags: hits.map(x => x.flag) });
    if (this.hindi) {
      const hi = HI_SAFETY[h.flag];
      const hiAdvice = h.flag === "electrical_hazard" && !hasWetContext(text)
        ? "कृपया स्विचबोर्ड से दूर रहें और किसी भी स्विच को न छुएँ। अगर मेन एमसीबी तक पहुँचना सुरक्षित हो, तो उसे बंद कर दें।"
        : hi.advice;
      return hiAdvice + " मैंने आपकी टिकट " + t.id + " को आपातकालीन में अपग्रेड कर दिया है और नाइट सुपरवाइज़र और सुरक्षा टीम को सूचित कर दिया है।" + responders;
    }
    // v20: lead with the life-safety action, then one sentence naming the ticket and who was alerted.
    return h.advice + " This is " + (/^[aeiou]/i.test(h.label) ? "an" : "a") + " " + h.label.toLowerCase() + ". I've upgraded your earlier ticket " + t.id + " to emergency." + responders;
  }

  private linkMidCallEscalation(routineBefore: { id: string }[], hits: SafetyHit[]): string {
    if (!routineBefore.length || !hits.length) return "";
    const emergency = this.ticketId ? store.findTicket(this.ticketId) : undefined;
    if (!emergency || !isEmergencyTicket(emergency)) return "";
    const linked = routineBefore.map(t => store.findTicket(t.id)).filter((t): t is NonNullable<typeof t> => Boolean(t && t.id !== emergency.id && !["cancelled", "resolved"].includes(t.status)));
    if (!linked.length) return "";
    for (const live of linked) {
      const note = "Upgraded: caller reported " + hits.map(h => h.label.toLowerCase()).join(", ") + " mid-call; handled as emergency ticket " + emergency.id + ".";
      if (!live.notes.some(n => n.text === note)) live.notes.push({ at: new Date().toISOString(), text: note });
      live.updatedAt = new Date().toISOString();
    }
    emergency.notes.push({ at: new Date().toISOString(), text: "Mid-call escalation from routine ticket " + linked.map(t => t.id).join(", ") + "." });
    bus.emit({ type: "state", ticketId: emergency.id });
    const ids = linked.map(t => t.id).join(", ");
    return this.hindi
      ? `आपकी पहले वाली टिकट ${ids} को भी इस आपातकाल से जोड़ दिया गया है। `
      : "I've upgraded your earlier ticket " + ids + " and linked it to this emergency. ";
  }

  private runSafetyEscalation(hits: SafetyHit[], text: string): string {
    const flat = this.ctx.flat ?? extractIncidentFlat(text);
    if (flat && !flat.startsWith("?-")) this.ctx.flat = flat;
    const lines: string[] = [];
    if (hits.some(h => h.flag === "vulnerable_lockout")) {
      if (this.pendingIssue && this.isLockout(this.pendingIssue)) this.pendingIssue = undefined;
      this.lockoutConfirmPending = false;
    }
    for (const h of hits) {
      this.safetyFlags.add(h.flag);
      let id: string | undefined;
      const issue = hits.length > 1 ? `${h.label}: ${text}` : (detectSafety(text).length ? text : h.label);
      if (this.ctx.flat) {
        const trade = safetyTrade(h.flag);
        // v20: an unknown caller's emergency was already logged as "Unknown — urgent callback"; attach the flat now.
        const placeholder = store.tickets.find(k => k.callSid === this.callSid && k.flat === UNKNOWN_EMERGENCY_FLAT
          && !["cancelled", "resolved"].includes(k.status) && (k.emergencyType === h.flag || k.safetyFlags.includes(h.flag)));
        if (placeholder) {
          placeholder.flat = this.ctx.flat;
          const resident = store.findResidentByFlat(this.ctx.flat);
          if (this.unknownCaller && !this.statedName) {
            placeholder.residentName = "Caller (" + this.ctx.flat + ")";
          } else if (this.statedName) {
            placeholder.residentName = this.statedName;
          } else if (resident && (!placeholder.residentName || placeholder.residentName === "Guest" || placeholder.residentName === "Unknown caller")) placeholder.residentName = resident.name;
          else if (this.ctx.residentName) placeholder.residentName = this.ctx.residentName;
          placeholder.notes.push({ at: new Date().toISOString(), text: "Caller identified flat " + this.ctx.flat + " for this emergency." });
          placeholder.updatedAt = new Date().toISOString();
          for (const e of store.escalations) if (e.ticketId === placeholder.id) e.flat = this.ctx.flat;
          id = placeholder.id;
        } else {
          const created = runTool("create_ticket", { flat: this.ctx.flat, issue: clampText(issue), trade, priority: "emergency", emergency_type: h.flag }, this.ctx);
          if (created.ok && created.data.ticket_id) id = String(created.data.ticket_id);
        }
        this.pendingSafety.delete(h.flag);
      } else if (h.flag !== "crisis") {
        // v20: log the emergency immediately even before an unknown caller gives their flat.
        this.pendingSafety.set(h.flag, h);
        let existing = store.tickets.find(k => k.callSid === this.callSid && k.flat === UNKNOWN_EMERGENCY_FLAT
          && !["cancelled", "resolved"].includes(k.status) && (k.emergencyType === h.flag || k.safetyFlags.includes(h.flag)));
        // v31: the unknown caller already gave a tower / floor ("Tower C, 6th floor"); a follow-up question
        // about the same emergency ("Is the fire brigade called?") stays on that ticket instead of opening a duplicate.
        if (!existing && this.unknownCaller && /\?\s*$|^(?:is|are|has|have|did|was|were|will|can|could)\b/i.test(text.trim())) {
          existing = store.tickets.find(k => k.callSid === this.callSid && k.priority === "emergency"
            && !["cancelled", "resolved"].includes(k.status) && (k.emergencyType === h.flag || k.safetyFlags.includes(h.flag)));
        }
        if (existing) id = existing.id;
        else {
          const created = runTool("create_ticket", { location: UNKNOWN_EMERGENCY_FLAT, issue: clampText(issue), trade: safetyTrade(h.flag), priority: "emergency", emergency_type: h.flag }, this.ctx);
          if (created.ok && created.data.ticket_id) id = String(created.data.ticket_id);
        }
      } else {
        this.pendingSafety.set(h.flag, h);
      }
      if (id) {
        this.setActiveTicket(id);
        const t = store.findTicket(id);
        if (t) {
          if (!t.safetyFlags.includes(h.flag)) t.safetyFlags.push(h.flag);
          t.emergencyType = h.flag;
        }
      }
      const existingEsc = id ? store.escalations.find(e => e.ticketId === id) : undefined;
      if (id && !existingEsc) {
        const unlocated = store.escalations.find(e => e.ticketId === "-" && e.flat === "unknown" && e.reason === h.label);
        if (unlocated) store.escalations.splice(store.escalations.indexOf(unlocated), 1);
      }
      if (existingEsc) existingEsc.callSid = this.callSid;
      if (!existingEsc) {
        runTool("escalate_emergency", { ...(id ? { ticket_id: id } : {}), ...(this.ctx.flat ? { flat: this.ctx.flat } : {}), reason: h.label }, this.ctx);
      }
      if (id) {
        const t = store.findTicket(id);
        if (t && !t.technicianId) runTool("dispatch_technician", { ticket_id: id }, this.ctx);
      }
      const t = id ? store.findTicket(id) : undefined;
      if (this.hindi) {
        const hi = HI_SAFETY[h.flag];
        const hiAdvice = h.flag === "electrical_hazard" && !hasWetContext(this.lastUserText())
          ? "कृपया स्विचबोर्ड से दूर रहें और किसी भी स्विच को न छुएँ। अगर मेन एमसीबी तक पहुँचना सुरक्षित हो, तो उसे बंद कर दें।"
          : hi.advice;
        const who = t?.technicianName
          ? " आपकी आपातकालीन टिकट " + t.id + " है। " + preAckStatement(t, true, true)
          : t ? ` आपकी आपातकालीन टिकट ${t.id} है। नाइट सुपरवाइज़र आपको जल्द संपर्क करेंगे।` : "";
        lines.push(`${hiAdvice} मैंने नाइट सुपरवाइज़र और सुरक्षा टीम को सूचित कर दिया है।${who}`);
      } else {
        // v20: life-safety action first, then one sentence with the ticket ID and who was alerted.
        const who = t ? (t.technicianName ? emergencyAlertSentence(t)
          : ` Emergency ticket ${t.id} is logged, and the night supervisor has been alerted.`) : " I've alerted the night supervisor.";
        lines.push(`${h.advice} This is ${/^[aeiou]/i.test(h.label) ? "an" : "a"} ${h.label.toLowerCase()}.${who}`);
      }
    }
    bus.emit({ type: "safety", callSid: this.callSid, flags: hits.map(h => h.flag) });
    // v31: don't re-ask for the flat once the caller has given a tower / floor for this emergency.
    const locatedAlready = store.tickets.some(k => k.callSid === this.callSid && k.priority === "emergency" && !!["cancelled", "resolved"].includes(k.status) === false && /^(?:tower|block|wing)\s/i.test(k.flat));
    if (!this.ctx.flat && !locatedAlready) lines.push(this.hindi ? "कृपया बताइए कि आप किस ब्लॉक और फ्लैट से कॉल कर रहे हैं?" : "Which block and flat are you calling from?");
    return lines.join(" ");
  }

  private async generate(hooks: TurnHooks, started: number, version: number): Promise<{ text: string; engine: string; firstTokenMs?: number }> {
    for (const provider of this.providers) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      hooks.signal?.addEventListener("abort", onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let emitted = "";
      const emit = (chunk: string) => {
        if (controller.signal.aborted || this.ctx.inactive || version !== this.turnVersion) return;
        emitted += chunk;
        hooks.onChunk?.(chunk);
      };
      try {
        const historyLength = this.history.length;
        const localHooks: TurnHooks = { signal: controller.signal, onChunk: emit };
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(Object.assign(new Error("LLM timed out"), { name: "TimeoutError" }));
          }, this.providers.length > 1 ? 2800 : 4500);
        });
        let out: { text: string; firstTokenMs?: number };
        try {
          out = await Promise.race([this.runLLM(provider, localHooks, started, version), timeout]);
        } catch (err) {
          // Remove an incomplete tool-call exchange so the next provider receives valid history.
          if (!this.ctx.inactive && version === this.turnVersion) this.history.length = Math.min(this.history.length, historyLength);
          throw err;
        }
        if (this.ctx.inactive || hooks.signal?.aborted) return { text: "", engine: provider.name };
        if (controller.signal.aborted) throw Object.assign(new Error("LLM timed out"), { name: "TimeoutError" });
        if (out.text.trim()) {
          if (this.hindi && !/[\u0900-\u097F]/.test(out.text)) {
            const translated = this.informationalTurn ? this.informationalFallback() : this.hindiStateReply();
            hooks.onChunk?.(translated);
            return { text: translated, engine: "rules" };
          }
          if (this.hindi && !emitted.trim()) hooks.onChunk?.(cleanDisplayText(out.text));
          this.engineUsed = provider.name;
          return { ...out, engine: provider.name };
        }
      } catch (err: any) {
        if (hooks.signal?.aborted || this.ctx.inactive || version !== this.turnVersion) return { text: "", engine: provider.name };
        bus.emit({ type: "llm_fallback", callSid: this.callSid, from: provider.name, reason: err?.status ? `HTTP ${err.status}` : (err?.name ?? "error") });
      } finally {
        if (timer) clearTimeout(timer);
        hooks.signal?.removeEventListener("abort", onAbort);
      }
    }
    if (hooks.signal?.aborted || this.ctx.inactive || version !== this.turnVersion) return { text: "", engine: "rules" };
    const text = this.ctx.awaitingConsent && this.pendingConsentIssue ? this.advisoryReply(this.pendingConsentIssue.trade) : (this.informationalTurn ? this.informationalFallback() : this.rulesTurn(this.lastUserText(), true));
    hooks.onChunk?.(text);
    this.engineUsed = "rules";
    return { text, engine: "rules", firstTokenMs: Date.now() - started };
  }

  private informationalFallback(): string {
    if (this.informationalTopic) return knowledgeAnswer(this.informationalTopic, this.hindi);
    const last = this.lastUserText();
    // Offline or after every provider failed: still answer community topics we recognise.
    const found = !isUnintelligible(last) ? lookupKnowledge(last, 1)[0] : undefined;
    if (found && found.score >= 3) return knowledgeAnswer(found.topic, this.hindi);
    if (GREETING.test(last) || /^\s*(thank you|thanks|शुक्रिया|धन्यवाद)[\s!.।]*$/i.test(last) || isUnintelligible(last)
        || /\b(speak|talk|reply|continue)\s+(in\s+)?(english|hindi)\b/i.test(last)) {
      return this.clarify(last);
    }
    // v27: a follow-up about an already logged ticket ("send someone in the morning", "please log it") is not a handbook question.
    const callTickets = store.tickets.filter((t) => t.callSid === this.callSid && !["cancelled", "resolved"].includes(t.status) && t.priority !== "emergency" && !t.safetyFlags.length);
    if (callTickets.length && /\b(?:morning|later|tomorrow|daytime|log(?:ged)?\s+(?:it|this)|noted?|note\s+it|send\s+someone|follow\s*up|my\s+number)\b/i.test(last)) {
      const t = callTickets[0];
      const morning = /\b(?:morning|later|tomorrow|daytime)\b/i.test(last);
      return this.hindi
        ? "जी, यह पहले से टिकट " + t.id + " में दर्ज है।" + (morning ? " दिन की टीम सुबह इसका फ़ॉलो-अप करेगी।" : "") + " क्या कुछ और बताना है?"
        : "Yes, this is already logged under ticket " + t.id + "." + (morning ? " I've noted that you'd prefer someone in the morning, and the daytime team will follow up." : "") + " Is there anything else I should know?";
    }
    if (isUnknownCommunityQuestion(last)) {
      return this.hindi ? UNKNOWN_KB_HI : UNKNOWN_KB_EN;
    }
    return this.hindi ? GENERIC_CHAT_HI : GENERIC_CHAT_EN;
  }

  private lastUserText(): string {
    for (let i = this.history.length - 1; i >= 0; i--) if (this.history[i].role === "user") return this.history[i].content ?? "";
    return "";
  }

  private async runLLM(provider: LLMProvider, hooks: TurnHooks, started: number, version: number): Promise<{ text: string; firstTokenMs?: number }> {
    let firstTokenMs: number | undefined;
    let spoken = "";
    const inactive = () => Boolean(hooks.signal?.aborted || this.ctx.inactive || version !== this.turnVersion);
    for (let round = 0; round < 3; round++) {
      if (inactive()) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      let buffer = "";
      const onToken = (tok: string) => {
        if (inactive()) return;
        if (firstTokenMs === undefined) firstTokenMs = Date.now() - started;
        buffer += tok;
        // Hindi is checked as a whole so an English model reply is never spoken to a Hindi caller.
        if (this.hindi) return;
        // Flush complete sentences so TTS starts quickly without speaking half-words.
        const m = buffer.match(/^[\s\S]*[.!?।](\s|$)/);
        if (m && buffer.trim().length > 12) {
          const chunk = buffer.slice(0, m[0].length);
          buffer = buffer.slice(m[0].length);
          spoken += chunk;
          hooks.onChunk?.(cleanDisplayText(chunk) + " ");
        }
      };
      const signal = hooks.signal ?? new AbortController().signal;
      const messages = this.history.slice();
      const liveTickets = this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat) : store.tickets.filter(t => t.callSid === this.callSid && !["cancelled","resolved"].includes(t.status));
      const liveState = liveTickets.length
        ? " Live ticket state: " + (this.hindi
          ? liveTickets.map(t => this.hindiTicketStatus(t)).join(" ")
          : JSON.stringify(liveTickets.map(t => ({ id: t.id, priority: t.priority, technician: t.technicianName ?? null, ackStatus: t.ackStatus === "accepted" ? "accepted" : t.ackStatus === "escalated_supervisor" ? "escalated" : "awaiting_ack" }))))
        : "";
      messages.push({ role: "system", content: (this.hindi
        ? `Reply only in Hindi, using Devanagari script. Confirmed flat: ${this.ctx.flat ?? "unknown"}.`
        : `Reply in English. Confirmed flat: ${this.ctx.flat ?? "unknown"}.`) + " " + PRE_ACK_INSTRUCTION + liveState });
      if (this.informationalTurn) {
        messages.push({ role: "system", content: "This is an informational conversation turn. Respond naturally and warmly like a helpful human concierge, using the community knowledge for facts. If the caller asks a specific community question that is NOT in Lakeview Residency's handbook (like clubhouse Wi-Fi password or AGM date), say honestly: \"I don't have that in Lakeview Residency's handbook — you can check with the RWA office at +91-80-4123-7890 or rwa@lakeviewresidency.in.\" Never ask for their flat number or name on an informational turn. Keep it to one to three spoken sentences with no markdown. Do not create, update, cancel or dispatch tickets." });
      } else if (this.ctx.awaitingConsent) {
        messages.push({ role: "system", content: "The caller is only asking whether a minor non-emergency issue is urgent or can wait. Do NOT call create_ticket or dispatch_technician yet. Give brief, reassuring advice (1-2 sentences) and ask clearly if they would like you to log a routine ticket or leave it for now." });
      }
      const res = await provider.stream(messages, onToken, signal);
      if (inactive()) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (res.toolCalls.length) {
        const calls = res.toolCalls.map((tc, i) => ({ ...tc, id: tc.id || `call_${round}_${i}` }));
        this.history.push({ role: "assistant", content: res.text || null, tool_calls: calls });
        for (const tc of calls) {
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); } catch { args = {}; }
          const confirmedFlat = this.ctx.flat;
          const confirmedName = this.ctx.residentName;
          let result;
          if (this.informationalTurn && ["create_ticket", "dispatch_technician", "update_ticket", "cancel_ticket", "escalate_emergency"].includes(tc.function.name)) {
            result = { ok: false, data: { error: "informational_question", message: "The caller asked an informational question. Answer it from the community knowledge without changing any ticket." }, summary: "No ticket changed for an informational question" };
          } else if (["escalate_emergency"].includes(tc.function.name)) {
            const last = this.lastUserText();
            if (!detectSafety(last).length) {
              result = { ok: false, data: { error: "no_emergency_reported" }, summary: "No emergency reported" };
            } else result = runTool(tc.function.name, args, this.ctx);
          } else {
            result = runTool(tc.function.name, args, this.ctx);
          }
          // Only the caller (or caller ID) can establish the flat; the model cannot invent one.
          this.ctx.flat = confirmedFlat;
          this.ctx.residentName = confirmedName;
          if (tc.function.name === "create_ticket" && result.ok && result.data.ticket_id) {
            this.setActiveTicket(String(result.data.ticket_id));
            this.pendingIssue = undefined;
          }
          this.history.push({ role: "tool", tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(result.data) });
        }
        continue;
      }
      if (buffer.trim() && !this.hindi) {
        spoken += buffer;
        hooks.onChunk?.(cleanDisplayText(buffer));
      }
      const text = res.text || spoken || buffer;
      if (!this.hindi && text.trim() && !spoken.trim() && !buffer.trim()) hooks.onChunk?.(cleanDisplayText(text));
      // If the model claims success without dispatching a clearly reported issue, complete the dispatch deterministically.
      // NEVER auto-dispatch when awaiting caller consent on an advisory question!
      if (this.informationalTurn || this.ctx.awaitingConsent) return { text, firstTokenMs };
      const last = this.lastUserText();
      const trade = detectTrade(last);
      const createdTicket = this.ticketId ? store.findTicket(this.ticketId) : undefined;
      if (trade && createdTicket && createdTicket.trade === trade && !createdTicket.technicianId && !["cancelled", "resolved"].includes(createdTicket.status)) {
        const dispatched = runTool("dispatch_technician", { ticket_id: createdTicket.id }, this.ctx);
        if (dispatched.ok && dispatched.data.dispatched) {
          const corrected = this.dispatchReply(createdTicket.id);
          if (!this.hindi && !spoken.trim()) hooks.onChunk?.(corrected);
          return { text: corrected, firstTokenMs };
        }
      }
      if (trade && this.ctx.flat && !store.openTicketsForFlat(this.ctx.flat).some(t => t.trade === trade && isSameUnderlyingIssue(t.issue, last))) {
        this.rulesTurn(last, true);
        const corrected = this.hindi ? this.hindiStateReply() : this.statusReplyForCurrent();
        return { text: corrected, engineOverride: true } as any;
      }
      return { text, firstTokenMs };
    }
    return { text: this.hindi ? "" : (spoken || ""), firstTokenMs };
  }

  private hindiStateReply(): string {
    const t = this.ticketId ? store.findTicket(this.ticketId) : undefined;
    if (!t) return CLARIFY_HI;
    return this.dispatchReply(t.id);
  }

  private statusReplyForCurrent(): string {
    const t = this.ticketId ? store.findTicket(this.ticketId) : undefined;
    return t ? this.dispatchReply(t.id) : CLARIFY_EN;
  }

  private dispatchReply(id: string): string {
    const t = store.findTicket(id)!;
    if (this.hindi) {
      const who = this.ctx.residentName ? `धन्यवाद ${hindiName(this.ctx.residentName)} जी। ` : "धन्यवाद। ";
      if (t.technicianName && !["cancelled", "resolved"].includes(t.status)) {
        if (t.ackStatus !== "accepted") {
          return `${who}फ्लैट ${hiFlat(t.flat)} के लिए मैंने टिकट ${t.id} दर्ज कर दी है और ${HI_TRADES[t.trade]} के ${hindiName(t.technicianName)} को सूचित कर दिया है — उनकी पुष्टि का इंतज़ार है। क्या आपको कुछ और बताना है?`;
        }
        return `${who}फ्लैट ${hiFlat(t.flat)} के लिए आपकी टिकट ${t.id} दर्ज हो गई है। ${HI_TRADES[t.trade]} के लिए ${hindiName(t.technicianName)} आ रहे हैं और लगभग ${t.etaMin} मिनट में पहुँचेंगे। क्या आपको कुछ और बताना है?`;
      }
      return `${who}फ्लैट ${hiFlat(t.flat)} के लिए आपकी टिकट ${t.id} दर्ज हो गई है। अभी ${HI_TRADES[t.trade]} के लिए कोई तकनीशियन उपलब्ध नहीं है, इसलिए नाइट सुपरवाइज़र आपको जल्द कॉल करेंगे।`;
    }
    const who = this.ctx.residentName ? `Thank you ${this.ctx.residentName.split(" ")[0]}. ` : "Thanks. ";
    if (t.technicianName && !["cancelled", "resolved"].includes(t.status)) {
      if (t.ackStatus !== "accepted") {
        // v14: arrival estimates are conditional until the technician accepts.
        return `${who}I've logged ${t.id} and alerted ${shortTech(t.technicianName)} — waiting for confirmation (typical ETA ~${t.etaMin ?? 20} minutes once accepted). Is there anything else I should know?`;
      }
      return `${who}I've logged ticket ${t.id} for flat ${sayFlat(t.flat)}. ${shortTech(t.technicianName)} from ${t.trade} is on the way and should reach you in about ${t.etaMin} minutes. Is there anything else I should know?`;
    }
    return `${who}I've logged ticket ${t.id} for flat ${sayFlat(t.flat)}. No ${t.trade} technician is free right now, so the night supervisor will call you back shortly.`;
  }

  statusReply(text: string): string {
    const mentioned = detectTrade(text);
    // "Is anyone coming?" etc. don't name a trade. Prefer the trade the caller names.
    const wanted = mentioned ?? (/\btechnician\b/i.test(text) ? undefined : undefined);
    const open = this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat) : [];
    let requestedId: string | undefined;
    const idMatch = text.match(/\bNB[-\s]?(\d+)\b/i);
    if (idMatch) requestedId = "NB-" + idMatch[1];
    let selected = requestedId ? store.findTicket(requestedId) : undefined;
    if (selected && this.ctx.flat && selected.flat !== this.ctx.flat) selected = undefined;
    if (!selected && wanted) selected = open.find(t => t.trade === wanted);
    if (!selected && !wanted) {
      const current = this.ticketId ? store.findTicket(this.ticketId) : undefined;
      selected = current && !["cancelled", "resolved"].includes(current.status) ? current : open[0];
      if (!selected && this.ctx.flat) selected = current ?? store.tickets.find(t => t.flat === this.ctx.flat);
    }
    // Several open tickets and no specific ticket named: report every one of them, not just the latest.
    if (!requestedId && open.length > 1) return this.multiStatusReply(open);
    if (!selected) {
      if (this.hindi) return wanted
        ? `आपकी ${HI_TRADES[wanted]} से जुड़ी कोई सक्रिय टिकट नहीं मिली। क्या मैं नई टिकट बनाऊँ? कृपया समस्या बताइए।`
        : "आपकी कोई सक्रिय टिकट नहीं मिली। कृपया बताइए क्या समस्या है।";
      return wanted
        ? `I couldn't find an active ${wanted} ticket for you. Could you describe the problem if you'd like me to open one?`
        : "I couldn't find an active ticket for you. Could you tell me what the problem is?";
    }
    this.setActiveTicket(selected.id);
    const r = runTool("get_ticket_status", { ticket_id: selected.id, flat: this.ctx.flat }, this.ctx);
    const d = r.data as any;
    if (this.hindi) {
      // v13: Hindi/Hinglish status keeps full ticket context: id, trade, technician (Devanagari) and live ACK status.
      return this.hindiTicketStatus(selected);
    }
    if (d.technician && !["cancelled", "resolved"].includes(d.status)) {
      // v20: a status question reads the live state; it never sounds like a new booking ("I've logged...").
      const tech = shortTech(selected.technicianName ?? d.technician);
      if (!ticketConfirmed(selected)) {
        return `${selected.id} is open — ${tech} has been alerted — waiting for confirmation.`;
      }
      return `${selected.id} is active — ${tech} accepted and is on the way, ETA ${selected.etaMin ?? d.eta_minutes ?? 20} minutes.`;
    }
    if (selected.ackStatus === "escalated_supervisor" && !["cancelled","resolved"].includes(selected.status)) {
      return preAckStatement(selected);
    }
    if (["cancelled", "resolved"].includes(d.status)) return `Ticket ${d.ticket_id} is ${d.status}.`;
    return `Ticket ${d.ticket_id} is ${d.status}. The night supervisor is following up.`;
  }

  private hindiTicketStatus(t: Ticket): string {
    const trade = HI_TRADES[t.trade] ?? t.trade;
    const priority = t.priority === "emergency" ? "आपातकालीन" : t.priority === "urgent" ? "अर्जेंट" : "रूटीन";
    if (["cancelled", "resolved"].includes(t.status)) {
      return `आपकी टिकट ${t.id} (${priority}, ${trade}) ${t.status === "cancelled" ? "रद्द कर दी गई है" : "पूरी हो चुकी है"}।`;
    }
    const tech = hindiName(t.technicianName ?? "");
    let assigned = tech ? `तकनीशियन: ${tech}` : "";
    if (!assigned && t.ackStatus === "escalated_supervisor") {
      const previous = [...(t.declinedTechnicianIds ?? [])].reverse()
        .map(id => store.technicians.find(x => x.id === id)?.name).find(Boolean);
      assigned = `तकनीशियन: कोई नियुक्त नहीं${previous ? ` (पहले ${hindiName(previous)} से संपर्क किया गया)` : ""}`;
    }
    if (!assigned) assigned = "तकनीशियन: अभी कोई नियुक्त नहीं";

    let ack: string;
    const ackState = String(t.ackStatus ?? "");
    if (ackState === "escalated_supervisor" || ackState === "escalated") {
      ack = t.priority === "emergency"
        ? "आपातकालीन टिकट — नाइट सुपरवाइज़र को तुरंत अलर्ट किया गया है"
        : "पुष्टि नहीं मिली — नाइट सुपरवाइज़र को फ़ॉलो-अप के लिए भेजा गया है";
    } else if (ticketConfirmed(t)) {
      ack = `पुष्टि हो चुकी है, रास्ते में हैं (लगभग ${t.etaMin ?? 20} मिनट)`;
    } else {
      ack = "पुष्टि का इंतज़ार है";
    }
    return `आपकी टिकट ${t.id} (${priority}, ${trade})। ${assigned}। स्थिति: ${ack}।`;
  }

  private multiStatusReply(open: { id: string; trade: string; status: string; technicianName?: string; etaMin?: number }[]): string {
    const list = [...open].sort((a, b) => a.id.localeCompare(b.id));
    if (this.hindi) {
      const parts = list.map(t => {
        const live = store.findTicket(t.id);
        return live ? this.hindiTicketStatus(live) : "";
      }).filter(Boolean);
      return `आपकी ${list.length} खुली टिकट हैं। ${parts.join(" ")}`;
    }
    const parts = list.map(t => {
      const live = store.findTicket(t.id);
      if (!live) return t.id;
      if (["cancelled", "resolved"].includes(live.status)) return live.id + " (" + t.trade + ", " + live.status + ")";
      if (live.ackStatus === "escalated_supervisor") return live.id + " (" + t.trade + ", no confirmation — night supervisor following up)";
      if (live.technicianName && ticketConfirmed(live)) return live.id + " (" + t.trade + ", " + shortTech(live.technicianName) + " confirmed and is on the way, ETA " + (live.etaMin ?? 20) + " minutes)";
      if (live.technicianName) return live.id + " (" + t.trade + ", alerted " + shortTech(live.technicianName) + " — waiting for confirmation, typical ETA ~" + (live.etaMin ?? 20) + " min once confirmed)";
      return live.id + " (" + t.trade + ", waiting for confirmation)";
    });
    const joined = parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : parts[0];
    return "You have " + list.length + " open tickets: " + joined + ".";
  }

  private advisoryReply(trade: Trade): string {
    const slotAsked = scheduledRoutineRequest(this.ctx.lastUtterance ?? "");
    if (slotAsked) {
      const flatBit = this.ctx.flat ? (this.hindi ? ` फ्लैट ${hiFlat(this.ctx.flat)} के लिए` : ` for flat ${sayFlat(this.ctx.flat)}`) : "";
      if (this.hindi) return `ठीक है, यह रूटीन काम है और ${slotAsked === "tomorrow morning" ? "कल सुबह" : slotAsked === "next week" ? "अगले हफ़्ते" : "इस हफ़्ते"} के लिए शेड्यूल किया जा सकता है। क्या मैं${flatBit} एक रूटीन ${trade} टिकट दर्ज कर दूँ? दिन की टीम सुबह आपका समय कन्फ़र्म करेगी।`;
      return `Sure — this is routine work, and it can be scheduled for ${slotAsked}. Would you like me to log a routine ${trade} ticket${flatBit} for ${slotAsked}? The daytime team will confirm the slot in the morning.`;
    }
    const flatPart = this.ctx.flat ? (this.hindi ? ` फ्लैट ${hiFlat(this.ctx.flat)} के लिए` : ` for flat ${this.ctx.flat.replace("-", " ")}`) : "";
    const leakText = this.ctx.lastUtterance ?? "";
    if (trade === "plumbing" && (/\b(?:leak\w*|dripp\w*|seep\w*|seepage)\b|लीक|टपक/iu.test(leakText))) {
      if (this.hindi) {
        return "समझ गई — रिसाव पर ध्यान देना ज़रूरी है। क्या आप चाहते हैं कि मैं" + flatPart + " एक प्लंबिंग टिकट दर्ज कर दूँ?";
      }
      const where = /\bsink\b/i.test(leakText) ? (/\b(?:under|below|beneath)\b/i.test(leakText) ? "a leak under the sink" : "a sink leak")
        : /\b(?:tap|faucet)\b/i.test(leakText) ? (/\bdripp/i.test(leakText) && !/\bleak/i.test(leakText) ? "a dripping tap" : "a leaking tap")
        : /\bceiling\b/i.test(leakText) ? "a ceiling leak"
        : /\bpipe\b/i.test(leakText) ? "a leaking pipe"
        : "this leak";
      return `Got it — ${where} needs attention. Would you like me to log a plumbing ticket for you?`;
    }
    if (this.hindi) {
      return `ऐसी छोटी समस्या इमरजेंसी नहीं है और आमतौर पर सुबह तक रुक सकती है। क्या आप चाहते हैं कि मैं${flatPart} एक रूटीन ${trade} टिकट दर्ज कर दूँ, या अभी रहने दूँ?`;
    }
    return `An occasional minor issue like that isn't urgent and can usually wait until morning. Would you like me to log a routine ${trade} ticket${flatPart}, or leave it for now?`;
  }

  /** Ticket a cancel request refers to: the current open ticket, else any open ticket of the flat. */
  private cancelTarget(): Ticket | undefined {
    const open = (t?: Ticket) => t && !["cancelled", "resolved"].includes(t.status) && (!this.ctx.flat || t.flat === this.ctx.flat) ? t : undefined;
    return open(this.ticketId ? store.findTicket(this.ticketId) : undefined)
      ?? open(this.activeTicketId ? store.findTicket(this.activeTicketId) : undefined)
      ?? (this.ctx.flat ? store.openTicketsForFlat(this.ctx.flat)[0] : undefined);
  }

  private static isLifeSafety(t: Ticket): boolean {
    return t.priority === "emergency" || Boolean(t.emergencyType) || t.safetyFlags.length > 0;
  }

  private cancelReply(text = ""): string {
    const target = this.cancelTarget();
    const id = target?.id ?? this.ticketId!;
    if (target && AgentSession.isLifeSafety(target)) {
      this.pendingEmergencyCancelId = target.id;
      return this.hindi
        ? `${target.id} एक सक्रिय आपातकालीन टिकट है — क्या आप पक्का हैं कि खतरा पूरी तरह खत्म हो गया है और आप इसे रद्द करना चाहते हैं?`
        : `${target.id} is an active emergency ticket — are you sure the hazard is completely resolved and you want me to cancel it?`;
    }
    void text;
    runTool("cancel_ticket", { ticket_id: id, reason: "caller said resolved" }, this.ctx);
    this.ticketId = undefined;
    this.pendingIssue = undefined;
    return this.hindi ? `ठीक है, मैंने आपकी टिकट ${id} रद्द कर दी है। परेशानी के लिए खेद है।` : `Done, I've cancelled ticket ${id}. Sorry for the trouble.`;
  }

  /** Offline deterministic dispatcher used when no LLM key is configured or all providers fail. */
  rulesTurn(raw: string, fallback = false): string {
    const text = raw.trim();
    if (this.ctx.inactive) return "";
    const spokenFlat = extractIncidentFlat(text);
    if (spokenFlat && !spokenFlat.startsWith("?-")) this.ctx.flat = spokenFlat;

    const tradeDetected = detectTrade(text);
    if (tradeDetected) {
      this.pendingIssue = tradeDetected ? clampText(text) : this.pendingIssue;
    }
    if (!tradeDetected && !this.pendingIssue) return this.clarify(text);

    if (!this.ctx.flat) return this.askFlat();
    if (this.needsVerification(text)) return this.verificationPrompt(text);
    const issue = this.pendingIssue ?? clampText(text);
    const t: Trade | undefined = tradeDetected ?? detectTrade(issue);
    if (!t) { this.pendingIssue = undefined; return this.clarify(text); }

    this.ctx.authorisedIssue = true;
    const existing = store.openTicketsForFlat(this.ctx.flat).find(x => x.trade === t && !isEmergencyTicket(x) && isSameUnderlyingIssue(x.issue, issue));
    if (existing) {
      this.setActiveTicket(existing.id);
      this.pendingIssue = undefined;
      if (this.isLockout(issue) || this.isLockout(text)) ensureLockoutNote(existing);
      if (!existing.technicianId) runTool("dispatch_technician", { ticket_id: existing.id }, this.ctx);
      if (fallback && !existing.notes.some(n => n.text.includes(clampText(issue)))) {
        // Keep the fallback answer informative and report the actual dispatch.
        return this.dispatchReply(existing.id);
      }
      if (fallback) return this.dispatchReply(existing.id);
      runTool("update_ticket", { ticket_id: existing.id, note: `Caller added: ${clampText(text)}`, priority: detectPriority(text) }, this.ctx);
      const current = store.findTicket(existing.id)!;
      if (this.hindi) {
        return `जी, मैंने यह जानकारी आपकी टिकट ${existing.id} में जोड़ दी है।${current.technicianName ? ` ${hindiName(current.technicianName)} लगभग ${current.etaMin} मिनट में पहुँचेंगे।` : " नाइट सुपरवाइज़र आपको संपर्क करेंगे।"} क्या कुछ और बताना है?`;
      }
      return `Got it, I've added that to ticket ${existing.id} so the technician comes prepared. ${current.technicianName ? `${current.technicianName} should reach you in about ${current.etaMin} minutes. ` : ""}Anything else?`;
    }

    runTool("check_technician_availability", { trade: t }, this.ctx);
    const created = runTool("create_ticket", { flat: this.ctx.flat, issue, trade: t, priority: detectPriority(issue) }, this.ctx);
    if (!created.ok) return this.askFlat();
    const newId = String(created.data.ticket_id); this.setActiveTicket(newId);
    runTool("dispatch_technician", { ticket_id: newId }, this.ctx);
    this.pendingIssue = undefined;
    this.clarifications = 0;
    let replyText = this.dispatchReply(newId);
    const createdTicket = store.findTicket(this.ticketId);
    if (createdTicket && (this.isLockout(issue) || this.isLockout(text) || isLockoutIssue(createdTicket.issue))) {
      if (!createdTicket.notes.some((n) => n.text === LOCKOUT_ID_NOTE)) createdTicket.notes.push({ at: new Date().toISOString(), text: LOCKOUT_ID_NOTE });
      replyText += this.hindi ? " " + LOCKOUT_ID_REPLY_HI : " " + LOCKOUT_ID_REPLY_EN;
    }
    return replyText;
  }
}

/** Pure English: Latin letters, no Devanagari, no Hinglish markers, and at least one common English word. */
export function isPureEnglish(text: string): boolean {
  if (/[\u0900-\u097F]/.test(text) || isHindiUtterance(text)) return false;
  if (!/[a-z]/i.test(text)) return false;
  return /\b(the|is|are|am|my|i|we|you|please|what|when|where|how|can|could|there|this|that|and|to|of|in|on|it|a|an|status|thanks|thank|yes|no|okay|ok|hello|hi|bye|water|leak\w*|door|lock\w*|power|lift|gas|english|ticket|help|send|plumber|need|have|has|was|not|from|for|with|about)\b/i.test(text);
}

const KEYBOARD_SMASH = /^(?:asdf|sdfg|qwer|wert|zxcv|xcvb|qwerty|asdfgh|hjkl|blah|bla|zzz+|qwx+|xxx+)$/;

/** Unintelligible input (keyboard mashing, random syllables) or a vague "something is wrong" with no detail. */
export function isUnintelligible(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return true;
  if (/^(?:something(?:'s| is)?\s+(?:wrong|off)|not sure|i don'?t know)\b/i.test(t)) return true;
  if (/[ऀ-ॿ]/.test(t)) return false;
  const words = t.match(/[a-z]+/g) ?? [];
  if (!words.length) return true;
  const junk = words.filter(w => KEYBOARD_SMASH.test(w) || (w.length >= 3 && !/[aeiouy]/.test(w))).length;
  return junk >= 2 || (words.length <= 2 && junk >= 1 && words.every(w => w.length <= 5));
}

/** Any natural conversational turn an LLM should handle; excludes unintelligible or empty input. */
function isConversationalTurn(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 2000) return false;
  return !isUnintelligible(t);
}

/** A meaningful question that an LLM can answer conversationally; excludes gibberish and vague complaints. */
function isNaturalQuestion(text: string): boolean {
  const t = text.trim();
  if (t.length < 6 || t.length > 600) return false;
  if (/^(?:something(?:'s| is)?\s+(?:wrong|off)|not sure|i don'?t know)/i.test(t)) return false;
  const words = t.split(/\s+/);
  if (words.length < 3) return false;
  const english = /^(?:(?:hi|hello|hey|so|also|and|ok|okay|sorry|excuse me|um)[,\s]+)*(?:what|what's|when|where|which|who|why|how|can|could|may|is|are|do|does|will|would|should|tell me|i was wondering|i wanted to know|i want to know|do you know)\b/i.test(t);
  const hindi = /\b(?:kya|kab|kahan|kaise|kitne|batao|bataiye)\b|क्या|कब|कहाँ|कहां|कैसे|बताइए|बताओ/.test(t);
  if (!english && !hindi) return false;
  if (hindi && /[\u0900-\u097F]/.test(t)) return true;
  const known = new Set("what what's when where which who why how can could may is are do does will would should tell me about the a an my our your you i we there here this that it to for of in at on with from and or have has any some anyone tonight tomorrow morning today night time open close please us get use allowed residents neighbors neighbours building community lakeview".split(" "));
  const count = t.toLowerCase().replace(/[^a-z'\s]/g, " ").split(/\s+/).filter(w => known.has(w)).length;
  return count >= 3 || hindi;
}

export function extractFlat(text: string): string | undefined {
  const deva = ["०","१","२","३","४","५","६","७","८","९"];
  let normalized = text.replace(/[०-९]/g, d => String(deva.indexOf(d)));
  normalized = normalized.replace(/(?:फ्लैट|फ़्लैट|ब्लॉक)\s*/g, " flat ");
  // Hindi block letters followed by a flat number.
  const hiBlocks: [RegExp, string][] = [[/ए\s*-?\s*(\d{3,4})/g,"A"], [/बी\s*-?\s*(\d{3,4})/g,"B"], [/सी\s*-?\s*(\d{3,4})/g,"C"], [/डी\s*-?\s*(\d{3,4})/g,"D"]];
  for (const [re, b] of hiBlocks) normalized = normalized.replace(re, (_m, n: string) => b + "-" + n);
  // "बी ब्लॉक फ्लैट 999": Hindi block letter separated from the number by block/flat words.
  const hiLoose: [RegExp, string][] = [[/ए/g, "A"], [/बी/g, "B"], [/सी/g, "C"], [/डी/g, "D"]];
  for (const [re, b] of hiLoose) normalized = normalized.replace(new RegExp(re.source + "(?=[\\s,]*(?:flat|block|ब्लॉक)?[\\s,]*(?:flat)?[\\s,]*\\d{3,4})", "g"), b + " ");
  // Ticket references are not flat numbers.
  normalized = normalized.replace(/\bNB[-\s]?\d+\b/gi, " ");
  const converted = wordsToDigits(normalized.toLowerCase())
    .replace(/\b(?:block|tower|wing)\b/g, " ")
    .replace(/[,;:]/g, " ")
    .replace(/\b(?:flat|apartment|unit)\s+(?=(?:[a-d]|ay|be|bee|see|sea|dee)\b)/g, " ");
  // Block letter (optionally followed by "flat"/"apartment") then the number: "block b flat 999", "tower a 402", "b-999".
  const full = converted.match(/\b([a-d]|ay|be|bee|see|sea|dee)\s*-?\s*(?:(?:flat|apartment|unit)\s*)*\d{3,4}\b/)?.[0];
  const short = converted.match(/(?:flat|apartment|unit)\s*\d{3,4}/)?.[0];
  const direct = normalizeFlat(full ?? short);
  // v28: "Tower B mein rehta hoon, flat 305" — the block letter is separated from the flat number.
  if ((!direct || direct.startsWith("?-")) && short) {
    const loose = normalized.toLowerCase().match(/\b(?:block|tower|wing)\s+([a-d])\b[\s\S]{0,48}?\b(?:flat|apartment|unit)\s*(\d{3,4})\b/);
    if (loose) return loose[1].toUpperCase() + "-" + loose[2];
  }
  return direct;
}

/**
 * v30: the flat an incident is about, which is not always the first flat mentioned.
 * - "my neighbour's flat A-502" / "flat A-502 next door": the neighbour's flat is the incident location.
 * - "in B-1204... sorry no, not B-1204, I'm in C-301": a self-corrected flat is dropped for the corrected one.
 */
export function extractIncidentFlat(text: string): string | undefined {
  const base = extractFlat(text);
  const norm = (b: string, n: string) => b.toUpperCase() + "-" + n;
  const neighbour = text.match(/\bneighbou?rs?(?:'s|s')?\s+(?:(?:flat|apartment|unit|house|home)\s+)?([A-Da-d])\s*-?\s*(\d{3,4})\b/i)
    ?? text.match(/\b(?:flat|apartment|unit)\s+([A-Da-d])\s*-?\s*(\d{3,4})\b[^.!?]{0,30}\b(?:neighbou?r|next\s+door|opposite|adjacent)\b/i)
    ?? text.match(/\bneighbou?rs?(?:'s|s')?\s+(?:flat|apartment|unit)\b[^.!?]{0,20}?\b([A-Da-d])\s*-?\s*(\d{3,4})\b/i);
  if (neighbour) return norm(neighbour[1], neighbour[2]);
  const negated = [...text.matchAll(/\b(?:not|no,\s*not|nahi[n]?)\s+(?:in\s+)?(?:flat\s+)?([A-Da-d])\s*-?\s*(\d{3,4})\b/gi)].map((m) => norm(m[1], m[2]));
  if (negated.length) {
    const all = [...text.matchAll(/\b([A-Da-d])\s*-?\s*(\d{3,4})\b/g)].map((m) => norm(m[1], m[2]));
    const kept = all.filter((f) => !negated.includes(f));
    if (kept.length) return kept[kept.length - 1];
  }
  return base;
}

/** v30: a routine request that asks for a later slot (tomorrow morning, this week, next week, kal subah). */
export function scheduledSlotLabel(text: string): string | undefined {
  const t = String(text ?? "");
  if (/\bkal\s+(?:subah|subha|morning)\b|कल\s*सुबह/i.test(t)) return "tomorrow morning";
  if (/\btomorrow\s+morning\b|\bmorning\s+(?:slot|appointment)\b|\bin\s+the\s+morning\b|\bfirst\s+thing\s+(?:in\s+the\s+)?morning\b/i.test(t)) return "tomorrow morning";
  if (/\bnext\s+week\b|\bagle\s+hafte\b/i.test(t)) return "next week";
  if (/\b(?:sometime\s+|some\s+time\s+)?this\s+week\b|\bis\s+hafte\b/i.test(t)) return "sometime this week";
  if (/\btomorrow\b|\bkal\b/i.test(t)) return "tomorrow";
  return undefined;
}

/** v30: a routine maintenance problem the caller wants handled at a later slot, not a pure availability/timing question. */
export function scheduledRoutineRequest(text: string): string | undefined {
  const slot = scheduledSlotLabel(text);
  if (!slot || detectSafety(text).length) return undefined;
  if (!detectTrade(text)) return undefined;
  const problem = /\b(?:loose|broken|broke|hinge|leak\w*|dripp\w*|tapak\w*|not\s+working|not\s+coming|nahi[n]?\s+(?:aa|chal)\s+rah\w*|stuck|jammed|blocked|crack\w*|damaged|repair|fix|kharab|toot\w*|faulty|issue|problem|flicker\w*|blink\w*)\b|ढीला|खराब|टपक|लीक/i.test(text);
  if (!problem) return undefined;
  if (/\b(?:available|availability|timings?|what\s+time|when\s+(?:does|will|can|is)|just\s+want\s+to\s+know)\b/i.test(text) && !/\b(?:send|bhej\w*|log|book|fix|repair|come)\b/i.test(text)) return undefined;
  return slot;
}

export function spellTicket(id: string): string {
  return id;
}

function sayFlat(flat?: string): string {
  if (!flat) return "your flat";
  const m = flat.match(/^([A-Z])-(\d+)$/);
  return m ? `${m[1]} ${m[2]}` : flat;
}

/** Readable transcript text, without markdown. Ticket identifiers remain compact for reading. */

/** v23: keep at most one spoken mention of the night supervisor and of security in a reply. */
export function dedupeResponderMentions(text: string): string {
  let out = text;
  const supervisor = /night supervisor/gi;
  if ((out.match(supervisor) ?? []).length > 1) {
    let seen = 0;
    out = out.replace(/(?:,?\s*(?:and\s+)?)?(?:I've alerted|I have alerted|alerted|alerting)\s+the night supervisor(?: and security)?\.?/gi, (m) => {
      seen++;
      return seen === 1 ? m : "";
    });
  }
  if ((out.match(/\bsecurity\b/gi) ?? []).length > 1) {
    out = out.replace(/night supervisor and security/gi, "night supervisor");
    // Drop a later standalone "and security" / "security desk" alert if Security desk is already named.
    const parts = out.split(/(security)/i);
    // parts alternate text/match
    // v30: keep the "Security desk" mention (never leave a truncated "alerted desk") and drop other repeats.
    const isDesk = (i: number) => /^\s+desk\b/i.test(parts[i + 1] ?? "");
    const occurrences = parts.map((_, i) => i).filter((i) => i % 2 === 1);
    const keepIdx = occurrences.find(isDesk) ?? occurrences[0];
    let rebuilt = "";
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        if (i === keepIdx) rebuilt += parts[i];
        else if (/\balerting\s*$/i.test(rebuilt) && /^\s+and\b/i.test(parts[i + 1] ?? "")) rebuilt += parts[i]; // "alerting security and the night supervisor" stays grammatical
        else rebuilt = rebuilt.replace(/\s+and\s*$/i, "");
      } else rebuilt += parts[i];
    }
    out = rebuilt.replace(/[ \t]{2,}/g, " ");
  }
  // Hindi: keep one सुरक्षा mention when the assigned responder is सुरक्षा टीम.
  if ((out.match(/सुरक्षा/g) ?? []).length > 1) {
    out = out.replace("नाइट सुपरवाइज़र और सुरक्षा टीम को सूचित कर दिया है", "नाइट सुपरवाइज़र को सूचित कर दिया है");
  }
  // Hindi: नाइट सुपरवाइज़र / सुरक्षा
  if ((out.match(/नाइट सुपरवाइज़र/g) ?? []).length > 1) {
    let seen = 0;
    out = out.replace(/मैंने नाइट सुपरवाइज़र और सुरक्षा टीम को सूचित कर दिया है।/g, (m) => {
      seen++;
      return seen === 1 && (out.match(/नाइट सुपरवाइज़र/g) ?? []).length <= 1 ? m : (seen === 1 ? m : "");
    });
  }
  out = out.replace(/\s{2,}/g, " ").replace(/\s+([,.])/g, "$1").replace(/\.\s*\./g, ".").trim();
  return out;
}

export function cleanDisplayText(s: string): string {
  return s
    .replace(/([?!])(?=[\p{Lu}])/gu, "$1 ")
    .replace(/[*_#`>]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strip anything that should not be read aloud and prepare ticket ids and names for speech. */
export function cleanForSpeech(s: string): string {
  const clean = cleanDisplayText(s);
  return formatFlatsForSpeech(formatTicketsForSpeech(naturalNames(clean)));
}

const NAME_NOT_A_NAME = new Set(["staying", "visiting", "living", "calling", "standing", "sitting", "problem", "issue", "leak", "leaking", "urgent", "emergency", "nothing", "fine", "good", "bad", "broken", "stuck", "done", "sure", "what", "why", "who", "how", "help", "waiting", "coming", "going", "calling", "outside", "inside", "home", "alone", "scared", "worried", "tired", "busy", "haan", "nahi", "theek", "ticket", "cancel", "stop", "hello", "hi", "thanks", "thank", "haan", "ji"]);

const NAME_STOP = new Set(["locked", "calling", "stuck", "in", "at", "from", "the", "a", "an", "having", "facing", "not", "unable", "outside", "inside", "here", "sorry", "fine", "ok", "okay", "sure", "flat", "block", "resident", "owner", "tenant", "guest", "yes", "no", "water", "leaking",
  "hai", "hain", "hoon", "hun", "hu", "bol", "se", "ka", "ki", "ke", "aur", "and", "mera", "meri", "main", "mein", "ji", "please", "call", "calling", "speaking", "flat", "block"]);

const titleName = (w: string) => /^[\u0900-\u097F]/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

function collectName(raw: string, allowSingle = false): string | undefined {
  const words: string[] = [];
  for (const w of raw.replace(/[,.!?;:।]+/g, " ").split(/\s+/)) {
    if (!w) continue;
    if (NAME_STOP.has(w.toLowerCase()) || /\d/.test(w)) break;
    words.push(w);
    if (words.length === 4) break;
  }
  if (words.length < 1) return undefined;
  if (words.length < 2 && (!allowSingle || !/^[\p{L}][\p{L}.'-]+$/u.test(words[0]) || NAME_NOT_A_NAME.has(words[0].toLowerCase()))) return undefined;
  if (/^(?:this|that|it|there|here|not|still)$/i.test(words[0])) return undefined;
  return words.map(titleName).join(" ");
}


const DO_NOT_LOG_RE = /\b(?:do\s+not|don'?t|dont|never)\s+(?:log|create|raise|book|register)\b|\bnever\s*mind\b|\bcancel\s+(?:that|it|this)\b|\bmat\s+(?:likh\w*|log)\b|\brehne\s+d(?:o|ijiye)\b/i;

/** v25: a bare 1–3 word name reply, e.g. "Rohan" or "Rohan Mehta". */
function bareNameReply(text: string): string | undefined {
  const clean = String(text ?? "").replace(/[,.!?;:।]+/g, " ").trim();
  if (!clean || /\d/.test(clean)) return undefined;
  const words = clean.split(/\s+/);
  if (words.length < 1 || words.length > 3) return undefined;
  if (!words.every((w) => /^[\p{L}][\p{L}.'-]*$/u.test(w))) return undefined;
  const lower = words.map((w) => w.toLowerCase());
  if (lower.some((w) => NAME_STOP.has(w) || NAME_NOT_A_NAME.has(w) || BARE_NAME_BLOCK.has(w))) return undefined;
  return words.map(titleName).join(" ");
}
const BARE_NAME_BLOCK = new Set(["hello", "hi", "hey", "thanks", "thank", "you", "please", "what", "why", "who", "where", "when", "how", "help", "haan", "nahi", "ji", "acha", "theek", "hmm", "ok", "okay", "bye", "cancel", "stop", "wait", "repeat", "status", "nothing", "problem", "issue", "leak", "water", "log", "ticket", "dont", "don't", "do", "not", "never", "mind", "forget", "forgot", "sorry", "actually", "maybe", "later"]);

/** Extract a stated full name: "my name is Anil Kumar", "this is Anil Kumar", "I am Anil Kumar", "मेरा नाम अनिल कुमार है". */
export function extractStatedName(text: string): string | undefined {
  // v31: a name field carrying markup or SQL syntax is not a name.
  if (/<[^>]*>|[<>]|;|--|\b(?:drop|delete|insert|update|select)\s+(?:table|from|into)/i.test(text) && /\b(?:my\s+name\s+is|name\s+is|i'm|i\s+am|this\s+is|mera\s+naam)\b[^.!?]*?(?:[<>;]|--|\bdrop\b)/i.test(text)) return undefined;
  const clean = text.replace(/[।]/g, " ");
  // v30: "I'm in C-301, my name is Vikram" — an explicit "my name is" wins over an earlier "I'm in ...".
  const explicit = clean.match(/\b(?:my\s+name\s+is|mera\s+na+m)\s+(.+)/i);
  if (explicit?.[1]) {
    const n = collectName(explicit[1], true);
    if (n) return n;
  }
  const patterns: RegExp[] = [
    // Hinglish: "Mera naam Arjun Mehta hai", "Mera naam Arjun Mehta"
    /\b(?:mera|meri)\s+na+m\s+(.+)/i,
    // "Main Arjun Mehta bol raha hoon", "Main Arjun Mehta bol rahi hoon"
    /\bma(?:in|i)\s+(.+?)\s+bol\s+rah[a-z]*\b/i,
    // "Main Arjun Mehta hoon"
    /\bma(?:in|i)\s+(.+?)\s+(?:hoon|hun|hu|ho)\b/i,
    // "Naam Arjun Mehta"
    /^\s*na+m\s*[:,-]?\s+(.+)/i,
    /\b(?:my\s+name\s+is|name\s+is|this\s+is|i\s+am|i'm|myself)\s+(.+)/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m?.[1]) {
      const name = collectName(m[1], true);
      if (name) return name;
    }
  }
  const hi = clean.match(/मेरा\s+नाम\s+([\u0900-\u097F]+(?:\s+[\u0900-\u097F]+)?)/) ?? clean.match(/मैं\s+([\u0900-\u097F]+(?:\s+[\u0900-\u097F]+)?)\s+(?:बोल|हूँ|हूं)/);
  if (hi?.[1]) {
    const name = collectName(hi[1]);
    if (name) return name;
  }
  // v27: "the resident's name is Mr. Rao" / "resident name is Rao" (a guest naming the resident they stay with).
  const res = clean.match(/\bresident(?:'s|s)?\s+name\s+is\s+(.+)/i);
  if (res?.[1]) {
    const name = collectName(res[1].replace(/^\s*(?:mr|mrs|ms|miss|dr)\.?\s+/i, ""), true);
    if (name) return name;
  }
  // "Anil Kumar, flat B 999" / "Anil Kumar from B-999" / "Arjun Mehta, flat C-1204"
  const lead = clean.match(/^\s*([A-Z][a-z]+\s+[A-Z][a-z]+)\s*(?:,|(?:from|of)\b)?\s+(?:[Bb]lock|[Ff]lat|[Tt]ower|[A-Da-d]\b)/);
  if (lead?.[1] && !/^(?:this|that|i|it|there|here)\b/i.test(lead[1])) return collectName(lead[1]);
  return undefined;
}
