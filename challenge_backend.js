// Powerbatics Handstand Protocol -- a self-contained low-ticket funnel served by
// the CRM: sales page -> checkout (challenge + checkbox order bumps, paid
// through PayPal: PayPal balance or guest debit/credit card) -> welcome page
// (video + book a Body Mastery Call) -> members page (the 21-day drip on the
// web; the app reads the same orders later).
//
// Nothing in here touches existing features: it owns its own routes, its own
// pages (challenge/*.html) and its own orders file. A buyer is matched to an
// existing contact by email/phone (or a new contact is created) and gets a
// `handstandChallenge` custom field -- no status or tag changes.
//
// 2026-11-16, the PRA app takes over delivery: after a paid capture the buyer
// gets a PRA app account through the app's bridge (POST {APP}/api/bridge/
// trainee), the login lands on the contact (customFields.appEmail/
// appPassword/appPasswordNote/appLoginUrl -> the %APP_*% email tokens), and
// the "Handstand Protocol Purchase" flow adds them to HANDSTAND PROTOCOL
// BUYERS + enrolls them in the "Handstand Protocol 21 Days" automation, whose
// Day 1 email is the welcome. The old members page and Day 2-21 emails are
// retired (pages redirect to the app login; LEGACY_DAILY_EMAILS below).
import { productAdStats } from "./product_ad_stats.js";
import { randomUUID, createHash, randomInt } from "crypto";
import { request as httpsRequest } from "https";
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { findBuyerContact, withAltEmail, createContact, updateContactById, getContactById } from "./contacts_db.js";
import { normalizePhoneForRequest } from "./phone_util.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { resetOptOutsForOptIn } from "./optin_on_engagement.js";
import { startFlowByName, fireFlowTrigger } from "./flows_backend.js";
import { noteProtocolOpen, noteProtocolDay, readBeaconDay, openStats } from "./page_tracking.js";
import { logMessage } from "./message_log.js";
import { getFinancialsSettings } from "./financials_backend.js";
import { sendEmail } from "./email_backend.js";
import { getPublicBaseUrl } from "./integrations_backend.js";
// Products after this one (product_funnel.js) share the endpoints below.
import { registeredFunnels, funnelForSku, funnelForOrder } from "./product_funnel.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAGES_DIR = join(__dirname, "challenge");
export const CHALLENGE_ORDERS_FILE = "crm_challenge_orders.json";
export const CHALLENGE_LEADS_FILE = "crm_challenge_leads.json";
const PAYPAL_API = process.env.HC_PAYPAL_API || "https://api-m.paypal.com";
// The PayPal account the money lands in (Settings -> Financials row label).
const PAYPAL_ACCOUNT_MATCH = /leeaweiland@gmail\.com/i;
const BASE = "/handstand-challenge";

// ── PRA app delivery (see header) ─────────────────────────────────────
// Names, not ids: the setup script (tmp/handstand-protocol/setup_crm.mjs)
// creates these on /data, and Lee can rename nothing without updating here.
export const PROTOCOL_FLOW_NAME = "Handstand Protocol Purchase";
export const PROTOCOL_AUTOMATION_NAME = "Handstand Protocol 21 Days";
const AUTOMATIONS_FILE = "crm_automations.json";
const FOOTERS_FILE = "crm_footer_templates.json";
// The old content.json Day 2-21 drip (runChallengeDailyEmails). OFF: the 21-day
// automation sends the protocol emails now, and both together would double up.
// Even if switched back on it skips every order that went through the app path.
const LEGACY_DAILY_EMAILS = false;
const BRIDGE_TIMEOUT_MS = 10000;
// Retries ride the existing 15-minute tick: 8 tries (~2h) before the buyer is
// enrolled anyway (their emails then say the login is being set up), 96 (~24h)
// before giving up and leaving it for a human.
// Defaults; the Products tab can change them (crm_hc_settings.json, hcSettings()).
const BRIDGE_ENROLL_ANYWAY_AFTER = 8;
const BRIDGE_MAX_ATTEMPTS = 96;
const HC_SETTINGS_FILE = "crm_hc_settings.json";
export const DEFAULT_BACKUP_SUBJECT = "You're in: your Powerbatics Handstand Protocol";
export const DEFAULT_BACKUP_HTML = `<p>Hey %FIRSTNAME%,</p>
<p>You're in.{{ADDONS}}</p>
<p><a href="%HC_ACCESS_URL%" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open Day 1</a></p>
<p>Start with the Day 1 diagnostic. Write your numbers down so Day 21 means something.</p>
<p>Talk soon,<br>Coach Lee</p>`;
export function hcSettings() {
  const st = readJson(HC_SETTINGS_FILE, {});
  return {
    appRetriesEnabled: st.appRetriesEnabled !== false,
    maxAttempts: Math.max(1, Math.min(500, Number(st.maxAttempts) || BRIDGE_MAX_ATTEMPTS)),
    enrollAnywayAfter: Math.max(1, Math.min(500, Number(st.enrollAnywayAfter) || BRIDGE_ENROLL_ANYWAY_AFTER)),
    backupEmailEnabled: st.backupEmailEnabled !== false,
    backupEmailSubject: st.backupEmailSubject || DEFAULT_BACKUP_SUBJECT,
    backupEmailHtml: st.backupEmailHtml || DEFAULT_BACKUP_HTML,
  };
}
const EXISTING_ACCOUNT_NOTE = "Use the password you already use for the PRA app. Forgot it? Tap \"Forgot password?\" on the login page.";
const PENDING_ACCOUNT_NOTE = "Your app login is still being set up. Reply to this email and we'll get you in.";

function appBase() { return String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, ""); }
export function appLoginUrl() { return `${appBase()}/chat-app/login.html?next=/chat-app/training-protocol.html`; }

// ── No-login members page (2026-11-16, Lee: "both") ───────────────────
// Every buyer gets BOTH: a private no-login page at
// /handstand-challenge/access/<token> (the emails' "Open Day N" button, via
// the %HC_ACCESS_URL% merge tag = customFields.hcAccessUrl) AND the PRA app
// login above for anyone who prefers the app. The page shows the SAME program
// as the app: the built template (tmp/handstand-protocol/template.json), read
// per request from /data/hc_protocol_template.json -- pushed there with
// tmp/handstand-challenge/push_template_crm.sh whenever the template is
// rebuilt -- falling back to the copy bundled at challenge/protocol_template.json.
// Clips + infographics are Drive files (the app's GOOGLE_REFRESH_TOKEN_PRA
// account); /handstand-challenge/media/<token>/<fileId> streams only files of
// that buyer's unlocked days and bought add-ons. A refunded order's link stops
// working (checked against PayPal on page load, at most every 6 hours).
const HC_TEMPLATE_FILE = "hc_protocol_template.json";
function hcPublicBase() { return String(process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "https://crm-app-production-eb8f.up.railway.app").replace(/\/+$/, ""); }
export function hcAccessUrl(order) { return `https://www.pacificrimathletics.com${BASE}-access?t=${order.access}`; } // the members page is on Framer (2026-12-15)

// The PRA app's template is the master copy (Lee, 2026-11-26: "any changes on
// the app protocol should change the crm hosted one, not vice versa"). Fetched
// over the bridge at most once a minute; every good copy is saved to
// /data/hc_protocol_template.json, which (then the bundled file) is the
// fallback if the app is unreachable.
const HC_TEMPLATE_TTL_MS = 60000;
let hcTemplateCache = null, hcTemplateAt = 0, hcTemplateInflight = null;
async function fetchAppProtocolTemplate() {
  const key = process.env.PRA_APP_BRIDGE_KEY;
  if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(`${appBase()}/api/bridge/protocol-template?sku=${encodeURIComponent(PRODUCT.sku)}`, { headers: { "x-pra-app-key": key }, signal: ac.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const t = await r.json();
    if (!t || !Array.isArray(t.steps) || !t.steps.length) throw new Error("empty template");
    return t;
  } finally { clearTimeout(timer); }
}
function readProtocolTemplateFile() {
  try { const t = readJson(HC_TEMPLATE_FILE, null); if (t && Array.isArray(t.steps)) return t; } catch (e) { console.error("[challenge] template read:", e.message); }
  try { return JSON.parse(readFileSync(join(PAGES_DIR, "protocol_template.json"), "utf8")); } catch { return null; }
}
async function readProtocolTemplate() {
  if (hcTemplateCache && Date.now() - hcTemplateAt < HC_TEMPLATE_TTL_MS) return hcTemplateCache;
  if (!hcTemplateInflight) {
    hcTemplateInflight = fetchAppProtocolTemplate().then(t => {
      const changed = JSON.stringify(t) !== JSON.stringify(hcTemplateCache);
      hcTemplateCache = t; hcTemplateAt = Date.now();
      if (changed) { try { writeJson(HC_TEMPLATE_FILE, t); } catch (e) { console.error("[challenge] template save:", e.message); } }
      return t;
    }).catch(e => {
      console.error("[challenge] app template fetch failed, using saved copy:", e.message);
      const t = hcTemplateCache || readProtocolTemplateFile();
      if (t) { hcTemplateCache = t; hcTemplateAt = Date.now() - HC_TEMPLATE_TTL_MS + 15000; } // retry in ~15s
      return t;
    }).finally(() => { hcTemplateInflight = null; });
  }
  return hcTemplateInflight;
}

function setContactHcAccess(order) {
  if (!order.contactId || !order.access) return false;
  try {
    const url = hcAccessUrl(order);
    syncContact(updateContactById(order.contactId, c => ({ ...c, customFields: { ...(c.customFields || {}), hcAccessUrl: url }, updatedAt: new Date().toISOString() })));
    return true;
  } catch (e) { console.error("[challenge] contact access-url save failed:", e.message); return false; }
}
// Orders paid before this shipped (a handful): give their contacts the link too.
export function backfillHcAccessUrls() {
  try {
    for (const o of readOrders().filter(o => o.status === "paid" && o.access && o.contactId && !o.hcAccessUrlSet).slice(0, 25)) {
      if (!setContactHcAccess(o)) continue;
      const fresh = readOrders().find(x => x.id === o.id);
      if (fresh) { fresh.hcAccessUrlSet = true; saveOrder(fresh); }
    }
  } catch (e) { console.error("[challenge] access-url backfill:", e.message); }
}

// The paid order behind a members link, or null (unknown or refunded).
const REFUND_RECHECK_MS = 6 * 3600000;
const REFUND_WINDOW_MS = 185 * 86400000; // PayPal allows refunds up to 180 days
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
      order.status = "refunded"; order.refundedAt = new Date().toISOString(); order.captureStatus = cap.status;
      saveOrder(order);
      console.log(`[challenge] ${order.id} ${cap.status}: members link turned off`);
      return null;
    }
    saveOrder(order);
  } catch (e) { console.error("[challenge] refund check failed (access allowed):", e.message); }
  return order;
}

// The template, cut down to what this buyer may see right now. With
// filesOnly, returns the Set of Drive file ids they may stream instead.
const WAIT_MS = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 7 * 86400000 };
function buildMemberProtocol(order, t, filesOnly = false) {
  const steps = Array.isArray(t.steps) ? t.steps : [];
  const s = t.settings || {};
  const kids = new Map();
  for (const st of steps) { const k = st.parentId || ""; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(st); }
  // A day's (or the start section's) content: every descendant that isn't another day.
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
      try { const u = new URL(st.url || s.ctaUrl || "https://www.pacificrimathletics.com/online"); if (st.srcTag) u.searchParams.set("src", st.srcTag); o.url = u.toString(); } catch { o.url = s.ctaUrl || ""; }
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
    return { sku, title: b.title || sku, intro: b.intro || "", moves: (b.moves || []).map(m => ({ move: m.move, how: m.how, why: m.why, ...(m.clip ? { src: media(m.clip) } : {}) })) };
  });
  // The app's program view also shows these (same list as product_funnel.js).
  for (const sku of order.bumps || []) { const b = t.bumps?.[sku]; if (!b) continue; for (const m of b.moves || []) for (const k of ["image", "handstandImage", "driveFileId"]) if (m[k]) files.add(m[k]); if (b.levels && b.levels.driveFileId) files.add(b.levels.driveFileId); }
  if (filesOnly) return files;
  // With every day open, "today" is still the calendar day since purchase.
  const suggestedDay = Math.max(1, Math.min(days.length || 21, 1 + Math.floor((Date.now() - paidAt) / 86400000)));
  return {
    first: order.first || "", name: t.name || "Powerbatics Handstand Protocol", goal: t.goal || "", suggestedDay,
    lockedText: s.lockedText || "Unlocks in {time}", ctaUrl: s.ctaUrl || "", start, days, bumps,
    app: { loginUrl: order.appLoginUrl || appLoginUrl(), username: order.appEmail || order.email },
  };
}

// Drive streaming with the app's Drive account (same OAuth client as the CRM).
let _driveTok = null;
export async function praDriveToken() {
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
// Range-aware, like the app's streamDriveMedia: <video> needs Accept-Ranges to
// seek, and every failure path settles once without throwing after headers.
export function streamDrive(req, res, fileId, token) {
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
    dr.on("error", e => { console.error("[challenge] drive media:", e.message); if (!res.headersSent) { try { res.writeHead(502); } catch {} } try { res.end(); } catch {} finish(); });
    dr.end();
  });
}
export async function streamDriveHead(res, fileId, token) {
  try {
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=mimeType,size`, { headers: { Authorization: `Bearer ${token}` } });
    const m = await r.json().catch(() => ({}));
    if (!r.ok || !m.mimeType) { res.writeHead(r.ok ? 502 : r.status); res.end(); return; }
    res.writeHead(200, { "Content-Type": m.mimeType, ...(m.size ? { "Content-Length": m.size } : {}), "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400" });
    res.end();
  } catch { try { res.writeHead(502); res.end(); } catch {} }
}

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
  const link = hcAccessUrl(order);
  const html = `<p>Hey ${escapeHtml(order.first || "there")},</p>
<p>Here's your private link to the Powerbatics Handstand Protocol. No login needed. Bookmark it.</p>
<p><a href="${link}" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open my protocol</a></p>
<p>Prefer the PRA app? Log in at <a href="${order.appLoginUrl || appLoginUrl()}">the app</a> with ${escapeHtml(order.appEmail || order.email)}.</p>
<p>Coach Lee</p>`;
  await sendEmail({
    to: order.email, subject: "Your Powerbatics Handstand Protocol link", previewText: "Your private link. No login needed.",
    blocks: [{ id: randomUUID(), type: "text", html }], footerTemplateId: onlineFooterId(),
    contactId: order.contactId || null, sourceType: "challenge", sourceId: "hc21-getlink", transactional: true,
  });
}

// Friendly, easy to type on a phone: two short words + 3 digits, nothing that
// reads two ways (no l/I/1, o/O/0). e.g. BraveTiger482
const PW_WORDS = ["Brave", "Swift", "Tiger", "Hawk", "Bear", "Wave", "Peak", "Stack", "Press", "Shark", "Raven", "Fire", "Stand", "Strength", "Mighty", "Tempest", "Ranger", "Star", "Ember", "Thunder", "Granite", "Summit", "River", "Cedar", "Maple", "Mesa", "Canyon", "Desert", "Jaguar", "Panther", "Viper", "Tundra", "Kayak", "Arrow", "Hunter", "Zebra", "Rhythm", "Matrix", "Ninja", "Sprint"].filter(w => !/[lIoO01]/.test(w));
export function makeAppPassword() {
  const w1 = PW_WORDS[randomInt(PW_WORDS.length)];
  let w2 = PW_WORDS[randomInt(PW_WORDS.length)];
  while (w2 === w1) w2 = PW_WORDS[randomInt(PW_WORDS.length)];
  return `${w1}${w2}${randomInt(2, 10)}${randomInt(2, 10)}${randomInt(2, 10)}`;
}

// Prices live here, server-side only -- the browser sends WHICH bumps were
// ticked, never an amount, so a tampered page can't change what's charged.
// Regular price $27 (bumps $37/$47/$57, bundle $87) since 2026-11-26 (Lee).
// BLACK_FRIDAY on: $17 (bumps $27/$37/$47, bundle $67) and the pages show
// $247 -> $27 -> $17. Turn it off to go back to the regular prices.
export const BLACK_FRIDAY = false;
const sale = (bf, regular) => (BLACK_FRIDAY ? bf : regular);
// The name can be changed on the Products page (saved in the settings file).
export const PRODUCT = { sku: "hc21", get name() { return readJson(HC_SETTINGS_FILE, {}).productName || "Powerbatics Handstand Protocol"; }, price: sale(17, 27), regular: 27, anchor: 247 };
export const BUMPS = [
  { sku: "wrist", name: "Bulletproof Wrists", price: sale(27, 37), regular: 37, anchor: 37 },
  { sku: "shoulder", name: "Open Shoulders", price: sale(37, 47), regular: 47, anchor: 47 },
  { sku: "hips", name: "Open Hips", price: sale(47, 57), regular: 57, anchor: 57 },
];
// Gavin's bump 3: all the add-ons together for less (Lee, 2026-11-17). Ticking
// it buys the three above at one price; the order still records the three
// skus (plus bundle: true), so delivery, the app bridge and the flows are
// unchanged. Kept out of BUMPS so nothing that maps bought skus -> BUMPS
// ever sees a "bundle" sku.
export const BUNDLE = { sku: "bundle", name: "All 3 Add-Ons Bundle", price: sale(67, 87), regular: 87, anchor: sale(111, 141), includes: ["wrist", "shoulder", "hips"] };
// What was charged for the add-ons on an order: the bundle line, or each bump.
// Orders keep the add-on prices they were charged (order.lines, from
// 2026-11-17). Older orders predate that and were all at $17/$27/$37.
const LEGACY_BUMP_PRICES = { wrist: 17, shoulder: 27, hips: 37 };
export function orderBumpLines(order) {
  if (Array.isArray(order?.lines)) return order.lines;
  if (order?.bundle) return [BUNDLE];
  return BUMPS.filter(b => (order?.bumps || []).includes(b.sku)).map(b => ({ ...b, price: LEGACY_BUMP_PRICES[b.sku] ?? b.price }));
}
const linesOf = items => items.map(i => ({ sku: i.sku, name: i.name, price: i.price }));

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
  const bundle = Array.isArray(bumpSkus) && bumpSkus.map(String).includes(BUNDLE.sku);
  const items = bundle ? [PRODUCT, BUNDLE] : [PRODUCT, ...cleanBumps(bumpSkus)];
  const bumps = bundle ? [...BUNDLE.includes] : items.slice(1).map(i => i.sku);
  return { items, total: items.reduce((s, i) => s + i.price, 0), bumps, bundle };
}

// ── Orders file (small, append-mostly) ─────────────────────────────────
function readOrders() { return readJson(CHALLENGE_ORDERS_FILE, []); }
// Ad tags (h_ad_id/fbclid/utm) can be missing on an order or a recovery link
// when the buyer reached checkout by a path that dropped the query string
// (Framer page links, an unfinished-checkout email). Fall back to the newest
// earlier step-1 lead for the same email that did carry them.
const hasAdTags = a => !!(a && (a.h_ad_id || a.utm_content || a.fbclid || a.gclid));
function withLeadAttr(email, attr) {
  if (hasAdTags(attr)) return attr || {};
  const prev = readJson(CHALLENGE_LEADS_FILE, []).filter(l => l.email === email && hasAdTags(l.attr)).pop();
  return prev ? { ...prev.attr, ...(attr || {}) } : (attr || {});
}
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
// The SQLite mirror is what sendEmail/flows read a contact from
// (getContactByIdFast) -- without this a brand-new buyer's Day 1 email would
// find no contact (no %FIRSTNAME%, no %APP_*%) and the flow's add-to-list
// would no-op.
function syncContact(updated) {
  if (!updated) return;
  try { syncContactFields(updated.id, updated); } catch (e) { console.error("[challenge] contact sqlite sync failed:", e.message); }
}
function attachToContact(order) {
  let contact = findBuyerContact(order.email, order.phone || "");
  // Plain text, so it reads fine anywhere custom fields are shown; the full
  // record (bumps, access link, attribution) lives in the orders file.
  const line = `${order.test ? "TEST order (no payment) " : "Paid "}$${money(order.total)} ${order.paidAt.slice(0, 10)}${order.bumps.length ? ` + ${order.bumps.join(", ")}` : ""} (order ${order.id.slice(0, 8)})`;
  if (contact) {
    const prev = String(contact.customFields?.handstandChallenge || "");
    const val = prev.includes(order.id.slice(0, 8)) ? prev : (prev ? `${prev}; ${line}` : line);
    syncContact(updateContactById(contact.id, c => ({ ...withAltEmail(c, order.email), first: c.first || order.first, last: c.last || order.last, phone: c.phone || order.phone || "", customFields: { ...(c.customFields || {}), handstandChallenge: val }, updatedAt: new Date().toISOString() })));
    return contact.id;
  }
  contact = {
    id: randomUUID(), type: "lead", accountName: "",
    first: order.first || "", last: order.last || "", email: order.email, phone: order.phone || "",
    status: "", tags: [], listIds: [], customFields: { handstandChallenge: line },
    source: "handstand-challenge", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    ...(order.test ? { testContact: true } : {}),
  };
  createContact(contact);
  syncContact(contact);
  return contact.id;
}

// ── PRA app account + 21-day automation ───────────────────────────────
// One bridge call: timeout, one quick retry. Throws on failure; the caller
// queues the next try. The error text never carries the password or key.
async function callAppBridge(order, password) {
  const key = process.env.PRA_APP_BRIDGE_KEY;
  if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
  const body = JSON.stringify({ first: order.first || "", last: order.last || "", email: order.email, phone: order.phone || "", password, bumps: order.bumps || [], source: order.test ? "handstand-protocol-test" : "handstand-protocol" });
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 1500));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), BRIDGE_TIMEOUT_MS);
    try {
      const r = await fetch(`${appBase()}/api/bridge/trainee`, { method: "POST", headers: { "Content-Type": "application/json", "x-pra-app-key": key }, body, signal: ac.signal });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.userId) return { userId: String(j.userId), created: !!j.created, passwordSet: !!j.passwordSet };
      lastErr = new Error(`bridge HTTP ${r.status}${j.error ? `: ${String(j.error).slice(0, 120)}` : ""}`);
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break; // our request is wrong -- a second try won't fix it
    } catch (e) {
      lastErr = new Error(e.name === "AbortError" ? `bridge timed out after ${BRIDGE_TIMEOUT_MS / 1000}s` : `bridge unreachable: ${e.message}`);
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}

function setContactAppLogin(contactId, fields) {
  if (!contactId) return;
  try {
    syncContact(updateContactById(contactId, c => {
      const cf = { ...(c.customFields || {}), ...fields };
      if (!fields.appPassword) delete cf.appPassword; // an existing account's password is theirs, not ours to show
      return { ...c, customFields: cf, updatedAt: new Date().toISOString() };
    }));
  } catch (e) { console.error("[challenge] contact app-login save failed:", e.message); }
}

function onlineFooterId() {
  const all = readJson(FOOTERS_FILE, []);
  return (all.find(f => /^online coach lee/i.test(String(f.name || ""))) || all.find(f => f.isDefault) || {}).id || null;
}

// Adds the buyer to the list + 21-day automation through the flow. Falls back
// to one direct login email when the flow/automation isn't set up (or there's
// no contact), or when the contact is opted out of email (the automation would
// skip them, but a buyer still needs their login).
function enrollInProtocol(order) {
  if (order.protocolEnrolledAt) return order;
  // Remembered by id once found by name, so renaming the automation doesn't
  // break delivery (Lee renamed it "1 ONLINE HANDSTAND PROTOCOL", 2026-11-17).
  const autos = readJson(AUTOMATIONS_FILE, []);
  const autoIds = readJson("crm_automation_name_ids.json", {});
  const autoKey = PROTOCOL_AUTOMATION_NAME.toLowerCase();
  let automation = autoIds[autoKey] && autos.find(a => a.id === autoIds[autoKey]);
  if (!automation) {
    automation = autos.find(a => String(a.name || "").trim().toLowerCase() === autoKey);
    if (automation) writeJson("crm_automation_name_ids.json", { ...autoIds, [autoKey]: automation.id });
  }
  if (automation && !automation.active) automation = null;
  // Every flow whose trigger is "Product is purchased: Powerbatics Handstand
  // Protocol" runs (Lee, 2026-11-17: nothing hidden -- the flow editor shows
  // what happens after a purchase). The old name-started flow is only the
  // fallback for when no flow has that trigger yet.
  let run = null;
  if (order.contactId) {
    try { run = fireFlowTrigger("product_purchased", { contactId: order.contactId, payload: productPayload(order) }) ? { via: "trigger" } : null; }
    catch (e) { console.error("[challenge] product_purchased flows failed:", e.message); }
  }
  if (!run && order.contactId && automation) {
    try { run = startFlowByName(PROTOCOL_FLOW_NAME, order.contactId, { orderId: order.id, bumps: (order.bumps || []).join(","), test: order.test ? "yes" : "" }); }
    catch (e) { console.error("[challenge] protocol flow failed:", e.message); }
  }
  let optedOut = false;
  try { optedOut = !!(order.contactId && getContactById(order.contactId)?.emailOptOut); } catch { /* treat as not opted out */ }
  const fresh = readOrders().find(o => o.id === order.id) || order;
  fresh.protocolEnrolledAt = new Date().toISOString();
  fresh.protocolVia = run ? "flow" : "fallback_email";
  if (!run) console.error(`[challenge] ${order.id}: no active "${PROTOCOL_FLOW_NAME}" flow / "${PROTOCOL_AUTOMATION_NAME}" automation, or no contact -- sending the fallback login email`);
  if ((!run || optedOut) && !hcSettings().backupEmailEnabled) fresh.loginEmailFallback = "off";
  else if (!run || optedOut) {
    fresh.loginEmailFallback = optedOut ? "opted_out" : "no_flow";
    setImmediate(() => sendLoginFallbackEmail(fresh).catch(e => console.error("[challenge] fallback login email failed:", e.message)));
  }
  saveOrder(fresh);
  return fresh;
}

// One attempt at the app account; on success stores the login on the order +
// contact and enrolls them. Safe to call repeatedly (the 15-minute tick does).
async function setupAppAccount(orderId) {
  let order = readOrders().find(o => o.id === orderId);
  if (!order || order.status !== "paid" || order.appBridge?.status === "ok" || order.appBridge?.status === "failed") return order;
  // Same password on every retry: if a timed-out call actually created the
  // account, the next one must not hand the buyer a different password.
  const password = order.appBridge?.pendingPassword || makeAppPassword();
  const attempts = (order.appBridge?.attempts || 0) + 1;
  try {
    const r = await callAppBridge(order, password);
    const ours = r.created || r.passwordSet;
    order = readOrders().find(o => o.id === orderId) || order;
    Object.assign(order, {
      appEmail: order.email, appUserId: r.userId, appAccountCreated: r.created, appLoginUrl: appLoginUrl(),
      ...(ours ? { appPassword: password, appPasswordNote: "" } : { appPasswordNote: EXISTING_ACCOUNT_NOTE, appResetUrl: `${appBase()}/chat-app/login.html` }),
      appBridge: { status: "ok", attempts, created: r.created, passwordSet: r.passwordSet, at: new Date().toISOString() },
    });
    if (!ours) delete order.appPassword;
    saveOrder(order);
    setContactAppLogin(order.contactId, { appEmail: order.email, appUserId: r.userId, appLoginUrl: order.appLoginUrl, appPasswordNote: ours ? "" : EXISTING_ACCOUNT_NOTE, ...(ours ? { appPassword: password } : {}) });
    console.log(`[challenge] app account ${order.id}: ${r.created ? "created" : "existing"} user=${r.userId}${ours ? " (password set)" : ""}`);
    return enrollInProtocol(order);
  } catch (e) {
    order = readOrders().find(o => o.id === orderId) || order;
    const failed = attempts >= hcSettings().maxAttempts;
    order.appBridge = { status: failed ? "failed" : "pending", attempts, pendingPassword: password, lastError: String(e.message || e).slice(0, 200), lastAttemptAt: new Date().toISOString() };
    saveOrder(order);
    console.error(`[challenge] app bridge ${failed ? "GAVE UP" : "failed"} for order ${order.id} (try ${attempts}): ${order.appBridge.lastError}`);
    if (!order.protocolEnrolledAt && attempts >= hcSettings().enrollAnywayAfter) {
      setContactAppLogin(order.contactId, { appEmail: order.email, appLoginUrl: appLoginUrl(), appPasswordNote: PENDING_ACCOUNT_NOTE });
      return enrollInProtocol(order);
    }
    return order;
  }
}

// Everything after the money is in -- shared by the real PayPal capture and
// the admin test purchase, so a test runs the exact same path. The contact +
// paid order are saved synchronously; the returned promise is the app bridge
// call + enrollment (the capture doesn't wait on it, the test page does).
function finalizePaidOrder(paid) {
  try { paid.contactId = attachToContact(paid); } catch (e) { console.error("[challenge] contact attach failed:", e.message); }
  if (!paid.test) resetOptOutsForOptIn(paid.contactId, paid); // bought = opted back in
  logPurchaseActivity(paid, "purchase");
  // Before the bridge/enrollment, so the Day 1 email's %HC_ACCESS_URL% resolves.
  if (setContactHcAccess(paid)) paid.hcAccessUrlSet = true;
  paid.app = true; // delivered through the PRA app (legacy members page/drip never apply)
  paid.appBridge = { status: "pending", attempts: 0 };
  saveOrder(paid);
  console.log(`[challenge] ${paid.test ? "TEST " : ""}PAID ${paid.id} $${money(paid.total)} bumps=${paid.bumps.join(",") || "-"} contact=${paid.contactId || "-"}`);
  return setupAppAccount(paid.id);
}

// Pending bridge calls, retried from the 15-minute tick.
let _bridgeRetrying = false;
export async function runAppBridgeRetries() {
  if (!hcSettings().appRetriesEnabled) return;
  if (_bridgeRetrying) return;
  _bridgeRetrying = true;
  try {
    for (const o of readOrders().filter(o => o.status === "paid" && o.appBridge?.status === "pending" && (o.appBridge.attempts > 0 || o.appBridge.queued))) {
      await setupAppAccount(o.id).catch(e => console.error("[challenge] bridge retry:", e.message));
    }
  } finally { _bridgeRetrying = false; }
}

// Step-1 lead: a NEW contact is created (no status/tag/list, so nothing fires);
// an existing contact is left untouched.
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
    status: "", tags: [], listIds: [], customFields: { handstandChallenge: lead.partial ? `Typed email in the order box ${lead.at.slice(0, 10)} (didn't click the button)` : `Started checkout ${lead.at.slice(0, 10)} (not paid)` },
    source: "handstand-challenge", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  createContact(contact);
  return contact.id;
}

// ── Pages ─────────────────────────────────────────────────────────────
const FRAMER = "https://www.pacificrimathletics.com";
function toFramer(res, path, search = "") { res.writeHead(302, { Location: FRAMER + path + (search || ""), "Cache-Control": "no-store" }); res.end(); return true; }
function framerWelcome(token) { return `${FRAMER}${BASE}-welcome?t=${token}`; }
function priceVars() {
  const v = { PRICE: PRODUCT.price, ANCHOR: PRODUCT.anchor, BUMPS_JSON: JSON.stringify(BUMPS), BUNDLE_JSON: JSON.stringify(BUNDLE), BUNDLE_PRICE: BUNDLE.price, BUNDLE_ANCHOR: BUNDLE.anchor, BUNDLE_SAVE: BUNDLE.anchor - BUNDLE.price };
  for (const b of BUMPS) { v[`BUMP_${b.sku.toUpperCase()}_PRICE`] = b.price; v[`BUMP_${b.sku.toUpperCase()}_ANCHOR`] = b.anchor; v[`BUMP_${b.sku.toUpperCase()}_STRIKE`] = !BLACK_FRIDAY && b.regular > b.price ? `<s>$${b.regular}</s> ` : ""; }
  // Black Friday shows $97 -> $17 only (Lee 2026-11-27: no struck $27, "ENDS TODAY").
  v.REG_STRIKE = !BLACK_FRIDAY && PRODUCT.regular > PRODUCT.price ? `<s>$${PRODUCT.regular}</s> ` : "";
  v.SALE_TAG = BLACK_FRIDAY ? `<div class="line fine"><span>Black Friday ENDS TODAY</span><span>Save $${PRODUCT.anchor - PRODUCT.price}</span></div>` : "";
  return v;
}

export async function handleChallengeRequest(req, res, url) {
  const p = url.pathname.replace(/\/+$/, "") || "/";
  if (!p.startsWith(BASE) && !p.startsWith("/api/hc/") && !p.startsWith("/api/products")) return false;

  try {
    // Sales, checkout and welcome live on Framer (Lee, 2026-12-15: the CRM
    // copies were unused and are deleted); old links forward there.
    if (req.method === "GET" && p === BASE) return toFramer(res, BASE, url.search);
    if (req.method === "GET" && p === `${BASE}/checkout`) return toFramer(res, `${BASE}-checkout`, url.search);
    // ── No-login members page (see the "No-login members page" block) ──
    // "Get my link": a buyer who lost the email asks for it again.
    if (req.method === "GET" && p === `${BASE}/access`) return toFramer(res, `${BASE}-access`, url.search);
    if (req.method === "POST" && p === "/api/hc/get-link") {
      const body = await readJsonBody(req).catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
      const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
      if (!getLinkAllowed(ip, email)) return sendJson(res, 429, { error: "Too many requests. Please try again in a few minutes." });
      const order = readOrders().filter(o => o.status === "paid" && o.access && (o.email === email || o.payerEmail === email)).pop();
      if (order) sendAccessLinkEmail(order).catch(e => console.error("[challenge] get-link email failed:", e.message));
      // Same answer either way, so the form can't be used to test who bought.
      return sendJson(res, 200, { ok: true });
    }
    // What the Framer-hosted pages fill in (prices, PayPal client id, the
    // buyer's first name). The pages themselves live on Framer.
    if (req.method === "GET" && p === "/api/hc/page-vars") {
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
        if (!order) return sendJson(res, 200, { missing: true, vars: {} });
        return sendJson(res, 200, { vars: { FIRST: escapeHtml(order.first || ""), TOKEN: order.access } });
      }
      return sendJson(res, 200, { vars: {} });
    }
    const access = p.match(/^\/handstand-challenge\/access\/([a-f0-9]{32})$/);
    if (req.method === "GET" && access) {
      return toFramer(res, `${BASE}-access`, `?t=${access[1]}`);
    }
    const protocolApi = p.match(/^\/api\/hc\/protocol\/([a-f0-9]{32})$/);
    if (req.method === "GET" && protocolApi) {
      const order = await memberOrder(protocolApi[1]);
      if (!order) return sendJson(res, 404, { error: "Not found" });
      const t = await readProtocolTemplate();
      if (!t) return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
      const view = buildMemberProtocol(order, t);
      noteProtocolOpen(order, saveOrder, view.suggestedDay);
      return sendJson(res, 200, view);
    }
    // The app's own program view, drawn on Framer by the app's program-view.js
    // (Lee, 2026-12-18: the page is a direct reflection of the student app).
    const programApi = p.match(/^\/api\/hc\/program\/([a-f0-9]{32})$/);
    if (req.method === "GET" && programApi) {
      const order = await memberOrder(programApi[1]);
      if (!order) return sendJson(res, 404, { error: "Not found" });
      try {
        const q = new URLSearchParams({ sku: PRODUCT.sku, startedAt: order.paidAt || "", bumps: (order.bumps || []).join(",") });
        const r = await fetch(`${appBase()}/api/bridge/program-view?${q}`, { headers: { "x-pra-app-key": process.env.PRA_APP_BRIDGE_KEY || "" }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const day = 1 + Math.floor((Date.now() - (Date.parse(order.paidAt) || Date.now())) / 86400000);
        noteProtocolOpen(order, saveOrder, Math.max(1, Math.min(data.program?.totalDays || 21, day)));
        return sendJson(res, 200, { ...data, first: order.first || "", mediaBase: `${hcPublicBase()}${BASE}/media/${order.access}/`, app: { loginUrl: order.appLoginUrl || appLoginUrl(), username: order.appEmail || order.email } });
      } catch (e) {
        console.error("[challenge] program-view fetch failed:", e.message);
        return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
      }
    }
    const seenApi = p.match(/^\/api\/hc\/seen\/([a-f0-9]{32})$/);
    if (req.method === "POST" && seenApi) {
      const day = await readBeaconDay(req);
      const order = readOrders().find(o => o.access === seenApi[1] && o.status === "paid");
      if (order) noteProtocolDay(order, saveOrder, day);
      res.writeHead(204); res.end(); return true;
    }
    const media = p.match(/^\/handstand-challenge\/media\/([a-f0-9]{32})\/([A-Za-z0-9_-]{10,100})$/);
    if ((req.method === "GET" || req.method === "HEAD") && media) {
      const order = await memberOrder(media[1]);
      const t = order && await readProtocolTemplate();
      if (!order || !t || !buildMemberProtocol(order, t, true).has(media[2])) { res.writeHead(404); res.end(); return true; }
      const tok = await praDriveToken();
      if (req.method === "HEAD") await streamDriveHead(res, media[2], tok); else await streamDrive(req, res, media[2], tok);
      return true;
    }
    // For a Framer button that wants the URL instead of a link.
    const appLogin = p.match(/^\/api\/hc\/app-login\/([a-f0-9]{32})$/);
    if (req.method === "GET" && appLogin) {
      const order = readOrders().find(o => o.access === appLogin[1] && o.status === "paid");
      if (!order) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { url: order.appLoginUrl || appLoginUrl() });
    }

    // Admin-only free test purchase: same post-capture path, no PayPal.
    // ── Back office (Lee, 2026-11-17): Purchases panel, refunds, Products tab.
    if (p === "/api/hc/purchases" && req.method === "GET") {
      const me = getSessionUser(req);
      if (!me) return sendJson(res, 401, { error: "Not logged in" });
      const contactId = String(url.searchParams.get("contactId") || "");
      const contact = contactId ? getContactById(contactId) : null;
      const email = String(contact?.email || "").toLowerCase();
      const rows = readOrders().filter(o => ["paid", "refunded"].includes(o.status) && (o.contactId === contactId || (email && o.email === email)));
      const other = registeredFunnels().flatMap(f => f.ordersFor({ contactId, email }).map(f.publicOrder));
      const all = [...rows.map(publicOrder), ...other].sort((a, b) => String(b.paidAt || "").localeCompare(String(a.paidAt || "")));
      return sendJson(res, 200, { canRefund: isAdmin(me), purchases: all });
    }
    if (p === "/api/hc/refund" && req.method === "POST") {
      const me = getSessionUser(req);
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const body = await readJsonBody(req).catch(() => ({}));
      const oid = String(body.orderId || "");
      const owner = readOrders().some(o => o.id === oid) ? null : funnelForOrder(oid);
      const r = owner ? await owner.refundOrder(oid, me.email || me.id, "crm") : await refundOrder(oid, me.email || me.id, "crm");
      return sendJson(res, r.ok ? 200 : 400, r);
    }
    if (p === "/api/products" && req.method === "GET") {
      const me = getSessionUser(req);
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      return sendJson(res, 200, { products: [productOverview(), ...registeredFunnels().map(f => f.overview())] });
    }
    if (p === "/api/products/ad-stats" && req.method === "GET") {
      if (!isAdmin(getSessionUser(req))) return sendJson(res, 403, { error: "Admins only" });
      try { return sendJson(res, 200, await productAdStats(url.searchParams.get("range"))); }
      catch (e) { return sendJson(res, 503, { error: e.message }); }
    }
    if (p === "/api/products/settings" && req.method === "POST") {
      const me = getSessionUser(req);
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const body = await readJsonBody(req).catch(() => ({}));
      const other = body.sku && body.sku !== PRODUCT.sku ? funnelForSku(String(body.sku)) : null;
      if (body.sku && body.sku !== PRODUCT.sku && !other) return sendJson(res, 404, { error: "Unknown product" });
      if (other) return sendJson(res, 200, { ok: true, settings: other.saveSettings(body), name: other.name });
      const cur = readJson(HC_SETTINGS_FILE, {});
      for (const k of ["appRetriesEnabled", "backupEmailEnabled"]) if (k in body) cur[k] = !!body[k];
      for (const k of ["maxAttempts", "enrollAnywayAfter"]) if (k in body) cur[k] = Math.max(1, Math.min(500, Number(body[k]) || 1));
      if ("backupEmailSubject" in body) cur.backupEmailSubject = String(body.backupEmailSubject || "").slice(0, 200) || null;
      if ("backupEmailHtml" in body) cur.backupEmailHtml = String(body.backupEmailHtml || "").slice(0, 20000) || null;
      if ("productName" in body) cur.productName = String(body.productName || "").trim().slice(0, 120) || null;
      writeJson(HC_SETTINGS_FILE, cur);
      return sendJson(res, 200, { ok: true, name: PRODUCT.name, settings: hcSettings() });
    }
    if (p === "/api/products/list" && req.method === "GET") {
      if (!getSessionUser(req)) return sendJson(res, 401, { error: "Not logged in" });
      return sendJson(res, 200, { products: [{ sku: PRODUCT.sku, name: PRODUCT.name }, ...registeredFunnels().map(f => ({ sku: f.sku, name: f.name })), { sku: "shop", name: "PRA Shop (clothing, equipment, supplements)" }] });
    }
    // The PRA app's Admin Panel > User Management lists the products sold
    // here and what a purchase / refund does in the CRM (read-only).
    if (p === "/api/hc/bridge/products" && req.method === "GET") {
      const key = process.env.PRA_APP_BRIDGE_KEY;
      if (!key || req.headers["x-pra-app-key"] !== key) return sendJson(res, 401, { error: "Bad key" });
      const brief = o => ({ sku: o.sku, name: o.name, price: o.price, bumps: o.bumps, pages: o.pages, flows: o.flows, background: o.background, programName: o.programName || "Powerbatics Handstand Protocol", stats: { paid: o.stats.paid, refunded: o.stats.refunded } });
      return sendJson(res, 200, { products: [brief(productOverview()), ...registeredFunnels().map(f => brief(f.overview()))],
        statusNames: Object.fromEntries((readJson("crm_statuses.json", []) || []).map(st => [st.id, st.name || st.label || st.id])) });
    }
    // A program's title changed in the PRA app (Low Ticket tab): same name here
    // (Lee, 2026-12-18). Body { sku, name }.
    if (p === "/api/hc/bridge/product-name" && req.method === "POST") {
      const key = process.env.PRA_APP_BRIDGE_KEY;
      if (!key || req.headers["x-pra-app-key"] !== key) return sendJson(res, 401, { error: "Bad key" });
      const body = await readJsonBody(req).catch(() => ({}));
      const name = String(body.name || "").trim().slice(0, 120);
      if (!name) return sendJson(res, 400, { error: "Name required" });
      if (body.sku === PRODUCT.sku) writeJson(HC_SETTINGS_FILE, { ...readJson(HC_SETTINGS_FILE, {}), productName: name });
      else { const f = funnelForSku(String(body.sku || "")); if (!f) return sendJson(res, 404, { error: "Unknown product" }); f.saveSettings({ productName: name }); }
      return sendJson(res, 200, { ok: true, name });
    }
    // The PRA app (Admin Panel long-press -> Refund, and its purchase list)
    // calls these with the shared bridge key.
    if (p === "/api/hc/bridge/orders" || p === "/api/hc/bridge/refund") {
      const key = process.env.PRA_APP_BRIDGE_KEY;
      if (!key || req.headers["x-pra-app-key"] !== key) return sendJson(res, 401, { error: "Bad key" });
      const q = req.method === "POST" ? await readJsonBody(req).catch(() => ({})) : Object.fromEntries(url.searchParams);
      const email = String(q.email || "").trim().toLowerCase(), appUserId = String(q.appUserId || "");
      const mine = readOrders().filter(o => ["paid", "refunded"].includes(o.status) && ((appUserId && o.appUserId === appUserId) || (email && o.email === email)));
      const others = registeredFunnels().flatMap(f => f.ordersFor({ email, appUserId }).map(o => ({ f, o })));
      if (p === "/api/hc/bridge/orders") return sendJson(res, 200, { orders: [...mine.map(publicOrder), ...others.map(({ f, o }) => f.publicOrder(o))].sort((a, b) => String(b.paidAt || "").localeCompare(String(a.paidAt || ""))) });
      if (req.method !== "POST") return sendJson(res, 405, { error: "POST" });
      // A refund names its order, or its product (sku), or takes the newest paid Handstand order.
      const otherHit = q.orderId ? others.find(x => x.o.id === q.orderId) : (q.sku && q.sku !== PRODUCT.sku ? [...others].reverse().find(x => x.f.sku === q.sku && x.o.status === "paid") : null);
      if (otherHit) { const r = await otherHit.f.refundOrder(otherHit.o.id, String(q.by || "PRA app"), "app"); return sendJson(res, r.ok ? 200 : 400, r); }
      if (q.sku && q.sku !== PRODUCT.sku) return sendJson(res, 404, { error: "No paid order for that person." });
      const target = q.orderId ? mine.find(o => o.id === q.orderId) : [...mine].reverse().find(o => o.status === "paid");
      if (!target) return sendJson(res, 404, { error: "No paid order for that person." });
      const r = await refundOrder(target.id, String(q.by || "PRA app"), "app");
      return sendJson(res, r.ok ? 200 : 400, r);
    }

    if (p === "/api/hc/test-purchase" || p === "/api/hc/test-orders") {
      const me = getSessionUser(req);
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      if (req.method === "GET" && p === "/api/hc/test-orders") {
        return sendJson(res, 200, { orders: readOrders().filter(o => o.status === "paid").slice(-25).reverse().map(o => ({
          id: o.id, test: !!o.test, first: o.first, email: o.email, total: o.total, bumps: o.bumps, paidAt: o.paidAt,
          contactId: o.contactId || null, app: o.appBridge?.status || (o.app ? "pending" : "legacy"), enrolled: o.protocolVia || null,
        })) });
      }
      if (req.method === "POST" && p === "/api/hc/test-purchase") {
        const body = await readJsonBody(req).catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const first = String(body.first || "").trim().slice(0, 60);
        if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Enter a valid email." });
        if (!first) return sendJson(res, 400, { error: "Enter a first name." });
        const cart = cartFor(body.bumps), bumps = cart.bumps;
        const order = {
          id: randomUUID(), test: true, testBy: me.email || me.id, paypalOrderId: null, status: "paid",
          email, first, last: String(body.last || "").trim().slice(0, 60), phone: String(body.phone || "").trim().slice(0, 30),
          bumps, ...(cart.bundle ? { bundle: true } : {}), lines: linesOf(cart.items.slice(1)), total: 0, attr: { src: "admin-test" }, createdAt: new Date().toISOString(), paidAt: new Date().toISOString(),
          access: accessToken(), captureId: null, payerEmail: "",
        };
        const done = await finalizePaidOrder(order);
        const o = readOrders().find(x => x.id === order.id) || done || order;
        return sendJson(res, 200, {
          orderId: o.id, contactId: o.contactId || null, contactUrl: o.contactId ? `/contact-detail.html?id=${encodeURIComponent(o.contactId)}` : null,
          appEmail: o.appEmail || o.email, bridge: o.appBridge?.status || "pending", bridgeError: o.appBridge?.lastError || null,
          accountCreated: !!o.appAccountCreated, passwordSet: !!o.appBridge?.passwordSet,
          // Shown once to the admin who ran the test (it's their own test login).
          password: o.appPassword || null, passwordNote: o.appPasswordNote || null,
          appLoginUrl: o.appLoginUrl || appLoginUrl(), enrolledVia: o.protocolVia || null, fallbackEmail: o.loginEmailFallback || null,
        });
      }
    }

    const welcome = p.match(/^\/handstand-challenge\/welcome\/([a-f0-9]{32})$/);
    if (req.method === "GET" && welcome) return toFramer(res, `${BASE}-welcome`, `?t=${welcome[1]}`);
    // Members page data (legacy JSON): all 21 days open from purchase (Lee,
    // 2026-11-26); bump tracks only for bumps they bought.
    const content = p.match(/^\/api\/hc\/content\/([a-f0-9]{32})$/);
    if (req.method === "GET" && content) {
      const order = readOrders().find(o => o.access === content[1] && o.status === "paid");
      if (!order) return sendJson(res, 404, { error: "Not found" });
      const c = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8"));
      const unlocked = 21;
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
      const phone = await normalizePhoneForRequest(req, String(body.phone || "").trim().slice(0, 30)).catch(() => String(body.phone || "").trim().slice(0, 30));
      const lead = { token: accessToken(), first, last: String(body.last || "").trim().slice(0, 60), phone, email, attr, at: new Date().toISOString() };
      try { lead.contactId = attachLeadContact(lead); } catch (e) { console.error("[challenge] lead contact failed:", e.message); }
      resetOptOutsForOptIn(lead.contactId, lead); // filled in the order box = opted back in
      const leads = readJson(CHALLENGE_LEADS_FILE, []);
      leads.push(lead);
      writeJson(CHALLENGE_LEADS_FILE, leads.slice(-20000));
      return sendJson(res, 200, { token: lead.token });
    }
    // Partial step 1: the order box sends the email as soon as it's typed and
    // the visitor leaves the field or the page, even if they never click the
    // button. Saved as a step-1 lead row (partial: true), so the Unfinished
    // checkout check follows it up like any other started checkout. One row
    // per email per 24h; a later name fills in the blank first name.
    if (req.method === "POST" && p === "/api/hc/partial") {
      const body = await readJsonBody(req).catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();
      const first = String(body.first || "").trim().slice(0, 60);
      if (!EMAIL_RE.test(email) || email.length > 200) return sendJson(res, 400, { error: "Please enter a valid email." });
      const attr = body.attr && typeof body.attr === "object" ? Object.fromEntries(Object.entries(body.attr).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)])) : {};
      const leads = readJson(CHALLENGE_LEADS_FILE, []);
      const recent = leads.find(l => l.email === email && !l.recovery && Date.now() - Date.parse(l.at) < 86400000);
      if (recent) {
        if (first && !recent.first) { recent.first = first; writeJson(CHALLENGE_LEADS_FILE, leads.slice(-20000)); }
        return sendJson(res, 200, { ok: true });
      }
      const lead = { token: accessToken(), first, email, attr, at: new Date().toISOString(), partial: true };
      try { lead.contactId = attachLeadContact(lead); } catch (e) { console.error("[challenge] partial contact failed:", e.message); }
      leads.push(lead);
      writeJson(CHALLENGE_LEADS_FILE, leads.slice(-20000));
      return sendJson(res, 200, { ok: true });
    }
    const leadGet = p.match(/^\/api\/hc\/lead\/([a-f0-9]{32})$/);
    if (req.method === "GET" && leadGet) {
      const lead = readJson(CHALLENGE_LEADS_FILE, []).find(l => l.token === leadGet[1] && Date.now() - Date.parse(l.at) < 8 * 86400000);
      if (!lead) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { first: lead.first, last: lead.last || "", phone: lead.phone || "", email: lead.email, attr: lead.attr || {} });
    }

    // Create the PayPal order. The amount is computed here from the ticked
    // bump SKUs; the email/name are kept on our own pending order row.
    if (req.method === "POST" && p === "/api/hc/order") {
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
        // application_context (not payment_source.paypal) so the SAME order
        // works for both the PayPal button and the guest debit/credit card form.
        application_context: { brand_name: "Pacific Rim Athletics", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" },
      }, `hc-create-${ourId}`);
      const attr = withLeadAttr(email, body.attr && typeof body.attr === "object" ? Object.fromEntries(Object.entries(body.attr).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)])) : {});
      saveOrder({ id: ourId, paypalOrderId: ppOrder.id, status: "created", email, first, last: String(body.last || "").trim().slice(0, 60) || [...readJson(CHALLENGE_LEADS_FILE, [])].reverse().find(l => l.email === email && l.last)?.last || "", phone: String(body.phone || "").trim().slice(0, 30) || [...readJson(CHALLENGE_LEADS_FILE, [])].reverse().find(l => l.email === email && l.phone)?.phone || "", bumps, ...(bundle ? { bundle: true } : {}), lines: linesOf(items.slice(1)), total, attr, createdAt: new Date().toISOString() });
      return sendJson(res, 200, { id: ppOrder.id });
    }

    // Capture after the buyer approves in the PayPal popup/card form. Only
    // a COMPLETED capture whose amount matches our own total is "paid".
    if (req.method === "POST" && p === "/api/hc/capture") {
      const body = await readJsonBody(req).catch(() => ({}));
      const ppId = String(body.orderID || "");
      const order = readOrders().find(o => o.paypalOrderId === ppId);
      if (!order) return sendJson(res, 404, { error: "Order not found." });
      if (order.status === "paid") return sendJson(res, 200, { redirect: framerWelcome(order.access), token: order.access, total: order.total, orderId: order.id });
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
        captureId: capture.id, paymentSource: Object.keys(cap.payment_source || {})[0] || "", payerEmail: String(payer.email_address || "").toLowerCase(),
        last: order.last || payer.name?.surname || "", first: order.first || payer.name?.given_name || "",
      };
      // Contact + paid order are saved before the response (as before); the
      // app bridge call and enrollment finish after it, so a slow or down app
      // never delays or breaks the checkout. No CRM receipt email any more:
      // PayPal emails its own receipt, and the automation's Day 1 email (with
      // the login) is the welcome.
      finalizePaidOrder(paid).catch(e => console.error("[challenge] post-capture failed:", e.message));
      return sendJson(res, 200, { redirect: framerWelcome(paid.access), token: paid.access, total: paid.total, orderId: paid.id });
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
  if (!LEGACY_DAILY_EMAILS) return; // retired -- the 21-day automation sends these now
  if (_dailyRunning) return;
  _dailyRunning = true;
  try {
    const c = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8"));
    const base = process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "";
    const book = "https://www.pacificrimathletics.com/online?src=handstand-challenge";
    for (const o of readOrders().filter(o => o.status === "paid" && o.paidAt && !o.app && !o.test)) {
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
      const link = hcAccessUrl(o);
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
  setInterval(() => { runAppBridgeRetries(); runChallengeDailyEmails(); backfillHcAccessUrls(); runUnfinishedCheckouts(); runRefundSweep(); }, 15 * 60 * 1000).unref?.();
  setTimeout(backfillHcAccessUrls, 90 * 1000).unref?.();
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
    for (const o of readOrders().filter(o => o.status === "paid" && !o.test && Date.now() - Date.parse(o.paidAt) < 35 * 86400000)) {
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

// Only when the automation can't deliver (no active flow/automation, no
// contact, or the contact is opted out of email): one transactional email with
// the app login. The password goes in as %APP_PASSWORD% + sendEmail's
// appPassword, so the CRM's stored copy shows a mask, never the password.
// (The old "You're in" access email + members-page link is retired: the
// automation's Day 1 email is the welcome, PayPal sends the receipt.)
async function sendLoginFallbackEmail(order) {
  const o = readOrders().find(x => x.id === order.id) || order;
  const login = o.appLoginUrl || appLoginUrl();
  const bumps = BUMPS.filter(b => (o.bumps || []).includes(b.sku)).map(b => b.name);
  const pwLine = o.appPassword ? "%APP_PASSWORD%" : escapeHtml(o.appPasswordNote || PENDING_ACCOUNT_NOTE);
  // Editable on the Products tab. The contact's own tokens fill in when
  // sent; these are filled here so they work even before the contact has them.
  const cfg = hcSettings();
  const html = String(cfg.backupEmailHtml)
    .replace(/\{\{ADDONS\}\}/g, bumps.length ? ` Your add-ons (${escapeHtml(bumps.join(", "))}) are in there too.` : "")
    .replace(/%FIRSTNAME%/gi, escapeHtml(o.first || "there"))
    .replace(/%APP_LOGIN_URL%/gi, login)
    .replace(/%APP_EMAIL%/gi, escapeHtml(o.email))
    .replace(/%APP_PASSWORD%/gi, pwLine);
  await sendEmail({
    to: o.email, subject: cfg.backupEmailSubject, previewText: "Day 1 of the Powerbatics Handstand Protocol is open",
    blocks: [{ id: randomUUID(), type: "text", html }], footerTemplateId: onlineFooterId(),
    contactId: o.contactId || null, sourceType: "challenge", sourceId: "hc21-login", transactional: true, appPassword: o.appPassword || undefined,
  });
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

// ═══════════════════ Back office (Lee, 2026-11-17) ═══════════════════
// Everything below is surfaced in the CRM: flows triggered by
// product_purchased / product_checkout_abandoned / product_refunded do the
// visible work (lists, automations, SMS, status); the Products tab
// (products.html, GET /api/products) lists every background job here.

function productPayload(order, extra = {}) {
  const bumpNames = BUMPS.filter(b => (order.bumps || []).includes(b.sku)).map(b => b.name);
  return {
    productSku: PRODUCT.sku, productName: PRODUCT.name, orderId: order.id, total: money(order.total || 0),
    bumps: (order.bumps || []).join(","), bumpNames: bumpNames.join(", "), test: order.test ? "yes" : "",
    email: order.email, first: order.first || "", ...extra,
  };
}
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

// A row in the contact's conversation history (channel "purchase").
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
  } catch (e) { console.error("[challenge] purchase activity log failed:", e.message); }
}

// ── Refunds ───────────────────────────────────────────────────────────
// Full refund through PayPal (a TEST order skips PayPal), then everything
// else is the product_refunded flows' job (shown in the flow editor) plus
// turning off the PRA app access.
async function refundOrder(orderId, by, via) {
  let order = readOrders().find(o => o.id === orderId);
  if (!order) return { ok: false, error: "Order not found." };
  if (order.status === "refunded") return { ok: true, already: true, order: publicOrder(order) };
  if (order.status !== "paid") return { ok: false, error: `Order is ${order.status}, not paid.` };
  if (!order.test) {
    if (!order.captureId) return { ok: false, error: "No PayPal payment on this order to refund." };
    try {
      const r = await paypal("POST", `/v2/payments/captures/${encodeURIComponent(order.captureId)}/refund`, {}, `hc-refund-${order.id}`);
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
    catch (e) { console.error("[challenge] product_refunded flows failed:", e.message); }
  }
  // The app turns its own access off when the refund starts there.
  if (via !== "app") await revokeAppAccess(order).catch(e => console.error("[challenge] app revoke failed:", e.message));
  console.log(`[challenge] REFUNDED ${order.id} by ${order.refundedBy || "-"} via ${via || "-"}`);
}
async function revokeAppAccess(order) {
  const key = process.env.PRA_APP_BRIDGE_KEY;
  if (!key || !(order.appUserId || order.email)) return;
  const r = await fetch(`${appBase()}/api/bridge/trainee/revoke`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-pra-app-key": key },
    body: JSON.stringify({ userId: order.appUserId || "", email: order.email, reason: "refund" }), signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  });
  const fresh = readOrders().find(o => o.id === order.id) || order;
  fresh.appRevoke = { status: r.ok ? "ok" : `HTTP ${r.status}`, at: new Date().toISOString() };
  saveOrder(fresh);
}
// Refunds made straight in PayPal: checked once a day (not per tick), only
// paid orders inside PayPal's refund window.
const REFUND_SWEEP_STATE = "crm_hc_refund_sweep.json";
let _sweeping = false;
export async function runRefundSweep() {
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
      } catch (e) { console.error("[challenge] refund sweep:", o.id, e.message); }
    }
  } finally { _sweeping = false; }
}

// ── Unfinished checkouts ──────────────────────────────────────────────
// A checkout that was started (PayPal order created, or step-1 name+email)
// but not paid within an hour, with no paid order for that email since:
// the contact is matched/created, gets a pre-filled checkout link in
// customFields.hcCheckoutUrl (%HC_CHECKOUT_URL%), and the
// product_checkout_abandoned flows run once per email per week.
export const UNFINISHED_AFTER_MS = 60 * 60000;
const UNFINISHED_MAX_AGE_MS = 48 * 3600000;
const UNFINISHED_STATE = "crm_hc_unfinished.json";
let _unfinishedRunning = false;
export async function runUnfinishedCheckouts() {
  if (_unfinishedRunning) return;
  _unfinishedRunning = true;
  try {
    const orders = readOrders();
    const leads = readJson(CHALLENGE_LEADS_FILE, []);
    const paidEmails = new Map();
    for (const o of orders) if (o.status === "paid" || o.status === "refunded") paidEmails.set(o.email, Math.max(paidEmails.get(o.email) || 0, Date.parse(o.paidAt || o.createdAt)));
    const state = readJson(UNFINISHED_STATE, { fired: {} });
    const now = Date.now();
    const candidates = [
      ...orders.filter(o => ["created", "capture_problem"].includes(o.status) && !o.test).map(o => ({ kind: "order", id: o.id, email: o.email, first: o.first, at: o.createdAt, bumps: o.bumps || [], total: o.total })),
      ...leads.map(l => ({ kind: "lead", id: l.token, email: l.email, first: l.first, at: l.at, bumps: [], total: PRODUCT.price, token: l.token, contactId: l.contactId })),
    ].filter(c => c.email && now - Date.parse(c.at) > UNFINISHED_AFTER_MS && now - Date.parse(c.at) < UNFINISHED_MAX_AGE_MS)
     .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let changed = false;
    for (const c of candidates) {
      if ((paidEmails.get(c.email) || 0) >= Date.parse(c.at)) continue; // bought after starting
      const last = state.fired[c.email];
      if (last && now - Date.parse(last) < 7 * 86400000) continue;
      state.fired[c.email] = new Date().toISOString(); changed = true;
      let contactId = c.contactId;
      try { if (!contactId) contactId = attachLeadContact({ email: c.email, first: c.first || "", at: c.at }); } catch (e) { console.error("[challenge] unfinished contact:", e.message); }
      if (!contactId) continue;
      // A fresh step-1 token pre-fills name + email on the checkout.
      let token = c.token;
      if (!token) {
        token = accessToken();
        const ls = readJson(CHALLENGE_LEADS_FILE, []);
        ls.push({ token, first: c.first || "", email: c.email, attr: { ...withLeadAttr(c.email, {}), src: "unfinished-checkout" }, at: new Date().toISOString(), contactId, recovery: true });
        writeJson(CHALLENGE_LEADS_FILE, ls.slice(-20000));
      }
      const checkoutUrl = `https://www.pacificrimathletics.com${BASE}-checkout?lt=${token}`;
      try {
        syncContact(updateContactById(contactId, ct => ({ ...ct, customFields: { ...(ct.customFields || {}), hcCheckoutUrl: checkoutUrl }, updatedAt: new Date().toISOString() })));
      } catch (e) { console.error("[challenge] unfinished checkout link save failed:", e.message); }
      try {
        logMessage({ channel: "purchase", direction: "inbound", contactId, sourceType: "checkout_unfinished", sourceId: c.id,
          subject: `Unfinished checkout: ${PRODUCT.name} $${money(c.total || PRODUCT.price)}`, body: `Started ${new Date(c.at).toISOString().slice(0, 16).replace("T", " ")} UTC, not paid.\nCheckout link: ${checkoutUrl}`,
          bodyPreview: "Started checkout, didn't pay", status: "received" });
      } catch (e) { console.error("[challenge] unfinished activity log failed:", e.message); }
      try { fireFlowTrigger("product_checkout_abandoned", { contactId, payload: { productSku: PRODUCT.sku, productName: PRODUCT.name, checkoutUrl, startedAt: c.at, total: money(c.total || PRODUCT.price), bumps: c.bumps.join(","), email: c.email, first: c.first || "" } }); }
      catch (e) { console.error("[challenge] product_checkout_abandoned flows failed:", e.message); }
      console.log(`[challenge] unfinished checkout ${c.email} (${c.kind} ${String(c.id).slice(0, 8)})`);
    }
    if (changed) writeJson(UNFINISHED_STATE, state);
  } catch (e) { console.error("[challenge] unfinished checkouts:", e.message); }
  finally { _unfinishedRunning = false; }
}

// ── Products tab ──────────────────────────────────────────────────────
function productOverview() {
  const flows = readJson("crm_flows.json", []);
  const autos = readJson(AUTOMATIONS_FILE, []);
  const wfs = readJson("crm_workflows.json", []);
  const lists = readJson("crm_lists.json", []);
  const describeSteps = (f) => {
    const out = [];
    const seen = new Set();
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
  const flowsFor = (type) => flows.filter(f => f.trigger?.type === type && (!f.trigger.config?.productSku || f.trigger.config.productSku === PRODUCT.sku))
    .map(f => ({ id: f.id, name: f.name, active: !!f.active, steps: describeSteps(f) }));
  const orders = readOrders();
  const count = (fn) => orders.filter(fn).length;
  // Funnel (real orders only): started checkout -> bought -> applied ->
  // booked a call -> enrolled, by each buyer's CRM status now.
  const statusOrder = new Map(readJson("crm_statuses.json", []).map(st => [st.label, st.order]));
  const realOrders = orders.filter(o => !o.test);
  const leads = readJson(CHALLENGE_LEADS_FILE, []).filter(l => !l.recovery);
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
  const ft = (() => { try { return JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8")).fastTrack || {}; } catch { return {}; } })();
  let paypalOk = false, paypalLabel = "";
  try { const a = paypalAccount(); paypalOk = true; paypalLabel = a.label || ""; } catch { /* not set up */ }
  const base = hcPublicBase();
  return {
    sku: PRODUCT.sku, name: PRODUCT.name, price: PRODUCT.price, anchor: PRODUCT.anchor, bumps: [...BUMPS, BUNDLE], funnel,
    pages: [
      { label: "Sales page (Framer)", url: `https://www.pacificrimathletics.com${BASE}` },
      { label: "Checkout (Framer)", url: `https://www.pacificrimathletics.com${BASE}-checkout` },
      { label: "Welcome page (Framer, after paying)", url: `https://www.pacificrimathletics.com${BASE}-welcome?t=<order>` },
      { label: "Members page (Framer, buyer's private link)", url: `https://www.pacificrimathletics.com${BASE}-access?t=<order>` },
      { label: "Get my link (Framer, no link)", url: `https://www.pacificrimathletics.com${BASE}-access` },
    ],
    payments: { provider: "PayPal", accountSet: paypalOk, account: paypalLabel, mode: /sandbox/.test(PAYPAL_API) ? "SANDBOX" : "LIVE" },
    app: { bridgeKeySet: !!process.env.PRA_APP_BRIDGE_KEY, appBase: appBase(), loginUrl: appLoginUrl(), adminUrl: `${appBase()}/chat-app/admin-panel.html` },
    settings: hcSettings(), defaults: { backupEmailSubject: DEFAULT_BACKUP_SUBJECT, backupEmailHtml: DEFAULT_BACKUP_HTML, maxAttempts: BRIDGE_MAX_ATTEMPTS, enrollAnywayAfter: BRIDGE_ENROLL_ANYWAY_AFTER },
    flows: { purchased: flowsFor("product_purchased"), unfinished: flowsFor("product_checkout_abandoned"), refunded: flowsFor("product_refunded") },
    background: [
      { name: "Purchase", what: "PayPal payment captured -> contact matched/created (custom field handstandChallenge) -> purchase row in the conversation -> PRA app account through the app bridge (login saved on the contact as %APP_EMAIL% / %APP_PASSWORD% / %APP_LOGIN_URL%) -> the Product is purchased flows run.", on: true },
      { name: "Student App account retries", what: `If the PRA Student App can't be reached, retried every 15 minutes (up to ${hcSettings().maxAttempts} tries); after ${hcSettings().enrollAnywayAfter} failed tries the flows run anyway with a 'still being set up' login note.`, on: hcSettings().appRetriesEnabled },
      { name: "Backup login email", what: "Sent only when no Product is purchased flow ran or the buyer is opted out of email: one email with the app login.", on: hcSettings().backupEmailEnabled },
      { name: "Unfinished checkout check", what: `Every 15 minutes: a checkout started (or an email typed into the sales-page order box without clicking the button) over 1 hour ago (and under 48 hours) with no payment from that email -> contact matched/created, pre-filled checkout link saved as %HC_CHECKOUT_URL%, a row in the conversation, then the Checkout is unfinished flows run (once per email per week).`, on: true },
    ],
    stats: {
      paid: count(o => o.status === "paid" && !o.test), refunded: count(o => o.status === "refunded" && !o.test), test: count(o => o.test),
      revenue: money(orders.filter(o => o.status === "paid" && !o.test).reduce((s, o) => s + (o.total || 0), 0)),
      unfinishedFired: Object.keys(unfinished.fired || {}).length,
      started: new Set(orders.filter(o => ["created", "capture_problem"].includes(o.status) && !o.test && o.email && !buyers.some(b => b.email === o.email)).map(o => o.email)).size, // people who never paid, not attempts
    },
    orders: orders.filter(o => ["paid", "refunded"].includes(o.status) && !o.test).slice(-100).reverse().map(publicOrder),
    unfinished: orders.filter(o => ["created", "capture_problem"].includes(o.status) && !o.test).slice(-50).reverse()
      .map(o => ({ email: o.email, first: o.first, at: o.createdAt, total: money(o.total || 0), status: o.status, followedUp: unfinished.fired?.[o.email] || null, boughtLater: orders.some(x => x.email === o.email && x.status === "paid" && Date.parse(x.paidAt) > Date.parse(o.createdAt)) })),
  };
}
