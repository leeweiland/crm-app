// Order-box autosave (Lee, 2026-12-25): the sales page and the checkout save
// the email / phone as soon as they're filled in, not only when the button is
// clicked. The browser holds the row's private token and keeps updating the
// same row, so one visitor = one lead = one contact, and the checkout fills
// itself in from it. Shared by challenge_backend.js and product_funnel.js.
import { randomBytes } from "crypto";
import { readJson, writeJson } from "./auth_backend.js";
import { findBuyerContact, getContactById, updateContactById } from "./contacts_db.js";

const DAY = 86400000;
export const LEAD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const digits = p => String(p || "").replace(/\D/g, "");
const hasAdTags = a => !!(a && (a.h_ad_id || a.utm_content || a.fbclid || a.gclid));

// lead: { first, last, email, phone, attr } already cleaned. full = the button
// was clicked (or name + email typed on the checkout). Returns the saved row,
// and mine = false when the row belongs to someone this browser can't prove it
// is (same email, no token): never hand that row's token back.
export function saveOrderBoxLead({ file, token, lead, full, attach, sync, field, tag }) {
  const leads = readJson(file, []);
  const now = new Date().toISOString();
  const age = l => Date.now() - Date.parse(l.at);
  let row = /^[a-f0-9]{32}$/.test(token || "") ? leads.find(l => l.token === token && !l.recovery && age(l) < 8 * DAY) : null;
  // A different email is a correction only on a fresh, unfinished row.
  if (row && lead.email && row.email && row.email !== lead.email && !(row.partial && age(row) < DAY)) row = null;
  let mine = true;
  if (!row && !full && lead.email) {
    row = leads.find(l => l.email === lead.email && !l.recovery && age(l) < DAY) || null;
    mine = !row;
  }
  if (row && !mine) {
    let touched = false;
    for (const k of ["first", "last", "phone"]) if (lead[k] && !row[k]) { row[k] = lead[k]; touched = true; }
    if (!hasAdTags(row.attr) && hasAdTags(lead.attr)) { row.attr = { ...(row.attr || {}), ...lead.attr }; touched = true; }
    if (touched) writeJson(file, leads.slice(-20000));
    return { row, mine };
  }
  const oldEmail = row?.email || "";
  if (!row) {
    row = { token: randomBytes(16).toString("hex"), first: "", last: "", phone: "", email: "", attr: {}, at: now, ...(full ? {} : { partial: true }) };
    leads.push(row);
  }
  for (const k of ["first", "last", "phone", "email"]) if (lead[k]) row[k] = lead[k];
  if (hasAdTags(lead.attr) || !hasAdTags(row.attr)) row.attr = { ...(row.attr || {}), ...lead.attr };
  if (full) delete row.partial;
  try {
    const own = row.ownContact && row.contactId ? getContactById(row.contactId) : null;
    if (own) {
      // This row created the contact, so a corrected typo is fixed on it
      // instead of leaving a second contact behind.
      const other = oldEmail !== row.email && row.email ? findBuyerContact(row.email, "") : null;
      if (other && other.id !== own.id) { row.contactId = attach(row); row.ownContact = false; }
      else sync(updateContactById(own.id, c => {
        const cf = { ...(c.customFields || {}) };
        if (full && /^Typed /.test(cf[field] || "")) cf[field] = `Started checkout ${row.at.slice(0, 10)} (not paid)`;
        return { ...c, first: row.first || c.first, last: row.last || c.last, phone: row.phone || c.phone, email: row.email || c.email, customFields: cf, updatedAt: now };
      }));
    } else {
      const known = findBuyerContact(row.email, row.phone);
      row.contactId = attach(row);
      row.ownContact = !known;
    }
  } catch (e) { console.error(tag, "lead contact failed:", e.message); }
  writeJson(file, leads.slice(-20000));
  return { row, mine };
}

// POST body -> { lead } or { error }. An autosave needs a full email or phone.
export function cleanPartial(body) {
  const email = String(body.email || "").trim().toLowerCase();
  const lead = {
    first: String(body.first || "").trim().slice(0, 60), last: String(body.last || "").trim().slice(0, 60),
    email: LEAD_EMAIL_RE.test(email) && email.length <= 200 ? email : "",
    phone: digits(body.phone).length >= 10 ? String(body.phone).trim().slice(0, 30) : "",
  };
  return lead.email || lead.phone ? { lead } : { error: "Nothing to save yet." };
}
