// Make a long Inbox text actually arrive (Lee, 2026-12-11). Carriers reject
// a text over ~10 segments (Twilio 30019). One bullet, backtick or curly
// quote switches the WHOLE text from GSM (153 chars/segment) to UCS-2 (67),
// so an 811-char sales text with one "•" became 13 segments and failed.
//
// fitSms(text) -> [part, ...]:
//   1. swaps look-alike characters for plain ones (• -> -, ` -> ', curly
//      quotes -> straight, dashes -> -, ... ) when that leaves the text all
//      plain GSM (a text with emoji stays as typed);
//   2. if it is still over 10 segments, splits it at paragraph breaks
//      (then lines, then words) into texts of at most 10 segments each.
const GSM_CHARS = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = "^{}\\[~]|€";
const SWAPS = [
  [/[•·●▪‣⁃]/g, "-"],
  [/[`‘’‚′]/g, "'"],
  [/[“”„″]/g, '"'],
  [/[–—−]/g, "-"],
  [/…/g, "..."],
  [/[   \t]/g, " "],
  [/[​‌‍⁠﻿]/g, ""],
];
const MAX_SEGS = 10;

export function smsSegments(text) {
  let gsm = true, units = 0;
  for (const ch of text) {
    if (GSM_CHARS.includes(ch)) units += 1;
    else if (GSM_EXT.includes(ch)) units += 2;
    else { gsm = false; break; }
  }
  if (!gsm) units = text.length; // UTF-16 code units, as carriers count them
  const one = gsm ? 160 : 70, per = gsm ? 153 : 67;
  return { units, gsm, segs: units === 0 ? 0 : units <= one ? 1 : Math.ceil(units / per) };
}

export function plainSms(text) {
  let t = String(text || "");
  if (smsSegments(t).gsm) return t;
  let swapped = t;
  for (const [re, to] of SWAPS) swapped = swapped.replace(re, to);
  return smsSegments(swapped).gsm ? swapped : t;
}

const fits = (t) => smsSegments(t).segs <= MAX_SEGS;

function pack(pieces, sep) {
  const out = [];
  let cur = "";
  for (const p of pieces) {
    const next = cur ? cur + sep + p : p;
    if (fits(next)) { cur = next; continue; }
    if (cur) out.push(cur);
    cur = p;
  }
  if (cur) out.push(cur);
  return out;
}

export function fitSms(text) {
  const t = plainSms(text).replace(/\n{3,}/g, "\n\n").trim();
  if (fits(t)) return [t];
  let parts = pack(t.split(/\n\n/), "\n\n");
  parts = parts.flatMap(p => fits(p) ? [p] : pack(p.split("\n"), "\n"));
  parts = parts.flatMap(p => fits(p) ? [p] : pack(p.split(" "), " "));
  return parts.map(p => p.trim()).filter(Boolean);
}
