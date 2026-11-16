// Powerbatics Handstand Protocol -- a self-contained low-ticket funnel served by
// the CRM: sales page -> checkout (challenge + checkbox order bumps, paid
// through PayPal: PayPal balance or guest debit/credit card) -> welcome page
// (video + book a Body Mastery Call) -> members page (the 21-day drip on the
// web; the app reads the same orders later).
//
// Nothing in here touches existing features: it owns its own routes, its own
// pages (challenge/*.html) and its own orders file. A buyer is matched to an
// existing contact by email/phone (or a new contact is created) and gets a
// `handstandChallenge` custom field -- no status, tag or list changes, so no
// existing automation or flow fires off a purchase.
import { randomUUID, createHash } from "crypto";
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson } from "./auth_backend.js";
import { findContactMatchDb, createContact, updateContactById } from "./contacts_db.js";
import { getFinancialsSettings } from "./financials_backend.js";
import { sendEmail } from "./email_backend.js";
import { getPublicBaseUrl } from "./integrations_backend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAGES_DIR = join(__dirname, "challenge");
export const CHALLENGE_ORDERS_FILE = "crm_challenge_orders.json";
export const CHALLENGE_LEADS_FILE = "crm_challenge_leads.json";
const PAYPAL_API = process.env.HC_PAYPAL_API || "https://api-m.paypal.com";
// The PayPal account the money lands in (Settings -> Financials row label).
const PAYPAL_ACCOUNT_MATCH = /leeaweiland@gmail\.com/i;
const BASE = "/handstand-challenge";

// Prices live here, server-side only -- the browser sends WHICH bumps were
// ticked, never an amount, so a tampered page can't change what's charged.
export const PRODUCT = { sku: "hc21", name: "Powerbatics Handstand Protocol", price: 17, anchor: 97 };
export const BUMPS = [
  { sku: "wrist", name: "Wrist Prep Kit", price: 17, anchor: 47 },
  { sku: "shoulder", name: "Shoulder Opener", price: 27, anchor: 67 },
  { sku: "hips", name: "Hip & Low-Back Mobility Follow-Along", price: 37, anchor: 79 },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const money = n => (Math.round(n * 100) / 100).toFixed(2);

function paypalAccount() {
  const acct = getFinancialsSettings().paypal.find(a => PAYPAL_ACCOUNT_MATCH.test(a.label || "")) || null;
  if (!acct || !acct.clientId || !acct.clientSecret) throw new Error("PayPal account for the challenge isn't set up in Settings -> Financials");
  return acct;
}
let _tok = null;
async function paypalToken() {
  if (_tok && _tok.exp > Date.now() + 60000) return _tok.value;
  const acct = paypalAccount();
  const r = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${acct.clientId}:${acct.clientSecret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`PayPal sign-in failed: ${j.error_description || j.error || r.status}`);
  _tok = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
  return _tok.value;
}
async function paypal(method, path, body, idem) {
  const headers = { Authorization: `Bearer ${await paypalToken()}`, "Content-Type": "application/json" };
  if (idem) headers["PayPal-Request-Id"] = idem;
  const r = await fetch(`${PAYPAL_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.details?.[0]?.description || j.message || `PayPal ${r.status}`); e.paypal = j; e.status = r.status; throw e; }
  return j;
}

function cleanBumps(list) {
  const want = new Set(Array.isArray(list) ? list.map(String) : []);
  return BUMPS.filter(b => want.has(b.sku));
}
function cartFor(bumpSkus) {
  const items = [PRODUCT, ...cleanBumps(bumpSkus)];
  return { items, total: items.reduce((s, i) => s + i.price, 0) };
}

// ── Orders file (small, append-mostly) ─────────────────────────────────
function readOrders() { return readJson(CHALLENGE_ORDERS_FILE, []); }
function saveOrder(order) {
  const all = readOrders();
  const i = all.findIndex(o => o.id === order.id);
  if (i >= 0) all[i] = order; else all.push(order);
  writeJson(CHALLENGE_ORDERS_FILE, all);
  return order;
}
export function challengeOrdersForEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  return readOrders().filter(o => o.status === "paid" && o.email === e);
}
// The members-page link: an unguessable token per order (no login needed,
// the link is emailed to the buyer and shown on the welcome page).
function accessToken() { return createHash("sha256").update(randomUUID() + Date.now()).digest("hex").slice(0, 32); }

// ── Contact ───────────────────────────────────────────────────────────
function attachToContact(order) {
  let contact = findContactMatchDb(order.email, order.phone || "");
  // Plain text, so it reads fine anywhere custom fields are shown; the full
  // record (bumps, access link, attribution) lives in the orders file.
  const line = `Paid $${money(order.total)} ${order.paidAt.slice(0, 10)}${order.bumps.length ? ` + ${order.bumps.join(", ")}` : ""} (order ${order.id.slice(0, 8)})`;
  if (contact) {
    const prev = String(contact.customFields?.handstandChallenge || "");
    const val = prev.includes(order.id.slice(0, 8)) ? prev : (prev ? `${prev}; ${line}` : line);
    updateContactById(contact.id, c => ({ ...c, first: c.first || order.first, last: c.last || order.last, customFields: { ...(c.customFields || {}), handstandChallenge: val }, updatedAt: new Date().toISOString() }));
    return contact.id;
  }
  contact = {
    id: randomUUID(), type: "lead", accountName: "",
    first: order.first || "", last: order.last || "", email: order.email, phone: order.phone || "",
    status: "", tags: [], listIds: [], customFields: { handstandChallenge: line },
    source: "handstand-challenge", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  createContact(contact);
  return contact.id;
}

// Step-1 lead: a NEW contact is created (no status/tag/list, so nothing fires);
// an existing contact is left untouched.
function attachLeadContact(lead) {
  const existing = findContactMatchDb(lead.email, "");
  if (existing) return existing.id;
  const contact = {
    id: randomUUID(), type: "lead", accountName: "", first: lead.first, last: "", email: lead.email, phone: "",
    status: "", tags: [], listIds: [], customFields: { handstandChallenge: `Started checkout ${lead.at.slice(0, 10)} (not paid)` },
    source: "handstand-challenge", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  createContact(contact);
  return contact.id;
}

// ── Pages ─────────────────────────────────────────────────────────────
function page(res, file, vars = {}) {
  const p = join(PAGES_DIR, file);
  if (!existsSync(p)) { res.writeHead(404); res.end("Not found"); return true; }
  let html = readFileSync(p, "utf8");
  for (const [k, v] of Object.entries(vars)) html = html.split(`{{${k}}}`).join(String(v));
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
  return true;
}
function priceVars() {
  const v = { PRICE: PRODUCT.price, ANCHOR: PRODUCT.anchor, BUMPS_JSON: JSON.stringify(BUMPS) };
  for (const b of BUMPS) { v[`BUMP_${b.sku.toUpperCase()}_PRICE`] = b.price; v[`BUMP_${b.sku.toUpperCase()}_ANCHOR`] = b.anchor; }
  return v;
}

export async function handleChallengeRequest(req, res, url) {
  const p = url.pathname.replace(/\/+$/, "") || "/";
  if (!p.startsWith(BASE) && !p.startsWith("/api/hc/")) return false;

  try {
    if (req.method === "GET" && p === BASE) return page(res, "sales.html", priceVars());
    if (req.method === "GET" && p === `${BASE}/checkout`) {
      let clientId = "";
      try { clientId = paypalAccount().clientId; } catch { /* page shows a friendly error */ }
      return page(res, "checkout.html", { ...priceVars(), PAYPAL_CLIENT_ID: clientId });
    }
    const welcome = p.match(/^\/handstand-challenge\/welcome\/([a-f0-9]{32})$/);
    if (req.method === "GET" && welcome) {
      const order = readOrders().find(o => o.access === welcome[1] && o.status === "paid");
      if (!order) { res.writeHead(302, { Location: BASE }); res.end(); return true; }
      // Lee's welcome video, once it's filmed: set "welcomeVideo" (an mp4
      // URL) in challenge/content.json. Until then the page skips it.
      let wv = "";
      try { wv = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8")).welcomeVideo || ""; } catch { /* no video yet */ }
      const WELCOME_VIDEO_HTML = wv ? `<p class="sub">Watch this short video from Lee before you start. It covers what the next 21 days get you, and where most people get stuck after the wall.</p><video class="media" src="${escapeHtml(wv)}" controls playsinline preload="metadata"></video>` : "";
      return page(res, "welcome.html", { WELCOME_VIDEO_HTML, FIRST: escapeHtml(order.first || ""), ACCESS_URL: `${BASE}/access/${order.access}`, TOTAL: money(order.total), ORDER_ID: order.id, EMAIL: escapeHtml(order.email) });
    }
    const access = p.match(/^\/handstand-challenge\/access\/([a-f0-9]{32})$/);
    if (req.method === "GET" && access) {
      const order = readOrders().find(o => o.access === access[1] && o.status === "paid");
      if (!order) { res.writeHead(302, { Location: BASE }); res.end(); return true; }
      return page(res, "access.html", { FIRST: escapeHtml(order.first || ""), PAID_AT: order.paidAt, BUMPS: order.bumps.join(","), TOKEN: order.access });
    }

    // Members page data: days unlock one per day from purchase (Day 1 right
    // away); bump tracks only for bumps they bought.
    const content = p.match(/^\/api\/hc\/content\/([a-f0-9]{32})$/);
    if (req.method === "GET" && content) {
      const order = readOrders().find(o => o.access === content[1] && o.status === "paid");
      if (!order) return sendJson(res, 404, { error: "Not found" });
      const c = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8"));
      const unlocked = Math.min(21, 1 + Math.floor((Date.now() - Date.parse(order.paidAt)) / 86400000));
      return sendJson(res, 200, {
        first: order.first, unlocked,
        days: c.days.map(d => d.day <= unlocked ? d : { day: d.day, title: d.title, locked: true }),
        bumps: order.bumps.map(sku => ({ sku, ...c.bumps[sku] })).filter(b => b.name),
        bookUrl: "https://www.pacificrimathletics.com/online?src=handstand-challenge",
      });
    }

    // Step 1 of Gavin's two-step order form (name + email in the sales page's
    // order box). Saved as a lead so unfinished checkouts are visible; the
    // checkout is pre-filled from an unguessable token, never from PII in the URL.
    if (req.method === "POST" && p === "/api/hc/lead") {
      const body = await readJsonBody(req).catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();
      const first = String(body.first || "").trim().slice(0, 60);
      if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
      if (!first) return sendJson(res, 400, { error: "Please enter your first name." });
      const attr = body.attr && typeof body.attr === "object" ? Object.fromEntries(Object.entries(body.attr).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)])) : {};
      const lead = { token: accessToken(), first, email, attr, at: new Date().toISOString() };
      try { lead.contactId = attachLeadContact(lead); } catch (e) { console.error("[challenge] lead contact failed:", e.message); }
      const leads = readJson(CHALLENGE_LEADS_FILE, []);
      leads.push(lead);
      writeJson(CHALLENGE_LEADS_FILE, leads.slice(-20000));
      return sendJson(res, 200, { token: lead.token });
    }
    const leadGet = p.match(/^\/api\/hc\/lead\/([a-f0-9]{32})$/);
    if (req.method === "GET" && leadGet) {
      const lead = readJson(CHALLENGE_LEADS_FILE, []).find(l => l.token === leadGet[1] && Date.now() - Date.parse(l.at) < 3 * 86400000);
      if (!lead) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { first: lead.first, email: lead.email, attr: lead.attr || {} });
    }

    // Create the PayPal order. The amount is computed here from the ticked
    // bump SKUs; the email/name are kept on our own pending order row.
    if (req.method === "POST" && p === "/api/hc/order") {
      const body = await readJsonBody(req).catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();
      const first = String(body.first || "").trim().slice(0, 60);
      if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
      if (!first) return sendJson(res, 400, { error: "Please enter your first name." });
      const { items, total } = cartFor(body.bumps);
      const ourId = randomUUID();
      const ppOrder = await paypal("POST", "/v2/checkout/orders", {
        intent: "CAPTURE",
        purchase_units: [{
          reference_id: ourId, custom_id: ourId, description: PRODUCT.name,
          amount: { currency_code: "USD", value: money(total), breakdown: { item_total: { currency_code: "USD", value: money(total) } } },
          items: items.map(i => ({ name: i.name, sku: i.sku, quantity: "1", category: "DIGITAL_GOODS", unit_amount: { currency_code: "USD", value: money(i.price) } })),
        }],
        // application_context (not payment_source.paypal) so the SAME order
        // works for both the PayPal button and the guest debit/credit card form.
        application_context: { brand_name: "Pacific Rim Athletics", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" },
      }, `hc-create-${ourId}`);
      const attr = body.attr && typeof body.attr === "object" ? Object.fromEntries(Object.entries(body.attr).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)])) : {};
      saveOrder({ id: ourId, paypalOrderId: ppOrder.id, status: "created", email, first, last: "", phone: "", bumps: items.slice(1).map(i => i.sku), total, attr, createdAt: new Date().toISOString() });
      return sendJson(res, 200, { id: ppOrder.id });
    }

    // Capture after the buyer approves in the PayPal popup/card form. Only
    // a COMPLETED capture whose amount matches our own total is "paid".
    if (req.method === "POST" && p === "/api/hc/capture") {
      const body = await readJsonBody(req).catch(() => ({}));
      const ppId = String(body.orderID || "");
      const order = readOrders().find(o => o.paypalOrderId === ppId);
      if (!order) return sendJson(res, 404, { error: "Order not found." });
      if (order.status === "paid") return sendJson(res, 200, { redirect: `${BASE}/welcome/${order.access}`, token: order.access, total: order.total, orderId: order.id });
      let cap;
      try { cap = await paypal("POST", `/v2/checkout/orders/${encodeURIComponent(ppId)}/capture`, {}, `hc-capture-${order.id}`); }
      catch (e) {
        if (e.paypal?.details?.[0]?.issue === "INSTRUMENT_DECLINED") return sendJson(res, 402, { error: "Your card was declined -- please try another card or PayPal.", retry: true });
        throw e;
      }
      const capture = cap.purchase_units?.[0]?.payments?.captures?.[0];
      const paidValue = Number(capture?.amount?.value || 0);
      if (cap.status !== "COMPLETED" || capture?.status !== "COMPLETED" || Math.abs(paidValue - order.total) > 0.005) {
        saveOrder({ ...order, status: "capture_problem", captureStatus: capture?.status || cap.status, updatedAt: new Date().toISOString() });
        return sendJson(res, 402, { error: "The payment didn't go through. Please try again." });
      }
      const payer = cap.payer || {};
      const paid = {
        ...order, status: "paid", paidAt: new Date().toISOString(), access: accessToken(),
        captureId: capture.id, payerEmail: String(payer.email_address || "").toLowerCase(),
        last: order.last || payer.name?.surname || "", first: order.first || payer.name?.given_name || "",
      };
      try { paid.contactId = attachToContact(paid); } catch (e) { console.error("[challenge] contact attach failed:", e.message); }
      saveOrder(paid);
      setImmediate(() => sendAccessEmail(paid).catch(e => console.error("[challenge] access email failed:", e.message)));
      console.log(`[challenge] PAID ${paid.id} $${money(paid.total)} bumps=${paid.bumps.join(",") || "-"} contact=${paid.contactId || "-"}`);
      return sendJson(res, 200, { redirect: `${BASE}/welcome/${paid.access}`, token: paid.access, total: paid.total, orderId: paid.id });
    }
  } catch (e) {
    console.error("[challenge] error:", e.message, e.paypal ? JSON.stringify(e.paypal).slice(0, 400) : "");
    if (p.startsWith("/api/")) return sendJson(res, 500, { error: "Something went wrong with the payment. Please try again." });
    res.writeHead(500); res.end("Something went wrong."); return true;
  }
  if (p.startsWith(BASE) || p.startsWith("/api/hc/")) { res.writeHead(404); res.end("Not found"); return true; }
  return false;
}
// Days 2-21: one short email per day, at the same time of day they bought
// (Day 1 is in the access email). A 15-minute tick; each order remembers
// which days went out, so a restart or a missed tick never double-sends --
// a day that's more than 20 hours late is skipped, not sent in a burst.
let _dailyRunning = false;
export async function runChallengeDailyEmails() {
  if (_dailyRunning) return;
  _dailyRunning = true;
  try {
    const c = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8"));
    const base = process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "";
    const book = "https://www.pacificrimathletics.com/online?src=handstand-challenge";
    for (const o of readOrders().filter(o => o.status === "paid" && o.paidAt)) {
      const age = Date.now() - Date.parse(o.paidAt);
      const dayNum = 1 + Math.floor(age / 86400000);
      if (dayNum < 2 || dayNum > 21) continue;
      const sent = o.emailsSent || {};
      if (sent[dayNum]) continue;
      const lateBy = age - (dayNum - 1) * 86400000;
      const fresh = readOrders().find(x => x.id === o.id);
      if (lateBy > 20 * 3600000) { fresh.emailsSent = { ...(fresh.emailsSent || {}), [dayNum]: "skipped" }; saveOrder(fresh); continue; }
      const d = c.days.find(x => x.day === dayNum);
      if (!d?.subject || !d.emailLines) continue;
      const link = `${base}${BASE}/access/${o.access}`;
      const lines = d.emailLines.map(l => escapeHtml(l)
        .replace("[TODAY LINK]", `<a href="${link}"><b>Open Day ${dayNum}</b></a>`)
        .replace("[BOOK CALL LINK]", `<a href="${book}">book your free Body Mastery Call</a>`)
        .replace(/^Today&#39;s drill:/, "<b>Today's drill:</b>").replace(/^The cue:/, "<b>The cue:</b>"));
      if (!d.emailLines.some(l => l.includes("[TODAY LINK]"))) lines.push(`<a href="${link}"><b>Open Day ${dayNum}</b></a>`);
      const html = `<p>${escapeHtml(o.first || "Hey")},</p>${lines.map(l => `<p>${l}</p>`).join("")}<p>Lee</p>`;
      // Mark first, then send: a crash mid-send loses one email instead of
      // risking the same day twice.
      fresh.emailsSent = { ...(fresh.emailsSent || {}), [dayNum]: new Date().toISOString() };
      saveOrder(fresh);
      await sendEmail({ to: o.email, subject: d.subject, previewText: d.title, blocks: [{ id: randomUUID(), type: "text", html }], contactId: o.contactId || null, sourceType: "challenge", sourceId: `hc21-day${dayNum}` })
        .catch(e => console.error(`[challenge] day ${dayNum} email failed for ${o.id}:`, e.message));
    }
  } catch (e) { console.error("[challenge] daily emails:", e.message); }
  finally { _dailyRunning = false; }
}
export function startChallengeDailyEmails() {
  setInterval(() => { runChallengeDailyEmails(); runFastTrackEmails(); }, 15 * 60 * 1000).unref?.();
}

// Fast Track call promo (Gavin, lfaBFXwAS3E [9:24]-[12:35]): buyers get an email on
// Sunday, Monday and Tuesday before the weekly live call, sold on speed ("fast-track
// your results"), never as a sales call. Off until content.json fastTrack.enabled +
// zoomUrl are set. Buyers stay on it for their first 5 weeks.
let _ftRunning = false;
export async function runFastTrackEmails() {
  if (_ftRunning) return;
  _ftRunning = true;
  try {
    const ft = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8")).fastTrack || {};
    if (!ft.enabled || !ft.zoomUrl) return;
    const tz = ft.tz || "America/Chicago";
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).map(p => [p.type, p.value]));
    const dayKey = { Sun: "sun", Mon: "mon", Tue: "tue" }[parts.weekday];
    if (!dayKey || Number(parts.hour) < 9) return;
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    const subj = { sun: "Your Fast Track call is Tuesday", mon: "Tomorrow: your Fast Track call with Lee", tue: "Today: your Fast Track call with Lee" }[dayKey];
    for (const o of readOrders().filter(o => o.status === "paid" && Date.now() - Date.parse(o.paidAt) < 35 * 86400000)) {
      if ((o.ftSent || {})[today]) continue;
      const fresh = readOrders().find(x => x.id === o.id);
      fresh.ftSent = { ...(fresh.ftSent || {}), [today]: true }; saveOrder(fresh);
      const html = `<p>${escapeHtml(o.first || "Hey")},</p><p>Every ${escapeHtml(ft.whenLabel || "Tuesday")} I host a live Fast Track call for everyone doing the Powerbatics Handstand Protocol.</p><p>Join me live to fast-track your results on the challenge you just started.</p><p><a href="${ft.zoomUrl}"><b>Join the Fast Track call</b></a></p><p>Lee</p>`;
      await sendEmail({ to: o.email, subject: subj, previewText: "Fast-track your results", blocks: [{ id: randomUUID(), type: "text", html }], contactId: o.contactId || null, sourceType: "challenge", sourceId: `hc21-ft-${dayKey}` })
        .catch(e => console.error("[challenge] fast track email failed:", e.message));
    }
  } catch (e) { console.error("[challenge] fast track:", e.message); }
  finally { _ftRunning = false; }
}

// Receipt + private link, sent once right after payment through the CRM's
// normal SES sender (logged on the contact like any other email).
async function sendAccessEmail(order) {
  const base = process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "";
  const link = `${base}${BASE}/access/${order.access}`;
  const bumps = BUMPS.filter(b => order.bumps.includes(b.sku)).map(b => b.name);
  const html = `<p>Hey ${escapeHtml(order.first || "there")},</p>
<p>You're in. Your Powerbatics Handstand Protocol is ready, and Day 1 is waiting.</p>
<p><a href="${link}"><b>Open Day 1 here</b></a></p>
<p>Bookmark that link. It's your private page, and a new day unlocks every morning for 21 days.${bumps.length ? ` Your add-ons (${escapeHtml(bumps.join(", "))}) are on the same page.` : ""}</p>
<p>Today: do your Day 1 5-Move Diagnostic (front splits, middle splits, bridge, 2-minute dead hang, 1-minute frog stand). Test honestly and write your numbers down, so Day 21 means something.</p>
<p>Lee</p>
<p style="color:#888;font-size:13px">Receipt: Powerbatics Handstand Protocol${bumps.length ? " + " + escapeHtml(bumps.join(", ")) : ""}, $${money(order.total)} USD, paid via PayPal. Order ${order.id.slice(0, 8)}.</p>`;
  await sendEmail({ to: order.email, subject: "You're in: Day 1 of your Powerbatics Handstand Protocol", previewText: "Your private link to the Powerbatics Handstand Protocol", blocks: [{ id: randomUUID(), type: "text", html }], contactId: order.contactId || null, sourceType: "challenge", sourceId: "hc21" });
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
