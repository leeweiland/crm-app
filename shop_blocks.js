// PRA Shop (Shopify store 2emxpy-kg) in emails (2026-12-05).
//
// shop_backend.js keeps, per contact, the last cart they left at checkout and
// the last order they placed (crm_shop_carts.json). This module turns that
// into email content, with no other CRM imports so the send workers can use it:
//  - the "cart" email block: the product photos, names and sizes, linked to
//    their own checkout (cart) or the product's page in the shop (order);
//  - shopContextFor(): the items plus each product's own description from the
//    store, for the AI Text block when it writes from the cart / order.
import { createHash } from "crypto";
import { readJson } from "./auth_backend.js";

export const SHOP_CARTS_FILE = "crm_shop_carts.json";
export const SHOP_URL = "https://www.pacificrimathletics.com/shop";
const STORE_PRODUCTS_URL = "https://2emxpy-kg.myshopify.com/products.json?limit=250";

export const shopRecordFor = contactId => (contactId && readJson(SHOP_CARTS_FILE, {})[contactId]) || null;
export const hasShopBlocks = blocks => (blocks || []).some(b => b.type === "cart" || (b.type === "ai" && b.source === "shop"));
export const productUrl = handle => handle ? `${SHOP_URL}?p=${encodeURIComponent(handle)}` : SHOP_URL;
// The shop's own product link with their size picked ("Black / L" -> L, "10" -> 10), for texts.
const SIZE_RE = /^(XXS|XS|S|M|L|XL|XXL|[2-6]XL|\d{1,2}T?|\d{1,2}\/\d{1,2})$/i;
export function itemLink(item) {
  if (!item?.handle) return SHOP_URL;
  const size = String(item.variant || "").split("/").map(s => s.trim()).find(s => SIZE_RE.test(s));
  return `https://www.pacificrimathletics.com/shop?p=${encodeURIComponent(item.handle)}${size ? `&size=${encodeURIComponent(size)}` : ""}`;
}

// The store's public product list (same one the website shop reads), for
// photos, handles and descriptions. Kept an hour in memory.
let catalog = null, catalogAt = 0;
export async function storeCatalog() {
  if (catalog && Date.now() - catalogAt < 3600000) return catalog;
  try {
    const r = await fetch(STORE_PRODUCTS_URL, { signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    const byProduct = new Map(), byVariant = new Map();
    for (const p of d.products || []) {
      const desc = String(p.body_html || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/Ã‚Â/g, "").replace(/\s+/g, " ").trim();
      const info = { id: p.id, handle: p.handle, title: p.title, type: p.product_type, image: p.images?.[0]?.src || "", description: desc };
      byProduct.set(String(p.id), info);
      for (const v of p.variants || []) byVariant.set(String(v.id), { ...info, image: v.featured_image?.src || info.image });
    }
    catalog = { byProduct, byVariant }; catalogAt = Date.now();
  } catch (e) { console.error("[shop] store catalog:", e.message); if (!catalog) catalog = { byProduct: new Map(), byVariant: new Map() }; }
  return catalog;
}
// Fills each line item's photo / handle / description from the catalog.
export async function enrichItems(items) {
  const cat = await storeCatalog();
  return (items || []).map(i => {
    const info = cat.byVariant.get(String(i.variantId)) || cat.byProduct.get(String(i.productId)) || {};
    return { ...i, handle: i.handle || info.handle || "", image: i.image || info.image || "", productTitle: info.title || i.title, description: info.description || "" };
  });
}

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Shopify CDN photos are big; ask for an email-sized one.
const sized = (src, w) => src ? src.replace(/(\.(jpe?g|png|webp|gif))(\?|$)/i, `_${w}x$1$3`) : "";

// The items as email HTML: one photo per item (two across when there are
// several), name and size under it, each linked.
export function cartItemsHtml(rec, show) {
  const part = show === "order" ? rec?.order : rec?.cart;
  const items = part?.items || [];
  if (!items.length) return "";
  const linkFor = i => show === "order" ? productUrl(i.handle) : (part.checkoutUrl || productUrl(i.handle));
  const cell = (i, w) => {
    const href = esc(linkFor(i));
    const name = esc(i.title || i.productTitle);
    const sub = [i.variant && i.variant !== "Default Title" ? i.variant : "", i.qty > 1 ? `x${i.qty}` : ""].filter(Boolean).join(" · ");
    return `<td width="${w}" valign="top" align="center" style="padding:8px">`
      + (i.image ? `<a href="${href}"><img src="${esc(sized(i.image, 600))}" width="${w - 16}" alt="${name}" style="max-width:100%;height:auto;display:block;margin:0 auto;border:0;border-radius:10px"/></a>` : "")
      + `<div style="margin-top:8px;font-weight:bold"><a href="${href}" style="color:inherit;text-decoration:none">${name}</a></div>`
      + (sub ? `<div style="font-size:14px;color:#666">${esc(sub)}</div>` : "") + `</td>`;
  };
  const rows = [];
  if (items.length === 1) rows.push(`<tr>${cell(items[0], 360)}</tr>`);
  else for (let k = 0; k < items.length; k += 2) rows.push(`<tr>${cell(items[k], 280)}${items[k + 1] ? cell(items[k + 1], 280) : '<td width="280"></td>'}</tr>`);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;border-collapse:collapse">${rows.join("")}</table>`;
}

// "cart" blocks become plain text blocks for this contact. No contact (a
// plain test send) shows a marked placeholder; a contact with nothing in the
// store drops the block.
export function resolveCartBlocks(blocks, contact) {
  if (!(blocks || []).some(b => b.type === "cart")) return blocks;
  const rec = contact ? shopRecordFor(contact.id) : null;
  const out = [];
  for (const b of blocks) {
    if (b.type !== "cart") { out.push(b); continue; }
    if (!contact) { out.push({ id: b.id, type: "text", style: b.style || {}, html: `<p style="text-align:center"><i>[${b.show === "order" ? "What they bought" : "What's in their cart"}: product photos, names and sizes]</i></p>` }); continue; }
    const html = cartItemsHtml(rec, b.show);
    if (html) out.push({ id: b.id, type: "text", style: b.style || {}, html });
  }
  return out;
}

// For the AI Text block (source "shop"): what they left / bought, with each
// product's own description, and a short hash so a new cart gets new text.
export function shopContextFor(contact, show) {
  const rec = shopRecordFor(contact?.id);
  const pick = show === "order" ? rec?.order : show === "cart" ? rec?.cart : (rec?.cart && rec?.order ? (Date.parse(rec.cart.at) > Date.parse(rec.order.at) ? rec.cart : rec.order) : rec?.cart || rec?.order);
  if (!pick?.items?.length) return { text: "", hash: "" };
  const kind = pick === rec?.order ? "BOUGHT (order " + (pick.orderName || "") + ")" : "LEFT IN THEIR CART at checkout (not paid yet)";
  const seen = new Set();
  const lines = pick.items.map(i => {
    const desc = !seen.has(i.handle) && i.description ? `\n  Product description (from our store): ${i.description.slice(0, 700)}` : "";
    seen.add(i.handle);
    return `- ${i.title}${i.variant && i.variant !== "Default Title" ? ` (${i.variant})` : ""}${i.qty > 1 ? ` x${i.qty}` : ""}${desc}`;
  });
  const text = `What they ${kind}:\n${lines.join("\n")}`;
  return { text, hash: createHash("sha1").update(pick.items.map(i => i.variantId || i.title).join("|") + (pick.at || "")).digest("hex").slice(0, 10) };
}

// A real contact with a store cart/order, newest first, for previews and test sends.
export function pickShopSample(show) {
  const all = readJson(SHOP_CARTS_FILE, {});
  const at = r => Date.parse((show === "order" ? r.order?.at : show === "cart" ? r.cart?.at : (r.cart?.at || r.order?.at)) || 0) || 0;
  const best = Object.entries(all).filter(([, r]) => at(r) > 0).sort((a, b) => at(b[1]) - at(a[1]))[0];
  return best ? best[0] : null;
}
