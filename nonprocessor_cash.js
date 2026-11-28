// Non-processor cash (Lee, 2026-11-27): money ENTERED on CALLS TRACKING that
// never reaches a synced processor (PayPal / Wise / Kurv / SwipeSimple) --
// Zelle, bank transfer, Venmo, Melio, Stripe, Shopify, cash. Shown under
// "Cash Collected (processors)" so Processors + Non-Processors is the whole
// take, with the new-business part (new enrollments only) beside it.
//
// A row counts as non-processor when:
//   - its Payment column names a method the processors don't sync, or
//   - Payment is blank / NA (the RENEWALS & PAYOFFS and TRAVEL tabs have no
//     Payment column at all) AND no processor payment shows up for that
//     person within 15 days of the row's date -- same contact, or for a row
//     we can't link to a contact, an unmatched payment of the same amount.
// Never double-counts something the processors already have.
import { contactsPool } from "./contacts_db.js";
import { paymentsWithHistory } from "./financials_db.js";

const WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const PROCESSOR_RX = /paypal|wise|kurv|swipe ?simple|card/i;
const UNKNOWN_RX = /^(|na|n\/a|none|-)$/i;

async function contactIdsFor(rows) {
  const keys = new Set();
  for (const r of rows) {
    if (r.email) keys.add("e:" + r.email.toLowerCase());
    const p = String(r.phone || "").replace(/\D/g, "").slice(-10);
    if (p.length === 10) keys.add("p:" + p);
  }
  const byKey = new Map();
  if (keys.size) {
    const res = await contactsPool.query(
      `SELECT id, contact_identity_keys(email, phone, extra) AS keys FROM contacts WHERE contact_identity_keys(email, phone, extra) && $1::text[]`, [[...keys]]);
    for (const c of res.rows) for (const k of c.keys || []) if (keys.has(k) && !byKey.has(k)) byKey.set(k, c.id);
  }
  return rows.map(r => {
    const p = String(r.phone || "").replace(/\D/g, "").slice(-10);
    return (r.email && byKey.get("e:" + r.email.toLowerCase())) || (p.length === 10 && byKey.get("p:" + p)) || null;
  });
}

// data = callsTrackingRows(); start/end = "YYYY-MM-DD"; startMs/endMs = the
// same range as Anchorage-day millisecond bounds.
export async function nonProcessorEntered(data, start, end, startMs, endMs) {
  const entered = [];
  for (const program of ["online", "gym"]) {
    const p = data[program] || {};
    for (const [list, isNew] of [[p.closes, true], [p.renew, false], [p.travel, false]]) {
      for (const r of list || []) if (r.d >= start && r.d <= end && r.amt) entered.push({ ...r, program, isNew });
    }
  }
  const out = { online: { total: 0, new: 0 }, gym: { total: 0, new: 0 }, combined: { total: 0, new: 0 }, rows: [] };
  if (!entered.length) return out;
  const unknown = entered.filter(r => UNKNOWN_RX.test(String(r.payment || "").trim()));
  const ids = await contactIdsFor(unknown);
  unknown.forEach((r, i) => { r.contactId = ids[i]; });
  const pays = unknown.length ? await paymentsWithHistory(startMs - WINDOW_MS, endMs + WINDOW_MS) : [];
  const used = new Set();
  for (const r of entered) {
    const label = String(r.payment || "").trim();
    if (PROCESSOR_RX.test(label)) continue; // the processors have it
    if (UNKNOWN_RX.test(label)) {
      const ms = Date.parse(r.d + "T12:00:00Z");
      const near = (x) => Math.abs(Number(x.ms) - ms) <= WINDOW_MS;
      const hit = r.contactId
        ? pays.find(x => x.contact_id === r.contactId && near(x))
        : pays.findIndex((x, i) => !used.has(i) && !x.contact_id && near(x) && Math.abs((Number(x.usd) || 0) - r.amt) <= 1);
      if (r.contactId ? hit : hit >= 0) { if (!r.contactId) used.add(hit); continue; }
    }
    const seg = out[r.program];
    seg.total += r.amt; out.combined.total += r.amt;
    if (r.isNew) { seg.new += r.amt; out.combined.new += r.amt; }
    out.rows.push({ d: r.d, program: r.program, first: r.first, last: r.last, amt: r.amt, payment: label || "(blank)", isNew: r.isNew });
  }
  return out;
}
