// Shared spoken formatting for simulator TTS and Twilio ConversationRelay.
const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** Spoken form of a ticket id: "N B, one zero zero one". */
export function spokenTicket(id: string): string {
  const m = id.match(/(\d+)$/);
  if (!m) return id;
  return "N B, " + m[1].split("").map((d) => DIGITS[Number(d)]).join(" ");
}

const TICKET_RE = /(?:\bticket\s+(?:number\s+)?|टिकट\s*)?\bN[ \t]*B(?:[-\u2010-\u2015][ \t]*|[ \t]+)?(\d+(?:[ \t]+\d\b)*)\b/gi;

export function formatTicketsForSpeech(text: string): string {
  const hindi = /[\u0900-\u097F]/.test(text);
  return text.replace(TICKET_RE, (m, n: string) => {
    const prefix = /^(ticket|टिकट)/i.exec(m)?.[1];
    const label = hindi ? "टिकट" : prefix?.[0] === "T" ? "Ticket" : "ticket";
    return label + " " + spokenTicket(n.replace(/\s/g, ""));
  });
}

const NAMES = "Priya|Rahul|Sunita|Joseph|Ananya|Manjunath|Imran|Ravi|Suresh|Kiran|प्रिया|राहुल|सुनीता|जोसेफ|अनन्या|मंजुनाथ|इमरान|रवि|सुरेश|किरण";

export function naturalNames(text: string): string {
  return text.replace(
    new RegExp("[,;:–—-]+\\s*(?=(?:" + NAMES + "))", "gu"),
    (m, offset: number, whole: string) => {
      const before = whole.slice(0, offset);
      // After a greeting, drop the comma; between sentences use a full stop so the next name starts cleanly.
      if (/(?:\b(?:thanks|thank you|hello|hi|namaste|sorry|yes)|धन्यवाद|नमस्ते|नमस्कार|हाँ)$/iu.test(before)) return " ";
      return m.startsWith(",") || m.startsWith(";") || m.startsWith(":") ? ". " : " ";
    },
  ).replace(/\bThanks (?=(?:Priya|Rahul|Sunita|Joseph|Ananya|Manjunath|Imran|Ravi|Suresh|Kiran)\b)/g, "Thank you ");
}

/** Spoken flat numbers digit by digit so TTS does not read "B-1204" as "B minus one thousand…". */
export function formatFlatsForSpeech(text: string): string {
  const hindi = /[\u0900-\u097F]/.test(text);
  const words = hindi
    ? ["शून्य", "एक", "दो", "तीन", "चार", "पाँच", "छह", "सात", "आठ", "नौ"]
    : DIGITS;
  return text.replace(/\b([A-Za-z])[-\u2010-\u2015](\d{3,4})\b/g, (_m, block: string, digits: string) => {
    return block.toUpperCase() + ", " + digits.split("").map((d) => words[Number(d)]).join(" ");
  });
}
