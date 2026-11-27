// Monthly bills from Lee's "1a. FINANCIALS" Google Sheet (Lee, 2026-11-27):
// "Total Bills" at the top of Reporting's cards and the Logs ROAS tab.
// Only the MONTHLY tab's summary cells A1:B6 are ever read (TOTAL / HOUSE /
// GYM / TECH) -- the rest of that workbook holds account logins and must
// never be pulled into the CRM.
//   Online card = TECH, Gym card = GYM, Combined = the sheet's TOTAL.
// Prorated to the date range by calendar month: a full month = the monthly
// figure, half of November = half of it.
const SHEET_ID = "1fH-mn3S3zMCvjAsZuw5mGGria_FCHDakuOy2LhhDpkI";
const RANGE = "'MONTHLY'!A1:B6";
let cache = { at: 0, data: null };

async function googleToken() {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: process.env.GOOGLE_REFRESH_TOKEN_LW, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Google token refresh failed");
  return d.access_token;
}
const money = (v) => { const n = Number(String(v ?? "").replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : 0; };

export async function monthlyBills() {
  if (cache.data && Date.now() - cache.at < 10 * 60000) return cache.data;
  try {
    const tok = await googleToken();
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(RANGE)}`, { headers: { Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(15000) });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error?.message || `sheets_http_${r.status}`);
    const out = { total: 0, house: 0, gym: 0, tech: 0 };
    for (const [label, cost] of d.values || []) {
      const k = String(label || "").trim().toLowerCase();
      if (k in out) out[k] = money(cost);
    }
    cache = { at: Date.now(), data: out };
    return out;
  } catch (e) {
    if (cache.data) return cache.data; // a Google hiccup shouldn't blank the cards
    throw e;
  }
}

// Fraction of monthly bills covered by [start, end] (YYYY-MM-DD, inclusive).
export function monthsCovered(start, end) {
  let total = 0;
  let cur = new Date(start + "T00:00:00Z");
  const last = new Date(end + "T00:00:00Z");
  while (cur <= last) {
    const y = cur.getUTCFullYear(), m = cur.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const monthEnd = new Date(Date.UTC(y, m, daysInMonth));
    const segEnd = monthEnd < last ? monthEnd : last;
    total += (Math.round((segEnd - cur) / 86400000) + 1) / daysInMonth;
    cur = new Date(Date.UTC(y, m + 1, 1));
  }
  return total;
}

export async function billsForRange(start, end) {
  const b = await monthlyBills();
  const f = monthsCovered(start, end);
  return { online: b.tech * f, gym: b.gym * f, combined: b.total * f, months: f };
}
