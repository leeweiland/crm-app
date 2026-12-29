// Low-ticket payments belong to their order, not to a guess (Lee,
// 2026-12-29: 80 of 213 were linked to nobody and 12 to the wrong person,
// because PayPal sends no email for most card / Apple Pay / Google Pay
// payments and the matcher only knew emails and names). The order already
// holds PayPal's payment id (captureId) and the buyer's contact.
//
// match_method becomes "order:online" / "order:gym" (the PRODUCT's program,
// since that's whose ads sold it) -- processor_split.js reads it to count
// the money as low-ticket revenue. Enroll popup payment links hold the same
// two things, so they link the same way ("enroll"), as normal revenue.
import { readJson } from "./auth_backend.js";

const FILES = {
  "crm_challenge_orders.json": "online", "crm_jsk_orders.json": "online", "crm_bsp_orders.json": "online",
  "crm_hca_orders.json": "gym", "crm_ss_orders.json": "gym",
};
export const lowTicketProgram = (matchMethod) => /^order:(online|gym)$/.exec(matchMethod || "")?.[1] || null;

export function checkoutCaptures() {
  const out = [];
  for (const [file, program] of Object.entries(FILES)) {
    for (const o of readJson(file, [])) {
      if (o.captureId && o.contactId && !o.test && ["paid", "refunded"].includes(o.status)) out.push({ txn: o.captureId, contactId: o.contactId, method: `order:${program}` });
    }
  }
  // Paid counts even when the popup was cancelled afterwards (Keith Martinez's $1,600, 2026-12-14).
  for (const e of readJson("crm_enroll_payments.json", [])) {
    if (e.captureId && e.contactId && e.paidAt && !e.test) out.push({ txn: e.captureId, contactId: e.contactId, method: "enroll" });
  }
  return out;
}

// q = financials_db's query helper. Links by hand ("manual"/"unlinked") stay.
export async function linkCheckoutPayments(q, captures = checkoutCaptures()) {
  if (!captures.length) return 0;
  const args = [captures.map(c => c.txn), captures.map(c => c.contactId), captures.map(c => c.method)];
  // The checkout already logged "Purchased:" in their chat panel, so these are marked as logged.
  const paid = await q(`UPDATE payments p SET contact_id = v.cid, match_method = v.m, chat_logged_at = coalesce(p.chat_logged_at, now()), updated_at = now()
    FROM unnest($1::text[], $2::text[], $3::text[]) AS v(txn, cid, m)
    WHERE p.provider = 'paypal' AND p.txn_id = v.txn AND (coalesce(p.match_method, '') NOT IN ('manual', 'unlinked') OR p.contact_id = v.cid)
      AND (p.contact_id IS DISTINCT FROM v.cid OR p.match_method IS DISTINCT FROM v.m)
      AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = v.cid)
    RETURNING p.id`, args);
  // A refund or dispute has its own id but the same PayPal payer, and is never more than they paid.
  const back = await q(`UPDATE payments r SET contact_id = o.contact_id, match_method = o.match_method, updated_at = now()
    FROM (SELECT DISTINCT ON (raw->>'payerId') raw->>'payerId' AS payer, contact_id, match_method, amount_usd FROM payments
          WHERE kind = 'payment' AND match_method LIKE 'order:%' AND coalesce(raw->>'payerId', '') <> '' ORDER BY raw->>'payerId', amount_usd DESC) o
    WHERE r.provider = 'paypal' AND r.kind = ANY('{refund,chargeback}') AND r.raw->>'payerId' = o.payer AND abs(r.amount_usd) <= o.amount_usd
      AND coalesce(r.match_method, '') NOT IN ('manual', 'unlinked') AND r.match_method IS DISTINCT FROM o.match_method
    RETURNING r.id`, []);
  return paid.length + back.length;
}
