import { getContactById, updateContactByField } from "./contacts_db.js";
import { getContactMessages } from "./message_index.js";
import { getComplianceSettings, getTwilioSettings } from "./integrations_backend.js";
import { getConvoMeta, setConvoMeta } from "./conversation_meta.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { appendToBlacklistSheet } from "./blacklist_sheet.js";
import { logMessage } from "./message_log.js";
import { pauseForBlacklist } from "./blacklist_pause.js";
import { isUnsubscribeReply } from "./unsub_reply.js";
import { refundAgentOwns } from "./refund_cases.js";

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

// SMS-only: STOP is a carrier-compliance keyword and only ever implies SMS
// opt-out, never email -- email opt-out only ever happens via an explicit
// unsubscribe-link click.
//
// Sets ONLY smsOptOut, never contact.status. Deliberately keeping these
// separate: status is a sales-pipeline stage (POTENTIAL/APPLICATION/
// BOOKED/ENROLLED/etc), and someone who is genuinely ENROLLED (or BOOKED,
// or mid-APPLICATION) can still text STOP just to stop receiving texts --
// that must suppress SMS, not silently erase their real pipeline stage by
// overwriting it with "STOP". Confirmed live: this used to also set
// contact.status = "STOP", and a live audit of imported Close leads found
// real ENROLLED/APPLICATION/BOOKED people whose status had been clobbered
// this way, with no way to recover what it used to be. smsOptOut is the
// one and only source of truth for "don't text this person" now (there is
// no STOP pipeline status any more; applyStatusOptOut below only reacts to
// BLACKLIST).
//
// Always re-derives from the contact's chronologically LATEST inbound SMS
// in the full log, rather than trusting whichever single message triggered
// the call -- someone who said STOP once but kept replying normally
// afterward (i.e. their most recent message ISN'T a stop keyword) must
// never get retroactively suppressed just because "stop" appears somewhere
// in their history. Only ever ADDS the suppression, never removes it --
// un-suppressing a contact stays a deliberate human decision.
// Called after logging a live inbound SMS (Twilio webhook) and after a
// Close history import merges a contact's SMS activity, so both a live
// "STOP" reply and one they already sent before this CRM existed get caught.
export function recheckStopStatus(contactId) {
  if (!contactId) return false;
  const settings = getComplianceSettings();
  if (!settings.stopKeywordsEnabled) return false;

  // getContactMessages reads this ONE contact's own small per-contact file
  // (message_index.js), never the main log -- that used to be
  // readJson(MESSAGE_LOG_FILE, []), a full parse of a file that has grown
  // past 12GB, run on EVERY single inbound SMS this whole app receives.
  // Confirmed live (2026-09-05) as the actual cause of the app freezing
  // repeatedly all night: container memory metrics peaked at 20.5GB against
  // a 24GB limit while CPU stayed nowhere near its own limit, which is
  // exactly what loading a file this size into memory over and over,
  // concurrently, on ordinary incoming-text traffic looks like -- not a
  // scheduler job (already ruled out by disabling the whole scheduler and
  // the freezes continuing) and not CPU-bound at all.
  const latestInbound = getContactMessages(contactId)
    .filter(m => m.channel === "sms" && m.direction === "inbound")
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  if (!latestInbound || !isStopKeyword(latestInbound.body || latestInbound.bodyPreview, settings.stopKeywords, settings.stopContainsKeywords)) return false;

  const contact = getContactById(contactId);
  if (!contact) return false;
  // Already opted out and texting STOP again: still leaves the Inbox.
  if (contact.smsOptOut) { if (!getConvoMeta(contactId)?.hidden) setConvoMeta(contactId, { hidden: true }); return false; }
  const updated = updateContactByField("id", contactId, c => {
    c.smsOptOut = true;
    c.updatedAt = new Date().toISOString();
    return c;
  });
  // Keep the SQLite copy (Inbox, filters) in step with the main DB.
  if (updated) { try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); } }
  // A suppressed contact has nothing left to action in the Inbox -- get
  // their thread out of the main list the same way a real STOP reply
  // would in any texting platform. Hidden (not archived): STOP is
  // reversible -- see checkAutoTriggers below, which un-hides a contact
  // the moment they send a genuine, non-keyword reply. Archived has no
  // such reversal path anywhere in the app, which would have left a
  // recovered STOP silently stuck out of the main list forever.
  setConvoMeta(contactId, { hidden: true });
  return true;
}

// Opt-in automation (Settings -> Opt Out, or the matching toggle inline on
// Reporting's Email/SMS Failed cards -- same setting, either place flips
// it): when a send genuinely fails, stop sending that channel to this
// contact going forward. Off by default -- a failure is often transient
// (a full inbox, a carrier hiccup), not proof the address/number is dead,
// so this is opt-in rather than automatic. Only ever ADDS the
// suppression, same "never auto-un-suppress" rule as recheckStopStatus
// above -- a human decides to undo it, this never will.
// Called from message_log.js's two places a message's status becomes
// "failed" (logMessage for an immediate send failure, and
// updateMessageStatusByProviderId for a later delivery-webhook failure) --
// the one channel-agnostic choke point both paths already go through.
// Twilio error codes that are about the RECIPIENT's number -- the only SMS
// failures that justify an auto opt-out. Everything else (30019 content too
// long, 30007 carrier spam filter, 30034 A2P registration, 30001/30002
// account/queue, 30022/30023 throughput caps, ...) is our message or our
// account, and opting the contact out for it is wrong: confirmed live
// 2026-11-13, a 1,281-character reply (20 segments, Twilio 30019) opted a
// brand-new gym student out of texts.
// 30003 ("unreachable handset") left out 2026-12-06 (Lee): it usually just
// means the phone was off or had no signal -- Mark Galbreath, a working AT&T
// cell that got a text the day before, was opted out by one 30003.
const SMS_RECIPIENT_SIDE_CODES = new Set(["21211", "21610", "21614", "30004", "30005", "30006"]);
async function twilioErrorCode(sid) {
  const { accountSid, authToken } = getTwilioSettings();
  if (!sid || !accountSid || !authToken) return null;
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages/${encodeURIComponent(sid)}.json`, {
    headers: { Authorization: "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64") },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j.error_code != null ? String(j.error_code) : null;
}

export async function maybeAutoOptOutOnFailedSend(contactId, channel, info = {}) {
  if (!contactId || (channel !== "email" && channel !== "sms")) return;
  const settings = getComplianceSettings();
  const field = channel === "email" ? "emailOptOut" : "smsOptOut";
  if (channel === "email" && !settings.autoOptOutFailedEmail) return;
  if (channel === "sms" && !settings.autoOptOutFailedSms) return;
  // A Twilio delivery failure (it has a message SID): ask Twilio why, keep
  // the reason on the message (the staff failed-send banner shows it), and
  // only opt out when the number itself is the problem. No code / lookup
  // failed -> don't opt out (texting a dead number once more is cheaper
  // than silencing a real person).
  if (channel === "sms" && info.providerMessageId) {
    let code = null;
    try { code = await twilioErrorCode(info.providerMessageId); } catch (e) { console.error("[compliance] Twilio error lookup failed:", e.message); }
    if (code && info.messageId) {
      try { const mdb = await import("./messages_db.js"); if (mdb.MESSAGES_PG) mdb.updateMessageFields(info.messageId, { failReason: `Twilio ${code}` }); } catch (e) { console.error("[compliance] failReason save failed:", e.message); }
    }
    if (!code || !SMS_RECIPIENT_SIDE_CODES.has(code)) {
      console.log(`[compliance] SMS failed (Twilio ${code || "no code"}) -- not opting out ${contactId}`);
      return;
    }
  }
  const contact = getContactById(contactId);
  if (!contact || contact[field]) return;
  const updated = updateContactByField("id", contactId, c => {
    c[field] = true;
    c.updatedAt = new Date().toISOString();
    return c;
  });
  try { syncContactFields(updated.id, updated); } catch (e) { console.error("[compliance] sqlite sync failed:", e.message); }
}

// The exact status label used across the app for the permanent-opt-out
// pipeline stage. Status labels are freely editable text, not stable ids,
// so anything that checks a status BY STRING has to track a rename by
// hand -- this constant is the one place that string lives, so a future
// rename only has to happen here. (This label was found live-renamed to
// "BAD FIT / BLACKLIST" on 561 contacts with none of this string-matching
// code updated to follow -- see the 2026-09-01 status-rename cleanup that
// renamed the status definition and those 561 contacts back to plain
// "BLACKLIST" to match this code, rather than the other way around.)
export const BLACKLIST_STATUS_LABEL = "BLACKLIST";

// Fire-and-forget: the status change that triggered this must never wait on
// (or fail because of) a Google Sheets round trip. Works from a snapshot of
// the contact's identity fields since the caller's object keeps mutating.
// The outcome -- added, already listed, or WHY it couldn't be (link not
// shared with the CRM's Google account, etc.) -- lands in the contact's own
// thread, so a silently broken sheet link shows up on the very first
// blacklisting instead of never.
function queueBlacklistSheetAdd(contact, sheetUrl) {
  const snapshot = { id: contact.id, first: contact.first, last: contact.last, email: contact.email, phone: contact.phone, programType: contact.programType };
  (async () => {
    const result = await appendToBlacklistSheet(sheetUrl, snapshot);
    const detail = result.ok
      ? (result.skipped ? `Already on the Blacklist sheet (tab "${result.tab}") -- not added again.` : `Added to the Blacklist sheet (tab "${result.tab}", row ${result.row}).`)
      : `Could not add to the Blacklist sheet: ${result.error}`;
    if (!result.ok) console.error(`[blacklist-sheet] ${snapshot.id}: ${result.error}`);
    logMessage({
      channel: "activity", direction: "inbound", contactId: snapshot.id,
      sourceType: "blacklist_sheet", sourceId: null,
      subject: result.ok ? (result.skipped ? "Already on Blacklist sheet" : "Added to Blacklist sheet") : "Blacklist sheet: could not add",
      body: detail, bodyPreview: detail, status: "received",
    });
  })().catch(e => console.error("[blacklist-sheet] unexpected failure:", e.message));
}

// Applied whenever a contact's status is being set to the blacklist status,
// from any path (manual status dropdown, the Inbox's Blacklist context-menu
// action, a Flow's add/update-contact step, the trigger-word auto-blacklist
// below). Mutates the in-memory contact only -- the caller already owns the
// writeJson(CONTACTS_FILE, ...) for this edit -- but does update the
// conversation directly, since that's a separate file.
//
// BLACKLIST is the only status this reacts to: there used to be a STOP
// pipeline status handled here too (SMS-only opt-out), but it no longer
// exists in Settings -> Statuses, and a STOP text reply is handled purely by
// the stop-keyword path (recheckStopStatus above), independent of status.
//
// Hides the conversation (not archive it) -- same bucket the Inbox sidebar's
// "Hidden" filter already shows, so there's one single place to review every
// quarantined contact rather than splitting them across Hidden and
// Archived. Their sequences and automations pause on the step they're on.
// Nothing automated reverses it; a status change to anything else does
// (liftBlacklist below + blacklist_restore.js).
export function applyStatusOptOut(contact) {
  const settings = getComplianceSettings();
  if (contact.status !== BLACKLIST_STATUS_LABEL) return;
  // Independent of the opt-out toggle below -- the team's Blacklist sheet is
  // a separate list they maintain, and a blacklisted contact belongs on it
  // whether or not auto opt-out is switched on.
  if (settings.blacklistSheetUrl) queueBlacklistSheetAdd(contact, settings.blacklistSheetUrl);
  if (!settings.blacklistAutoOptOut) return;
  contact.blacklistPrev = { smsOptOut: !!contact.smsOptOut, emailOptOut: !!contact.emailOptOut, at: new Date().toISOString() };
  contact.smsOptOut = true;
  contact.emailOptOut = true;
  setConvoMeta(contact.id, { hidden: true });
  try { pauseForBlacklist(contact.id); } catch (e) { console.error("[blacklist] pausing sequences failed:", e.message); }
}

// BLACKLIST -> any other status: puts texts, emails and the conversation back
// the way they were. An opt-out that was their own (a STOP text, unsubscribe,
// bounce/complaint, or already set before the blacklist) stays. Mutates the
// in-memory contact like applyStatusOptOut; the caller then runs
// blacklist_restore.js's afterBlacklistLift for the sheet and sequences.
export function liftBlacklist(contact) {
  const settings = getComplianceSettings();
  const prev = contact.blacklistPrev;
  const lastText = getContactMessages(contact.id)
    .filter(m => m.channel === "sms" && m.direction === "inbound")
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  const saidStop = !!(settings.stopKeywordsEnabled && lastText && isStopKeyword(lastText.body || lastText.bodyPreview, settings.stopKeywords, settings.stopContainsKeywords));
  contact.smsOptOut = !!prev?.smsOptOut || saidStop;
  contact.emailOptOut = !!prev?.emailOptOut || !!contact.emailUnsubscribedAt || !!contact.emailSuppressedReason;
  contact.blacklistPrev = null; // not delete: flows save with Object.assign
  if (!saidStop) setConvoMeta(contact.id, { hidden: false });
}

// A reply CONTAINING (not being exactly) one of these words moves the
// contact straight to the blacklist status -- same effect a human
// blacklisting them manually has, via applyStatusOptOut: both channels
// opted out, hidden, no reverse trigger, ever. Deliberately NOT the same
// whole-message-only check isStopKeyword uses for the carrier-compliance
// STOP keywords above -- those are reserved single-word replies by
// convention (real carriers require an exact match there), but someone
// texting something hostile/abusive rarely sends ONLY that word on its
// own, so requiring an exact match here meant this essentially never
// fired in practice. Previously two separate lists (a reversible "hide"
// action and a permanent "blacklist" action) -- merged into one, always
// permanent, since a message containing one of these words doesn't need
// a softer, reversible response.
export function containsTriggerWord(text, keywords) {
  const cleaned = String(text || "").toLowerCase();
  if (!cleaned) return false;
  return keywords.some(k => {
    const kw = String(k).trim().toLowerCase();
    return kw && cleaned.includes(kw);
  });
}
// Called once per inbound SMS, right alongside recheckStopStatus (reads
// the per-contact message file, not the full multi-GB log recheckStopStatus
// reads -- see message_index.js's own comment on why that split exists).
//
// Also owns the STOP reversal: a contact hidden by a prior STOP reply
// (recheckStopStatus above) re-surfaces in the sidebar the moment they
// send a genuine reply that isn't itself a STOP/trigger keyword -- texting
// again at all counts as "re-opting in" for VISIBILITY. This does NOT
// touch smsOptOut (a carrier-compliance flag that only recheckStopStatus
// owns) or contact.status -- purely un-hides the conversation so a human
// sees the new message instead of it sitting quietly in the Hidden tab.
// BLACKLIST never reverses this way, by design -- see applyStatusOptOut's
// own comment on that being permanent, no reverse trigger, ever.
// Same effect as a human picking BLACKLIST in the status dropdown: status
// set, applyStatusOptOut runs (opt-outs/hide per Settings), sidebar synced.
// Shared by the SMS trigger-word path below and an AI agent's [[BLACKLIST]]
// marker (ai_agents_backend.js).
export function blacklistContact(contactId) {
  const contact = getContactById(contactId);
  if (!contact || contact.status === BLACKLIST_STATUS_LABEL) return;
  const updated = updateContactByField("id", contactId, c => {
    c.status = BLACKLIST_STATUS_LABEL;
    c.updatedAt = new Date().toISOString();
    applyStatusOptOut(c);
    return c;
  });
  // Status changed but this doesn't go through contacts_backend.js's
  // PATCH handler (the usual place that syncs a status change to the
  // sidebar's SQLite snapshot) -- without this, the Blacklist filter
  // tab and every other view keeps showing the OLD status until
  // something else happens to touch this contact. Confirmed live:
  // this was silently missing and the filter tab stayed empty.
  try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }
}

// The email version of the trigger-word check. `text` is only what they typed
// (the quoted copy of our email already cut off by the caller). Their own name,
// email addresses and links are dropped first, so a "Heidi Hancock" signature
// can't match a trigger word.
export function checkEmailTriggers(contactId, text) {
  const contact = contactId && getContactById(contactId);
  if (!contact || !emailHasTriggerWord(contact, text)) return false;
  blacklistContact(contactId);
  return true;
}
export function emailHasTriggerWord(contact, text) {
  const settings = getComplianceSettings();
  if (!settings.emailTriggerKeywordsEnabled || !settings.emailTriggerKeywords.length) return false;
  let t = String(text || "").toLowerCase().replace(/\S+@\S+|https?:\/\/\S+|www\.\S+/g, " ");
  for (const n of [contact.first, contact.last]) {
    const name = String(n || "").trim().toLowerCase();
    if (name.length > 2 && !settings.emailTriggerKeywords.includes(name)) t = t.split(name).join(" ");
  }
  return containsTriggerWord(t, settings.emailTriggerKeywords);
}
// An email reply asking off the emails: email opted out and the conversation
// hidden, the same as a STOP text (Lee, 2026-12-29). "Stop texting me" sent by
// email opts out texts instead. ENROLLED students are left for a person to
// read. Status is never touched. Returns true when it was one.
export function isEmailUnsub(contact, text) {
  const s = getComplianceSettings();
  return !!(s.emailUnsubRepliesEnabled && contact && contact.status !== "ENROLLED" && isUnsubscribeReply(text, s.emailUnsubPhrases));
}
export function checkEmailUnsub(contactId, text) {
  const contact = contactId && getContactById(contactId);
  if (!isEmailUnsub(contact, text)) return false;
  const textsOnly = /\btext(s|ing)?\b/i.test(text) && !/e-?mail/i.test(text);
  if (textsOnly ? !contact.smsOptOut : !contact.emailOptOut) {
    const now = new Date().toISOString();
    const updated = updateContactByField("id", contactId, c => {
      if (textsOnly) c.smsOptOut = true;
      else { c.emailOptOut = true; c.emailUnsubscribedAt = now; }
      c.updatedAt = now;
      return c;
    });
    if (updated) { try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); } }
  }
  setConvoMeta(contactId, { hidden: true });
  return true;
}
// A real email from someone hidden by a stop/unsub puts them back in the
// Inbox, same as a real text does (checkAutoTriggers). Never BLACKLIST.
export function unhideOnRealEmail(contactId) {
  const contact = getContactById(contactId);
  if (!contact || contact.status === BLACKLIST_STATUS_LABEL) return;
  if (getConvoMeta(contactId)?.hidden && !refundAgentOwns(contactId)) setConvoMeta(contactId, { hidden: false }); // Coach Michael places his own chats
}
// Does this inbound message stay off phones? (Settings > Opt Out)
export function optOutPushOff(contact, text, channel) {
  const s = getComplianceSettings();
  if (!s.muteOptOutPushes) return false;
  if (contact?.status === BLACKLIST_STATUS_LABEL) return true;
  if (channel === "email") return !!contact && (isEmailUnsub(contact, text) || emailHasTriggerWord(contact, text));
  return (s.stopKeywordsEnabled && isStopKeyword(text, s.stopKeywords, s.stopContainsKeywords)) || smsHasTriggerWord(text);
}
export function smsHasTriggerWord(text) {
  const s = getComplianceSettings();
  return !!(s.triggerKeywordsEnabled && s.triggerKeywords.length && containsTriggerWord(text, s.triggerKeywords));
}

export function checkAutoTriggers(contactId) {
  if (!contactId) return;
  const settings = getComplianceSettings();
  const latestInbound = getContactMessages(contactId)
    .filter(m => m.channel === "sms" && m.direction === "inbound")
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  if (!latestInbound) return;
  const body = latestInbound.body || latestInbound.bodyPreview;
  const isBlacklistTrigger = !!(settings.triggerKeywordsEnabled && settings.triggerKeywords.length && containsTriggerWord(body, settings.triggerKeywords));

  const contact = getContactById(contactId);
  if (!contact) return;

  if (isBlacklistTrigger) {
    blacklistContact(contactId);
    return;
  }

  const isStopTrigger = !!(settings.stopKeywordsEnabled && isStopKeyword(body, settings.stopKeywords, settings.stopContainsKeywords));
  if (!isStopTrigger && contact.status !== BLACKLIST_STATUS_LABEL) {
    const meta = getConvoMeta(contactId);
    if (meta?.hidden && !refundAgentOwns(contactId)) setConvoMeta(contactId, { hidden: false });
  }
}
