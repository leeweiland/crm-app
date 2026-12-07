// Payments from the Enroll popup (Lee, 2026-11-28): Alexis is on a call, picks
// the processor in the popup's Payment dropdown and either
//   - types the buyer's card into PayPal card fields right in the popup
//     ("Submit payment now"), or
//   - sends a payment link by SMS + email ("Send payment link"):
//       PayPal -> our own /pay/<token> page (card fields, Apple/Google Pay,
//                 PayPal and Venmo buttons), captured here the moment they pay
//       Kurv   -> a pre-filled Kurv POS link; paid = a Kurv payment of that
//                 amount after the link went out (Kurv's payment requests need
//                 its Build plan, so there's no exact id to look up)
// The popup polls /api/enroll-pay/status/:id and saves the enrollment itself
// as soon as the payment is in. A payment that lands after the popup was
// closed shows as "Paid -- Save to enroll" the next time Enroll is opened.
// PayPal = the leeaweiland@gmail.com account (same one the Protocol checkouts
// use, Settings -> Financials). Manual processors (Venmo, Wise, Zelle, bank
// transfer...) only need "our details", saved under integrations.enrollPay.
import { randomUUID, randomBytes } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { getContactById } from "./contacts_db.js";
import { logMessage } from "./message_log.js";
import { getFinancialsSettings } from "./financials_backend.js";
import { getPublicBaseUrl } from "./integrations_backend.js";

const PAYMENTS_FILE = "crm_enroll_payments.json";
const INTEGRATIONS_FILE = "crm_integrations.json";
const PAYPAL_API = process.env.HC_PAYPAL_API || "https://api-m.paypal.com";
const PAYPAL_ACCOUNT_MATCH = /leeaweiland@gmail\.com/i;
const KURV_API = "https://api.kurv.app";
const DETAIL_KEYS = ["venmo", "wiseLink", "wiseDetails", "zelle", "bank"];

const publicBase = () => String(process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "https://crm-app-production-eb8f.up.railway.app").replace(/\/+$/, "");
// Payment links go out on our own domain (Lee, 2026-12-05): pay.pacificrimathletics.com
// is a Railway custom domain on this same service. Until its DNS + certificate
// are live, links fall back to the Railway address; the switch happens by
// itself once /pay/_ping answers through the new domain (checked at most
// once a minute, only when a link is made).
const PAY_DOMAIN = String(process.env.PAY_PUBLIC_URL || "https://pay.pacificrimathletics.com").replace(/\/+$/, "");
let payDomainOk = false, payDomainCheckedAt = 0;
async function payBase() {
  if (!payDomainOk && Date.now() - payDomainCheckedAt > 60000) {
    payDomainCheckedAt = Date.now();
    try { const r = await fetch(`${PAY_DOMAIN}/pay/_ping`, { signal: AbortSignal.timeout(4000) }); payDomainOk = r.status === 204; } catch { /* not live yet */ }
  }
  return payDomainOk ? PAY_DOMAIN : publicBase();
}
// Short link code: 7 letters/digits (62^7 ~ 3.5 trillion), never reused.
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
function newPayToken() {
  const used = new Set(readRecords().map(r => r.token));
  for (;;) {
    const b = randomBytes(7);
    const t = Array.from(b, x => CODE_CHARS[x % CODE_CHARS.length]).join("");
    if (!used.has(t)) return t;
  }
}
const money = (n) => Number(n || 0).toFixed(2);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nowIso = () => new Date().toISOString();

function readRecords() { return readJson(PAYMENTS_FILE, []); }
function updateRecord(id, fn) {
  const all = readRecords();
  const i = all.findIndex(r => r.id === id);
  if (i < 0) return null;
  all[i] = fn({ ...all[i] }) || all[i];
  writeJson(PAYMENTS_FILE, all);
  return all[i];
}
function addRecord(rec) {
  // Keep the file small: drop unpaid links older than 30 days.
  const cutoff = Date.now() - 30 * 86400000;
  const all = readRecords().filter(r => r.status === "paid" || new Date(r.createdAt).getTime() > cutoff);
  all.push(rec);
  writeJson(PAYMENTS_FILE, all);
  return rec;
}

export function getPayDetails() {
  const d = readJson(INTEGRATIONS_FILE, {}).enrollPay || {};
  const out = {};
  for (const k of DETAIL_KEYS) out[k] = typeof d[k] === "string" ? d[k] : "";
  return out;
}

// ── PayPal ──────────────────────────────────────────────────────────────
function paypalAccount() {
  const acct = getFinancialsSettings().paypal.find(a => PAYPAL_ACCOUNT_MATCH.test(a.label || "")) || null;
  if (!acct || !acct.clientId || !acct.clientSecret) throw new Error("The leeaweiland@gmail.com PayPal isn't set up in Settings -> Financials");
  return acct;
}
let ppToken = null;
async function paypalToken() {
  if (ppToken && ppToken.exp > Date.now() + 60000) return ppToken.token;
  const acct = paypalAccount();
  const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${acct.clientId}:${acct.clientSecret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`PayPal sign-in failed: ${j.error_description || j.error || r.status}`);
  ppToken = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
  return ppToken.token;
}
async function paypal(method, path, body, idem) {
  const headers = { Authorization: `Bearer ${await paypalToken()}`, "Content-Type": "application/json" };
  if (idem) headers["PayPal-Request-Id"] = idem;
  const r = await fetch(`${PAYPAL_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.details?.[0]?.description || j.message || `PayPal ${r.status}`); e.paypal = j; e.status = r.status; throw e; }
  return j;
}
async function createPaypalOrder(rec) {
  const o = await paypal("POST", "/v2/checkout/orders", {
    intent: "CAPTURE",
    purchase_units: [{ custom_id: rec.id, description: `Pacific Rim Athletics - ${rec.program || "Coaching"}`.slice(0, 127), amount: { currency_code: "USD", value: money(rec.amount) } }],
    application_context: { brand_name: "Pacific Rim Athletics", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" },
  });
  updateRecord(rec.id, r => ({ ...r, ppOrderId: o.id, ppOrderIds: [...(r.ppOrderIds || []), o.id] }));
  return o.id;
}
// Capture an order that belongs to this record. { ok, rec } or { ok:false, error, retry }
async function capturePaypal(rec, orderID) {
  if (rec.status === "paid") return { ok: true, rec };
  if (!(rec.ppOrderIds || []).includes(orderID)) return { ok: false, error: "Unknown order" };
  let cap;
  try { cap = await paypal("POST", `/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`, {}, `ep-capture-${rec.id}-${orderID}`); }
  catch (e) {
    if (e.paypal?.details?.[0]?.issue === "INSTRUMENT_DECLINED") return { ok: false, error: "The card was declined. Please check the details or try another card.", retry: true };
    if (e.paypal?.details?.[0]?.issue === "ORDER_ALREADY_CAPTURED") cap = await paypal("GET", `/v2/checkout/orders/${encodeURIComponent(orderID)}`);
    else return { ok: false, error: e.message || "The payment did not go through." };
  }
  const c = cap.purchase_units?.[0]?.payments?.captures?.[0];
  if (cap.status !== "COMPLETED" || !c || !["COMPLETED", "PENDING"].includes(c.status)) return { ok: false, error: `The payment did not go through (${c?.status || cap.status}).`, retry: true };
  const src = Object.keys(cap.payment_source || {})[0] || "paypal"; // card | paypal | venmo | apple_pay | google_pay
  const paid = updateRecord(rec.id, r => ({ ...r, status: "paid", paidAt: nowIso(), captureId: c.id, captureStatus: c.status, paidAmount: Number(c.amount?.value) || r.amount, paidVia: src, payerEmail: cap.payer?.email_address || null }));
  logPaid(paid);
  return { ok: true, rec: paid };
}

// ── Kurv ────────────────────────────────────────────────────────────────
function kurvKey() { return (getFinancialsSettings().kurv || []).find(a => a.key)?.key || null; }
async function createKurvLink(rec) {
  const key = kurvKey();
  if (!key) throw new Error("Kurv isn't connected in Settings -> Financials");
  const r = await fetch(`${KURV_API}/pos/generate-link`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: Number(money(rec.amount)), currency: "USD", payment_type: "DB", description: `${rec.program || "Coaching"} - ${rec.name || ""}`.slice(0, 120) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !(j.short_url || j.long_url)) throw new Error(`Kurv: ${j.error_message || j.errors?.[0]?.message || j.message || r.status}`);
  return j.short_url || j.long_url;
}
// Paid = a successful Kurv payment of exactly this amount made after the
// link went out, not already claimed by another link. Checked at most every
// 3s per record; the popup only asks when something happens.
const kurvChecked = new Map();
async function checkKurv(rec) {
  if (rec.status === "paid") return rec;
  if (Date.now() - (kurvChecked.get(rec.id) || 0) < 3000) return rec; // only asked on demand (window closed / focus / Check payment), never on a timer
  kurvChecked.set(rec.id, Date.now());
  const key = kurvKey();
  if (!key) return rec;
  const ymd = (d) => d.toISOString().slice(0, 10);
  const sent = new Date(rec.sentAt || rec.createdAt);
  const qs = new URLSearchParams({ start_date: ymd(new Date(sent.getTime() - 86400000)), end_date: ymd(new Date(Date.now() + 86400000)), page: "1", limit: "100" });
  const r = await fetch(`${KURV_API}/payments?${qs}`, { headers: { Authorization: `Bearer ${key}` } }).catch(() => null);
  const j = r && r.ok ? await r.json().catch(() => ({})) : {};
  const claimed = new Set(readRecords().map(x => x.kurvPaymentId).filter(Boolean));
  const hit = (j.payments || []).find(x => {
    const ok = x.status === "success" || x.status === "ACK" || x.status_label === "success";
    const t = new Date(x.payment_date || x.transaction_date || 0).getTime();
    return ok && !claimed.has(x.payment_id) && Math.abs((Number(x.amount) || 0) - Number(rec.amount)) < 0.005 && (!t || t >= sent.getTime() - 10 * 60000);
  });
  if (!hit) return rec;
  const paid = updateRecord(rec.id, x => ({ ...x, status: "paid", paidAt: nowIso(), paidAmount: Number(hit.amount) || x.amount, paidVia: "kurv", kurvPaymentId: hit.payment_id }));
  logPaid(paid);
  return paid;
}

function logPaid(rec) {
  try {
    const via = { card: "card", paypal: "PayPal", venmo: "Venmo", apple_pay: "Apple Pay", google_pay: "Google Pay", kurv: "Kurv link" }[rec.paidVia] || rec.paidVia;
    const proc = rec.processor === "kurv" ? "Kurv" : "PayPal";
    logMessage({
      channel: "purchase", direction: "inbound", contactId: rec.contactId, sourceType: "enroll_payment", sourceId: rec.id,
      subject: `Paid: ${rec.program || "Enrollment"} $${money(rec.paidAmount || rec.amount)} (${proc}${via && via !== proc ? `, ${via}` : ""})`,
      body: [`${rec.method === "card" ? `Card entered in the CRM by ${rec.by || "staff"}` : `Payment link sent by ${rec.by || "staff"}`}`, rec.captureId ? `PayPal capture ${rec.captureId}` : "", rec.kurvPaymentId ? `Kurv payment ${rec.kurvPaymentId}` : ""].filter(Boolean).join("\n"),
      bodyPreview: `$${money(rec.paidAmount || rec.amount)} via ${proc}`, status: "received",
    });
  } catch (e) { console.error("[enroll-pay] activity log failed:", e.message); }
}

function publicRec(r) {
  if (!r) return null;
  return { id: r.id, contactId: r.contactId, processor: r.processor, method: r.method, amount: r.amount, program: r.program, status: r.status, url: r.url || null, sentAt: r.sentAt || null, paidAt: r.paidAt || null, paidAmount: r.paidAmount || null, paidVia: r.paidVia || null, recordedAt: r.recordedAt || null, createdAt: r.createdAt, name: r.name || "", by: r.by || "", byId: r.byId || null, processorLabel: PROC_LABEL[r.processor] || r.processor, snapshot: r.snapshot || null, remindAt: r.remindAt || null };
}
// The popup's whole form, saved with the payment so the enrollment can be
// finished later without retyping (banner Enroll Now / reopening Enroll).
function cleanSnapshot(snap) {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null;
  const out = {};
  for (const [k, v] of Object.entries(snap)) {
    if (k === "__proto__") continue;
    if (v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = typeof v === "string" ? v.slice(0, 2000) : v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map(x => ({ first: String(x?.first || "").slice(0, 80), last: String(x?.last || "").slice(0, 80) }));
  }
  return out;
}
// Next 9:00 AM in Anchorage (Lee + Alexis), as an ISO time.
function next9am() {
  const now = new Date();
  for (let add = 0; add < 3; add++) {
    for (let h = 0; h < 24; h++) {
      const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + add, h, 0, 0));
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Anchorage", hour: "numeric", hour12: false }).formatToParts(t);
      const hr = Number(parts.find(x => x.type === "hour")?.value);
      if (hr === 9 && t.getTime() > now.getTime() + 60000) return t.toISOString();
    }
  }
  return new Date(Date.now() + 12 * 3600e3).toISOString();
}
const PROC_LABEL = { paypal: "PayPal", kurv: "Kurv" };
const staffName = (me) => me?.first ? `${me.first} ${me.last || ""}`.trim() : (me?.email || "");

// ── Public pay page ─────────────────────────────────────────────────────
function payPage(rec, clientId) {
  const first = esc(rec.first || "");
  const paid = rec.status === "paid";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Payment | Pacific Rim Athletics</title><meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Aldrich&family=Jost:wght@400;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/challenge/hc.css">
<style>.pp-wrap{max-width:520px;margin:0 auto;padding:24px 16px}.pp-amt{font-family:CGB,Jost,sans-serif;font-size:40px;text-align:center;margin:4px 0 2px}.pp-prog{text-align:center;color:#d9d9e0;margin:0 0 16px}#venmo-button{margin-top:10px}</style>
</head><body>
<div class="hc-top" style="justify-content:center;padding:18px 20px 14px"><img src="/assets/pra-logo.png" alt="Pacific Rim Athletics" style="width:150px;height:auto;display:block"></div>
<div class="pp-wrap"><div class="card">
  <div class="label center">${first ? `${first}, your payment` : "Your payment"}</div>
  <div class="pp-amt">$${money(rec.amount)}</div>
  <p class="pp-prog">${esc(rec.program || "")}</p>
  ${paid ? `<p class="center"><b>Payment received. Thank you!</b><br>You can close this page.</p>` : `
  <div id="err" class="err" hidden></div>
  <div id="pay-methods">
    <div id="pay-express" hidden><div id="xp-apple"></div><div id="xp-google"></div><div class="pay-or"><span>or pay with card</span></div></div>
    <div id="pay-card" hidden>
      <div id="cf-number" class="cf"></div>
      <div class="cf-row"><div id="cf-expiry" class="cf"></div><div id="cf-cvv" class="cf"></div></div>
      <button id="cf-pay" class="cf-pay" type="button">Pay $${money(rec.amount)}</button>
      <div class="pay-or"><span>or</span></div>
    </div>
    <div id="paypal-buttons"></div>
    <div id="venmo-button"></div>
  </div>
  <p class="fine center">Apple Pay, Google Pay, any debit/credit card, PayPal or Venmo. 256-bit secure checkout.</p>`}
</div></div>
${paid ? "" : `<script src="https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=USD&intent=capture&components=buttons,card-fields,applepay,googlepay&enable-funding=card,venmo&disable-funding=paylater" data-page-type="checkout"></script>
<script src="/challenge/pay.js"></script>
<script>
(function(){
  var api = location.pathname.replace(/\\/+$/, '');
  var errEl = document.getElementById('err');
  function showErr(m){ errEl.textContent = m || ''; errEl.hidden = !m; }
  function done(){ document.getElementById('pay-methods').innerHTML = '<p class="center"><b>Payment received. Thank you!</b><br>You can close this page.</p>'; document.querySelector('.fine') && document.querySelector('.fine').remove(); }
  if (!window.PRAPay || !window.paypal) { showErr('Checkout is temporarily unavailable. Please reply to the message with this link.'); return; }
  PRAPay.mount({ api: api, valid: function(){ return true; }, payload: function(){ return {}; }, total: function(){ return ${Number(money(rec.amount))}; }, onPaid: done, showErr: showErr });
  try {
    var vb = paypal.Buttons({ fundingSource: paypal.FUNDING.VENMO, style: { height: 48 },
      createOrder: function(){ return fetch(api + '/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(function(r){ return r.json(); }).then(function(j){ if (!j.id) throw new Error(j.error); return j.id; }); },
      onApprove: function(d){ return fetch(api + '/capture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderID: d.orderID }) }).then(function(r){ return r.json().then(function(j){ if (!r.ok) showErr(j.error || 'The payment did not go through.'); else done(); }); }); },
      onError: function(){ showErr('The payment did not go through. Please try again or use a card.'); } });
    if (vb.isEligible()) vb.render('#venmo-button');
  } catch (e) {}
})();
</script>`}
</body></html>`;
}

// ── Routes ──────────────────────────────────────────────────────────────
export async function handleEnrollPayRequest(req, res, url) {
  const p = url.pathname;

  // Public: the buyer's payment page + its order/capture calls.
  if (p === "/pay/_ping") { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); return true; }
  const pm = /^\/pay\/([A-Za-z0-9_-]{6,64})(\/order|\/capture)?\/?$/.exec(p);
  if (pm) {
    const rec = readRecords().find(r => r.token === pm[1] && r.processor === "paypal");
    if (!rec) { res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" }); res.end("<p style='font-family:sans-serif'>This payment link is no longer valid.</p>"); return true; }
    try {
      if (!pm[2] && req.method === "GET") {
        let clientId = "";
        try { clientId = paypalAccount().clientId; } catch { /* page shows the unavailable message */ }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(payPage(rec, clientId));
        return true;
      }
      if (pm[2] === "/order" && req.method === "POST") {
        if (rec.status === "paid") return sendJson(res, 409, { error: "This has already been paid. Thank you!" });
        return sendJson(res, 200, { id: await createPaypalOrder(rec) });
      }
      if (pm[2] === "/capture" && req.method === "POST") {
        const { orderID } = await readJsonBody(req);
        const fresh = readRecords().find(r => r.id === rec.id);
        const out = await capturePaypal(fresh, String(orderID || ""));
        return out.ok ? sendJson(res, 200, { ok: true }) : sendJson(res, out.retry ? 402 : 400, { error: out.error, retry: !!out.retry });
      }
    } catch (e) {
      console.error("[enroll-pay] pay page:", e.message, e.paypal ? JSON.stringify(e.paypal).slice(0, 300) : "");
      return sendJson(res, 500, { error: "Something went wrong. Please try again." });
    }
    res.writeHead(405); res.end(); return true;
  }

  if (!p.startsWith("/api/enroll-pay/")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  try {
    if (p === "/api/enroll-pay/config" && req.method === "GET") {
      let paypalClientId = "";
      try { paypalClientId = paypalAccount().clientId; } catch { /* card fields + PayPal links hidden */ }
      return sendJson(res, 200, { paypalClientId, kurv: !!kurvKey(), details: getPayDetails(), canEditDetails: isAdmin(me) });
    }
    if (p === "/api/enroll-pay/details" && req.method === "POST") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const body = await readJsonBody(req);
      const all = readJson(INTEGRATIONS_FILE, {});
      const cur = getPayDetails();
      for (const k of DETAIL_KEYS) if (typeof body[k] === "string") cur[k] = body[k].trim().slice(0, 2000);
      all.enrollPay = { ...cur, updatedAt: nowIso() };
      writeJson(INTEGRATIONS_FILE, all);
      return sendJson(res, 200, { ok: true, details: getPayDetails() });
    }

    // Card typed into the popup: create + capture through PayPal card fields.
    if (p === "/api/enroll-pay/order" && req.method === "POST") {
      const { contactId, amount, program, snapshot } = await readJsonBody(req);
      const contact = contactId && getContactById(contactId);
      const amt = Math.round(Number(amount) * 100) / 100;
      if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
      if (!(amt > 0)) return sendJson(res, 400, { error: "Enter the amount first" });
      const rec = addRecord({ id: randomUUID(), contactId, processor: "paypal", method: "card", amount: amt, program: String(program || "").slice(0, 120), name: [contact.first, contact.last].filter(Boolean).join(" "), first: contact.first || "", by: staffName(me), byId: me.id, status: "created", snapshot: cleanSnapshot(snapshot), createdAt: nowIso() });
      return sendJson(res, 200, { id: await createPaypalOrder(rec), recId: rec.id });
    }
    if (p === "/api/enroll-pay/capture" && req.method === "POST") {
      const { orderID } = await readJsonBody(req);
      const rec = readRecords().find(r => (r.ppOrderIds || []).includes(String(orderID || "")));
      if (!rec) return sendJson(res, 400, { error: "Unknown order" });
      const out = await capturePaypal(rec, String(orderID));
      return out.ok ? sendJson(res, 200, { ok: true, payment: publicRec(out.rec) }) : sendJson(res, out.retry ? 402 : 400, { error: out.error, retry: !!out.retry });
    }

    // Payment link (PayPal page or Kurv). The popup sends the message itself
    // through /api/inbox/send, so it shows in the thread like any other text.
    if (p === "/api/enroll-pay/link" && req.method === "POST") {
      const { contactId, amount, program, processor, snapshot } = await readJsonBody(req);
      const contact = contactId && getContactById(contactId);
      const amt = Math.round(Number(amount) * 100) / 100;
      if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
      if (!(amt > 0)) return sendJson(res, 400, { error: "Enter the amount first" });
      if (!["paypal", "kurv"].includes(processor)) return sendJson(res, 400, { error: "Links are only for PayPal and Kurv" });
      const rec = { id: randomUUID(), token: newPayToken(), contactId, processor, method: "link", amount: amt, program: String(program || "").slice(0, 120), name: [contact.first, contact.last].filter(Boolean).join(" "), first: contact.first || "", by: staffName(me), byId: me.id, status: "sent", snapshot: cleanSnapshot(snapshot), createdAt: nowIso(), sentAt: nowIso() };
      rec.url = processor === "paypal" ? `${await payBase()}/pay/${rec.token}` : await createKurvLink(rec);
      addRecord(rec);
      return sendJson(res, 200, { ok: true, payment: publicRec(rec) });
    }
    const sm = /^\/api\/enroll-pay\/status\/([0-9a-f-]{36})$/.exec(p);
    if (sm && req.method === "GET") {
      let rec = readRecords().find(r => r.id === sm[1]);
      if (!rec) return sendJson(res, 404, { error: "Not found" });
      if (rec.processor === "kurv" && rec.status !== "paid") rec = await checkKurv(rec);
      return sendJson(res, 200, { payment: publicRec(rec) });
    }
    // Latest payment for this contact the popup should pick up: paid but not
    // yet saved as an enrollment, or a link still waiting (last 3 days).
    if (p === "/api/enroll-pay/pending" && req.method === "GET") {
      const contactId = url.searchParams.get("contactId");
      const since = Date.now() - 3 * 86400000;
      const mine = readRecords().filter(r => r.contactId === contactId && !r.recordedAt && !r.cancelledAt && new Date(r.createdAt).getTime() > since && (r.status === "paid" || r.status === "sent" || r.status === "pending"));
      mine.sort((a, b) => (a.status === "paid") - (b.status === "paid") || String(a.createdAt).localeCompare(String(b.createdAt)));
      const want = url.searchParams.get("id");
      if (want) { const r = mine.find(x => x.id === want); if (r) { mine.length = 0; mine.push(r); } }
      let rec = mine[mine.length - 1] || null;
      if (rec && rec.processor === "kurv" && rec.status !== "paid") rec = await checkKurv(rec);
      return sendJson(res, 200, { payment: publicRec(rec) });
    }
    // Manual processor (Zelle, Venmo, Wise, bank, SwipeSimple, Melio, Cash):
    // the CRM can't see the money, so the form is saved as "pending" and the
    // green banner asks to confirm 2 hours later, then every 9 AM.
    if (p === "/api/enroll-pay/pending-save" && req.method === "POST") {
      const { contactId, amount, program, processor, snapshot, replaceId } = await readJsonBody(req);
      const contact = contactId && getContactById(contactId);
      if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
      const fields = { amount: Math.round(Number(amount) * 100) / 100 || 0, program: String(program || "").slice(0, 120), processor: String(processor || "").slice(0, 40), snapshot: cleanSnapshot(snapshot) };
      if (replaceId) {
        const r = updateRecord(replaceId, x => x.status === "pending" && x.contactId === contactId ? { ...x, ...fields } : x);
        if (r && r.status === "pending") return sendJson(res, 200, { ok: true, payment: publicRec(r) });
      }
      const rec = addRecord({ id: randomUUID(), contactId, method: "manual", ...fields, name: [contact.first, contact.last].filter(Boolean).join(" "), first: contact.first || "", by: staffName(me), byId: me.id, status: "pending", createdAt: nowIso(), sentAt: nowIso(), remindAt: new Date(Date.now() + 2 * 3600e3).toISOString() });
      return sendJson(res, 200, { ok: true, payment: publicRec(rec) });
    }
    // Green banner: payments to finish enrolling -- paid PayPal/Kurv that
    // weren't saved yet, and manual ones due for a check. Read on page load
    // only. Staff see their own; admins see everyone's.
    if (p === "/api/enroll-pay/banner" && req.method === "GET") {
      const since = Date.now() - 14 * 86400000, now = Date.now();
      let list = readRecords().filter(r => !r.recordedAt && !r.cancelledAt && new Date(r.createdAt).getTime() > since && (isAdmin(me) || r.byId === me.id));
      // Kurv links can't tell us they're paid: look once per 10 min at most.
      for (const r of list.filter(x => x.processor === "kurv" && x.status === "sent")) {
        if (Date.now() - (kurvChecked.get(r.id) || 0) > 600000) { kurvChecked.delete(r.id); try { Object.assign(r, await checkKurv(r)); } catch { /* next time */ } }
      }
      list = list.filter(r => r.status === "paid" || (r.status === "pending" && new Date(r.remindAt || 0).getTime() <= now));
      return sendJson(res, 200, { items: list.map(publicRec) });
    }
    const snz = /^\/api\/enroll-pay\/snooze\/([0-9a-f-]{36})$/.exec(p);
    if (snz && req.method === "POST") {
      const rec = updateRecord(snz[1], r => ({ ...r, remindAt: next9am() }));
      return rec ? sendJson(res, 200, { ok: true, remindAt: rec.remindAt }) : sendJson(res, 404, { error: "Not found" });
    }
    const rm = /^\/api\/enroll-pay\/(recorded|cancel)\/([0-9a-f-]{36})$/.exec(p);
    if (rm && req.method === "POST") {
      const rec = updateRecord(rm[2], r => rm[1] === "recorded" ? { ...r, recordedAt: nowIso(), recordedBy: staffName(me) } : { ...r, cancelledAt: nowIso(), cancelledBy: staffName(me) });
      return rec ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: "Not found" });
    }
  } catch (e) {
    console.error("[enroll-pay]", p, e.message, e.paypal ? JSON.stringify(e.paypal).slice(0, 300) : "");
    return sendJson(res, 500, { error: e.message || "Something went wrong" });
  }
  return sendJson(res, 404, { error: "Not found" });
}
