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

// Gym application forms by name ("2 GYM APP", "3 GYM APP & BOOKING",
// "3 GYM APPLICATION"); any form with a calendar step is a booking.
export function formClearsOptOuts(form) {
  if (!form) return false;
  if (/\bGYM\s+APP/i.test(form.name || "")) return true;
  return (form.fields || []).some(f => f.type === "calendar" && f.eventTypeSlug);
}
