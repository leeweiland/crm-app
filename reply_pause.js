// Pause automations + sequences when someone writes in (Lee, 2026-12-24):
// "halts email automations and sms sequences if they inbound message so we
// can respond and then wait a certain duration to start sending them again."
//
// Two switches, one at the top of the Email Automations page and one at the
// top of the SMS Sequences page (Lee: "a visual setting at the top of the
// entire email automations area (not per automation) and same for sms
// sequences"), each with its own wait: compliance settings
// replyPauseAutomations{Enabled,Hours} / replyPauseSequences{Enabled,Hours}.
//
// An inbound text or email marks the contact's last message time; a 1:1
// reply staff send while they're paused (Inbox or Gmail) moves it up, so the
// wait counts from the last message either way. While lastAt + wait is in
// the future, automation send_email steps (or sequence sms steps) that come
// due are held on the same step and go out when it ends. The contact's place
// is never moved or skipped.
//
// Not paused: enrollments tied to a booking (reminders/confirmations for a
// call they booked), "If they reply" branch texts/emails (those ARE the
// response), flows, campaigns.
//
// One small file shared by every thread: { [contactId]: { lastAt, why } }.
import { readJson, writeJson } from "./auth_backend.js";
import { getComplianceSettings } from "./integrations_backend.js";

export const REPLY_PAUSE_FILE = "crm_reply_pause.json";
const KINDS = ["automations", "sequences"];

export function getReplyPauseSettings() {
  const c = getComplianceSettings();
  return {
    automations: { enabled: !!c.replyPauseAutomationsEnabled, hours: c.replyPauseAutomationsHours },
    sequences: { enabled: !!c.replyPauseSequencesEnabled, hours: c.replyPauseSequencesHours },
  };
}

function readAll() {
  const all = readJson(REPLY_PAUSE_FILE, {});
  return all && typeof all === "object" && !Array.isArray(all) ? all : {};
}

function untilFor(entry, kind, settings) {
  const s = settings[kind];
  if (!entry?.lastAt || !s?.enabled || !(s.hours > 0)) return null;
  const t = new Date(entry.lastAt).getTime() + s.hours * 3600000;
  return t > Date.now() ? new Date(t).toISOString() : null;
}

// why: "inbound_sms" | "inbound_email" | "staff_reply". atIso: when the
// message happened (a Gmail catch-up of old mail shouldn't pause anyone).
export function noteConversation(contactId, why, atIso) {
  if (!contactId) return;
  const settings = getReplyPauseSettings();
  if (!KINDS.some(k => settings[k].enabled && settings[k].hours > 0)) return;
  try {
    const all = readAll();
    const now = Date.now();
    const maxMs = Math.max(...KINDS.map(k => (settings[k].enabled && settings[k].hours) || 0)) * 3600000;
    for (const [id, v] of Object.entries(all)) if (!v?.lastAt || new Date(v.lastAt).getTime() + maxMs <= now) delete all[id];
    const at = atIso ? Math.min(new Date(atIso).getTime() || now, now) : now;
    if (at + maxMs <= now) return;
    const prev = all[contactId];
    // Our own reply only stretches a pause their message started -- it never
    // starts one (texting a lead first shouldn't stop their sequence).
    if (why === "staff_reply" && !KINDS.some(k => untilFor(prev, k, settings))) return;
    if (!prev || new Date(prev.lastAt).getTime() < at) all[contactId] = { lastAt: new Date(at).toISOString(), why };
    writeJson(REPLY_PAUSE_FILE, all);
  } catch (e) { console.error("[reply-pause] write failed:", e.message); }
}

// kind: "automations" | "sequences". The ISO time sends resume, or null.
export function replyPauseUntil(contactId, kind) {
  if (!contactId) return null;
  const settings = getReplyPauseSettings();
  if (!settings[kind]?.enabled) return null;
  return untilFor(readAll()[contactId], kind, settings);
}

// For the chat header: resume times per kind, or null when neither is held.
export function getReplyPause(contactId) {
  if (!contactId) return null;
  const settings = getReplyPauseSettings();
  const entry = readAll()[contactId];
  const automations = untilFor(entry, "automations", settings), sequences = untilFor(entry, "sequences", settings);
  if (!automations && !sequences) return null;
  return { automations, sequences, until: [automations, sequences].filter(Boolean).sort().pop(), lastAt: entry.lastAt, why: entry.why };
}

export function clearReplyPause(contactId) {
  const all = readAll();
  if (!all[contactId]) return false;
  delete all[contactId];
  writeJson(REPLY_PAUSE_FILE, all);
  return true;
}
