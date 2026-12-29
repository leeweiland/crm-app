// Processor cash split into new business vs renewals vs travel (Lee,
// 2026-11-27): "True ROAS" used ALL processor cash, which mixes renewals in
// and is really a processor-verified MAR. Now:
//   True ROAS = processor cash from NEW business / ad spend
//   True MAR  = all processor cash / ad spend
//
// Each payment is credited to the enrollment block it falls in, from the
// paying contact's enrollmentHistory (contacts.extra): the latest new /
// renewal / travel entry dated on or before the payment (+3 days, since the
// popup is often filled in after the charge). Payment-plan installments land
// in the block they pay off. A payment before any logged block belongs to
// the first block; a contact with no history at all counts as new business
// (first-time buyers: low-ticket products, unlogged sales). Payments with no
// matched contact can't be classified and are left out of "new" (the report
// shows them on their own line). A low-ticket order is always new business,
// under the program of the product it bought (Lee, 2026-12-29).
import { paymentsWithHistory } from "./financials_db.js";
import { lowTicketProgram } from "./low_ticket_cash.js";

const SLACK_MS = 3 * 24 * 60 * 60 * 1000;
function kindOf(k) {
  if (k === "new" || k === "enrollment") return "new";
  if (k === "renewal") return "renewal";
  if (k === "travel") return "travel";
  return null; // hold / payment rows don't open a block
}
function entryMs(e) {
  for (const v of [e.enrolledOn, e.start, e.at]) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}
export function classifyPayment(paymentMs, history) {
  const blocks = (Array.isArray(history) ? history : [])
    .map(e => ({ k: kindOf(e?.kind), ms: entryMs(e || {}) }))
    .filter(b => b.k && b.ms != null)
    .sort((a, b) => a.ms - b.ms);
  if (!blocks.length) return "new";
  let cur = null;
  for (const b of blocks) if (b.ms <= paymentMs + SLACK_MS) cur = b;
  return (cur || blocks[0]).k;
}

const empty = () => ({ total: 0, new: 0, renewal: 0, travel: 0, lowTicket: 0 });
export async function processorCashSplit(startMs, endMs) {
  const rows = await paymentsWithHistory(startMs, endMs);
  const out = { online: empty(), gym: empty(), other: empty(), unmatched: 0, total: 0, newTotal: 0, count: rows.length };
  for (const r of rows) {
    const usd = Number(r.usd) || 0;
    out.total += usd;
    if (!r.contact_id) { out.unmatched += usd; continue; }
    const lt = lowTicketProgram(r.match_method);
    const program = lt || r.program;
    const seg = program === "online" || program === "gym" ? out[program] : out.other;
    const k = lt ? "new" : classifyPayment(Number(r.ms), r.history);
    if (lt) seg.lowTicket += usd;
    seg.total += usd; seg[k] += usd;
    if (k === "new") out.newTotal += usd;
  }
  return out;
}
