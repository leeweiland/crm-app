// Financials: real cash from the payment processors, for Reporting's True
// ROAS. PayPal (Transaction Search API), Wise (balance statements) and Kurv
// (payment history API) sync on a timer with credentials saved in Settings ->
// Financials. SwipeSimple has no API, so its per-sale notification emails are
// read from a connected Gmail inbox on the same timer; Google Sheets tabs
// cover anything else with an export. Every row lands in Postgres
// (financials_db.js) and is matched to a contact by payer email, then by
// exact full name.
import { createHash, randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin, USERS_FILE } from "./auth_backend.js";
import { INTEGRATIONS_FILE, getPublicBaseUrl } from "./integrations_backend.js";
import { anchorageMidnightUTC, googleCreds, googleAccessToken, getAdsSettings } from "./ads_backend.js";
import * as fdb from "./financials_db.js";

const DAY = 86400000;
const PAYPAL_API = "https://api-m.paypal.com";
const WISE_API = "https://api.wise.com";
const KURV_API = "https://api.kurv.app";
// Payments from these names/addresses are money moving between our own
// accounts (PayPal -> PayPal, a wire into Wise), not sales.
const DEFAULT_OWN_NAMES = ["pacific rim athletics", "weiland"];

function readAll() { return readJson(INTEGRATIONS_FILE, {}); }
export function getFinancialsSettings() {
  const f = readAll().financials || {};
  return {
    paypal: Array.isArray(f.paypal) ? f.paypal : [],
    wise: Array.isArray(f.wise) ? f.wise : [],
    kurv: Array.isArray(f.kurv) ? f.kurv : [],
    emails: Array.isArray(f.emails) ? f.emails : [],
    sheets: Array.isArray(f.sheets) ? f.sheets : [],
    ownNames: Array.isArray(f.ownNames) ? f.ownNames : DEFAULT_OWN_NAMES,
  };
}
function isOwn(settings, name, email) {
  const hay = `${name || ""} ${email || ""}`.toLowerCase();
  return settings.ownNames.some(n => n && hay.includes(String(n).toLowerCase()));
}

// ── Dates ──────────────────────────────────────────────────────────────
// A wall-clock time in Anchorage -> UTC ms (CSV exports carry no zone).
function anchorageToUtc(y, mo, d, h = 0, mi = 0, s = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Anchorage", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const asLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return guess - (asLocal - guess);
}
export function rangeMs(start, end) {
  const today = new Date().toISOString().slice(0, 10);
  const s = /^\d{4}-\d\d-\d\d$/.test(start || "") ? start : today.slice(0, 8) + "01";
  const e = /^\d{4}-\d\d-\d\d$/.test(end || "") ? end : today;
  return { startMs: anchorageMidnightUTC(s).getTime(), endMs: anchorageMidnightUTC(e).getTime() + DAY - 1, start: s, end: e };
}
const isoNoMs = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// ── Currency ───────────────────────────────────────────────────────────
// Foreign-currency payments get a USD value from Wise's own historical rate
// for that day (any Wise token can read rates). No Wise token -> left
// uncounted and listed as such on the Financials page.
const rateCache = new Map();
async function usdRate(currency, atMs) {
  if (currency === "USD") return 1;
  const wise = getFinancialsSettings().wise.find(w => w.token);
  if (!wise) return null;
  const day = new Date(atMs).toISOString().slice(0, 10);
  const key = `${currency}:${day}`;
  if (rateCache.has(key)) return rateCache.get(key);
  const r = await fetch(`${WISE_API}/v1/rates?source=${encodeURIComponent(currency)}&target=USD&time=${day}T12:00:00Z`, { headers: { Authorization: `Bearer ${wise.token}` } });
  const j = r.ok ? await r.json().catch(() => null) : null;
  const rate = Array.isArray(j) && j[0]?.rate ? Number(j[0].rate) : null;
  if (rate) rateCache.set(key, rate);
  return rate;
}
async function withUsd(rows) {
  for (const r of rows) {
    if (r.currency === "USD") r.amountUsd = r.amount;
    else if (fdb.REVENUE_KINDS.includes(r.kind)) {
      const rate = await usdRate(r.currency, Date.parse(r.occurredAt)).catch(() => null);
      r.amountUsd = rate ? Math.round(r.amount * rate * 100) / 100 : null;
    }
  }
  return rows;
}

// ── PayPal ─────────────────────────────────────────────────────────────
async function paypalToken(acct) {
  const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${acct.clientId}:${acct.clientSecret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`PayPal sign-in failed: ${j.error_description || j.error || r.status}`);
  return j.access_token;
}
// PayPal event codes: T00xx payments (except T0001 mass-pay receipts and
// T0014 rebates), T1106/T1107 refunds we issued, T12xx chargebacks and their
// reversals, T03xx/T04xx bank deposits & withdrawals, T02xx conversions.
// Every other T11xx/T15xx/T21xx is a hold or a hold's release, and a positive
// T1107 is a merchant refunding us. Working Capital loan money arrives as an
// ordinary T0000 payment from WebBank, so it's caught by name.
const LOAN_PAYER = /web ?bank|working capital|loanbuilder|business loan/i;
function paypalKind(code, amount, payerName) {
  const c = String(code || "");
  if (LOAN_PAYER.test(payerName || "")) return amount > 0 ? "loan" : "sent";
  if (c === "T0001" || c === "T0014") return "other";
  if (c.startsWith("T00")) return amount > 0 ? "payment" : "sent";
  if (c === "T1106" || c === "T1107") return amount < 0 ? "refund" : "other";
  if (c.startsWith("T12")) return "chargeback";
  if (c.startsWith("T03") || c.startsWith("T04")) return "transfer";
  if (c.startsWith("T02")) return "conversion";
  if (c.startsWith("T07")) return "card";
  return "other";
}
function paypalRow(acct, settings, d) {
  const t = d.transaction_info || {}, p = d.payer_info || {};
  const amount = Number(t.transaction_amount?.value || 0);
  const name = p.payer_name?.alternate_full_name || [p.payer_name?.given_name, p.payer_name?.surname].filter(Boolean).join(" ") || null;
  let kind = paypalKind(t.transaction_event_code, amount, name);
  if (kind === "payment" && isOwn(settings, name, p.email_address)) kind = "transfer";
  const items = (d.cart_info?.item_details || []).map(i => i.item_name).filter(Boolean).join(", ");
  return {
    id: `paypal:${acct.id}:${t.transaction_id}`, provider: "paypal", account: acct.label || "PayPal", txnId: t.transaction_id,
    occurredAt: t.transaction_initiation_date, amount, fee: t.fee_amount ? Number(t.fee_amount.value) : null,
    currency: t.transaction_amount?.currency_code || "USD", kind, status: t.transaction_status || null,
    payerEmail: p.email_address || null, payerName: name,
    description: t.transaction_subject || items || t.transaction_note || null,
    raw: { code: t.transaction_event_code, invoice: t.invoice_id || null, payerId: p.account_id || null },
  };
}
async function syncPaypal(acct, settings, state) {
  const key = `paypal:${acct.id}`;
  const token = await paypalToken(acct);
  const now = Date.now();
  // First sync: PayPal keeps 3 years. Later: re-read the last 3 days too
  // (PayPal can take up to ~3 hours to list a payment, and statuses change).
  let from = state?.synced_through ? new Date(state.synced_through).getTime() - 3 * DAY : now - 3 * 365 * DAY + DAY;
  let total = 0;
  while (from < now) {
    const to = Math.min(from + 31 * DAY - 1000, now);
    for (let page = 1, pages = 1; page <= pages; page++) {
      const qs = new URLSearchParams({ start_date: isoNoMs(from), end_date: isoNoMs(to), fields: "transaction_info,payer_info,cart_info", page_size: "500", page: String(page) });
      const r = await fetch(`${PAYPAL_API}/v1/reporting/transactions?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = j.message || j.name || `HTTP ${r.status}`;
        throw new Error(r.status === 403 ? `PayPal says this app isn't allowed Transaction Search yet (${msg}) -- it can take a few hours after turning it on` : `PayPal: ${msg}`);
      }
      pages = j.total_pages || 1;
      const rows = (j.transaction_details || []).map(d => paypalRow(acct, settings, d)).filter(r => r.txnId && r.occurredAt);
      total += await fdb.upsertPayments(await withUsd(rows));
    }
    await fdb.setSourceState(key, { syncedThrough: new Date(to).toISOString(), count: total });
    from = to + 1000;
  }
  return total;
}

// ── Wise ───────────────────────────────────────────────────────────────
async function wiseGet(acct, path) {
  const r = await fetch(`${WISE_API}${path}`, { headers: { Authorization: `Bearer ${acct.token}` } });
  if (r.status === 403 && r.headers.get("x-2fa-approval")) throw new Error("Wise wants its extra security step (SCA) for statements on this account -- tell Claude to set up the signing key");
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Wise: ${j?.errors?.[0]?.message || j?.error_description || j?.error || `HTTP ${r.status}`}`);
  return j;
}
function wiseKind(t) {
  const type = t.details?.type;
  if (type === "CONVERSION") return "conversion";
  if (type === "MONEY_ADDED" || type === "ACCRUAL_CHARGE") return "transfer";
  if (type === "CARD") return t.type === "CREDIT" ? "other" : "card"; // money back to our own card isn't a customer refund
  if (t.type === "CREDIT" && (type === "DEPOSIT" || type === "TRANSFER" || type === "ACQUIRING_PAYMENT")) return "payment";
  if (t.type === "DEBIT") return "sent";
  return "other";
}
async function syncWise(acct, settings, state) {
  const key = `wise:${acct.id}`;
  const profiles = await wiseGet(acct, "/v2/profiles");
  const now = Date.now();
  let from = state?.synced_through ? new Date(state.synced_through).getTime() - 3 * DAY : now - 3 * 365 * DAY;
  let total = 0;
  for (const prof of profiles || []) {
    const balances = await wiseGet(acct, `/v4/profiles/${prof.id}/balances?types=STANDARD`);
    for (const bal of balances || []) {
      for (let f = from; f < now; f += 360 * DAY) {
        const to = Math.min(f + 360 * DAY, now);
        const qs = new URLSearchParams({ currency: bal.currency, intervalStart: new Date(f).toISOString(), intervalEnd: new Date(to).toISOString(), type: "COMPACT" });
        const st = await wiseGet(acct, `/v1/profiles/${prof.id}/balance-statements/${bal.id}/statement.json?${qs}`);
        const rows = (st?.transactions || []).map(t => {
          let kind = wiseKind(t);
          // A card payment taken through Wise names the payer only in its description.
          const name = t.details?.senderName || t.details?.recipient?.name
            || (/^Received payment from (.+?)(?: -- |$)/.exec(t.details?.description || "") || [])[1] || null;
          if (kind === "payment" && isOwn(settings, name, null)) kind = "transfer";
          return {
            id: `wise:${acct.id}:${t.referenceNumber}:${bal.currency}`, provider: "wise", account: acct.label || prof.fullName || "Wise",
            txnId: `${t.referenceNumber}:${bal.currency}`, occurredAt: t.date, amount: Number(t.amount?.value || 0),
            fee: t.totalFees?.value != null ? Number(t.totalFees.value) : null, currency: t.amount?.currency || bal.currency, kind,
            status: "S", payerEmail: null, payerName: name,
            description: [t.details?.description, t.details?.paymentReference].filter(Boolean).join(" -- ") || null,
            raw: { type: t.type, detailsType: t.details?.type || null, profile: prof.id },
          };
        }).filter(r => r.txnId && r.occurredAt);
        total += await fdb.upsertPayments(await withUsd(rows));
      }
    }
  }
  await fdb.setSourceState(key, { syncedThrough: new Date(now).toISOString(), count: total });
  return total;
}

// ── Kurv ───────────────────────────────────────────────────────────────
// GET /payments (payment history) with the merchant's live key (kp_live_...).
// payment_type is <method>.<action>: DB = sale, CP = capture of a pre-auth,
// RF = refund, RV = reversal, CB = chargeback, PA = pre-auth (no money yet).
function kurvKind(type) {
  const t = String(type || "").toUpperCase().split(".").pop();
  if (t === "DB" || t === "CP") return "payment";
  if (t === "RF" || t === "RV") return "refund";
  if (t === "CB") return "chargeback";
  return "other";
}
async function syncKurv(acct, settings, state) {
  const key = `kurv:${acct.id}`;
  const now = Date.now();
  let from = state?.synced_through ? new Date(state.synced_through).getTime() - 3 * DAY : now - 3 * 365 * DAY;
  let total = 0;
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  while (from < now) {
    const to = Math.min(from + 90 * DAY, now);
    for (let page = 1, pages = 1; page <= pages; page++) {
      const qs = new URLSearchParams({ start_date: ymd(from), end_date: ymd(to), page: String(page), limit: "100" });
      const r = await fetch(`${KURV_API}/payments?${qs}`, { headers: { Authorization: `Bearer ${acct.key}` } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Kurv: ${j.message || j.error || j.result || `HTTP ${r.status}`}`);
      pages = Number(j.page_count) || 1;
      const rows = (j.payments || []).map(x => {
        let kind = kurvKind(x.payment_type);
        const amount = kind === "refund" || kind === "chargeback" ? -Math.abs(Number(x.amount) || 0) : Number(x.amount) || 0;
        if (kind === "payment" && isOwn(settings, null, x.email)) kind = "transfer";
        return {
          id: `kurv:${acct.id}:${x.payment_id}`, provider: "kurv", account: acct.label || "Kurv", txnId: x.payment_id,
          occurredAt: x.payment_date || x.transaction_date, amount, fee: null, currency: (x.currency || "USD").toUpperCase(), kind,
          // Live payments say status "ACK"/"NOK" with status_label "success"/"failed"; the docs' examples say "success".
          status: x.status === "success" || x.status === "ACK" || x.status_label === "success" ? "S" : "D", payerEmail: x.email || null, payerName: null,
          description: [x.reference_number, x.source].filter(Boolean).join(" -- ") || null,
          raw: { type: x.payment_type, transactionId: x.transaction_id, phone: x.customer_phone_number || null, result: x.result_description || null },
        };
      }).filter(r => r.txnId && r.occurredAt);
      total += await fdb.upsertPayments(await withUsd(rows));
    }
    await fdb.setSourceState(key, { syncedThrough: new Date(to).toISOString(), count: total });
    from = to + 1000;
  }
  return total;
}

// ── Sale-notification emails (SwipeSimple, anything that emails a receipt) ─
// Read from a Gmail inbox already connected to the CRM (Connect Email). The
// processor's notifications are forwarded there; each email is one sale
// (a "refund"/"void" in the subject makes it a refund; "declined" is skipped).
export function gmailInboxes() {
  return readJson(USERS_FILE, []).filter(u => u.gmailRefreshToken && u.gmailEmail).map(u => u.gmailEmail);
}
async function gmailToken(inbox) {
  const u = readJson(USERS_FILE, []).find(x => x.gmailEmail === inbox && x.gmailRefreshToken);
  if (!u) throw new Error(`${inbox} isn't connected to the CRM anymore (Connect Email)`);
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_GMAIL_CLIENT_ID, client_secret: process.env.GOOGLE_GMAIL_CLIENT_SECRET, refresh_token: u.gmailRefreshToken, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Gmail sign-in failed for " + inbox);
  return j.access_token;
}
const b64url = (d) => Buffer.from(String(d || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
function emailText(payload) {
  let plain = "", html = "";
  (function walk(part) {
    if (!part) return;
    if (part.mimeType === "text/plain" && part.body?.data) plain += b64url(part.body.data) + "\n";
    else if (part.mimeType === "text/html" && part.body?.data) html += b64url(part.body.data) + "\n";
    for (const c of part.parts || []) walk(c);
  })(payload);
  const fromHtml = html.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#36;|&dollar;/g, "$").replace(/&[a-z]+;|&#\d+;/gi, " ");
  return (plain.trim() ? plain : fromHtml).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}
const OUR_ADDRESS = /swipesimple|cardflight|kurv|paypal|pacificrimathletics|weiland|noreply|no-reply/i;
export function parseSaleEmail({ subject, text, date }) {
  const all = `${subject}\n${text}`;
  if (/declin|failed|unsuccessful/i.test(subject)) return { skip: "declined" };
  const amt = /(?:total|amount|charged|paid|sale)[^$\d\n]{0,30}\$\s?([\d,]+\.\d{2})/i.exec(all) || /\$\s?([\d,]+\.\d{2})/.exec(all);
  if (!amt) return { skip: "no amount" };
  let amount = Number(amt[1].replace(/,/g, ""));
  const refund = /refund|void|return/i.test(subject);
  if (refund) amount = -amount;
  const name = (/(?:[Cc]ustomer(?: [Nn]ame)?|[Cc]ard ?[Hh]older(?: [Nn]ame)?|[Bb]illed [Tt]o|^[Nn]ame)[ \t]*:?[ \t]*([A-Z][A-Za-z'.-]+(?: [A-Z][A-Za-z'.-]+){1,3})/m.exec(text) || [])[1] || null;
  const email = (text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) || []).find(e => !OUR_ADDRESS.test(e)) || null;
  const txn = (/(?:transaction|reference|receipt|order|invoice)\s*(?:id|#|no\.?|number)?\s*:?\s*#?([A-Z0-9-]{5,})/i.exec(text) || [])[1] || null;
  return { amount, kind: refund ? "refund" : "payment", payerName: name, payerEmail: email, txn, occurredAt: date };
}
async function fetchSaleEmails(src, { newerThanDays, max = 300 }) {
  const token = await gmailToken(src.inbox);
  const H = { Authorization: `Bearer ${token}` };
  const q = `${src.query || "swipesimple"} newer_than:${Math.max(1, Math.ceil(newerThanDays))}d`;
  const ids = [];
  for (let pageToken = ""; ids.length < max;) {
    const l = await (await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=100&q=${encodeURIComponent(q)}${pageToken ? "&pageToken=" + pageToken : ""}`, { headers: H })).json();
    if (l.error) throw new Error("Gmail: " + l.error.message);
    ids.push(...(l.messages || []).map(m => m.id));
    if (!l.nextPageToken) break;
    pageToken = l.nextPageToken;
  }
  const out = [];
  for (const id of ids.slice(0, max)) {
    const m = await (await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`, { headers: H })).json();
    const h = Object.fromEntries((m.payload?.headers || []).map(x => [x.name.toLowerCase(), x.value]));
    const subject = h.subject || "", text = emailText(m.payload);
    const date = new Date(Number(m.internalDate) || Date.parse(h.date) || Date.now()).toISOString();
    out.push({ id, subject, from: h.from || "", date, parsed: parseSaleEmail({ subject, text, date }) });
  }
  return out;
}
async function syncEmails(src, settings, state) {
  const key = `email:${src.id}`;
  const days = state?.synced_through ? (Date.now() - new Date(state.synced_through).getTime()) / DAY + 3 : 3 * 365;
  const mails = await fetchSaleEmails(src, { newerThanDays: days, max: state?.synced_through ? 300 : 3000 });
  const rows = mails.filter(m => !m.parsed.skip).map(m => {
    let kind = m.parsed.kind;
    if (kind === "payment" && isOwn(settings, m.parsed.payerName, m.parsed.payerEmail)) kind = "transfer";
    return {
      id: `email:${src.id}:${m.id}`, provider: src.provider || "swipesimple", account: src.label || "SwipeSimple", txnId: m.parsed.txn || m.id,
      occurredAt: m.date, amount: m.parsed.amount, fee: null, currency: "USD", kind, status: "S",
      payerEmail: m.parsed.payerEmail, payerName: m.parsed.payerName, description: m.subject.slice(0, 200), raw: { gmailId: m.id, inbox: src.inbox },
    };
  });
  await fdb.upsertPayments(await withUsd(rows));
  await fdb.setSourceState(key, { syncedThrough: new Date().toISOString(), count: rows.length,
    error: mails.length ? null : "No matching emails yet -- check the forward and the search" });
  return rows.length;
}

// ── Sales records for matching ─────────────────────────────────────────
// Every enrollment in CALLS TRACKING (ONLINE + GYM tabs): the buyer's name,
// email and phone with the amount and date -- what ties a nameless or
// company-name payment (Kurv, a Wise wire from a business) to a person.
export async function loadSalesRecords() {
  const token = await googleAccessToken();
  const ranges = ["'ONLINE'!A1:P6000", "'GYM'!A1:P6000"];
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${getAdsSettings().callsSheetId}/values:batchGet?valueRenderOption=FORMATTED_VALUE&${ranges.map(x => "ranges=" + encodeURIComponent(x)).join("&")}`, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error?.message || `HTTP ${r.status}`);
  const out = [];
  for (const vr of d.valueRanges || []) {
    const [head, ...rows] = vr.values || [];
    const col = Object.fromEntries((head || []).map((h, i) => [String(h).trim().toLowerCase(), i]));
    const get = (row, ...names) => { for (const n of names) if (col[n] != null && String(row[col[n]] ?? "").trim()) return String(row[col[n]]).trim(); return ""; };
    for (const row of rows) {
      const amount = parseMoney(get(row, "amount paid"));
      const date = parseCsvDate(get(row, "date of enrollment", "date of call", "applied date", "date"));
      if (!(amount > 0) || !date) continue;
      out.push({ first: get(row, "first"), last: get(row, "last"), email: get(row, "email"), phone: get(row, "phone"), amount, dateMs: Date.parse(date) });
    }
  }
  return out;
}

// ── Sync orchestration ─────────────────────────────────────────────────
let _syncing = null;
export function financialsSyncRunning() { return !!_syncing; }
export function syncAllFinancials() {
  if (_syncing) return _syncing;
  _syncing = (async () => {
    const settings = getFinancialsSettings();
    const states = new Map((await fdb.getSourceStates()).map(s => [s.key, s]));
    const out = {};
    const READY = { paypal: a => a.clientId && a.clientSecret, wise: a => a.token, kurv: a => a.key, email: a => a.inbox };
    for (const [kind, fn, list] of [["paypal", syncPaypal, settings.paypal], ["wise", syncWise, settings.wise], ["kurv", syncKurv, settings.kurv], ["email", syncEmails, settings.emails]]) {
      for (const acct of list) {
        if (!READY[kind](acct)) continue;
        const key = `${kind}:${acct.id}`;
        try { out[key] = { ok: true, count: await fn(acct, settings, states.get(key)) }; }
        catch (e) {
          out[key] = { ok: false, error: e.message };
          await fdb.setSourceState(key, { error: e.message }).catch(() => {});
          console.error(`[financials] ${key} sync failed:`, e.message);
        }
      }
    }
    for (const item of plaidCfg().items || []) {
      if (!plaidCfg().clientId) break;
      try { out[`plaid:${item.id}`] = { ok: true, count: await syncPlaidItem(item) }; }
      catch (e) { out[`plaid:${item.id}`] = { ok: false, error: e.message }; console.error(`[financials] plaid:${item.id} sync failed:`, e.message); }
    }
    for (const src of settings.sheets) {
      if (!src.sheetId) continue;
      const key = `sheet:${src.id}`;
      try { out[key] = { ok: true, ...(await syncSheet(src)) }; }
      catch (e) {
        out[key] = { ok: false, error: e.message };
        await fdb.setSourceState(key, { error: e.message }).catch(() => {});
        console.error(`[financials] ${key} sync failed:`, e.message);
      }
    }
    // Foreign-currency rows saved before a rate was available.
    for (const r of await fdb.paymentsMissingUsd()) {
      const rate = await usdRate(r.currency, new Date(r.occurred_at).getTime()).catch(() => null);
      if (rate) await fdb.setAmountUsd(r.id, Math.round(r.amount * rate * 100) / 100);
    }
    const sales = await loadSalesRecords().catch(e => { console.error("[financials] CALLS TRACKING read failed:", e.message); return []; });
    out.matched = await fdb.matchUnmatchedPayments(sales);
    out.chatLogged = await fdb.logPaymentsToChat().catch(e => { console.error("[financials] chat log failed:", e.message); return 0; });
    return out;
  })().finally(() => { _syncing = null; });
  return _syncing;
}
export function startFinancialsSyncTimer() {
  if (!fdb.financialsDbAvailable()) return;
  const run = () => syncAllFinancials().catch(e => console.error("[financials] sync failed:", e.message));
  setTimeout(run, 3 * 60 * 1000).unref?.();
  setInterval(run, 3 * 60 * 60 * 1000).unref?.();
}

// ── Google Sheets sources (Kurv, SwipeSimple, anything with an export) ─
// Same Google login as the Ads Tracking Sheet (googleCreds).
export function parseSheetId(v) {
  const t = String(v || "").trim();
  return (/\/d\/([A-Za-z0-9_-]+)/.exec(t) || [])[1] || t;
}
async function sheetsToken() {
  const { clientId, clientSecret, refreshToken } = googleCreds();
  if (!(clientId && clientSecret && refreshToken)) throw new Error("Google Sheets isn't connected (Settings -> Tracking -> Ads Tracking Sheet)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Google token refresh failed");
  return j.access_token;
}
export async function sheetTabs(sheetId) {
  const token = await sheetsToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${parseSheetId(sheetId)}?fields=properties.title,sheets.properties.title`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "Could not open that spreadsheet");
  return { title: j.properties?.title || "", tabs: (j.sheets || []).map(x => x.properties.title) };
}
async function readSheetGrid(sheetId, tab) {
  const token = await sheetsToken();
  const range = encodeURIComponent(`'${String(tab || "Sheet1").replace(/'/g, "''")}'`);
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${parseSheetId(sheetId)}/values/${range}?valueRenderOption=FORMATTED_VALUE`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || "Could not read that tab");
  return (j.values || []).map(row => row.map(v => String(v ?? ""))).filter(row => row.some(v => v.trim() !== ""));
}
// One sheet source -> its payments. The sheet is the source of truth: rows
// deleted from it are deleted here too on the next sync.
async function syncSheet(src) {
  const key = `sheet:${src.id}`;
  if (!src.tab) throw new Error("Pick the tab in Settings -> Financials");
  const grid = await readSheetGrid(src.sheetId, src.tab);
  const parsed = gridToPayments({ grid, src });
  await fdb.upsertPayments(await withUsd(parsed.rows));
  const removed = await fdb.deleteMissing(`${key}:`, parsed.rows.map(r => r.id));
  const error = parsed.rows.length || grid.length < 2 ? null : "No rows had a readable date and amount -- check the column mapping";
  await fdb.setSourceState(key, { syncedThrough: new Date().toISOString(), count: parsed.rows.length, error });
  return { count: parsed.rows.length, skipped: parsed.skipped.length, removed };
}

const CSV_FIELDS = ["date", "time", "amount", "id", "email", "name", "status", "type", "description", "currency"];
const CSV_GUESS = {
  date: [/^(transaction )?date( ?\/ ?time)?$/i, /date/i, /created/i, /time/i],
  time: [/^time$/i],
  amount: [/^(sale |transaction |gross |total )?amount$/i, /^total$/i, /^gross$/i, /amount/i, /total/i],
  id: [/^transaction id$/i, /transaction.?id/i, /^id$/i, /reference/i, /txn/i, /order/i],
  email: [/e-?mail/i],
  name: [/^customer( name)?$/i, /card ?holder/i, /customer/i, /^name$/i, /payer/i, /name/i],
  status: [/status/i, /result/i],
  type: [/^(transaction )?type$/i, /type/i],
  description: [/description/i, /memo/i, /note/i, /item/i, /product/i],
  currency: [/currency/i],
};
function guessMapping(headers) {
  const used = new Set(), out = {};
  for (const f of CSV_FIELDS) {
    for (const re of CSV_GUESS[f]) {
      const i = headers.findIndex((h, idx) => !used.has(idx) && re.test(h.trim()));
      if (i >= 0) { out[f] = headers[i]; used.add(i); break; }
    }
  }
  if (out.time && out.time === out.date) delete out.time;
  return out;
}
function parseCsvDate(dateStr, timeStr) {
  const s = `${String(dateStr || "").trim()} ${String(timeStr || "").trim()}`.trim().replace(/^[A-Za-z]+day,\s*/, "").replace(/\s+at\s+/i, " ");
  if (!s) return null;
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s) && !Number.isNaN(Date.parse(s))) return new Date(Date.parse(s)).toISOString();
  let y, mo, d, rest;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/.exec(s);
  if (m) { [, y, mo, d, rest] = m; }
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(.*)$/.exec(s))) { [, mo, d, y, rest] = m; if (y.length === 2) y = "20" + y; }
  else { const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString(); }
  let h = 0, mi = 0, sec = 0;
  const tm = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(rest || "");
  if (tm) {
    h = +tm[1]; mi = +tm[2]; sec = +(tm[3] || 0);
    if (tm[4]) { const pm = /^p/i.test(tm[4]); if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  }
  return new Date(anchorageToUtc(+y, +mo, +d, h, mi, sec)).toISOString();
}
function parseMoney(v) {
  const s = String(v ?? "").trim();
  if (!s) return NaN;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s.replace(/[$\s]/g, ""));
  const n = Number(s.replace(/[^0-9.]/g, ""));
  return neg ? -n : n;
}
export function gridToPayments({ grid, src }) {
  if (grid.length < 2) return { headers: grid[0] || [], mapping: {}, rows: [], skipped: [] };
  const headers = grid[0].map(h => h.trim());
  const map = src.mapping && Object.values(src.mapping).some(Boolean) ? src.mapping : guessMapping(headers);
  const col = (row, f) => { const i = map[f] ? headers.indexOf(map[f]) : -1; return i >= 0 ? (row[i] ?? "").trim() : ""; };
  const provider = src.provider || "other";
  const settings = getFinancialsSettings();
  const rows = [], skipped = [], seen = new Map();
  for (const [n, r] of grid.slice(1).entries()) {
    const occurredAt = parseCsvDate(col(r, "date"), col(r, "time"));
    let amount = parseMoney(col(r, "amount"));
    const status = col(r, "status"), type = col(r, "type");
    if (!occurredAt || !Number.isFinite(amount)) { skipped.push({ line: n + 2, reason: "no date or amount" }); continue; }
    const flags = `${status} ${type}`;
    if (/declin|fail|void|error|cancel|reject|incomplete/i.test(flags)) { skipped.push({ line: n + 2, reason: status || type }); continue; }
    let kind = "payment";
    if (/chargeback|dispute/i.test(flags)) { kind = "chargeback"; amount = -Math.abs(amount); }
    else if (/refund|return|reversal/i.test(flags) || amount < 0) { kind = "refund"; amount = -Math.abs(amount); }
    const name = col(r, "name") || null, email = col(r, "email") || null;
    if (kind === "payment" && isOwn(settings, name, email)) kind = "transfer";
    let txnId = col(r, "id");
    if (!txnId) {
      // No id column: same date/amount/payer twice stays two rows, and re-reading the sheet is a no-op.
      const base = createHash("sha1").update([occurredAt, amount, name, email].join("|")).digest("hex").slice(0, 16);
      const k = seen.get(base) || 0; seen.set(base, k + 1);
      txnId = `h${base}${k ? "-" + k : ""}`;
    }
    rows.push({
      id: `sheet:${src.id}:${txnId}`, provider, account: src.label || provider, txnId, occurredAt, amount,
      fee: null, currency: (col(r, "currency") || "USD").toUpperCase().slice(0, 3), kind, status: status || "S",
      payerEmail: email, payerName: name, description: col(r, "description") || type || null, raw: { line: n + 2 },
    });
  }
  return { headers, mapping: map, rows, skipped };
}

// ── Instant updates + bank (Lee, 2026-11-30) ─────────────────────────────
// PayPal and Wise call /api/financials-hooks/... the moment money moves, and
// Plaid does the same for the bank (Zelle, Venmo, SwipeSimple deposits,
// checks). A webhook is only a nudge: the payment itself is always fetched
// from the provider's own API with our credentials, so a forged call can't
// put anything into the books. Kurv documents no webhooks -- it stays on the
// 3-hour sync. PayPal "send money" payments may not fire a webhook at all;
// the 3-hour sync still catches those.
const HOOKS_KEY = "financialsHooks";
const hooksState = () => readAll()[HOOKS_KEY] || {};
function saveHooksState(fn) { const all = readAll(); all[HOOKS_KEY] = fn(all[HOOKS_KEY] || {}); writeJson(INTEGRATIONS_FILE, all); }
const hookUrl = (kind, id) => `${String(getPublicBaseUrl()).replace(/\/+$/, "")}/api/financials-hooks/${kind}${id ? "/" + id : ""}`;
const nowIso = () => new Date().toISOString();

// One source at a time; a burst of webhooks collapses into one run.
const _oneRunning = new Map(), _oneTimers = new Map();
function syncSoon(key, fn, ms = 4000) {
  clearTimeout(_oneTimers.get(key));
  _oneTimers.set(key, setTimeout(async () => {
    if (_oneRunning.get(key)) { syncSoon(key, fn, ms); return; }
    _oneRunning.set(key, true);
    try { await fn(); } catch (e) { console.error(`[financials] ${key} instant sync failed:`, e.message); }
    finally { _oneRunning.delete(key); }
  }, ms));
}
async function matchAfterInstant() {
  const sales = await loadSalesRecords().catch(() => []);
  await fdb.matchUnmatchedPayments(sales).catch(e => console.error("[financials] match failed:", e.message));
  await fdb.logPaymentsToChat().catch(e => console.error("[financials] chat log failed:", e.message));
}

// ── PayPal ──
const PAYPAL_EVENTS = ["PAYMENT.CAPTURE.COMPLETED", "PAYMENT.CAPTURE.REFUNDED", "PAYMENT.SALE.COMPLETED", "PAYMENT.SALE.REFUNDED"];
async function paypalApi(token, path, method = "GET", body) {
  const r = await fetch(`${PAYPAL_API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`PayPal ${path.split("?")[0]}: ${j.message || j.name || r.status}`);
  return j;
}
export async function ensurePaypalWebhook(acct) {
  const token = await paypalToken(acct);
  const url = hookUrl("paypal", acct.id);
  const list = await paypalApi(token, "/v1/notifications/webhooks");
  let hook = (list.webhooks || []).find(w => w.url === url);
  if (!hook) hook = await paypalApi(token, "/v1/notifications/webhooks", "POST", { url, event_types: PAYPAL_EVENTS.map(name => ({ name })) });
  saveHooksState(h => ({ ...h, paypal: { ...(h.paypal || {}), [acct.id]: { on: true, webhookId: hook.id, url, at: nowIso(), error: null } } }));
  return hook.id;
}
async function paypalHookPayment(acct, type, id) {
  if (!id) return;
  const token = await paypalToken(acct);
  const settings = getFinancialsSettings();
  const base = { provider: "paypal", account: acct.label || "PayPal", status: "S" };
  let row = null;
  if (type === "PAYMENT.CAPTURE.COMPLETED") {
    const c = await paypalApi(token, `/v2/payments/captures/${encodeURIComponent(id)}`);
    if (c.status !== "COMPLETED") return;
    const orderId = c.supplementary_data?.related_ids?.order_id;
    const o = orderId ? await paypalApi(token, `/v2/checkout/orders/${encodeURIComponent(orderId)}`).catch(() => null) : null;
    const payer = o?.payer || {};
    const name = [payer.name?.given_name, payer.name?.surname].filter(Boolean).join(" ") || null;
    const pu = o?.purchase_units?.[0] || {};
    row = { ...base, id: `paypal:${acct.id}:${c.id}`, txnId: c.id, occurredAt: c.create_time, amount: Number(c.amount?.value || 0),
      fee: c.seller_receivable_breakdown?.paypal_fee ? -Number(c.seller_receivable_breakdown.paypal_fee.value) : null,
      currency: c.amount?.currency_code || "USD", kind: isOwn(settings, name, payer.email_address) ? "transfer" : "payment",
      payerEmail: payer.email_address || null, payerName: name,
      description: pu.description || (pu.items || []).map(i => i.name).filter(Boolean).join(", ") || null, raw: { code: "webhook", event: type, orderId: orderId || null } };
  } else if (type === "PAYMENT.CAPTURE.REFUNDED") {
    const rf = await paypalApi(token, `/v2/payments/refunds/${encodeURIComponent(id)}`);
    if (rf.status !== "COMPLETED") return;
    row = { ...base, id: `paypal:${acct.id}:${rf.id}`, txnId: rf.id, occurredAt: rf.create_time, amount: -Math.abs(Number(rf.amount?.value || 0)), fee: null,
      currency: rf.amount?.currency_code || "USD", kind: "refund", payerEmail: null, payerName: null, description: rf.note_to_payer || "Refund", raw: { code: "webhook", event: type } };
  } else if (type === "PAYMENT.SALE.COMPLETED") {
    const sale = await paypalApi(token, `/v1/payments/sale/${encodeURIComponent(id)}`);
    if (sale.state !== "completed") return;
    const pay = sale.parent_payment ? await paypalApi(token, `/v1/payments/payment/${encodeURIComponent(sale.parent_payment)}`).catch(() => null) : null;
    const pi = pay?.payer?.payer_info || {};
    const name = [pi.first_name, pi.last_name].filter(Boolean).join(" ") || null;
    row = { ...base, id: `paypal:${acct.id}:${sale.id}`, txnId: sale.id, occurredAt: sale.create_time, amount: Number(sale.amount?.total || 0),
      fee: sale.transaction_fee ? -Number(sale.transaction_fee.value) : null, currency: sale.amount?.currency || "USD",
      kind: isOwn(settings, name, pi.email) ? "transfer" : "payment", payerEmail: pi.email || null, payerName: name,
      description: pay?.transactions?.[0]?.description || null, raw: { code: "webhook", event: type } };
  } else if (type === "PAYMENT.SALE.REFUNDED") {
    const rf = await paypalApi(token, `/v1/payments/refund/${encodeURIComponent(id)}`);
    if (rf.state !== "completed") return;
    row = { ...base, id: `paypal:${acct.id}:${rf.id}`, txnId: rf.id, occurredAt: rf.create_time, amount: -Math.abs(Number(rf.amount?.total || 0)), fee: null,
      currency: rf.amount?.currency || "USD", kind: "refund", payerEmail: null, payerName: null, description: "Refund", raw: { code: "webhook", event: type } };
  }
  if (!row) return;
  await fdb.upsertPayments(await withUsd([row]));
  console.log(`[financials] PayPal ${type} ${row.amount} ${row.currency} saved instantly`);
  await matchAfterInstant();
}

// ── PayPal IPN (Lee, 2026-11-30) ──
// REST webhooks never fire for "send money" payments; PayPal's older IPN
// does. Lee pastes /api/financials-hooks/paypal-ipn/<acctId> into PayPal >
// Account Settings > Notifications > Instant payment notifications. Every
// message is posted back to PayPal (_notify-validate) and only a VERIFIED
// one is saved, so a forged call can't put anything into the books. Same
// row id as the transaction-search sync (paypal:<acct>:<txn_id>), so the
// 3-hour sync later just overwrites it -- nothing is counted twice.
const IPN_VERIFY_URL = "https://ipnpb.paypal.com/cgi-bin/webscr";
const IPN_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function ipnDate(s) {
  // "11:15:02 Nov 30, 2026 PST"
  const m = /(\d{1,2}):(\d{2}):(\d{2})\s+([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4})\s+(PST|PDT)/.exec(String(s || ""));
  if (!m) return nowIso();
  const off = m[7] === "PDT" ? 7 : 8;
  return new Date(Date.UTC(+m[6], IPN_MONTHS[m[4]] ?? 0, +m[5], +m[1] + off, +m[2], +m[3])).toISOString();
}
function readRawBody(req, limit = 100000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", c => { data += c; if (data.length > limit) { reject(new Error("too big")); req.destroy(); } });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
async function paypalIpnPayment(acct, raw) {
  const v = await fetch(IPN_VERIFY_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "PRA-CRM-IPN" }, body: "cmd=_notify-validate&" + raw });
  const verdict = (await v.text()).trim();
  const f = Object.fromEntries(new URLSearchParams(raw));
  saveHooksState(h => ({ ...h, ipn: { ...(h.ipn || {}), [acct.id]: { lastAt: nowIso(), verdict, txnType: f.txn_type || null, status: f.payment_status || null } } }));
  if (verdict !== "VERIFIED") { console.error(`[financials] PayPal IPN not verified (${verdict})`); return; }
  if (!f.txn_id || f.mc_gross == null) return;
  const st = String(f.payment_status || "");
  let kind;
  if (st === "Completed") kind = "payment";
  else if (st === "Refunded") kind = "refund";
  else if (st === "Reversed" || st === "Canceled_Reversal") kind = "chargeback";
  else return; // Pending/Denied/etc. -- the 3-hour sync records the final state
  const amount = Number(f.mc_gross);
  const name = [f.first_name, f.last_name].filter(Boolean).join(" ") || f.payer_business_name || null;
  if (kind === "payment" && (amount <= 0 || isOwn(getFinancialsSettings(), name, f.payer_email))) kind = amount > 0 ? "transfer" : "sent";
  const row = {
    id: `paypal:${acct.id}:${f.txn_id}`, provider: "paypal", account: acct.label || "PayPal", txnId: f.txn_id,
    occurredAt: ipnDate(f.payment_date), amount, fee: f.mc_fee ? -Math.abs(Number(f.mc_fee)) : null,
    currency: f.mc_currency || "USD", kind, status: "S", payerEmail: f.payer_email || null, payerName: name,
    description: f.memo || f.item_name || f.transaction_subject || null,
    raw: { code: "ipn", txnType: f.txn_type || null, parentTxn: f.parent_txn_id || null, payerId: f.payer_id || null },
  };
  await fdb.upsertPayments(await withUsd([row]));
  console.log(`[financials] PayPal IPN ${f.txn_type} ${row.amount} ${row.currency} saved instantly`);
  await matchAfterInstant();
}

// ── Refund reminders (Lee, 2026-11-30) ──
// A red banner on every CRM page (refund-banner.js) with NO way to close it.
// It goes away only when PayPal itself shows one of the listed captures
// refunded (fully or partly). Checked when a page asks, at most once a
// minute per reminder -- never on a timer.
const REFUND_KEY = "refundReminders";
export function addRefundReminder(r) {
  const all = readAll();
  const list = all[REFUND_KEY] || [];
  if (!list.some(x => x.id === r.id)) list.push({ createdAt: nowIso(), resolvedAt: null, lastCheckAt: null, ...r });
  all[REFUND_KEY] = list;
  writeJson(INTEGRATIONS_FILE, all);
}
function saveRefundReminder(id, patch) {
  const all = readAll();
  all[REFUND_KEY] = (all[REFUND_KEY] || []).map(x => x.id === id ? { ...x, ...patch } : x);
  writeJson(INTEGRATIONS_FILE, all);
}
const _refundChecking = new Map();
async function checkRefundReminder(r) {
  const acct = getFinancialsSettings().paypal.find(a => a.id === r.accountId);
  if (!acct) return;
  const token = await paypalToken(acct);
  for (const id of r.captureIds || []) {
    const c = await paypalApi(token, `/v2/payments/captures/${encodeURIComponent(id)}`);
    if (c.status === "REFUNDED" || c.status === "PARTIALLY_REFUNDED") {
      saveRefundReminder(r.id, { resolvedAt: nowIso(), resolvedBy: id, lastCheckAt: nowIso() });
      console.log(`[financials] refund reminder ${r.id} resolved (${id} ${c.status})`);
      return true;
    }
  }
  saveRefundReminder(r.id, { lastCheckAt: nowIso() });
  return false;
}
async function activeRefundReminders() {
  const open = (readAll()[REFUND_KEY] || []).filter(r => !r.resolvedAt);
  const out = [];
  for (const r of open) {
    if (!r.lastCheckAt || Date.now() - Date.parse(r.lastCheckAt) > 60 * 1000) {
      if (!_refundChecking.has(r.id)) _refundChecking.set(r.id, checkRefundReminder(r).catch(e => { console.error("[financials] refund check failed:", e.message); return false; }).finally(() => _refundChecking.delete(r.id)));
      if (await _refundChecking.get(r.id)) continue;
    }
    out.push({ id: r.id, text: r.text, linkUrl: r.linkUrl || null, linkLabel: r.linkLabel || null });
  }
  return out;
}

// ── Wise ──
async function wiseSend(acct, path, method, body) {
  const r = await fetch(`${WISE_API}${path}`, { method, headers: { Authorization: `Bearer ${acct.token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Wise: ${j?.errors?.[0]?.message || j?.error_description || j?.error || j?.message || `HTTP ${r.status}`}${r.status === 401 || r.status === 403 ? " (the API token may need Full access instead of Read only)" : ""}`);
  return j;
}
export async function ensureWiseWebhook(acct) {
  const url = hookUrl("wise", acct.id);
  const ids = [];
  try {
    for (const prof of await wiseGet(acct, "/v2/profiles") || []) {
      const subs = await wiseGet(acct, `/v3/profiles/${prof.id}/subscriptions`).catch(() => []);
      let sub = (subs || []).find(x => x.delivery?.url === url);
      if (!sub) sub = await wiseSend(acct, `/v3/profiles/${prof.id}/subscriptions`, "POST", { name: "PRA CRM Financials", trigger_on: "balances#credit", delivery: { version: "2.0.0", url } });
      ids.push(sub.id);
    }
    saveHooksState(h => ({ ...h, wise: { ...(h.wise || {}), [acct.id]: { on: true, subscriptionIds: ids, url, at: nowIso(), error: null } } }));
  } catch (e) {
    saveHooksState(h => ({ ...h, wise: { ...(h.wise || {}), [acct.id]: { on: false, url, at: nowIso(), error: e.message } } }));
    throw e;
  }
  return ids;
}
async function syncOneSource(kind, acct) {
  const settings = getFinancialsSettings();
  const key = `${kind}:${acct.id}`;
  const state = (await fdb.getSourceStates()).find(s => s.key === key);
  const fn = { paypal: syncPaypal, wise: syncWise, kurv: syncKurv }[kind];
  const n = await fn(acct, settings, state);
  console.log(`[financials] ${key} instant sync: ${n} rows`);
  await matchAfterInstant();
}

// ── Bank (Plaid) ──
// Deposits whose description holds one of these are money already counted
// in a processor (its payout to the bank), so they're transfers, not sales.
const DEFAULT_BANK_SKIP = ["paypal", "wise", "transferwise", "kurv"];
const PLAID_HOSTS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };
function plaidCfg() { const c = readAll().financialsPlaid || {}; return { env: "production", items: [], skip: DEFAULT_BANK_SKIP, ...c }; }
function savePlaid(fn) { const all = readAll(); all.financialsPlaid = fn(plaidCfg()); writeJson(INTEGRATIONS_FILE, all); }
async function plaid(path, body) {
  const c = plaidCfg();
  if (!c.clientId || !c.secret) throw new Error("Plaid isn't set up -- paste its client ID and secret first");
  const r = await fetch(`${PLAID_HOSTS[c.env] || PLAID_HOSTS.production}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: c.clientId, secret: c.secret, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Plaid: ${j.error_message || j.error_code || `HTTP ${r.status}`}`);
  return j;
}
const titleCase = (s) => String(s || "").toLowerCase().replace(/\b[a-z]/g, m => m.toUpperCase()).trim();
function bankRow(item, t, settings, skip) {
  const desc = t.original_description || t.name || "";
  const hay = `${desc} ${t.merchant_name || ""} ${(t.counterparties || []).map(c => c.name).join(" ")}`.toLowerCase();
  // Plaid amounts: positive = money out of the account, negative = money in.
  const inflow = t.amount < 0;
  const zelle = /zelle\s+(?:payment\s+)?from\s+(.+?)(?:\s+(?:on|conf|ref|for)\b|\s+[A-Z0-9]{8,}|$)/i.exec(desc);
  const payerName = zelle ? titleCase(zelle[1]) : (t.counterparties?.[0]?.name || null);
  const kind = !inflow ? "sent" : (skip.some(s => s && hay.includes(String(s).toLowerCase())) || isOwn(settings, payerName, null)) ? "transfer" : "payment";
  return {
    id: `plaid:${item.id}:${t.transaction_id}`, provider: "bank", account: item.label || item.institution || "Bank", txnId: t.transaction_id,
    occurredAt: t.datetime || t.authorized_datetime || `${t.date}T12:00:00-09:00`, amount: -Number(t.amount), fee: null,
    currency: t.iso_currency_code || "USD", kind, status: "posted", payerEmail: null, payerName, description: desc || null,
    raw: { account: t.account_id, category: t.personal_finance_category?.primary || null },
  };
}
async function syncPlaidItem(item) {
  const key = `plaid:${item.id}`;
  try {
    let cursor = item.cursor || null;
    const changed = [], removed = [];
    for (let i = 0; i < 100; i++) {
      const j = await plaid("/transactions/sync", { access_token: item.accessToken, ...(cursor ? { cursor } : {}), count: 500 });
      changed.push(...(j.added || []), ...(j.modified || []));
      removed.push(...(j.removed || []));
      cursor = j.next_cursor;
      if (!j.has_more) break;
    }
    const settings = getFinancialsSettings(), skip = plaidCfg().skip || DEFAULT_BANK_SKIP;
    const rows = changed.filter(t => !t.pending).map(t => bankRow(item, t, settings, skip));
    if (rows.length) await fdb.upsertPayments(await withUsd(rows));
    for (const r of removed) await fdb.deleteMissing(`plaid:${item.id}:${r.transaction_id}`, []);
    savePlaid(c => ({ ...c, items: c.items.map(x => x.id === item.id ? { ...x, cursor } : x) }));
    await fdb.setSourceState(key, { syncedThrough: nowIso(), count: rows.length });
    return rows.length;
  } catch (e) {
    await fdb.setSourceState(key, { error: e.message }).catch(() => {});
    throw e;
  }
}
// Re-applies the skip list to every bank row already saved (after it changes).
async function reclassifyBankRows() {
  const settings = getFinancialsSettings(), skip = plaidCfg().skip || DEFAULT_BANK_SKIP;
  const rows = await fdb.bankRowsForReclassify();
  for (const r of rows) {
    if (Number(r.amount) <= 0) continue;
    const hay = String(r.description || "").toLowerCase();
    const kind = (skip.some(s => s && hay.includes(String(s).toLowerCase())) || isOwn(settings, r.payer_name, null)) ? "transfer" : "payment";
    if (kind !== r.kind) await fdb.setPaymentKind(r.id, kind);
  }
}
function plaidPublic() {
  const c = plaidCfg();
  return { clientId: c.clientId || "", secretSet: !!c.secret, env: c.env, skip: c.skip, items: (c.items || []).map(x => ({ id: x.id, label: x.label || "", institution: x.institution || "", accounts: x.accounts || [] })) };
}

// Public webhook endpoints (no CRM login -- each one only triggers a fetch
// from the provider with our own credentials).
async function handleFinancialsHook(req, res, p) {
  const m = /^\/api\/financials-hooks\/(paypal-ipn|paypal|wise|plaid)(?:\/([^/]+))?$/.exec(p);
  if (!m || req.method !== "POST") return sendJson(res, 404, { error: "Not found" });
  if (m[1] === "paypal-ipn") {
    const raw = await readRawBody(req).catch(() => "");
    res.writeHead(200, { "Content-Type": "text/plain" }); res.end("OK");
    const acct = getFinancialsSettings().paypal.find(a => a.id === m[2]);
    if (acct && raw) paypalIpnPayment(acct, raw).catch(e => console.error("[financials] PayPal IPN failed:", e.message));
    return true;
  }
  const body = await readJsonBody(req).catch(() => ({}));
  sendJson(res, 200, { ok: true });
  const settings = getFinancialsSettings();
  if (m[1] === "paypal") {
    const acct = settings.paypal.find(a => a.id === m[2]);
    const type = body?.event_type;
    if (acct && PAYPAL_EVENTS.includes(type)) paypalHookPayment(acct, type, body?.resource?.id).catch(e => console.error("[financials] PayPal webhook failed:", e.message));
  } else if (m[1] === "wise") {
    const acct = settings.wise.find(a => a.id === m[2]);
    if (acct) syncSoon(`wise:${acct.id}`, () => syncOneSource("wise", acct));
  } else {
    const item = (plaidCfg().items || []).find(x => x.itemId === body?.item_id);
    if (item && body?.webhook_type === "TRANSACTIONS") syncSoon(`plaid:${item.id}`, async () => { await syncPlaidItem(item); await matchAfterInstant(); });
  }
  return true;
}

// ── Routes ─────────────────────────────────────────────────────────────
function maskedSettings() {
  const s = getFinancialsSettings();
  return {
    paypal: s.paypal.map(a => ({ id: a.id, label: a.label || "", clientId: a.clientId || "", secretSet: !!a.clientSecret })),
    wise: s.wise.map(a => ({ id: a.id, label: a.label || "", tokenSet: !!a.token })),
    kurv: s.kurv.map(a => ({ id: a.id, label: a.label || "", keySet: !!a.key })),
    emails: s.emails,
    inboxes: gmailInboxes(),
    sheets: s.sheets,
    ownNames: s.ownNames,
    hooks: { paypal: hooksState().paypal || {}, wise: hooksState().wise || {}, ipn: hooksState().ipn || {}, ipnUrls: Object.fromEntries(s.paypal.filter(a => a.id).map(a => [a.id, hookUrl("paypal-ipn", a.id)])) },
    plaid: plaidPublic(),
  };
}
export async function handleFinancialsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/financials")) return false;
  if (p.startsWith("/api/financials-hooks/")) return handleFinancialsHook(req, res, p);
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });
  if (p === "/api/financials/refund-reminders" && req.method === "GET") return sendJson(res, 200, { reminders: await activeRefundReminders() });
  // Which accounts feed "Processors" / "Plaid" (hover lists on Logs + Reporting).
  if (p === "/api/financials/sources" && req.method === "GET") {
    const s = getFinancialsSettings(), h = hooksState();
    const strip = (label, word) => String(label || "").replace(new RegExp("^\\s*" + word + "\\s*", "i"), "").trim();
    return sendJson(res, 200, {
      processors: [
        // gmail PayPal (where nearly every sale lands) first, then Kurv, then Wise (Lee, 2026-12-01).
        ...[...s.paypal].sort((a, b) => /gmail/i.test(b.label || "") - /gmail/i.test(a.label || "")).map(a => ({ name: "PayPal", detail: strip(a.label, "paypal"), live: !!(h.paypal?.[a.id]?.on || h.ipn?.[a.id]) })),
        ...s.kurv.map(a => ({ name: "Kurv", detail: strip(a.label, "kurv"), live: false })),
        ...s.wise.map(a => ({ name: "Wise", detail: strip(a.label, "wise"), live: !!h.wise?.[a.id]?.on })),
        ...s.emails.map(a => ({ name: a.label || "Sale emails", detail: a.inbox || "", live: false })),
        ...s.sheets.map(a => ({ name: a.label || "Sheet", detail: a.tab || "", live: false })),
      ],
      plaid: (plaidCfg().items || []).map(x => ({ name: x.institution || x.label || "Bank", accounts: x.accounts || [] })),
    });
  }
  if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
  if (!fdb.financialsDbAvailable()) return sendJson(res, 503, { error: "No database configured" });

  try {
    if (p === "/api/financials/settings" && req.method === "GET") {
      const states = await fdb.getSourceStates();
      return sendJson(res, 200, { ...maskedSettings(), states, syncing: financialsSyncRunning() });
    }
    if (p === "/api/financials/settings" && req.method === "POST") {
      const body = await readJsonBody(req);
      const all = readAll();
      const cur = getFinancialsSettings();
      const next = { ...cur };
      // Blank secret = keep the saved one (secrets are never sent back to the page).
      if (Array.isArray(body.paypal)) {
        next.paypal = body.paypal.filter(a => a && (a.clientId || a.id)).map(a => {
          const old = cur.paypal.find(o => o.id === a.id);
          return { id: old?.id || randomUUID(), label: String(a.label || "").trim(), clientId: String(a.clientId || "").trim(), clientSecret: String(a.clientSecret || "").trim() || old?.clientSecret || "" };
        });
      }
      if (Array.isArray(body.wise)) {
        next.wise = body.wise.filter(a => a && (a.token || a.id)).map(a => {
          const old = cur.wise.find(o => o.id === a.id);
          return { id: old?.id || randomUUID(), label: String(a.label || "").trim(), token: String(a.token || "").trim() || old?.token || "" };
        });
      }
      if (Array.isArray(body.kurv)) {
        next.kurv = body.kurv.filter(a => a && (a.key || a.id)).map(a => {
          const old = cur.kurv.find(o => o.id === a.id);
          return { id: old?.id || randomUUID(), label: String(a.label || "").trim(), key: String(a.key || "").trim() || old?.key || "" };
        });
      }
      if (Array.isArray(body.emails)) {
        next.emails = body.emails.filter(a => a && a.inbox).map(a => ({
          id: cur.emails.find(o => o.id === a.id)?.id || randomUUID(), label: String(a.label || "").trim(),
          provider: ["swipesimple", "kurv", "other"].includes(a.provider) ? a.provider : "swipesimple",
          inbox: String(a.inbox).trim(), query: String(a.query || "").trim() || "swipesimple",
        }));
        for (const old of cur.emails) {
          if (next.emails.some(n => n.id === old.id)) continue;
          await fdb.deleteMissing(`email:${old.id}:`, []);
          await fdb.resetSourceState(`email:${old.id}`);
        }
      }
      if (Array.isArray(body.sheets)) {
        const PROVIDERS = ["kurv", "swipesimple", "paypal", "wise", "other"];
        next.sheets = body.sheets.filter(a => a && a.sheetId).map(a => ({
          id: cur.sheets.find(o => o.id === a.id)?.id || randomUUID(),
          label: String(a.label || "").trim(), provider: PROVIDERS.includes(a.provider) ? a.provider : "other",
          sheetId: parseSheetId(a.sheetId), tab: String(a.tab || "").trim(),
          mapping: Object.fromEntries(CSV_FIELDS.map(f => [f, String(a.mapping?.[f] || "").trim()]).filter(([, v]) => v)),
        }));
        // A removed sheet's payments go with it.
        for (const old of cur.sheets) {
          if (next.sheets.some(n => n.id === old.id)) continue;
          await fdb.deleteMissing(`sheet:${old.id}:`, []);
          await fdb.resetSourceState(`sheet:${old.id}`);
        }
      }
      if (Array.isArray(body.ownNames)) next.ownNames = body.ownNames.map(s => String(s).trim()).filter(Boolean);
      all.financials = next;
      writeJson(INTEGRATIONS_FILE, all);
      // A newly connected account starts syncing right away.
      syncAllFinancials().catch(e => console.error("[financials] sync failed:", e.message));
      return sendJson(res, 200, { ok: true, ...maskedSettings() });
    }
    // Instant updates: register the PayPal webhook / Wise subscription for one account.
    if (p === "/api/financials/instant-updates" && req.method === "POST") {
      const { kind, id } = await readJsonBody(req);
      const settings = getFinancialsSettings();
      const acct = (kind === "paypal" ? settings.paypal : kind === "wise" ? settings.wise : []).find(a => a.id === id);
      if (!acct) return sendJson(res, 404, { error: "Account not found" });
      try {
        if (kind === "paypal") await ensurePaypalWebhook(acct); else await ensureWiseWebhook(acct);
      } catch (e) {
        if (kind === "paypal") saveHooksState(h => ({ ...h, paypal: { ...(h.paypal || {}), [acct.id]: { on: false, at: nowIso(), error: e.message } } }));
        return sendJson(res, 400, { error: e.message });
      }
      return sendJson(res, 200, { ok: true, hooks: maskedSettings().hooks });
    }
    // ── Bank (Plaid) ──
    if (p === "/api/financials/plaid/config" && req.method === "POST") {
      const body = await readJsonBody(req);
      const skipBefore = JSON.stringify(plaidCfg().skip);
      savePlaid(c => ({
        ...c,
        clientId: body.clientId !== undefined ? String(body.clientId).trim() : c.clientId,
        secret: String(body.secret || "").trim() || c.secret,
        env: body.env === "sandbox" ? "sandbox" : body.env === "production" ? "production" : c.env,
        skip: Array.isArray(body.skip) ? body.skip.map(x => String(x).trim().toLowerCase()).filter(Boolean) : c.skip,
      }));
      if (JSON.stringify(plaidCfg().skip) !== skipBefore) await reclassifyBankRows();
      return sendJson(res, 200, { ok: true, plaid: plaidPublic() });
    }
    if (p === "/api/financials/plaid/link-token" && req.method === "POST") {
      const j = await plaid("/link/token/create", {
        client_name: "Pacific Rim Athletics CRM", language: "en", country_codes: ["US"], user: { client_user_id: String(me.id) },
        products: ["transactions"], transactions: { days_requested: 730 }, webhook: hookUrl("plaid"),
      });
      return sendJson(res, 200, { linkToken: j.link_token });
    }
    if (p === "/api/financials/plaid/exchange" && req.method === "POST") {
      const { publicToken, institution, accounts } = await readJsonBody(req);
      const j = await plaid("/item/public_token/exchange", { public_token: publicToken });
      const item = { id: randomUUID(), itemId: j.item_id, accessToken: j.access_token, institution: String(institution || "Bank"), label: String(institution || "Bank"),
        accounts: (Array.isArray(accounts) ? accounts : []).map(a => `${a.name || ""}${a.mask ? " ··" + a.mask : ""}`.trim()).filter(Boolean), cursor: null, createdAt: nowIso() };
      savePlaid(c => ({ ...c, items: [...(c.items || []), item] }));
      syncPlaidItem(item).then(matchAfterInstant).catch(e => console.error("[financials] first bank sync failed:", e.message));
      return sendJson(res, 200, { ok: true, plaid: plaidPublic() });
    }
    if (p === "/api/financials/plaid/remove" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const item = (plaidCfg().items || []).find(x => x.id === id);
      if (!item) return sendJson(res, 404, { error: "Not found" });
      await plaid("/item/remove", { access_token: item.accessToken }).catch(() => {});
      savePlaid(c => ({ ...c, items: (c.items || []).filter(x => x.id !== id) }));
      await fdb.deleteMissing(`plaid:${id}:`, []);
      await fdb.resetSourceState(`plaid:${id}`);
      return sendJson(res, 200, { ok: true, plaid: plaidPublic() });
    }
    // Every deposit label the bank has sent, so Lee can pick what counts.
    if (p === "/api/financials/plaid/labels" && req.method === "GET") {
      return sendJson(res, 200, { labels: await fdb.bankDepositLabels(), skip: plaidCfg().skip });
    }
    if (p === "/api/financials/sync" && req.method === "POST") {
      syncAllFinancials().catch(e => console.error("[financials] sync failed:", e.message));
      return sendJson(res, 200, { ok: true, started: true });
    }
    if (p === "/api/financials/summary" && req.method === "GET") {
      const { startMs, endMs, start, end } = rangeMs(url.searchParams.get("start"), url.searchParams.get("end"));
      return sendJson(res, 200, { start, end, ...(await fdb.financialsSummary(startMs, endMs)) });
    }
    if (p === "/api/financials/payments" && req.method === "GET") {
      const sp = url.searchParams;
      const { startMs, endMs } = rangeMs(sp.get("start"), sp.get("end"));
      return sendJson(res, 200, await fdb.listPayments({
        startMs, endMs, provider: sp.get("provider") || null, kind: sp.get("kind") || null, unmatched: sp.get("unmatched") === "1",
        search: sp.get("q") || null, limit: sp.get("limit"), offset: sp.get("offset"),
      }));
    }
    const m = p.match(/^\/api\/financials\/payments\/(.+)$/);
    if (m && req.method === "PATCH") {
      const body = await readJsonBody(req);
      await fdb.setPaymentFields(decodeURIComponent(m[1]), { excluded: body.excluded, contactId: body.contactId });
      return sendJson(res, 200, { ok: true });
    }
    // What an email source would pick up: the last 30 days of matching emails and how each parsed.
    if (p === "/api/financials/email-preview" && req.method === "POST") {
      const body = await readJsonBody(req);
      const mails = await fetchSaleEmails({ inbox: body.inbox, query: body.query }, { newerThanDays: 30, max: 15 });
      return sendJson(res, 200, { emails: mails.map(m => ({ subject: m.subject, from: m.from, date: m.date, ...m.parsed })) });
    }
    if (p === "/api/financials/sheet-tabs" && req.method === "GET") {
      return sendJson(res, 200, await sheetTabs(url.searchParams.get("sheetId")));
    }
    // What a sheet source would import, before saving it: headers, the column
    // mapping (guessed unless given), totals and the first rows.
    if (p === "/api/financials/sheet-preview" && req.method === "POST") {
      const body = await readJsonBody(req);
      const grid = await readSheetGrid(body.sheetId, body.tab);
      const parsed = gridToPayments({ grid, src: { id: "preview", label: body.label, provider: body.provider, mapping: body.mapping } });
      const revenue = parsed.rows.filter(r => fdb.REVENUE_KINDS.includes(r.kind)).reduce((t, r) => t + r.amount, 0);
      return sendJson(res, 200, {
        headers: parsed.headers, mapping: parsed.mapping, fields: CSV_FIELDS, count: parsed.rows.length, skipped: parsed.skipped.length,
        skippedSample: parsed.skipped.slice(0, 8), revenue: Math.round(revenue * 100) / 100, preview: parsed.rows.slice(0, 8),
      });
    }
  } catch (e) {
    console.error("[financials]", p, e);
    return sendJson(res, 500, { error: e.message });
  }
  return false;
}
