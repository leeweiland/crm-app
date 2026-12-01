// Non-processor cash (Lee, 2026-11-27; narrowed 2026-12-01): money ENTERED
// on CALLS TRACKING that no synced source can see. Since the Wells Fargo
// account is connected (Plaid), Zelle, Venmo, Stripe/Melio payouts, card
// batches and checks all arrive from the bank, so counting Alexis's entries
// for those would count the same money twice. Only rows whose Payment is
// Cash count here; the bank's own "cash deposit" lines are skipped (Plaid
// skip list) so deposited cash isn't counted twice either.

// "Cash" exactly -- not "Cash App", which pays out to the bank.
const CASH_RX = /^\s*cash\s*$/i;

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
  for (const r of entered) {
    const label = String(r.payment || "").trim();
    if (!CASH_RX.test(label)) continue; // the processors / bank have everything but cash
    const seg = out[r.program];
    seg.total += r.amt; out.combined.total += r.amt;
    if (r.isNew) { seg.new += r.amt; out.combined.new += r.amt; }
    out.rows.push({ d: r.d, program: r.program, first: r.first, last: r.last, amt: r.amt, payment: label || "(blank)", isNew: r.isNew });
  }
  return out;
}
