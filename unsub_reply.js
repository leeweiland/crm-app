// Is this email reply someone asking off the emails? Pure text rules, no
// imports, so any thread can use it. Lee, 2026-12-29: stops/unsubs never buzz
// phones and never sit in the Inbox (Settings > Opt Out).
//
// `text` is only what they typed (quoted copy of our email already cut off).
export const DEFAULT_UNSUB_PHRASES = [
  "unsubscribe", "unsubscribed", "stop emailing", "stop sending", "stop the emails", "no more emails",
  "stop contacting", "remove me", "remove my email", "take me off", "off the email list", "opt me out", "opt out", "opted out",
];
// The message is about something a person has to handle, whatever else it says:
// money, a call or booking, their purchase, or wanting back in.
const NEEDS_A_HUMAN = /\b(refund\w*|money|charged?|payment|paid|paypal|invoice|purchase[ds]?|bought|order(ed)?|call|meeting|appointment|booking|reschedul\w*|session|class|accident\w*|by mistake|re-?subscribe|back on)\b/i;
// A forwarded invite or newsletter with its own unsubscribe footer.
const FORWARDED = /\b(rsvp|open invit\w*|view (this|it) in (your )?browser|click here to unsubscribe|unsubscribe here)\b/i;
const MAX_LENGTH = 400;

const norm = s => String(s || "").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9']+/g, " ").trim();

export function isUnsubscribeReply(text, phrases = DEFAULT_UNSUB_PHRASES) {
  const raw = String(text || "").replace(/\bGet Outlook for\b[\s\S]*$/i, "").trim();
  // Opens with it: a long signature underneath changes nothing.
  if (/^(please\s+)?(unsubscribe|stop emailing|stop sending)\b/i.test(raw) && !NEEDS_A_HUMAN.test(raw.slice(0, 120))) return true;
  if (!raw || raw.length > MAX_LENGTH || NEEDS_A_HUMAN.test(raw) || FORWARDED.test(raw)) return false;
  // "Stop", "STOP!", "Stop please", "Please stop", "STOP - Jesse"
  if (/^(please\s+)?stop\s*(please)?\s*($|[.!,\n-])/i.test(raw) && raw.length <= 60) return true;
  const t = ` ${norm(raw)} `;
  return phrases.some(p => { const n = norm(p); return n && t.includes(` ${n} `); });
}

// Real carriers require the ENTIRE message body to be exactly one reserved
// word (case/punctuation-insensitive) to trigger opt-out -- substring
// matching would false-positive on something like "please don't stop
// texting me".
// containsKeywords (Settings > Opt Out > "Anywhere in the text"): a word
// that opts out wherever it appears, capitals matched exactly, as a whole
// word -- "STOP" catches "STOP. PLEASE, NO MORE TEXTS" but not "don't stop".
export function isStopKeyword(text, keywords, containsKeywords = []) {
  // A reaction (Liked / thumbs-up to "...") quotes our own text back, "type STOP
  // to opt out" included: only what's outside the quote is theirs.
  const raw = String(text || "").replace(/^([^\p{L}\p{N}]*to|[^\p{L}\p{N}]*(liked|loved|disliked|laughed at|emphasized|questioned|reacted\b.{0,20}\bto))\s*["\u201c][\s\S]*$/iu, "");
  if (containsKeywords.some(k => { const w = String(k).trim(); return w && new RegExp(`(^|[^A-Za-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9])`).test(raw); })) return true;
  const cleaned = String(text || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (!cleaned) return false;
  return keywords.some(k => cleaned === String(k).trim().toUpperCase().replace(/[^A-Z]/g, ""));
}
