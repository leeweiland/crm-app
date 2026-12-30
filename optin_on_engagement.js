import { isGymAppForm } from "./refs.js";
import { getContactById, updateContactById } from "./contacts_db.js";
import { syncContactFields } from "./sqlite_inbox.js";

// Lee, 2026-11-30: "if people book a call or fill out a gym app, you have to
// remove the email opt out and sms opt out". Booking a call / applying is the
// person asking us to contact them, so an old unsubscribe or STOP no longer
// applies. Mutates the contact in place; returns true if anything changed.
//
// Left alone on purpose:
// - BLACKLIST contacts (the team quarantined them; applyAdvancingStatus keeps
//   them BLACKLIST too).
// - An email that SES bounced or got a complaint on (emailSuppressedReason):
//   mailing it again hurts sender reputation. SMS still opens back up.
export function clearOptOutsOnEngagement(contact) {
  if (!contact || contact.status === "BLACKLIST") return false;
  let changed = false;
  if (contact.smsOptOut) { contact.smsOptOut = false; changed = true; }
  if (contact.emailOptOut && !contact.emailSuppressedReason) {
    contact.emailOptOut = false;
    contact.emailUnsubscribedAt = null;
    changed = true;
  }
  return changed;
}

// Lee, 2026-12-19: "if people re-opt in, then the optout for email and sms
// should reset. except for blacklisters." Opting in = submitting an opt-in or
// CRM form, the order box, or paying. Each channel resets only when they gave
// it this time: an email resets email; a phone resets SMS, and only when it is
// the number we text (a STOP on an old number isn't undone by a new one).
// Same exceptions as above (BLACKLIST, bounced/complained email). Mutates in
// place; returns true if anything changed.
const last10 = p => String(p || "").replace(/\D/g, "").slice(-10);
export function clearOptOutsOnOptIn(contact, { email, phone } = {}) {
  if (!contact || contact.status === "BLACKLIST") return false;
  let changed = false;
  if (phone && contact.smsOptOut && last10(phone).length >= 7 && last10(phone) === last10(contact.phone)) { contact.smsOptOut = false; changed = true; }
  if (email && contact.emailOptOut && !contact.emailSuppressedReason) {
    contact.emailOptOut = false;
    contact.emailUnsubscribedAt = null;
    changed = true;
  }
  return changed;
}
// Same, for callers that only hold the contact's id. Writes only on a change,
// and never throws: a lead or a paid order must go through regardless.
export function resetOptOutsForOptIn(contactId, given) {
  try {
    const c = contactId && getContactById(contactId);
    if (!c || !clearOptOutsOnOptIn({ ...c }, given)) return false;
    const updated = updateContactById(contactId, x => { if (clearOptOutsOnOptIn(x, given)) x.updatedAt = new Date().toISOString(); return x; });
    if (updated) syncContactFields(updated.id, updated);
    return true;
  } catch (e) { console.error("[opt-in] opt-out reset failed:", e.message); return false; }
}

// Gym application forms by name ("2 GYM APP", "3 GYM APP & BOOKING",
// "3 GYM APPLICATION"); any form with a calendar step is a booking.
export function formClearsOptOuts(form) {
  if (!form) return false;
  if (isGymAppForm(form)) return true; // by ID once found (refs.js)
  return (form.fields || []).some(f => f.type === "calendar" && f.eventTypeSlug);
}
