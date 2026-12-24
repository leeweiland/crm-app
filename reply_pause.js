// Pause when they reply (Lee, 2026-12-24): "halts email automations and sms
// sequences if they inbound message so we can respond and then wait a
// certain duration to start sending them again." Set per automation and per
// sequence (Lee: "put that pause bar inside each automation and sequence
// ... make them all switched off"): automation.replyPause /
// workflow.replyPause = { enabled, hours }, off unless switched on.
//
// Every inbound text/email is recorded per contact, and so is every 1:1
// reply staff send (Inbox or Gmail). For an automation with an H-hour wait,
// their message holds it until message + H; a reply of ours sent while it's
// held pushes that out to reply + H (a reply of ours never starts a hold).
// Held sends stay on the same step and go out when it ends.
//
// One small file shared by every thread: { [contactId]: [{ t, why }] }
// (last 30 events, 90 days).
import { readJson, writeJson } from "./auth_backend.js";

export const REPLY_PAUSE_FILE = "crm_reply_pause.json";
const KEEP_MS = 90 * 24 * 3600e3;

function readAll() {
  const all = readJson(REPLY_PAUSE_FILE, {});
  return all && typeof all === "object" && !Array.isArray(all) ? all : {};
}
const eventsOf = (v) => Array.isArray(v) ? v : v?.lastAt ? [{ t: new Date(v.lastAt).getTime(), why: v.why }] : [];

// The cut-off for one H-hour hold from a contact's events (ms), 0 if none.
function holdEnd(events, hours) {
  let until = 0;
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.why !== "staff_reply") until = Math.max(until, e.t + hours * 3600e3);
    else if (e.t < until) until = Math.max(until, e.t + hours * 3600e3);
  }
  return until;
}

// why: "inbound_sms" | "inbound_email" | "staff_reply". atIso: when the
// message happened (a Gmail catch-up of old mail sorts into place).
export function noteConversation(contactId, why, atIso) {
  if (!contactId) return;
  try {
    const all = readAll();
    const now = Date.now();
    const t = atIso ? Math.min(new Date(atIso).getTime() || now, now) : now;
    if (t < now - KEEP_MS) return;
    const prev = eventsOf(all[contactId]).filter(e => e.t > now - KEEP_MS);
    // Our own reply is only worth keeping after something of theirs.
    if (why === "staff_reply" && !prev.some(e => e.why !== "staff_reply")) return;
    if (prev.some(e => e.t === t && e.why === why)) return;
    all[contactId] = [...prev, { t, why }].sort((a, b) => a.t - b.t).slice(-30);
    for (const [id, v] of Object.entries(all)) if (!eventsOf(v).some(e => e.t > now - KEEP_MS)) delete all[id];
    writeJson(REPLY_PAUSE_FILE, all);
  } catch (e) { console.error("[reply-pause] write failed:", e.message); }
}

// item: the automation or sequence. The ISO time its sends resume for this
// contact, or null when it isn't held (or its switch is off).
export function replyPauseUntil(contactId, item) {
  const rp = item?.replyPause;
  if (!contactId || !rp?.enabled || !(Number(rp.hours) > 0)) return null;
  const end = holdEnd(eventsOf(readAll()[contactId]), Number(rp.hours));
  return end > Date.now() ? new Date(end).toISOString() : null;
}

// For the chat header: the latest resume time over every automation /
// sequence with the switch on, or null.
export function getReplyPause(contactId, items = []) {
  if (!contactId) return null;
  const events = eventsOf(readAll()[contactId]);
  if (!events.length) return null;
  const hours = [...new Set(items.filter(i => i?.replyPause?.enabled && Number(i.replyPause.hours) > 0).map(i => Number(i.replyPause.hours)))];
  const end = Math.max(0, ...hours.map(h => holdEnd(events, h)));
  return end > Date.now() ? { until: new Date(end).toISOString() } : null;
}

export function clearReplyPause(contactId) {
  const all = readAll();
  if (!all[contactId]) return false;
  delete all[contactId];
  writeJson(REPLY_PAUSE_FILE, all);
  return true;
}

// PATCH body value -> stored value (null clears).
export function cleanReplyPause(v) {
  if (!v || typeof v !== "object") return null;
  const hours = Number(v.hours);
  return { enabled: !!v.enabled, hours: hours > 0 && hours <= 2160 ? hours : 48 };
}
