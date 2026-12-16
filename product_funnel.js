// Low-ticket product funnels after the first one (2026-11-17).
//
// challenge_backend.js is the live Powerbatics Handstand Protocol (sku hc21)
// and stays exactly as it is. Every product after it is one call to
// createProductFunnel(cfg) below: the same funnel (sales page -> checkout
// with order bumps, paid through PayPal -> welcome page -> PRA Student App
// account through the app bridge -> product_purchased flows), the same back
// office (Purchases panel, refunds through the CRM or the app, unfinished-
// checkout follow-up, daily PayPal refund sweep, Products-tab card) and the
// same admin TEST purchase -- with its own routes, pages, orders file,
// settings file, contact fields and merge tokens, so two products never share
// state. challenge_backend.js asks registeredFunnels() for the extra
// products on the shared endpoints (/api/products, /api/hc/purchases,
// /api/hc/refund and the app bridge's product/order/refund calls).
//
// Nothing about a product runs hidden: flows triggered by product_purchased /
// product_checkout_abandoned / product_refunded (configured with this
// product's sku) do the visible work, and the Products tab lists every
// background job below.
import { randomUUID, createHash, randomInt } from "crypto";
import { request as httpsRequest } from "https";
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { findBuyerContact, withAltEmail, createContact, updateContactById, getContactById } from "./contacts_db.js";
import { normalizePhoneForRequest } from "./phone_util.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { fireFlowTrigger } from "./flows_backend.js";
import { withTrackJs, noteProtocolOpen, noteProtocolDay, readBeaconDay, openStats } from "./page_tracking.js";
import { logMessage } from "./message_log.js";
import { getFinancialsSettings } from "./financials_backend.js";
import { sendEmail } from "./email_backend.js";
import { getPublicBaseUrl } from "./integrations_backend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAYPAL_API = process.env.HC_PAYPAL_API || "https://api-m.paypal.com";
const PAYPAL_ACCOUNT_MATCH = /leeaweiland@gmail\.com/i; // same account as the Handstand Protocol
const BRIDGE_TIMEOUT_MS = 10000;
const BRIDGE_ENROLL_ANYWAY_AFTER = 8;
const BRIDGE_MAX_ATTEMPTS = 96;
const REFUND_RECHECK_MS = 6 * 3600000;
const REFUND_WINDOW_MS = 185 * 86400000;
const UNFINISHED_AFTER_MS = 60 * 60000;
const UNFINISHED_MAX_AGE_MS = 48 * 3600000;
const WAIT_MS = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 7 * 86400000 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EXISTING_ACCOUNT_NOTE = "Use the password you already use for the PRA app. Forgot it? Tap \"Forgot password?\" on the login page.";
const PENDING_ACCOUNT_NOTE = "Your app login is still being set up. Reply to this email and we'll get you in.";
const FOOTERS_FILE = "crm_footer_templates.json";
// Same friendly password style as the Handstand Protocol (two words + 3 digits,
// nothing that reads two ways). Copied, not imported, to keep challenge_backend.js
// and this module free of an import cycle.
const PW_WORDS = ["Brave", "Swift", "Tiger", "Hawk", "Bear", "Wave", "Peak", "Stack", "Press", "Shark", "Raven", "Fire", "Stand", "Strength", "Mighty", "Tempest", "Ranger", "Star", "Ember", "Thunder", "Granite", "Summit", "River", "Cedar", "Maple", "Mesa", "Canyon", "Desert", "Jaguar", "Panther", "Viper", "Tundra", "Kayak", "Arrow", "Hunter", "Zebra", "Rhythm", "Matrix", "Ninja", "Sprint"].filter(w => !/[lIoO01]/.test(w));
function makeAppPassword() {
  const w1 = PW_WORDS[randomInt(PW_WORDS.length)];
  let w2 = PW_WORDS[randomInt(PW_WORDS.length)];
  while (w2 === w1) w2 = PW_WORDS[randomInt(PW_WORDS.length)];
  return `${w1}${w2}${randomInt(2, 10)}${randomInt(2, 10)}${randomInt(2, 10)}`;
}

const money = n => (Math.round(n * 100) / 100).toFixed(2);
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const accessToken = () => createHash("sha256").update(randomUUID() + Date.now()).digest("hex").slice(0, 32);
const linesOf = items => items.map(i => ({ sku: i.sku, name: i.name, price: i.price }));
function appBase() { return String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, ""); }
function publicBase() { return String(process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "https://crm-app-production-eb8f.up.railway.app").replace(/\/+$/, ""); }
function syncContact(updated) {
  if (!updated) return;
  try { syncContactFields(updated.id, updated); } catch (e) { console.error("[product] contact sqlite sync failed:", e.message); }
}
function onlineFooterId() {
  const all = readJson(FOOTERS_FILE, []);
  return (all.find(f => /^online coach lee/i.test(String(f.name || ""))) || all.find(f => f.isDefault) || {}).id || null;
}

// ── PayPal (shared token across products) ─────────────────────────────
function paypalAccount() {
  const acct = getFinancialsSettings().paypal.find(a => PAYPAL_ACCOUNT_MATCH.test(a.label || "")) || null;
  if (!acct || !acct.clientId || !acct.clientSecret) throw new Error("PayPal account isn't set up in Settings -> Financials");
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

// Drive streaming with the app's Drive account (no-login members page).
let _driveTok = null;
async function praDriveToken() {
  if (_driveTok && _driveTok.exp > Date.now()) return _driveTok.value;
  if (!process.env.GOOGLE_REFRESH_TOKEN_PRA) throw new Error("GOOGLE_REFRESH_TOKEN_PRA is not set on the CRM");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: process.env.GOOGLE_REFRESH_TOKEN_PRA, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`Drive sign-in failed: ${j.error || r.status}`);
  _driveTok = { value: j.access_token, exp: Date.now() + ((Number(j.expires_in) || 3600) - 300) * 1000 };
  return _driveTok.value;
}
function streamDrive(req, res, fileId, token) {
  return new Promise(resolve => {
    let done = false; const finish = () => { if (!done) { done = true; resolve(); } };
    const headers = { Authorization: `Bearer ${token}` };
    if (req.headers.range) headers.Range = req.headers.range;
    const dr = httpsRequest({ hostname: "www.googleapis.com", path: `/drive/v3/files/${fileId}?alt=media`, method: "GET", headers }, up => {
      const h = { "Accept-Ranges": "bytes", "Cache-Control": up.statusCode < 300 ? "private, max-age=86400" : "no-store" };
      for (const [k, n] of [["content-type", "Content-Type"], ["content-length", "Content-Length"], ["content-range", "Content-Range"]]) if (up.headers[k]) h[n] = up.headers[k];
      res.writeHead(up.statusCode, h);
      up.on("error", () => { try { res.destroy(); } catch {} finish(); });
      up.pipe(res); up.on("end", finish);
    });
    res.on("error", () => { dr.destroy(); finish(); });
    res.on("close", () => { if (!res.writableEnded) dr.destroy(); finish(); });
    dr.setTimeout(25000, () => dr.destroy(new Error("Drive media timed out")));
    dr.on("error", e => { console.error("[product] drive media:", e.message); if (!res.headersSent) { try { res.writeHead(502); } catch {} } try { res.end(); } catch {} finish(); });
    dr.end();
  });
}

// ── Registry ──────────────────────────────────────────────────────────
const FUNNELS = [];
export function registeredFunnels() { return FUNNELS; }
export function funnelForSku(sku) { return FUNNELS.find(f => f.sku === sku) || null; }
export function funnelForOrder(orderId) { return FUNNELS.find(f => f.hasOrder(orderId)) || null; }

/**
 * cfg:
 *  sku, name, shortName, price, anchor, bumps[], bundle|null
 *  base        public path, e.g. "/strength-protocol"
 *  api         api prefix, e.g. "/api/bsp"
 *  pagesDir    folder of the test-purchase/access/getlink html (sales, checkout and welcome are on Framer)
 *  filePrefix  data file prefix, e.g. "crm_bsp" -> crm_bsp_orders.json
 *  field       contact custom field for the order line, e.g. "strengthProtocol"
 *  checkoutField / accessField   contact custom fields behind the merge tokens
 *  tokens      { checkout: "%BSP_CHECKOUT_URL%", access: "%BSP_ACCESS_URL%" }
 *  appTemplateName   the Student App program template the bridge enrolls
 *  bookUrl     Body Mastery Call booking link
 *  backupSubject / backupHtml   default backup login email
 *  onPaid(order) / onRefunded(order)   optional: another product included with a bump
 *              (Super Session -> Handstand Protocol: Anchorage), shown on the Products tab via includesNote
 *  includesNote   the Products-tab line that describes onPaid/onRefunded
 */
export function createProductFunnel(cfg) {
  const PRODUCT = { sku: cfg.sku, name: cfg.name, price: cfg.price, anchor: cfg.anchor };
  const BUMPS = cfg.bumps || [];
  const BUNDLE = cfg.bundle || null;
  const BASE = cfg.base, API = cfg.api;
  const PAGES_DIR = join(__dirname, cfg.pagesDir);
  const ORDERS_FILE = `${cfg.filePrefix}_orders.json`;
  const LEADS_FILE = `${cfg.filePrefix}_leads.json`;
  const SETTINGS_FILE = `${cfg.filePrefix}_settings.json`;
  const UNFINISHED_STATE = `${cfg.filePrefix}_unfinished.json`;
  const REFUND_SWEEP_STATE = `${cfg.filePrefix}_refund_sweep.json`;
  const TEMPLATE_FILE = `${cfg.filePrefix}_protocol_template.json`;
  const TAG = `[${cfg.sku}]`;
  const appLoginUrl = () => `${appBase()}/chat-app/login.html?next=${encodeURIComponent(`/chat-app/training-protocol.html${cfg.appTemplateId ? `?program=${cfg.appTemplateId}` : ""}`)}`;
  const accessUrl = order => `https://www.pacificrimathletics.com${BASE}-access?t=${order.access}`; // members page on Framer (2026-12-15)

  function settings() {
    const st = readJson(SETTINGS_FILE, {});
    return {
      appRetriesEnabled: st.appRetriesEnabled !== false,
      maxAttempts: Math.max(1, Math.min(500, Number(st.maxAttempts) || BRIDGE_MAX_ATTEMPTS)),
      enrollAnywayAfter: Math.max(1, Math.min(500, Number(st.enrollAnywayAfter) || BRIDGE_ENROLL_ANYWAY_AFTER)),
      backupEmailEnabled: st.backupEmailEnabled !== false,
      backupEmailSubject: st.backupEmailSubject || cfg.backupSubject,
      backupEmailHtml: st.backupEmailHtml || cfg.backupHtml,
    };
  }
  function saveSettings(body) {
    const cur = readJson(SETTINGS_FILE, {});
    for (const k of ["appRetriesEnabled", "backupEmailEnabled"]) if (k in body) cur[k] = !!body[k];
    for (const k of ["maxAttempts", "enrollAnywayAfter"]) if (k in body) cur[k] = Math.max(1, Math.min(500, Number(body[k]) || 1));
    if ("backupEmailSubject" in body) cur.backupEmailSubject = String(body.backupEmailSubject || "").slice(0, 200) || null;
    if ("backupEmailHtml" in body) cur.backupEmailHtml = String(body.backupEmailHtml || "").slice(0, 20000) || null;
    writeJson(SETTINGS_FILE, cur);
    return settings();
  }

  // ── Orders ──
  const readOrders = () => readJson(ORDERS_FILE, []);
  function saveOrder(order) {
    const all = readOrders();
    const i = all.findIndex(o => o.id === order.id);
    if (i >= 0) all[i] = order; else all.push(order);
    writeJson(ORDERS_FILE, all);
    return order;
  }
  function cleanBumps(list) { const want = new Set(Array.isArray(list) ? list.map(String) : []); return BUMPS.filter(b => want.has(b.sku)); }
  function cartFor(bumpSkus) {
    const bundle = !!BUNDLE && Array.isArray(bumpSkus) && bumpSkus.map(String).includes(BUNDLE.sku);
    const items = bundle ? [PRODUCT, BUNDLE] : [PRODUCT, ...cleanBumps(bumpSkus)];
    const bumps = bundle ? [...BUNDLE.includes] : items.slice(1).map(i => i.sku);
    return { items, total: items.reduce((s, i) => s + i.price, 0), bumps, bundle };
  }
  const orderBumpLines = o => Array.isArray(o?.lines) ? o.lines : BUMPS.filter(b => (o?.bumps || []).includes(b.sku));

  // ── Contact ──
  function attachToContact(order) {
    let contact = findBuyerContact(order.email, order.phone || "");
    const line = `${order.test ? "TEST order (no payment) " : "Paid "}$${money(order.total)} ${order.paidAt.slice(0, 10)}${order.bumps.length ? ` + ${order.bumps.join(", ")}` : ""} (order ${order.id.slice(0, 8)})`;
    if (contact) {
      const prev = String(contact.customFields?.[cfg.field] || "");
      const val = prev.includes(order.id.slice(0, 8)) ? prev : (prev ? `${prev}; ${line}` : line);
      syncContact(updateContactById(contact.id, c => ({ ...withAltEmail(c, order.email), first: c.first || order.first, last: c.last || order.last, phone: c.phone || order.phone || "", customFields: { ...(c.customFields || {}), [cfg.field]: val }, updatedAt: new Date().toISOString() })));
      return contact.id;
    }
    contact = {
      id: randomUUID(), type: "lead", accountName: "",
      first: order.first || "", last: order.last || "", email: order.email, phone: order.phone || "",
      status: "", tags: [], listIds: [], customFields: { [cfg.field]: line },
      source: cfg.base.replace(/^\//, ""), ownerId: null, emailOptOut: false, smsOptOut: false,
      externalIds: { acContactId: null, closeLeadId: null },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      ...(order.test ? { testContact: true } : {}),
    };
    createContact(contact);
    syncContact(contact);
    return contact.id;
  }
  function attachLeadContact(lead) {
    const existing = findBuyerContact(lead.email, lead.phone || "");
    if (existing) {
      // Fill only what the contact is missing, so texts can reach them and names don't mix up.
      // A phone match with a new email keeps that email as an alt email.
      if ((lead.phone && !existing.phone) || (lead.last && !existing.last) || withAltEmail(existing, lead.email) !== existing) syncContact(updateContactById(existing.id, c => ({ ...withAltEmail(c, lead.email), phone: c.phone || lead.phone || "", last: c.last || lead.last || "", updatedAt: new Date().toISOString() })));
      return existing.id;
    }
    const contact = {
      id: randomUUID(), type: "lead", accountName: "", first: lead.first, last: lead.last || "", email: lead.email, phone: lead.phone || "",
      status: "", tags: [], listIds: [], customFields: { [cfg.field]: `Started checkout ${lead.at.slice(0, 10)} (not paid)` },
      source: cfg.base.replace(/^\//, ""), ownerId: null, emailOptOut: false, smsOptOut: false,
      externalIds: { acContactId: null, closeLeadId: null }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    createContact(contact);
    return contact.id;
  }
  function setContactFields(contactId, fields, dropPassword = false) {
    if (!contactId) return false;
    try {
      syncContact(updateContactById(contactId, c => {
        const cf = { ...(c.customFields || {}), ...fields };
        if (dropPassword && !fields.appPassword) delete cf.appPassword;
        return { ...c, customFields: cf, updatedAt: new Date().toISOString() };
      }));
      return true;
    } catch (e) { console.error(TAG, "contact field save failed:", e.message); return false; }
  }

  // ── PRA Student App ──
  async function callAppBridge(order, password) {
    const key = process.env.PRA_APP_BRIDGE_KEY;
    if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
    const body = JSON.stringify({ first: order.first || "", last: order.last || "", email: order.email, phone: order.phone || "", password, bumps: order.bumps || [], product: cfg.sku, source: `${cfg.sku}${order.test ? "-test" : ""}` });
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 1500));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), BRIDGE_TIMEOUT_MS);
      try {
        const r = await fetch(`${appBase()}/api/bridge/trainee`, { method: "POST", headers: { "Content-Type": "application/json", "x-pra-app-key": key }, body, signal: ac.signal });
        const j = await r.json().catch(() => ({}));
        // An app that doesn't know this product yet would enroll the buyer in
        // the Handstand Protocol instead -- treat that as a failure.
        if (r.ok && j.userId && j.product !== cfg.sku) { lastErr = new Error("Student App doesn't know this product yet (deploy the app's multi-product bridge)"); break; }
        if (r.ok && j.userId) return { userId: String(j.userId), created: !!j.created, passwordSet: !!j.passwordSet };
        lastErr = new Error(`bridge HTTP ${r.status}${j.error ? `: ${String(j.error).slice(0, 120)}` : ""}`);
        if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
      } catch (e) {
        lastErr = new Error(e.name === "AbortError" ? `bridge timed out after ${BRIDGE_TIMEOUT_MS / 1000}s` : `bridge unreachable: ${e.message}`);
      } finally { clearTimeout(timer); }
    }
    throw lastErr;
  }
  function productPayload(order, extra = {}) {
    const bumpNames = BUMPS.filter(b => (order.bumps || []).includes(b.sku)).map(b => b.name);
    return {
      productSku: PRODUCT.sku, productName: PRODUCT.name, orderId: order.id, total: money(order.total || 0),
      bumps: (order.bumps || []).join(","), bumpNames: bumpNames.join(", "), test: order.test ? "yes" : "",
      // The same add-ons as a list, so a flow's If/Then can ask
      // "payload.bumpSkus includes bsp_fastpass" (the Fast Pass branch).
      bumpSkus: [...(order.bumps || [])],
      email: order.email, first: order.first || "", ...extra,
    };
  }
  // Whether an active purchase flow for this sku enrolls an active email automation.
  function purchaseFlowsSendEmail() {
    const autos = readJson("crm_automations.json", []);
    return readJson("crm_flows.json", []).some(f => f.active && f.trigger?.type === "product_purchased" && f.trigger.config?.productSku === PRODUCT.sku
      && Object.values(f.steps || {}).some(st => st.type === "enroll_automation" && !st.skipped && autos.find(a => a.id === st.config?.automationId)?.active));
  }
  // The flows do the delivery. With no active product_purchased flow for this
  // sku (or an opted-out contact) the backup login email goes instead.
  function enrollInProtocol(order) {
    if (order.protocolEnrolledAt) return order;
    let run = 0;
    // A copy included with another product's bump skips this product's purchase
    // flows (that product's own flows talk to the buyer); it gets the login email.
    if (order.contactId && !order.included) {
      try { run = fireFlowTrigger("product_purchased", { contactId: order.contactId, payload: productPayload(order) }); }
      catch (e) { console.error(TAG, "product_purchased flows failed:", e.message); }
    }
    let optedOut = false;
    try { optedOut = !!(order.contactId && getContactById(order.contactId)?.emailOptOut); } catch { /* treat as not opted out */ }
    // The login has to reach the buyer even while the purchase emails are
    // switched off (Lee approves the copy first): no active email automation
    // in the purchase flows -> the backup login email goes too.
    const noEmail = run && !purchaseFlowsSendEmail();
    const fresh = readOrders().find(o => o.id === order.id) || order;
    fresh.protocolEnrolledAt = new Date().toISOString();
    fresh.protocolVia = run ? "flow" : "fallback_email";
    if (!run && !order.included) console.error(`${TAG} ${order.id}: no active "Product is purchased: ${PRODUCT.name}" flow, or no contact -- backup login email`);
    if ((!run || optedOut || noEmail) && !settings().backupEmailEnabled) fresh.loginEmailFallback = "off";
    else if (!run || optedOut || noEmail) {
      fresh.loginEmailFallback = optedOut ? "opted_out" : noEmail ? "emails_off" : order.included ? "included" : "no_flow";
      setImmediate(() => sendLoginFallbackEmail(fresh).catch(e => console.error(TAG, "backup login email failed:", e.message)));
    }
    saveOrder(fresh);
    return fresh;
  }
  async function setupAppAccount(orderId) {
    let order = readOrders().find(o => o.id === orderId);
    if (!order || order.status !== "paid" || order.appBridge?.status === "ok" || order.appBridge?.status === "failed") return order;
    const password = order.appBridge?.pendingPassword || makeAppPassword();
    const attempts = (order.appBridge?.attempts || 0) + 1;
    try {
      const r = await callAppBridge(order, password);
      const ours = r.created || r.passwordSet;
      order = readOrders().find(o => o.id === orderId) || order;
      Object.assign(order, {
        appEmail: order.email, appUserId: r.userId, appAccountCreated: r.created, appLoginUrl: appLoginUrl(),
        ...(ours ? { appPassword: password, appPasswordNote: "" } : { appPasswordNote: EXISTING_ACCOUNT_NOTE }),
        appBridge: { status: "ok", attempts, created: r.created, passwordSet: r.passwordSet, at: new Date().toISOString() },
      });
      if (!ours) delete order.appPassword;
      saveOrder(order);
      setContactFields(order.contactId, { appEmail: order.email, appUserId: r.userId, appLoginUrl: order.appLoginUrl, appPasswordNote: ours ? "" : EXISTING_ACCOUNT_NOTE, ...(ours ? { appPassword: password } : {}) }, true);
      console.log(`${TAG} app account ${order.id}: ${r.created ? "created" : "existing"} user=${r.userId}${ours ? " (password set)" : ""}`);
      return enrollInProtocol(order);
    } catch (e) {
      order = readOrders().find(o => o.id === orderId) || order;
      const failed = attempts >= settings().maxAttempts;
      order.appBridge = { status: failed ? "failed" : "pending", attempts, pendingPassword: password, lastError: String(e.message || e).slice(0, 200), lastAttemptAt: new Date().toISOString() };
      saveOrder(order);
      console.error(`${TAG} app bridge ${failed ? "GAVE UP" : "failed"} for order ${order.id} (try ${attempts}): ${order.appBridge.lastError}`);
      if (!order.protocolEnrolledAt && attempts >= settings().enrollAnywayAfter) {
        setContactFields(order.contactId, { appEmail: order.email, appLoginUrl: appLoginUrl(), appPasswordNote: PENDING_ACCOUNT_NOTE }, true);
        return enrollInProtocol(order);
      }
      return order;
    }
  }
  function finalizePaidOrder(paid) {
    try { paid.contactId = attachToContact(paid); } catch (e) { console.error(TAG, "contact attach failed:", e.message); }
    logPurchaseActivity(paid, "purchase");
    if (setContactFields(paid.contactId, { [cfg.accessField]: accessUrl(paid) })) paid.accessUrlSet = true;
    paid.app = true;
    paid.appBridge = { status: "pending", attempts: 0 };
    saveOrder(paid);
    console.log(`${TAG} ${paid.test ? "TEST " : ""}PAID ${paid.id} $${money(paid.total)} bumps=${paid.bumps.join(",") || "-"} contact=${paid.contactId || "-"}`);
    if (typeof cfg.onPaid === "function") setImmediate(() => Promise.resolve().then(() => cfg.onPaid(paid)).catch(e => console.error(TAG, "onPaid failed:", e.message)));
    return setupAppAccount(paid.id);
  }
  // A $0 order of this product that came with another product's bump (cfg.onPaid of
  // that product). It runs this product's own purchase flows; once per source order.
  function grantIncluded({ first, last, email, phone, test, viaSku, viaOrderId, attr }) {
    email = String(email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email) || !viaOrderId) return null;
    const existing = readOrders().find(o => o.includedWith === viaOrderId);
    if (existing) return existing;
    const now = new Date().toISOString();
    return finalizePaidOrder({
      id: randomUUID(), ...(test ? { test: true } : {}), paypalOrderId: null, status: "paid",
      email, first: first || "", last: last || "", phone: phone || "", bumps: [], lines: [], total: 0,
      included: true, includedWith: viaOrderId, includedVia: viaSku || "", attr: attr || {},
      createdAt: now, paidAt: now, access: accessToken(), captureId: null, payerEmail: "",
    });
  }
  let _bridgeRetrying = false;
  async function runAppBridgeRetries() {
    if (!settings().appRetriesEnabled || _bridgeRetrying) return;
    _bridgeRetrying = true;
    try {
      for (const o of readOrders().filter(o => o.status === "paid" && o.appBridge?.status === "pending" && o.appBridge.attempts > 0)) {
        await setupAppAccount(o.id).catch(e => console.error(TAG, "bridge retry:", e.message));
      }
    } finally { _bridgeRetrying = false; }
  }
  async function sendLoginFallbackEmail(order) {
    const o = readOrders().find(x => x.id === order.id) || order;
    const login = o.appLoginUrl || appLoginUrl();
    const bumps = BUMPS.filter(b => (o.bumps || []).includes(b.sku)).map(b => b.name);
    const pwLine = o.appPassword ? "%APP_PASSWORD%" : escapeHtml(o.appPasswordNote || PENDING_ACCOUNT_NOTE);
    const st = settings();
    const html = String(st.backupEmailHtml)
      .replace(/\{\{ADDONS\}\}/g, bumps.length ? ` Your add-ons (${escapeHtml(bumps.join(", "))}) are in there too.` : "")
      .replace(/%FIRSTNAME%/gi, escapeHtml(o.first || "there"))
      .replace(/%APP_LOGIN_URL%/gi, login)
      .replace(/%APP_EMAIL%/gi, escapeHtml(o.email))
      .replace(/%APP_PASSWORD%/gi, pwLine);
    await sendEmail({
      to: o.email, subject: st.backupEmailSubject, previewText: `Your ${PRODUCT.name} is open`,
      blocks: [{ id: randomUUID(), type: "text", html }], footerTemplateId: onlineFooterId(),
      contactId: o.contactId || null, sourceType: "challenge", sourceId: `${cfg.sku}-login`, transactional: true, appPassword: o.appPassword || undefined,
    });
  }

  // ── Members page (no login; same program as the app) ──
  function readTemplateFile() {
    try { const t = readJson(TEMPLATE_FILE, null); if (t && Array.isArray(t.steps)) return t; } catch (e) { console.error(TAG, "template read:", e.message); }
    try { return JSON.parse(readFileSync(join(PAGES_DIR, "protocol_template.json"), "utf8")); } catch { return null; }
  }
  // cfg.appTemplateSku: the PRA app's template is the master copy (Lee,
  // 2026-11-26), fetched over the bridge at most once a minute; every good copy
  // is saved to TEMPLATE_FILE, which (then the bundled file) is the fallback.
  let _tpl = null, _tplAt = 0, _tplInflight = null;
  async function readTemplate() {
    if (!cfg.appTemplateSku) return readTemplateFile();
    if (_tpl && Date.now() - _tplAt < 60000) return _tpl;
    if (!_tplInflight) {
      _tplInflight = (async () => {
        try {
          const key = process.env.PRA_APP_BRIDGE_KEY;
          if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
          const r = await fetch(`${appBase()}/api/bridge/protocol-template?sku=${encodeURIComponent(cfg.appTemplateSku)}`, { headers: { "x-pra-app-key": key }, signal: AbortSignal.timeout(6000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const t = await r.json();
          if (!t || !Array.isArray(t.steps) || !t.steps.length) throw new Error("empty template");
          if (JSON.stringify(t) !== JSON.stringify(_tpl)) { try { writeJson(TEMPLATE_FILE, t); } catch (e) { console.error(TAG, "template save:", e.message); } }
          _tpl = t; _tplAt = Date.now();
          return t;
        } catch (e) {
          console.error(TAG, "app template fetch failed, using saved copy:", e.message);
          const t = _tpl || readTemplateFile();
          if (t) { _tpl = t; _tplAt = Date.now() - 45000; } // retry in ~15s
          return t;
        } finally { _tplInflight = null; }
      })();
    }
    return _tplInflight;
  }
  async function memberOrder(token) {
    let order = readOrders().find(o => o.access === token);
    if (!order || order.status !== "paid") return null;
    if (!order.captureId || order.test || Date.now() - Date.parse(order.paidAt) > REFUND_WINDOW_MS) return order;
    if (order.refundCheckedAt && Date.now() - Date.parse(order.refundCheckedAt) < REFUND_RECHECK_MS) return order;
    try {
      const cap = await paypal("GET", `/v2/payments/captures/${encodeURIComponent(order.captureId)}`);
      order = readOrders().find(o => o.id === order.id) || order;
      order.refundCheckedAt = new Date().toISOString();
      if (cap.status === "REFUNDED" || cap.status === "REVERSED") {
        Object.assign(order, { status: "refunded", refundedAt: new Date().toISOString(), refundedBy: "PayPal", refundVia: "paypal", captureStatus: cap.status });
        saveOrder(order);
        await afterRefund(order, "paypal");
        return null;
      }
      saveOrder(order);
    } catch (e) { console.error(TAG, "refund check failed (access allowed):", e.message); }
    return order;
  }
  function buildMemberProtocol(order, t, filesOnly = false) {
    const steps = Array.isArray(t.steps) ? t.steps : [];
    const s = t.settings || {};
    const kids = new Map();
    for (const st of steps) { const k = st.parentId || ""; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(st); }
    const contentOf = rootId => {
      const out = [], seen = new Set();
      const walk = id => { for (const c of kids.get(id) || []) { if (c.type === "day" || c.type === "section" || seen.has(c.id)) continue; seen.add(c.id); out.push(c); walk(c.id); } };
      walk(rootId);
      return out;
    };
    const files = new Set();
    const media = id => { files.add(id); return `${BASE}/media/${order.access}/${id}`; };
    const clean = st => {
      const o = { id: st.id, type: st.type };
      for (const k of ["title", "name", "moveLabel", "content", "caption", "alt", "rounds", "workSeconds", "restSeconds", "problem", "agitate", "solve", "buttonText", "youtubeId", "intro"]) if (st[k] != null && st[k] !== "") o[k] = st[k];
      if (st.driveFileId) o.src = media(st.driveFileId);
      if (st.type === "cta") {
        try { const u = new URL(st.url || s.ctaUrl || cfg.bookUrl); if (st.srcTag) u.searchParams.set("src", st.srcTag); o.url = u.toString(); } catch { o.url = s.ctaUrl || cfg.bookUrl; }
      }
      return o;
    };
    const paidAt = Date.parse(order.paidAt) || Date.now();
    const waitMs = (Number(s.waitAmount) || 1) * (WAIT_MS[s.waitUnit] || WAIT_MS.days);
    const start = steps.filter(st => st.type === "section").flatMap(sec => contentOf(sec.id).map(clean));
    const days = steps.filter(st => st.type === "day").sort((a, b) => a.dayNumber - b.dayNumber).map(d => {
      const unlockAt = s.dripEnabled === false ? paidAt : paidAt + (Number(d.dayNumber) - 1) * waitMs;
      const base = { day: d.dayNumber, title: d.title || "", category: d.category || "" };
      if (unlockAt > Date.now()) return { ...base, locked: true, unlockAt: new Date(unlockAt).toISOString() };
      return { ...base, steps: contentOf(d.id).map(clean) };
    });
    const bumps = (order.bumps || []).filter(sku => t.bumps?.[sku]).map(sku => {
      const b = t.bumps[sku];
      for (const m of b.moves || []) for (const k of ["image", "handstandImage", "driveFileId"]) if (m[k]) files.add(m[k]);
      if (b.levels && b.levels.driveFileId) files.add(b.levels.driveFileId); // the Jump Start add-ons' Level 10 video
      return { sku, title: b.title || sku, intro: b.intro || "", moves: (b.moves || []).map(m => ({ move: m.move, how: m.how, why: m.why, ...(m.clip ? { src: media(m.clip) } : {}) })) };
    });
    if (filesOnly) return files;
    return {
      first: order.first || "", name: t.name || PRODUCT.name, goal: t.goal || "", dayLabel: s.dayLabel || "Day",
      lockedText: s.lockedText || "Unlocks in {time}", ctaUrl: s.ctaUrl || cfg.bookUrl, start, days, bumps,
      app: { loginUrl: order.appLoginUrl || appLoginUrl(), username: order.appEmail || order.email },
    };
  }

  // ── Purchases + refunds ──
  function publicOrder(o) {
    return {
      id: o.id, product: PRODUCT.name, sku: PRODUCT.sku, status: o.status, test: !!o.test, total: money(o.total || 0),
      bumps: orderBumpLines(o).map(b => ({ sku: b.sku, name: b.name, price: b.price })),
      email: o.email, first: o.first, last: o.last, paidAt: o.paidAt || null, refundedAt: o.refundedAt || null,
      refundedBy: o.refundedBy || null, refundVia: o.refundVia || null, contactId: o.contactId || null,
      app: o.appBridge?.status || null, appUserId: o.appUserId || null, enrolledVia: o.protocolVia || null,
      paypal: !!o.captureId, ...openStats(o),
    };
  }
  function logPurchaseActivity(order, kind) {
    if (!order.contactId) return;
    const flag = kind === "refund" ? "refundLoggedAt" : "purchaseLoggedAt";
    if (order[flag]) return;
    try {
      const bumpNames = orderBumpLines(order).map(b => `${b.name} ($${b.price})`);
      const lines = [`${PRODUCT.name} ($${PRODUCT.price})`, ...bumpNames.map(b => `+ ${b}`), `Total: $${money(order.total || 0)}${order.test ? " (TEST, no payment)" : ""}`];
      if (kind === "refund") lines.push(`Refunded by ${order.refundedBy || "PayPal"}`);
      logMessage({
        channel: "purchase", direction: "inbound", contactId: order.contactId,
        sourceType: kind === "refund" ? "refund" : "purchase", sourceId: order.id,
        subject: `${kind === "refund" ? "Refunded" : "Purchased"}: ${PRODUCT.name}${order.test ? " (TEST)" : ""} $${money(order.total || 0)}`,
        body: lines.join("\n"), bodyPreview: lines.join(" · ").slice(0, 200), status: "received",
      });
      order[flag] = new Date().toISOString();
    } catch (e) { console.error(TAG, "purchase activity log failed:", e.message); }
  }
  async function refundOrder(orderId, by, via) {
    let order = readOrders().find(o => o.id === orderId);
    if (!order) return { ok: false, error: "Order not found." };
    if (order.status === "refunded") return { ok: true, already: true, order: publicOrder(order) };
    if (order.status !== "paid") return { ok: false, error: `Order is ${order.status}, not paid.` };
    if (!order.test && !order.included) {
      if (!order.captureId) return { ok: false, error: "No PayPal payment on this order to refund." };
      try {
        const r = await paypal("POST", `/v2/payments/captures/${encodeURIComponent(order.captureId)}/refund`, {}, `${cfg.sku}-refund-${order.id}`);
        if (!["COMPLETED", "PENDING"].includes(r.status)) return { ok: false, error: `PayPal refund status: ${r.status}` };
        order = readOrders().find(o => o.id === orderId) || order;
        order.refundId = r.id; order.refundStatus = r.status;
      } catch (e) { return { ok: false, error: `PayPal: ${e.message}` }; }
    }
    Object.assign(order, { status: "refunded", refundedAt: new Date().toISOString(), refundedBy: by || null, refundVia: via || null });
    saveOrder(order);
    await afterRefund(order, via);
    return { ok: true, order: publicOrder(readOrders().find(o => o.id === orderId) || order) };
  }
  async function afterRefund(order, via) {
    logPurchaseActivity(order, "refund");
    saveOrder(order);
    if (order.contactId) {
      try { fireFlowTrigger("product_refunded", { contactId: order.contactId, payload: productPayload(order, { refundedBy: order.refundedBy || "" }) }); }
      catch (e) { console.error(TAG, "product_refunded flows failed:", e.message); }
    }
    if (via !== "app") await revokeAppAccess(order).catch(e => console.error(TAG, "app revoke failed:", e.message));
    if (typeof cfg.onRefunded === "function") await Promise.resolve().then(() => cfg.onRefunded(order)).catch(e => console.error(TAG, "onRefunded failed:", e.message));
    console.log(`${TAG} REFUNDED ${order.id} by ${order.refundedBy || "-"} via ${via || "-"}`);
  }
  async function revokeAppAccess(order) {
    const key = process.env.PRA_APP_BRIDGE_KEY;
    if (!key || !(order.appUserId || order.email)) return;
    const r = await fetch(`${appBase()}/api/bridge/trainee/revoke`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-pra-app-key": key },
      body: JSON.stringify({ userId: order.appUserId || "", email: order.email, reason: "refund", product: cfg.sku }), signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
    });
    const fresh = readOrders().find(o => o.id === order.id) || order;
    fresh.appRevoke = { status: r.ok ? "ok" : `HTTP ${r.status}`, at: new Date().toISOString() };
    saveOrder(fresh);
  }
  let _sweeping = false;
  async function runRefundSweep() {
    if (_sweeping) return;
    const st = readJson(REFUND_SWEEP_STATE, {});
    if (st.at && Date.now() - Date.parse(st.at) < 86400000) return;
    _sweeping = true;
    try {
      writeJson(REFUND_SWEEP_STATE, { at: new Date().toISOString() });
      for (const o of readOrders().filter(o => o.status === "paid" && o.captureId && !o.test && Date.now() - Date.parse(o.paidAt) < REFUND_WINDOW_MS)) {
        try {
          const cap = await paypal("GET", `/v2/payments/captures/${encodeURIComponent(o.captureId)}`);
          if (cap.status === "REFUNDED" || cap.status === "REVERSED") {
            const fresh = readOrders().find(x => x.id === o.id) || o;
            Object.assign(fresh, { status: "refunded", refundedAt: new Date().toISOString(), refundedBy: "PayPal", refundVia: "paypal", captureStatus: cap.status });
            saveOrder(fresh);
            await afterRefund(fresh, "paypal");
          }
        } catch (e) { console.error(TAG, "refund sweep:", o.id, e.message); }
      }
    } finally { _sweeping = false; }
  }

  // ── Unfinished checkouts ──
  let _unfinishedRunning = false;
  async function runUnfinishedCheckouts() {
    if (_unfinishedRunning) return;
    _unfinishedRunning = true;
    try {
      const orders = readOrders();
      const leads = readJson(LEADS_FILE, []);
      const paidEmails = new Map();
      for (const o of orders) if (o.status === "paid" || o.status === "refunded") paidEmails.set(o.email, Math.max(paidEmails.get(o.email) || 0, Date.parse(o.paidAt || o.createdAt)));
      const state = readJson(UNFINISHED_STATE, { fired: {} });
      const now = Date.now();
      const candidates = [
        ...orders.filter(o => ["created", "capture_problem"].includes(o.status) && !o.test).map(o => ({ kind: "order", id: o.id, email: o.email, first: o.first, at: o.createdAt, bumps: o.bumps || [], total: o.total })),
        ...leads.filter(l => !l.recovery).map(l => ({ kind: "lead", id: l.token, email: l.email, first: l.first, at: l.at, bumps: [], total: PRODUCT.price, token: l.token, contactId: l.contactId })),
      ].filter(c => c.email && now - Date.parse(c.at) > UNFINISHED_AFTER_MS && now - Date.parse(c.at) < UNFINISHED_MAX_AGE_MS)
       .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      let changed = false;
      for (const c of candidates) {
        if ((paidEmails.get(c.email) || 0) >= Date.parse(c.at)) continue;
        const last = state.fired[c.email];
        if (last && now - Date.parse(last) < 7 * 86400000) continue;
        state.fired[c.email] = new Date().toISOString(); changed = true;
        let contactId = c.contactId;
        try { if (!contactId) contactId = attachLeadContact({ email: c.email, first: c.first || "", at: c.at }); } catch (e) { console.error(TAG, "unfinished contact:", e.message); }
        if (!contactId) continue;
        let token = c.token;
        if (!token) {
          token = accessToken();
          const ls = readJson(LEADS_FILE, []);
          ls.push({ token, first: c.first || "", email: c.email, attr: { ...withLeadAttr(c.email, {}), src: "unfinished-checkout" }, at: new Date().toISOString(), contactId, recovery: true });
          writeJson(LEADS_FILE, ls.slice(-20000));
        }
        const checkoutUrl = `https://www.pacificrimathletics.com${BASE}-checkout?lt=${token}`;
        setContactFields(contactId, { [cfg.checkoutField]: checkoutUrl });
        try {
          logMessage({ channel: "purchase", direction: "inbound", contactId, sourceType: "checkout_unfinished", sourceId: c.id,
            subject: `Unfinished checkout: ${PRODUCT.name} $${money(c.total || PRODUCT.price)}`, body: `Started ${new Date(c.at).toISOString().slice(0, 16).replace("T", " ")} UTC, not paid.\nCheckout link: ${checkoutUrl}`,
            bodyPreview: "Started checkout, didn't pay", status: "received" });
        } catch (e) { console.error(TAG, "unfinished activity log failed:", e.message); }
        try { fireFlowTrigger("product_checkout_abandoned", { contactId, payload: { productSku: PRODUCT.sku, productName: PRODUCT.name, checkoutUrl, startedAt: c.at, total: money(c.total || PRODUCT.price), bumps: c.bumps.join(","), email: c.email, first: c.first || "" } }); }
        catch (e) { console.error(TAG, "product_checkout_abandoned flows failed:", e.message); }
        console.log(`${TAG} unfinished checkout ${c.email} (${c.kind} ${String(c.id).slice(0, 8)})`);
      }
      if (changed) writeJson(UNFINISHED_STATE, state);
    } catch (e) { console.error(TAG, "unfinished checkouts:", e.message); }
    finally { _unfinishedRunning = false; }
  }

  // ── Products tab ──
  function overview() {
    const flows = readJson("crm_flows.json", []);
    const autos = readJson("crm_automations.json", []);
    const wfs = readJson("crm_workflows.json", []);
    const lists = readJson("crm_lists.json", []);
    const describeSteps = (f) => {
      const out = [], seen = new Set();
      const walk = (id) => {
        while (id && !seen.has(id) && out.length < 60) {
          seen.add(id);
          const st = f.steps?.[id]; if (!st) return;
          const c = st.config || {};
          const ref = c.automationId ? { kind: "automation", id: c.automationId, name: autos.find(a => a.id === c.automationId)?.name, active: autos.find(a => a.id === c.automationId)?.active }
            : c.workflowId ? { kind: "sms", id: c.workflowId, name: wfs.find(w => w.id === c.workflowId)?.name, active: wfs.find(w => w.id === c.workflowId)?.active }
            : c.listId ? { kind: "list", id: c.listId, name: lists.find(l => l.id === c.listId)?.name }
            : c.flowId ? { kind: "flow", id: c.flowId, name: flows.find(x => x.id === c.flowId)?.name, active: flows.find(x => x.id === c.flowId)?.active } : null;
          out.push({ type: st.type, skipped: !!st.skipped, statusId: c.statusId || null, ref, delay: st.type === "delay" ? `${c.amount} ${c.unit}` : null });
          if (st.yesStepId || st.noStepId) { walk(st.yesStepId); walk(st.noStepId); return; }
          id = st.nextStepId;
        }
      };
      walk(f.startStepId);
      return out;
    };
    // Only flows pinned to this sku: an un-pinned product flow belongs to the Handstand Protocol.
    const flowsFor = (type) => flows.filter(f => f.trigger?.type === type && f.trigger.config?.productSku === PRODUCT.sku)
      .map(f => ({ id: f.id, name: f.name, active: !!f.active, steps: describeSteps(f) }));
    const orders = readOrders();
    const count = (fn) => orders.filter(fn).length;
    const statusOrder = new Map(readJson("crm_statuses.json", []).map(st => [st.label, st.order]));
    const realOrders = orders.filter(o => !o.test);
    const leads = readJson(LEADS_FILE, []).filter(l => !l.recovery);
    const startedEmails = new Set([...realOrders.map(o => o.email), ...leads.map(l => l.email)].filter(Boolean));
    const buyers = realOrders.filter(o => o.status === "paid" || o.status === "refunded");
    const buyerContacts = [...new Set(buyers.map(o => o.contactId).filter(Boolean))].map(id => { try { return getContactById(id); } catch { return null; } }).filter(Boolean);
    const atLeast = (label) => buyerContacts.filter(ct => ct.status && ct.status !== "BLACKLIST" && (statusOrder.get(ct.status) ?? -1) >= (statusOrder.get(label) ?? 99)).length;
    const funnel = [
      { label: "Started checkout", n: startedEmails.size, hint: "Unique emails that began checkout" },
      { label: "Bought", n: new Set(buyers.map(o => o.email)).size, hint: "Paid (including later refunds)" },
      { label: "Applied", n: atLeast("APPLICATION"), hint: "Buyers now APPLICATION or further", status: "APPLICATION" },
      { label: "Booked a call", n: atLeast("BOOKED"), hint: "Buyers now BOOKED or further", status: "BOOKED" },
      { label: "Enrolled", n: buyerContacts.filter(ct => ["ENROLLED", "FINISHED"].includes(ct.status)).length, hint: "Buyers now ENROLLED or FINISHED", status: "ENROLLED" },
    ];
    const unfinished = readJson(UNFINISHED_STATE, { fired: {} });
    let paypalOk = false, paypalLabel = "";
    try { const a = paypalAccount(); paypalOk = true; paypalLabel = a.label || ""; } catch { /* not set up */ }
    const base = publicBase();
    const st = settings();
    return {
      sku: PRODUCT.sku, name: PRODUCT.name, price: PRODUCT.price, anchor: PRODUCT.anchor, bumps: [...BUMPS, ...(BUNDLE ? [BUNDLE] : [])], funnel,
      programName: cfg.appTemplateName, contactField: cfg.field, checkoutToken: cfg.tokens.checkout, accessToken: cfg.tokens.access,
      pages: [
        { label: "Sales page (Framer)", url: `https://www.pacificrimathletics.com${BASE}` },
        { label: "Checkout (Framer)", url: `https://www.pacificrimathletics.com${BASE}-checkout` },
        { label: "Welcome page (Framer, after paying)", url: `https://www.pacificrimathletics.com${BASE}-welcome?t=<order>` },
        { label: "Members page (Framer, buyer's private link)", url: `https://www.pacificrimathletics.com${BASE}-access?t=<order>` },
        { label: "Get my link (Framer, no link)", url: `https://www.pacificrimathletics.com${BASE}-access` },
        { label: "Admin test purchase", url: `${base}${BASE}/test-purchase` },
      ],
      payments: { provider: "PayPal", accountSet: paypalOk, account: paypalLabel, mode: /sandbox/.test(PAYPAL_API) ? "SANDBOX" : "LIVE" },
      app: { bridgeKeySet: !!process.env.PRA_APP_BRIDGE_KEY, appBase: appBase(), loginUrl: appLoginUrl(), adminUrl: `${appBase()}/chat-app/admin-panel.html` },
      settings: st, defaults: { backupEmailSubject: cfg.backupSubject, backupEmailHtml: cfg.backupHtml, maxAttempts: BRIDGE_MAX_ATTEMPTS, enrollAnywayAfter: BRIDGE_ENROLL_ANYWAY_AFTER },
      flows: { purchased: flowsFor("product_purchased"), unfinished: flowsFor("product_checkout_abandoned"), refunded: flowsFor("product_refunded") },
      background: [
        { name: "Purchase", what: `PayPal payment captured -> contact matched/created (custom field ${cfg.field}) -> purchase row in the conversation -> PRA app account through the app bridge (${cfg.appTemplateName}; login saved on the contact as %APP_EMAIL% / %APP_PASSWORD% / %APP_LOGIN_URL%) -> the Product is purchased flows run.`, on: true },
        { name: "Student App account retries", what: `If the PRA Student App can't be reached, retried every 15 minutes (up to ${st.maxAttempts} tries); after ${st.enrollAnywayAfter} failed tries the flows run anyway with a 'still being set up' login note.`, on: st.appRetriesEnabled },
        { name: "Backup login email", what: "Sent when no Product is purchased flow ran, when those flows enroll no active email automation (the purchase emails are switched off), or when the buyer is opted out of email: one email with the app login.", on: st.backupEmailEnabled },
        { name: "Unfinished checkout check", what: `Every 15 minutes: a checkout started over 1 hour ago (and under 48 hours) with no payment from that email -> contact matched/created, pre-filled checkout link saved as ${cfg.tokens.checkout} -> a row in the conversation -> the Checkout is unfinished flows run (once per email per week).`, on: true },
        { name: "PayPal refund sweep", what: "Once a day: paid orders refunded directly in PayPal are marked refunded, the refund flows run and the Student App access is turned off.", on: true },
        ...(cfg.includesNote ? [{ name: "Included product", what: cfg.includesNote, on: true }] : []),
      ],
      stats: {
        paid: count(o => o.status === "paid" && !o.test && !o.included), refunded: count(o => o.status === "refunded" && !o.test), test: count(o => o.test),
        revenue: money(orders.filter(o => o.status === "paid" && !o.test).reduce((s, o) => s + (o.total || 0), 0)),
        unfinishedFired: Object.keys(unfinished.fired || {}).length,
        started: count(o => ["created", "capture_problem"].includes(o.status) && !o.test),
      },
      orders: orders.filter(o => ["paid", "refunded"].includes(o.status) && !o.test).slice(-100).reverse().map(publicOrder),
      unfinished: orders.filter(o => ["created", "capture_problem"].includes(o.status) && !o.test).slice(-50).reverse()
        .map(o => ({ email: o.email, first: o.first, at: o.createdAt, total: money(o.total || 0), status: o.status, followedUp: unfinished.fired?.[o.email] || null, boughtLater: orders.some(x => x.email === o.email && x.status === "paid" && Date.parse(x.paidAt) > Date.parse(o.createdAt)) })),
    };
  }

  // ── Pages + routes ──
  const FRAMER = "https://www.pacificrimathletics.com";
  function toFramer(res, path, search = "") { res.writeHead(302, { Location: FRAMER + path + (search || ""), "Cache-Control": "no-store" }); res.end(); return true; }
  function framerWelcome(token) { return `${FRAMER}${BASE}-welcome?t=${token}`; }
  function page(res, file, vars = {}) {
    const p = join(PAGES_DIR, file);
    if (!existsSync(p)) { res.writeHead(404); res.end("Not found"); return true; }
    let html = readFileSync(p, "utf8");
    for (const [k, v] of Object.entries(vars)) html = html.split(`{{${k}}}`).join(String(v));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(withTrackJs(html));
    return true;
  }
  function priceVars() {
    const v = { PRICE: PRODUCT.price, ANCHOR: PRODUCT.anchor, BUMPS_JSON: JSON.stringify(BUMPS), BUNDLE_JSON: JSON.stringify(BUNDLE || {}), BOOK_URL: cfg.bookUrl, BASE, API };
    if (BUNDLE) Object.assign(v, { BUNDLE_PRICE: BUNDLE.price, BUNDLE_ANCHOR: BUNDLE.anchor, BUNDLE_SAVE: BUNDLE.anchor - BUNDLE.price });
    for (const b of BUMPS) { v[`BUMP_${b.sku.toUpperCase()}_PRICE`] = b.price; v[`BUMP_${b.sku.toUpperCase()}_ANCHOR`] = b.anchor; }
    if (typeof cfg.pageVars === "function") Object.assign(v, cfg.pageVars());
    return v;
  }
  const cleanAttr = a => a && typeof a === "object" ? Object.fromEntries(Object.entries(a).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)])) : {};
  // Missing ad tags on an order fall back to the newest earlier step-1 lead for
  // the same email that carried them (see withLeadAttr in challenge_backend.js).
  const hasAdTags = a => !!(a && (a.h_ad_id || a.utm_content || a.fbclid || a.gclid));
  const withLeadAttr = (email, attr) => {
    if (hasAdTags(attr)) return attr || {};
    const prev = readJson(LEADS_FILE, []).filter(l => l.email === email && hasAdTags(l.attr)).pop();
    return prev ? { ...prev.attr, ...(attr || {}) } : (attr || {});
  };
  const tok = "([a-f0-9]{32})";
  const reAccess = new RegExp(`^${BASE}/access/${tok}$`), reWelcome = new RegExp(`^${BASE}/welcome/${tok}$`);
  const reMedia = new RegExp(`^${BASE}/media/${tok}/([A-Za-z0-9_-]{10,100})$`);
  const reProgram = new RegExp(`^${API}/program/${tok}$`);
  const reProtocol = new RegExp(`^${API}/protocol/${tok}$`), reSeen = new RegExp(`^${API}/seen/${tok}$`), reLead = new RegExp(`^${API}/lead/${tok}$`);

  // "Get my link": at most one email per address per 2 minutes, 10 asks per IP an hour.
  const _getLinkByEmail = new Map(), _getLinkByIp = new Map();
  function getLinkAllowed(ip, email) {
    const now = Date.now();
    if (now - (_getLinkByEmail.get(email) || 0) < 120000) return false;
    const hits = (_getLinkByIp.get(ip) || []).filter(t => now - t < 3600000);
    if (hits.length >= 10) return false;
    hits.push(now); _getLinkByIp.set(ip, hits); _getLinkByEmail.set(email, now);
    if (_getLinkByIp.size > 5000) _getLinkByIp.clear();
    if (_getLinkByEmail.size > 5000) _getLinkByEmail.clear();
    return true;
  }
  async function sendAccessLinkEmail(order) {
    const link = accessUrl(order);
    const html = `<p>Hey ${escapeHtml(order.first || "there")},</p>
<p>Here's your private link to the ${PRODUCT.name}. No login needed. Bookmark it.</p>
<p><a href="${link}" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open my protocol</a></p>
<p>Prefer the PRA app? Log in at <a href="${order.appLoginUrl || appLoginUrl()}">the app</a> with ${escapeHtml(order.appEmail || order.email)}.</p>
<p>Coach Lee</p>`;
    await sendEmail({
      to: order.email, subject: `Your ${PRODUCT.name} link`, previewText: "Your private link. No login needed.",
      blocks: [{ id: randomUUID(), type: "text", html }], footerTemplateId: onlineFooterId(),
      contactId: order.contactId || null, sourceType: "challenge", sourceId: `${PRODUCT.sku}-getlink`, transactional: true,
    });
  }

  async function handle(req, res, url) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    // Renamed funnels: links under an old base keep working (301 to the same path under BASE).
    for (const ob of cfg.oldBases || []) if (p === ob || p.startsWith(`${ob}/`)) { res.writeHead(301, { Location: BASE + p.slice(ob.length) + url.search }); res.end(); return true; }
    if (!p.startsWith(BASE) && !p.startsWith(`${API}/`)) return false;
    try {
      // Sales, checkout and welcome live on Framer (Lee, 2026-12-15: the CRM
      // copies were unused and are deleted); old links forward there.
      if (req.method === "GET" && p === BASE) return toFramer(res, BASE, url.search);
      // "Get my link": a buyer who lost the email asks for it again (same as the Handstand funnel).
      if (req.method === "GET" && p === `${BASE}/access`) return toFramer(res, `${BASE}-access`, url.search);
      if (req.method === "POST" && p === `${API}/get-link`) {
        const body = await readJsonBody(req).catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
        const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
        if (!getLinkAllowed(ip, email)) return sendJson(res, 429, { error: "Too many requests. Please try again in a few minutes." });
        const order = readOrders().filter(o => o.status === "paid" && o.access && (o.email === email || o.payerEmail === email)).pop();
        if (order) sendAccessLinkEmail(order).catch(e => console.error(TAG, "get-link email failed:", e.message));
        // Same answer either way, so the form can't be used to test who bought.
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "GET" && p === `${BASE}/checkout`) return toFramer(res, `${BASE}-checkout`, url.search);
      if (req.method === "GET" && p === `${API}/page-vars`) {
        const kind = url.searchParams.get("page") || "";
        if (kind === "checkout") { let clientId = ""; try { clientId = paypalAccount().clientId; } catch {} return sendJson(res, 200, { vars: { ...priceVars(), PAYPAL_CLIENT_ID: clientId } }); }
        // Framer editor preview only: the newest TEST order, so the members page shows a protocol in the canvas.
        if (kind === "preview") {
          if (!/framercanvas\.com|framer\.com$/i.test(String(req.headers.origin || ""))) return sendJson(res, 403, { error: "Not allowed" });
          const o = readOrders().filter(x => x.test && x.status === "paid" && x.access).pop();
          return sendJson(res, 200, { token: o ? o.access : "" });
        }
        if (kind === "access") {
          const tok = String(url.searchParams.get("t") || "");
          const order = /^[a-f0-9]{32}$/.test(tok) ? await memberOrder(tok) : null;
          if (!order) return sendJson(res, 200, { missing: true, vars: priceVars() });
          return sendJson(res, 200, { vars: { ...priceVars(), FIRST: escapeHtml(order.first || ""), TOKEN: order.access } });
        }
        return sendJson(res, 200, { vars: priceVars() });
      }
      const access = p.match(reAccess);
      if (req.method === "GET" && access) return toFramer(res, `${BASE}-access`, `?t=${access[1]}`);
      const protocolApi = p.match(reProtocol);
      if (req.method === "GET" && protocolApi) {
        const order = await memberOrder(protocolApi[1]);
        if (!order) return sendJson(res, 404, { error: "Not found" });
        const t = await readTemplate();
        if (!t) return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
        const view = buildMemberProtocol(order, t);
        noteProtocolOpen(order, saveOrder, view.suggestedDay);
        return sendJson(res, 200, view);
      }
      // The app's own program view (program-view.js renders it on Framer, with
      // its timer and app buttons): the app template is the one copy (Lee,
      // 2026-12-15). Media is streamed through this funnel's /media route.
      const programApi = p.match(reProgram);
      if (req.method === "GET" && programApi) {
        const order = await memberOrder(programApi[1]);
        if (!order) return sendJson(res, 404, { error: "Not found" });
        const key = process.env.PRA_APP_BRIDGE_KEY;
        if (!key) return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
        try {
          const q = new URLSearchParams({ sku: cfg.appTemplateSku, startedAt: order.paidAt || "", bumps: (order.bumps || []).join(",") });
          const r = await fetch(`${appBase()}/api/bridge/program-view?${q}`, { headers: { "x-pra-app-key": key }, signal: AbortSignal.timeout(8000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const data = await r.json();
          noteProtocolOpen(order, saveOrder, null);
          return sendJson(res, 200, { ...data, first: order.first || "", mediaBase: `https://crm-app-production-eb8f.up.railway.app${BASE}/media/${order.access}/`, app: { loginUrl: order.appLoginUrl || appLoginUrl(), username: order.appEmail || order.email } });
        } catch (e) {
          console.error(TAG, "program-view fetch failed:", e.message);
          return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
        }
      }
      const seenApi = p.match(reSeen);
      if (req.method === "POST" && seenApi) {
        const day = await readBeaconDay(req);
        const order = readOrders().find(o => o.access === seenApi[1] && o.status === "paid");
        if (order) noteProtocolDay(order, saveOrder, day);
        res.writeHead(204); res.end(); return true;
      }
      const media = p.match(reMedia);
      if ((req.method === "GET" || req.method === "HEAD") && media) {
        const order = await memberOrder(media[1]);
        const t = order && await readTemplate();
        if (!order || !t || !buildMemberProtocol(order, t, true).has(media[2])) { res.writeHead(404); res.end(); return true; }
        await streamDrive(req, res, media[2], await praDriveToken());
        return true;
      }
      const welcome = p.match(reWelcome);
      if (req.method === "GET" && welcome) return toFramer(res, `${BASE}-welcome`, `?t=${welcome[1]}`);

      // Admin TEST purchase: the same post-capture path, no PayPal.
      if (p === `${BASE}/test-purchase` || p === `${API}/test-purchase` || p === `${API}/test-orders`) {
        const me = getSessionUser(req);
        if (!isAdmin(me)) {
          if (p.startsWith("/api/")) return sendJson(res, 403, { error: "Admins only" });
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Admins only. Log in to the CRM as an admin first."); return true;
        }
        if (req.method === "GET" && p === `${BASE}/test-purchase`) return page(res, "test-purchase.html", priceVars());
        if (req.method === "GET" && p === `${API}/test-orders`) {
          return sendJson(res, 200, { orders: readOrders().filter(o => o.status === "paid").slice(-25).reverse().map(o => ({
            id: o.id, test: !!o.test, first: o.first, email: o.email, total: o.total, bumps: o.bumps, paidAt: o.paidAt,
            contactId: o.contactId || null, app: o.appBridge?.status || "pending", appError: o.appBridge?.lastError || null, enrolled: o.protocolVia || null,
          })) });
        }
        if (req.method === "POST" && p === `${API}/test-purchase`) {
          const body = await readJsonBody(req).catch(() => ({}));
          const email = String(body.email || "").trim().toLowerCase();
          const first = String(body.first || "").trim().slice(0, 60);
          if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Enter a valid email." });
          if (!first) return sendJson(res, 400, { error: "Enter a first name." });
          const cart = cartFor(body.bumps);
          const order = {
            id: randomUUID(), test: true, testBy: me.email || me.id, paypalOrderId: null, status: "paid",
            email, first, last: String(body.last || "").trim().slice(0, 60), phone: String(body.phone || "").trim().slice(0, 30),
            bumps: cart.bumps, ...(cart.bundle ? { bundle: true } : {}), lines: linesOf(cart.items.slice(1)), total: 0, attr: { src: "admin-test" },
            createdAt: new Date().toISOString(), paidAt: new Date().toISOString(), access: accessToken(), captureId: null, payerEmail: "",
          };
          const done = await finalizePaidOrder(order);
          const o = readOrders().find(x => x.id === order.id) || done || order;
          return sendJson(res, 200, {
            orderId: o.id, contactId: o.contactId || null, contactUrl: o.contactId ? `/contact-detail.html?id=${encodeURIComponent(o.contactId)}` : null,
            appEmail: o.appEmail || o.email, bridge: o.appBridge?.status || "pending", bridgeError: o.appBridge?.lastError || null,
            accountCreated: !!o.appAccountCreated, passwordSet: !!o.appBridge?.passwordSet,
            password: o.appPassword || null, passwordNote: o.appPasswordNote || null, accessUrl: accessUrl(o), welcomeUrl: framerWelcome(o.access),
            appLoginUrl: o.appLoginUrl || appLoginUrl(), enrolledVia: o.protocolVia || null, fallbackEmail: o.loginEmailFallback || null,
          });
        }
      }

      // Step 1 of the two-step order form (name + email), saved as a lead.
      if (req.method === "POST" && p === `${API}/lead`) {
        const body = await readJsonBody(req).catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const first = String(body.first || "").trim().slice(0, 60);
        if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
        if (!first) return sendJson(res, 400, { error: "Please enter your first name." });
        const phone = await normalizePhoneForRequest(req, String(body.phone || "").trim().slice(0, 30)).catch(() => String(body.phone || "").trim().slice(0, 30));
        const lead = { token: accessToken(), first, last: String(body.last || "").trim().slice(0, 60), phone, email, attr: cleanAttr(body.attr), at: new Date().toISOString() };
        try { lead.contactId = attachLeadContact(lead); } catch (e) { console.error(TAG, "lead contact failed:", e.message); }
        const leads = readJson(LEADS_FILE, []);
        leads.push(lead);
        writeJson(LEADS_FILE, leads.slice(-20000));
        return sendJson(res, 200, { token: lead.token });
      }
      const leadGet = p.match(reLead);
      if (req.method === "GET" && leadGet) {
        const lead = readJson(LEADS_FILE, []).find(l => l.token === leadGet[1] && Date.now() - Date.parse(l.at) < 8 * 86400000);
        if (!lead) return sendJson(res, 404, { error: "Not found" });
        return sendJson(res, 200, { first: lead.first, last: lead.last || "", phone: lead.phone || "", email: lead.email, attr: lead.attr || {} });
      }
      if (req.method === "POST" && p === `${API}/order`) {
        const body = await readJsonBody(req).catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const first = String(body.first || "").trim().slice(0, 60);
        if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
        if (!first) return sendJson(res, 400, { error: "Please enter your first name." });
        const { items, total, bumps, bundle } = cartFor(body.bumps);
        const ourId = randomUUID();
        const ppOrder = await paypal("POST", "/v2/checkout/orders", {
          intent: "CAPTURE",
          purchase_units: [{
            reference_id: ourId, custom_id: ourId, description: PRODUCT.name,
            amount: { currency_code: "USD", value: money(total), breakdown: { item_total: { currency_code: "USD", value: money(total) } } },
            items: items.map(i => ({ name: i.name, sku: i.sku, quantity: "1", category: "DIGITAL_GOODS", unit_amount: { currency_code: "USD", value: money(i.price) } })),
          }],
          application_context: { brand_name: "Pacific Rim Athletics", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" },
        }, `${cfg.sku}-create-${ourId}`);
        saveOrder({ id: ourId, paypalOrderId: ppOrder.id, status: "created", email, first, last: String(body.last || "").trim().slice(0, 60) || [...readJson(LEADS_FILE, [])].reverse().find(l => l.email === email && l.last)?.last || "", phone: String(body.phone || "").trim().slice(0, 30) || [...readJson(LEADS_FILE, [])].reverse().find(l => l.email === email && l.phone)?.phone || "", bumps, ...(bundle ? { bundle: true } : {}), lines: linesOf(items.slice(1)), total, attr: withLeadAttr(email, cleanAttr(body.attr)), createdAt: new Date().toISOString() });
        return sendJson(res, 200, { id: ppOrder.id });
      }
      if (req.method === "POST" && p === `${API}/capture`) {
        const body = await readJsonBody(req).catch(() => ({}));
        const ppId = String(body.orderID || "");
        const order = readOrders().find(o => o.paypalOrderId === ppId);
        if (!order) return sendJson(res, 404, { error: "Order not found." });
        if (order.status === "paid") return sendJson(res, 200, { redirect: framerWelcome(order.access), token: order.access, total: order.total, orderId: order.id });
        let cap;
        try { cap = await paypal("POST", `/v2/checkout/orders/${encodeURIComponent(ppId)}/capture`, {}, `${cfg.sku}-capture-${order.id}`); }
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
          captureId: capture.id, paymentSource: Object.keys(cap.payment_source || {})[0] || "", payerEmail: String(payer.email_address || "").toLowerCase(),
          last: order.last || payer.name?.surname || "", first: order.first || payer.name?.given_name || "",
        };
        finalizePaidOrder(paid).catch(e => console.error(TAG, "post-capture failed:", e.message));
        return sendJson(res, 200, { redirect: framerWelcome(paid.access), token: paid.access, total: paid.total, orderId: paid.id });
      }
    } catch (e) {
      console.error(TAG, "error:", e.message, e.paypal ? JSON.stringify(e.paypal).slice(0, 400) : "");
      if (p.startsWith("/api/")) return sendJson(res, 500, { error: "Something went wrong with the payment. Please try again." });
      res.writeHead(500); res.end("Something went wrong."); return true;
    }
    if (p.startsWith(BASE) || p.startsWith(`${API}/`)) { res.writeHead(404); res.end("Not found"); return true; }
    return false;
  }

  const funnel = {
    sku: PRODUCT.sku, name: PRODUCT.name, cfg,
    handle, overview, settings, saveSettings, refundOrder, publicOrder, grantIncluded,
    hasOrder: id => readOrders().some(o => o.id === id),
    ordersFor: ({ contactId, email, appUserId }) => readOrders().filter(o => ["paid", "refunded"].includes(o.status)
      && ((contactId && o.contactId === contactId) || (email && o.email === email) || (appUserId && o.appUserId === appUserId))),
    tick() { runAppBridgeRetries(); runUnfinishedCheckouts(); runRefundSweep(); },
  };
  FUNNELS.push(funnel);
  return funnel;
}

export function startProductFunnelTicks() {
  setInterval(() => { for (const f of FUNNELS) { try { f.tick(); } catch (e) { console.error(`[${f.sku}] tick:`, e.message); } } }, 15 * 60 * 1000).unref?.();
}
export async function handleProductFunnels(req, res, url) {
  for (const f of FUNNELS) if (await f.handle(req, res, url)) return true;
  return false;
}
