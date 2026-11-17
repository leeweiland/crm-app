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
import { randomUUID, createHash, randomInt } from "crypto";
import { request as httpsRequest } from "https";
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { findContactMatchDb, createContact, updateContactById, getContactById } from "./contacts_db.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { startFlowByName } from "./flows_backend.js";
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
const BRIDGE_ENROLL_ANYWAY_AFTER = 8;
const BRIDGE_MAX_ATTEMPTS = 96;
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
export function hcAccessUrl(order) { return `${hcPublicBase()}${BASE}/access/${order.access}`; }

function readProtocolTemplate() {
  try { const t = readJson(HC_TEMPLATE_FILE, null); if (t && Array.isArray(t.steps)) return t; } catch (e) { console.error("[challenge] template read:", e.message); }
  try { return JSON.parse(readFileSync(join(PAGES_DIR, "protocol_template.json"), "utf8")); } catch { return null; }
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
  if (filesOnly) return files;
  return {
    first: order.first || "", name: t.name || "Powerbatics Handstand Protocol", goal: t.goal || "",
    lockedText: s.lockedText || "Unlocks in {time}", ctaUrl: s.ctaUrl || "", start, days, bumps,
    app: { loginUrl: order.appLoginUrl || appLoginUrl(), username: order.appEmail || order.email },
  };
}

// Drive streaming with the app's Drive account (same OAuth client as the CRM).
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
// Range-aware, like the app's streamDriveMedia: <video> needs Accept-Ranges to
// seek, and every failure path settles once without throwing after headers.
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
    dr.on("error", e => { console.error("[challenge] drive media:", e.message); if (!res.headersSent) { try { res.writeHead(502); } catch {} } try { res.end(); } catch {} finish(); });
    dr.end();
  });
}
async function streamDriveHead(res, fileId, token) {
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
// The SQLite mirror is what sendEmail/flows read a contact from
// (getContactByIdFast) -- without this a brand-new buyer's Day 1 email would
// find no contact (no %FIRSTNAME%, no %APP_*%) and the flow's add-to-list
// would no-op.
function syncContact(updated) {
  if (!updated) return;
  try { syncContactFields(updated.id, updated); } catch (e) { console.error("[challenge] contact sqlite sync failed:", e.message); }
}
function attachToContact(order) {
  let contact = findContactMatchDb(order.email, order.phone || "");
  // Plain text, so it reads fine anywhere custom fields are shown; the full
  // record (bumps, access link, attribution) lives in the orders file.
  const line = `${order.test ? "TEST order (no payment) " : "Paid "}$${money(order.total)} ${order.paidAt.slice(0, 10)}${order.bumps.length ? ` + ${order.bumps.join(", ")}` : ""} (order ${order.id.slice(0, 8)})`;
  if (contact) {
    const prev = String(contact.customFields?.handstandChallenge || "");
    const val = prev.includes(order.id.slice(0, 8)) ? prev : (prev ? `${prev}; ${line}` : line);
    syncContact(updateContactById(contact.id, c => ({ ...c, first: c.first || order.first, last: c.last || order.last, phone: c.phone || order.phone || "", customFields: { ...(c.customFields || {}), handstandChallenge: val }, updatedAt: new Date().toISOString() })));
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
  let run = null;
  if (order.contactId && automation) {
    try { run = startFlowByName(PROTOCOL_FLOW_NAME, order.contactId, { orderId: order.id, bumps: (order.bumps || []).join(","), test: order.test ? "yes" : "" }); }
    catch (e) { console.error("[challenge] protocol flow failed:", e.message); }
  }
  let optedOut = false;
  try { optedOut = !!(order.contactId && getContactById(order.contactId)?.emailOptOut); } catch { /* treat as not opted out */ }
  const fresh = readOrders().find(o => o.id === order.id) || order;
  fresh.protocolEnrolledAt = new Date().toISOString();
  fresh.protocolVia = run ? "flow" : "fallback_email";
  if (!run) console.error(`[challenge] ${order.id}: no active "${PROTOCOL_FLOW_NAME}" flow / "${PROTOCOL_AUTOMATION_NAME}" automation, or no contact -- sending the fallback login email`);
  if (!run || optedOut) {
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
    const failed = attempts >= BRIDGE_MAX_ATTEMPTS;
    order.appBridge = { status: failed ? "failed" : "pending", attempts, pendingPassword: password, lastError: String(e.message || e).slice(0, 200), lastAttemptAt: new Date().toISOString() };
    saveOrder(order);
    console.error(`[challenge] app bridge ${failed ? "GAVE UP" : "failed"} for order ${order.id} (try ${attempts}): ${order.appBridge.lastError}`);
    if (!order.protocolEnrolledAt && attempts >= BRIDGE_ENROLL_ANYWAY_AFTER) {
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
    // ── No-login members page (see the "No-login members page" block) ──
    // "Get my link": a buyer who lost the email asks for it again.
    if (req.method === "GET" && p === `${BASE}/access`) return page(res, "getlink.html", {});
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
    const access = p.match(/^\/handstand-challenge\/access\/([a-f0-9]{32})$/);
    if (req.method === "GET" && access) {
      const order = await memberOrder(access[1]);
      if (!order) { res.writeHead(302, { Location: `${BASE}/access?missing=1`, "Cache-Control": "no-store" }); res.end(); return true; }
      return page(res, "access.html", { FIRST: escapeHtml(order.first || ""), TOKEN: order.access });
    }
    const protocolApi = p.match(/^\/api\/hc\/protocol\/([a-f0-9]{32})$/);
    if (req.method === "GET" && protocolApi) {
      const order = await memberOrder(protocolApi[1]);
      if (!order) return sendJson(res, 404, { error: "Not found" });
      const t = readProtocolTemplate();
      if (!t) return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
      return sendJson(res, 200, buildMemberProtocol(order, t));
    }
    const media = p.match(/^\/handstand-challenge\/media\/([a-f0-9]{32})\/([A-Za-z0-9_-]{10,100})$/);
    if ((req.method === "GET" || req.method === "HEAD") && media) {
      const order = await memberOrder(media[1]);
      const t = order && readProtocolTemplate();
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
    if (p === `${BASE}/test-purchase` || p === "/api/hc/test-purchase" || p === "/api/hc/test-orders") {
      const me = getSessionUser(req);
      if (!isAdmin(me)) {
        if (p.startsWith("/api/")) return sendJson(res, 403, { error: "Admins only" });
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Admins only. Log in to the CRM as an admin first."); return true;
      }
      if (req.method === "GET" && p === `${BASE}/test-purchase`) return page(res, "test-purchase.html", { BUMPS_JSON: JSON.stringify(BUMPS) });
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
        const bumps = cleanBumps(body.bumps).map(b => b.sku);
        const order = {
          id: randomUUID(), test: true, testBy: me.email || me.id, paypalOrderId: null, status: "paid",
          email, first, last: String(body.last || "").trim().slice(0, 60), phone: String(body.phone || "").trim().slice(0, 30),
          bumps, total: 0, attr: { src: "admin-test" }, createdAt: new Date().toISOString(), paidAt: new Date().toISOString(),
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
    if (req.method === "GET" && welcome) {
      const order = await memberOrder(welcome[1]);
      if (!order) { res.writeHead(302, { Location: BASE }); res.end(); return true; }
      // Lee's welcome video, once it's filmed: set "welcomeVideo" (an mp4
      // URL) in challenge/content.json. Until then the page skips it.
      let wv = "";
      try { wv = JSON.parse(readFileSync(join(PAGES_DIR, "content.json"), "utf8")).welcomeVideo || ""; } catch { /* no video yet */ }
      const WELCOME_VIDEO_HTML = wv ? `<p class="sub">Watch this short video from Lee before you start. It covers what the next 21 days get you, and where most people get stuck after the wall.</p><video class="media" src="${escapeHtml(wv)}" controls playsinline preload="metadata"></video>` : "";
      return page(res, "welcome.html", { WELCOME_VIDEO_HTML, FIRST: escapeHtml(order.first || ""), ACCESS_URL: `${BASE}/access/${order.access}`, TOTAL: money(order.total), ORDER_ID: order.id, EMAIL: escapeHtml(order.email) });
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
      // Contact + paid order are saved before the response (as before); the
      // app bridge call and enrollment finish after it, so a slow or down app
      // never delays or breaks the checkout. No CRM receipt email any more:
      // PayPal emails its own receipt, and the automation's Day 1 email (with
      // the login) is the welcome.
      finalizePaidOrder(paid).catch(e => console.error("[challenge] post-capture failed:", e.message));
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
  setInterval(() => { runAppBridgeRetries(); runChallengeDailyEmails(); runFastTrackEmails(); backfillHcAccessUrls(); }, 15 * 60 * 1000).unref?.();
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
  const html = `<p>Hey ${escapeHtml(o.first || "there")},</p>
<p>You're in. Your Powerbatics Handstand Protocol lives in the PRA app.${bumps.length ? ` Your add-ons (${escapeHtml(bumps.join(", "))}) are in there too.` : ""}</p>
<p><a href="${login}" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open Day 1</a></p>
<div style="border:1px solid #d9e6f2;background:#f5f9fd;border-radius:8px;padding:14px 16px;margin:16px 0">Your login<br>Username: <b>${escapeHtml(o.email)}</b><br>Password: <b>${pwLine}</b></div>
<p>Start with the Day 1 diagnostic. Write your numbers down so Day 21 means something.</p>
<p>Talk soon,<br>Coach Lee</p>`;
  await sendEmail({
    to: o.email, subject: "You're in: your Powerbatics Handstand Protocol login", previewText: "Your PRA app login for the Powerbatics Handstand Protocol",
    blocks: [{ id: randomUUID(), type: "text", html }], footerTemplateId: onlineFooterId(),
    contactId: o.contactId || null, sourceType: "challenge", sourceId: "hc21-login", transactional: true, appPassword: o.appPassword || undefined,
  });
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
