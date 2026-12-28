// PRA Shop (Shopify store 2emxpy-kg) -> CRM (2026-12-05).
//
// Shopify posts checkouts and orders to /api/shop/webhook/<token> (webhook
// subscriptions made once through the Shopify Admin API; the token in the
// path, kept in crm_shop_settings.json, is what proves it's Shopify).
//
//  - checkouts/create + checkouts/update: the checkout is remembered (items,
//    their checkout link, email/phone) in crm_shop_checkouts.json.
//  - orders/create: the buyer is matched to a contact (or made one), their
//    order is saved for emails, and the "product_purchased" flows with
//    product "PRA Shop" start (payload productSku "shop").
//  - Every 15 minutes: a checkout with an email, quiet for an hour (under 48
//    hours old) and no order from that email since -> contact matched/made,
//    cart saved for emails (%SHOP_CHECKOUT_URL%, %SHOP_ITEM%, the Cart
//    Items block), then the "product_checkout_abandoned" flows with product
//    "PRA Shop" start (once per email per week).
//
// Nothing else runs hidden: the flows "1 SHOP: CLOTHING CHECKOUT" and
// "1 SHOP: CLOTHING" do the visible work (lists, emails, texts).
import { randomBytes } from "crypto";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { findBuyerContact, withAltEmail, withAltPhone, withPaidIdentity, createContact, updateContactById } from "./contacts_db.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { fireFlowTrigger } from "./flows_backend.js";
import { logMessage } from "./message_log.js";
import { SHOP_CARTS_FILE, SHOP_URL, enrichItems, itemLink } from "./shop_blocks.js";

const TAG = "[shop]";
export const SHOP_PRODUCT = { sku: "shop", name: "PRA Shop (clothing, equipment, supplements)" };
const SETTINGS_FILE = "crm_shop_settings.json";
const CHECKOUTS_FILE = "crm_shop_checkouts.json";
const FIRED_FILE = "crm_shop_abandon_fired.json";
const ABANDON_AFTER_MS = 60 * 60000;
const ABANDON_MAX_AGE_MS = 48 * 3600000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function shopSettings() {
  const s = readJson(SETTINGS_FILE, {});
  if (!s.webhookToken) { s.webhookToken = randomBytes(18).toString("hex"); writeJson(SETTINGS_FILE, s); }
  return s;
}

const lineItems = arr => (arr || []).map(l => ({
  title: l.title || l.name || "", variant: l.variant_title || "", qty: Number(l.quantity) || 1,
  price: l.price != null ? String(l.price) : "", productId: l.product_id ? String(l.product_id) : "", variantId: l.variant_id ? String(l.variant_id) : "",
})).filter(i => i.title);
const firstOf = p => p.customer?.first_name || p.billing_address?.first_name || p.shipping_address?.first_name || "";
const lastOf = p => p.customer?.last_name || p.billing_address?.last_name || p.shipping_address?.last_name || "";
const phoneOf = p => p.phone || p.customer?.phone || p.billing_address?.phone || p.shipping_address?.phone || "";

function syncContact(updated) {
  if (!updated) return;
  try { syncContactFields(updated.id, updated); } catch (e) { console.error(TAG, "contact sqlite sync failed:", e.message); }
}
function matchOrCreateContact({ email, first, last, phone }, note, paid = false) {
  const add = c => paid ? withPaidIdentity(c, { email, phone }) : withAltPhone(withAltEmail(c, email), phone);
  const existing = findBuyerContact(email, phone || "");
  if (existing) {
    if ((phone && !existing.phone) || (last && !existing.last) || (first && !existing.first) || add(existing) !== existing) {
      syncContact(updateContactById(existing.id, c => ({ ...add(c), first: c.first || first || "", last: c.last || last || "", updatedAt: new Date().toISOString() })));
    }
    return existing.id;
  }
  const contact = {
    id: randomUUID(), type: "lead", accountName: "", first: first || "", last: last || "", email, phone: phone || "",
    status: "", tags: [], listIds: [], customFields: { shopNote: note }, source: "shop", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  createContact(contact);
  return contact.id;
}
// The emails' merge tags: %SHOP_CHECKOUT_URL%, %SHOP_ITEM%, %SHOP_ITEM_IMAGE%.
function setShopFields(contactId, fields) {
  try {
    syncContact(updateContactById(contactId, c => ({ ...c, customFields: { ...(c.customFields || {}), ...fields }, updatedAt: new Date().toISOString() })));
  } catch (e) { console.error(TAG, "contact field save failed:", e.message); }
}
function saveShopRecord(contactId, part, value) {
  const all = readJson(SHOP_CARTS_FILE, {});
  all[contactId] = { ...(all[contactId] || {}), [part]: value };
  writeJson(SHOP_CARTS_FILE, all);
}
const itemName = i => String(i?.productTitle || i?.title || "").trim();

function rememberCheckout(p) {
  const token = String(p.token || p.cart_token || p.id || "");
  if (!token) return;
  const list = readJson(CHECKOUTS_FILE, []);
  const idx = list.findIndex(c => c.token === token);
  const prev = idx >= 0 ? list[idx] : {};
  const rec = {
    ...prev, token,
    email: String(p.email || p.customer?.email || prev.email || "").trim().toLowerCase(),
    phone: phoneOf(p) || prev.phone || "", first: firstOf(p) || prev.first || "", last: lastOf(p) || prev.last || "",
    items: lineItems(p.line_items).length ? lineItems(p.line_items) : (prev.items || []),
    checkoutUrl: p.abandoned_checkout_url || prev.checkoutUrl || "", total: p.total_price || prev.total || "",
    createdAt: prev.createdAt || p.created_at || new Date().toISOString(), updatedAt: p.updated_at || new Date().toISOString(),
    completed: !!(p.completed_at || prev.completed),
  };
  if (idx >= 0) list[idx] = rec; else list.push(rec);
  const cutoff = Date.now() - 30 * 86400000;
  writeJson(CHECKOUTS_FILE, list.filter(c => Date.parse(c.updatedAt) > cutoff).slice(-5000));
}

async function handleOrder(p) {
  const email = String(p.email || p.contact_email || p.customer?.email || "").trim().toLowerCase();
  // Close out its checkout (and any open one from the same email).
  const list = readJson(CHECKOUTS_FILE, []);
  let changed = false;
  for (const c of list) if (!c.completed && ((p.checkout_token && c.token === p.checkout_token) || (email && c.email === email))) { c.completed = true; c.orderName = p.name; changed = true; }
  if (changed) writeJson(CHECKOUTS_FILE, list);
  if (!EMAIL_RE.test(email)) return;
  const items = await enrichItems(lineItems(p.line_items));
  const first = firstOf(p), last = lastOf(p), phone = phoneOf(p);
  const contactId = matchOrCreateContact({ email, first, last, phone }, `Shop order ${p.name || ""} ${String(p.created_at || "").slice(0, 10)}`, true);
  if (!contactId) return;
  const at = p.created_at || new Date().toISOString();
  saveShopRecord(contactId, "order", { orderName: p.name || "", total: p.total_price || "", items, at });
  setShopFields(contactId, { shopItem: itemName(items[0]), shopItemImage: items[0]?.image || "", shopItemUrl: itemLink(items[0]), shopLastOrder: `${p.name || ""} ${at.slice(0, 10)}` });
  try {
    logMessage({ channel: "purchase", direction: "inbound", contactId, sourceType: "shop_order", sourceId: String(p.id || p.name || ""),
      subject: `Shop order ${p.name || ""}: $${p.total_price || ""}`, body: items.map(i => `${i.title}${i.variant ? ` (${i.variant})` : ""} x${i.qty}`).join("\n"),
      bodyPreview: `Bought ${items.map(itemName).join(", ")}`.slice(0, 140), status: "received" });
  } catch (e) { console.error(TAG, "order activity log failed:", e.message); }
  try {
    fireFlowTrigger("product_purchased", { contactId, payload: { productSku: SHOP_PRODUCT.sku, productName: SHOP_PRODUCT.name, orderId: String(p.id || ""), orderName: p.name || "", total: p.total_price || "", items: items.map(itemName).join(", "), email, first } });
  } catch (e) { console.error(TAG, "product_purchased flows failed:", e.message); }
  console.log(`${TAG} order ${p.name} ${email}`);
}

let _ticking = false;
export async function runShopAbandonCheck() {
  if (_ticking) return;
  _ticking = true;
  try {
    const now = Date.now();
    const list = readJson(CHECKOUTS_FILE, []);
    const fired = readJson(FIRED_FILE, {});
    let firedChanged = false;
    for (const c of list) {
      if (c.completed || c.abandonFiredAt || !EMAIL_RE.test(c.email || "") || !c.items?.length) continue;
      const quiet = now - Date.parse(c.updatedAt), age = now - Date.parse(c.createdAt);
      if (quiet < ABANDON_AFTER_MS || age > ABANDON_MAX_AGE_MS) continue;
      c.abandonFiredAt = new Date().toISOString();
      const last = fired[c.email];
      if (last && now - Date.parse(last) < 7 * 86400000) continue;
      fired[c.email] = c.abandonFiredAt; firedChanged = true;
      const items = await enrichItems(c.items);
      const contactId = matchOrCreateContact({ email: c.email, first: c.first, last: c.last, phone: c.phone }, `Shop checkout started ${String(c.createdAt).slice(0, 10)} (not paid)`);
      if (!contactId) continue;
      const checkoutUrl = c.checkoutUrl || SHOP_URL;
      saveShopRecord(contactId, "cart", { checkoutUrl, total: c.total, items, at: c.updatedAt });
      setShopFields(contactId, { shopCheckoutUrl: checkoutUrl, shopItem: itemName(items[0]), shopItemImage: items[0]?.image || "", shopItemUrl: itemLink(items[0]) });
      try {
        logMessage({ channel: "purchase", direction: "inbound", contactId, sourceType: "shop_checkout_unfinished", sourceId: c.token,
          subject: `Unfinished shop checkout: $${c.total || ""}`, body: `${items.map(i => `${i.title}${i.variant ? ` (${i.variant})` : ""} x${i.qty}`).join("\n")}\nCheckout link: ${checkoutUrl}`,
          bodyPreview: `Left ${items.map(itemName).join(", ")} in their cart`.slice(0, 140), status: "received" });
      } catch (e) { console.error(TAG, "unfinished activity log failed:", e.message); }
      try {
        fireFlowTrigger("product_checkout_abandoned", { contactId, payload: { productSku: SHOP_PRODUCT.sku, productName: SHOP_PRODUCT.name, checkoutUrl, startedAt: c.createdAt, total: c.total || "", items: items.map(itemName).join(", "), email: c.email, first: c.first || "" } });
      } catch (e) { console.error(TAG, "product_checkout_abandoned flows failed:", e.message); }
      console.log(`${TAG} unfinished checkout ${c.email}`);
    }
    writeJson(CHECKOUTS_FILE, list);
    if (firedChanged) writeJson(FIRED_FILE, fired);
  } catch (e) { console.error(TAG, "abandon check:", e.message); }
  finally { _ticking = false; }
}
export function startShopTicks() {
  setInterval(() => { runShopAbandonCheck(); }, 15 * 60 * 1000).unref?.();
}

export async function handleShopRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/shop/")) return false;
  const m = p.match(/^\/api\/shop\/webhook\/([a-f0-9]{20,})$/);
  if (m && req.method === "POST") {
    if (m[1] !== shopSettings().webhookToken) return sendJson(res, 401, { error: "bad token" });
    const topic = String(req.headers["x-shopify-topic"] || "");
    const body = await readJsonBody(req);
    sendJson(res, 200, { ok: true }); // answer Shopify first; the work is ours
    try {
      if (topic === "checkouts/create" || topic === "checkouts/update") rememberCheckout(body);
      else if (topic === "orders/create") await handleOrder(body);
    } catch (e) { console.error(TAG, topic, e.message); }
    return true;
  }
  // Admin: the webhook address to give Shopify, and recent checkouts.
  if (p === "/api/shop/status" && req.method === "GET") {
    const u = getSessionUser(req);
    if (!u || !isAdmin(u)) return sendJson(res, 403, { error: "Admin only" });
    const list = readJson(CHECKOUTS_FILE, []);
    return sendJson(res, 200, { webhookPath: `/api/shop/webhook/${shopSettings().webhookToken}`, checkouts: list.slice(-20).map(c => ({ email: c.email ? c.email.replace(/^(.).*@/, "$1***@") : "", items: c.items?.length || 0, completed: c.completed, abandonFiredAt: c.abandonFiredAt || null, updatedAt: c.updatedAt })) });
  }
  return false;
}
