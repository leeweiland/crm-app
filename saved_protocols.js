// Saved protocols (2026-11-30): public, no-login pages for PRA app program
// templates that have a "Public page link" (settings.publicSlug) set in the
// app's Programs Editor -- e.g. the 10 Move Quiz, Week 1 Homework.
//
//   GET /p/<slug>                     old links: 302 to the Framer page (savedProtocolPageUrl)
//   GET /api/saved-protocol/<slug>    what the page renders (JSON)
//   GET|HEAD /p/<slug>/media/<fileId> a Drive clip/image, ONLY if that
//                                     template's steps reference it
//
// Same model as the Handstand Protocol members page (challenge_backend.js
// readProtocolTemplate): the app's template is the master copy, fetched over
// the bridge (GET {APP}/api/bridge/protocol-template?slug=) at most once a
// minute per slug, so an app edit shows here within a minute. Every good copy
// is saved to /data/saved_protocol_templates.json, the fallback when the app
// is unreachable. A 404 from the app (link removed or changed) takes the page
// down. Nothing here needs a purchase, a token or a login: every day is open.
//
// Which page a new student came from (2026-11-30): see "Visits" below.
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { randomUUID, timingSafeEqual } from "crypto";
import { readJson, writeJson, sendJson, getCookie } from "./auth_backend.js";
import { praDriveToken, streamDrive, streamDriveHead } from "./challenge_backend.js";
import { clientIp } from "./tracking_backend.js";
import { getContactById, updateContactById, findContactMatchDb } from "./contacts_db.js";
import { getContactMessages } from "./message_index.js";
import { syncContactFields } from "./sqlite_inbox.js";
import { withTrackJs } from "./page_tracking.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAVED_FILE = "saved_protocol_templates.json";
const TTL_MS = 60000;
const MISS_TTL_MS = 60000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/; // same rule as the app's PUBLIC_SLUG_RE

function appBase() { return String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, ""); }
const CRM_PUBLIC = "https://crm-app-production-eb8f.up.railway.app";
// The Framer page of each quiz / homework (Lee, 2026-12-29). A new one needs its
// own Framer page and a line here; without one it opens in the app.
const SITE = "https://www.pacificrimathletics.com";
const PAGE_PATHS = {
  "10-move-quiz": "/10-move-quiz", "10-move-quiz-2": "/10-move-quiz-2",
  "week-1-homework": "/homework", "week-1-homework-level-2": "/homework-2", "week-1-homework-level-3": "/homework-3",
};
export const INTAKE_PAGE = `${SITE}/big-picture-intake`;
export const savedProtocolPageUrl = slug => PAGE_PATHS[slug] ? SITE + PAGE_PATHS[slug] : `${appBase()}/go/protocol?s=${encodeURIComponent(slug)}`;
// Every quiz / homework link in a text, old or new address -> its slug.
const GO_SLUGS = { quiz: "10-move-quiz", quiz2: "10-move-quiz-2", homework: "week-1-homework", homework2: "week-1-homework-level-2", homework3: "week-1-homework-level-3" };
function slugsInText(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/https?:\/\/([a-z0-9.-]+)(\/[^\s"'<>)]*)/gi)) {
    let u; try { u = new URL(m[0]); } catch { continue; }
    const host = u.hostname.toLowerCase(), path = u.pathname.toLowerCase().replace(/[/.,!?]+$/, "");
    const old = path.match(/^\/p\/([a-z0-9-]+)$/);
    let slug = null;
    if (old) slug = old[1];
    else if (host === "go.pacificrimathletics.com") slug = GO_SLUGS[path.slice(1)] || null;
    else if (/^(www\.)?pacificrimathletics\.com$/.test(host)) slug = path === "/online-enrolled" ? (u.searchParams.get("s") || "").toLowerCase().replace(/[^a-z0-9-]+$/, "") : Object.keys(PAGE_PATHS).find(k => PAGE_PATHS[k] === path);
    if (slug && SLUG_RE.test(slug)) out.push(slug);
  }
  return out;
}
const escapeHtml = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ── Template: app bridge, 60s cache, saved copy fallback ──────────────
class NotFound extends Error {}
async function fetchFromApp(slug) {
  const key = process.env.PRA_APP_BRIDGE_KEY;
  if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(`${appBase()}/api/bridge/protocol-template?slug=${encodeURIComponent(slug)}`, { headers: { "x-pra-app-key": key }, signal: ac.signal });
    if (r.status === 404 || r.status === 400) throw new NotFound(`HTTP ${r.status}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const t = await r.json();
    if (!t || !Array.isArray(t.steps) || !t.steps.length) throw new Error("empty template");
    return t;
  } finally { clearTimeout(timer); }
}
function savedCopies() { try { const m = readJson(SAVED_FILE, {}); return m && typeof m === "object" && !Array.isArray(m) ? m : {}; } catch (e) { console.error("[saved-protocols] saved copy read:", e.message); return {}; } }
function saveCopy(slug, t) {
  try { const m = savedCopies(); if (t) m[slug] = t; else delete m[slug]; writeJson(SAVED_FILE, m); }
  catch (e) { console.error("[saved-protocols] saved copy write:", e.message); }
}
const cache = new Map(); // slug -> { t (template | null = no such page), at, inflight }
export async function readSavedProtocol(slug) {
  if (!SLUG_RE.test(slug)) return null;
  let c = cache.get(slug);
  if (c && !c.inflight && Date.now() - c.at < (c.t ? TTL_MS : MISS_TTL_MS)) return c.t;
  if (c && c.inflight) return c.inflight;
  if (cache.size > 500) for (const [k, v] of cache) if (!v.t && !v.inflight) cache.delete(k);
  const prev = c ? c.t : undefined;
  c = { t: prev === undefined ? null : prev, at: 0, inflight: null };
  cache.set(slug, c);
  c.inflight = fetchFromApp(slug).then(t => {
    if (JSON.stringify(t) !== JSON.stringify(prev)) saveCopy(slug, t);
    c.t = t; c.at = Date.now();
    return t;
  }).catch(e => {
    if (e instanceof NotFound) {
      if (prev || savedCopies()[slug]) { saveCopy(slug, null); console.log(`[saved-protocols] ${slug}: no longer in the app, page off`); }
      c.t = null; c.at = Date.now();
      return null;
    }
    console.error(`[saved-protocols] ${slug}: app fetch failed, using saved copy:`, e.message);
    const t = prev || savedCopies()[slug] || null;
    c.t = t; c.at = Date.now() - TTL_MS + 15000; // retry in ~15s
    return t;
  }).finally(() => { c.inflight = null; });
  return c.inflight;
}

// ── What the page shows ───────────────────────────────────────────────
// Same flattening as the app (chat_backend.js linearProtocolSteps): the order
// students see. A "section" or "day" step opens a block; everything after it
// until the next one belongs to it (buildProgramView).
function linearProtocolSteps(list) {
  const kids = new Map();
  list.forEach(s => { const k = s.parentId || null; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(s); });
  const primary = n => (kids.get(n.id) || []).find(k => !k.isBranchRoot) || null;
  const below = n => (kids.get(n.id) || []).find(k => k.isBranchRoot) || null;
  const isLeaf = n => !primary(n) && !below(n);
  const out = [], seen = new Set();
  const visit = (n) => {
    if (seen.has(n.id)) return;
    seen.add(n.id); out.push(n);
    const next = primary(n), b = below(n), nextLeaf = next && isLeaf(next);
    if (nextLeaf) visit(next);
    if (b) visit(b);
    if (next && !nextLeaf) visit(next);
  };
  (kids.get(null) || []).forEach(visit);
  return out;
}
const SHOWN = new Set(["text", "video", "image", "timer", "youtube", "cta"]);
// Drive files this template may stream: its steps' files, nothing else.
function templateFiles(t) {
  return new Set((t.steps || []).filter(s => s && typeof s.driveFileId === "string" && s.driveFileId).map(s => s.driveFileId));
}
const APP_BUTTON_DEFAULTS = {
  enabled: true, heading: "Get the app",
  iosLabel: "iPhone", iosUrl: "https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403",
  androidLabel: "Android", androidUrl: "https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app",
};
function buildView(slug, t) {
  const s = t.settings || {};
  const media = id => `/p/${slug}/media/${encodeURIComponent(id)}`;
  const ctaHref = (st, dayNumber) => {
    const base = s.ctaUrl || st.url || "";
    if (!base) return "";
    try { const u = new URL(base); u.searchParams.set("src", st.srcTag || `saved-${slug}${dayNumber ? "-day" + dayNumber : ""}`); return u.toString(); } catch { return /^https?:\/\//i.test(base) ? base : ""; }
  };
  const clean = (st, dayNumber) => {
    const o = { type: st.type };
    for (const k of ["title", "name", "moveLabel", "content", "caption", "alt", "rounds", "workSeconds", "restSeconds", "problem", "agitate", "solve", "buttonText", "youtubeId", "intro", "sound"]) if (st[k] != null && st[k] !== "") o[k] = st[k];
    if (st.driveFileId) o.src = media(st.driveFileId);
    if (st.type === "cta") o.url = ctaHref(st, dayNumber);
    return o;
  };
  const sections = [], days = [];
  let cur = null;
  for (const st of linearProtocolSteps(Array.isArray(t.steps) ? t.steps : [])) {
    if (!st || st.type === "placeholder") continue;
    if (st.type === "day") { cur = { n: Number(st.dayNumber) || days.length + 1, title: st.title || "", category: st.category || "", timer: st.timer || null, steps: [] }; days.push(cur); continue; }
    if (st.type === "section") { cur = { title: st.title || st.content || "", chip: st.chip || "", steps: [] }; sections.push(cur); continue; }
    if (!cur) { cur = { title: "", chip: "", steps: [] }; sections.push(cur); }
    if (SHOWN.has(st.type)) cur.steps.push(clean(st, cur.n));
  }
  days.sort((a, b) => a.n - b.n);
  const ab = { ...APP_BUTTON_DEFAULTS, ...(s.appButtons || {}) };
  const appButtons = ab.enabled === false ? null : {
    heading: ab.heading || "Get the app",
    buttons: [["ios", ab.iosLabel || "iPhone", ab.iosUrl], ["android", ab.androidLabel || "Android", ab.androidUrl]]
      // href: through /p/<slug>/get/<kind>, which logs the tap then sends them on to url.
      .filter(([, , u]) => /^https?:\/\//i.test(String(u || ""))).map(([kind, label, url]) => ({ kind, label, url, href: `/p/${slug}/get/${kind}` })),
  };
  return {
    name: t.name || "", kicker: s.kicker || "Powerbatics",
    title: s.displayTitle || String(t.name || "").replace(/^Powerbatics\s+/i, ""),
    goal: t.goal || "", dayLabel: s.dayLabel || "Day",
    appButtons: appButtons && appButtons.buttons.length ? appButtons : null,
    sections: sections.filter(x => x.steps.length), days,
  };
}

// ── Link preview card ─────────────────────────────────────────────────
const escAttr = s => String(s || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function coverFile(slug, t) {
  const v = buildView(slug, t);
  const first = [...v.sections, ...v.days].flatMap(d => d.steps).find(s => (s.type === "video" || s.type === "image") && s.src);
  return first ? decodeURIComponent(first.src.split("/").pop()) : null;
}
const covers = new Map(); // fileId -> { type, buf }
async function coverImage(id) {
  if (covers.has(id)) return covers.get(id);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=thumbnailLink&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${await praDriveToken()}` }, signal: AbortSignal.timeout(6000) });
  const link = (await r.json().catch(() => ({}))).thumbnailLink;
  if (!link) throw new Error(`no Drive thumbnail (HTTP ${r.status})`);
  const i = await fetch(link.replace(/=s\d+[^/]*$/, "=s1200"), { signal: AbortSignal.timeout(8000) });
  if (!i.ok) throw new Error(`thumbnail HTTP ${i.status}`);
  const img = { type: i.headers.get("content-type") || "image/jpeg", buf: Buffer.from(await i.arrayBuffer()) };
  if (covers.size >= 50) covers.delete(covers.keys().next().value);
  covers.set(id, img);
  return img;
}
function previewCard(slug, t) {
  const v = buildView(slug, t);
  const text = v.goal || [...v.sections, ...v.days].flatMap(d => d.steps).find(s => s.type === "text" && s.content)?.content || "";
  const desc = String(text).replace(/<[^>]+>/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_#]+/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
  const pageUrl = savedProtocolPageUrl(slug);
  const image = coverFile(slug, t) ? `${CRM_PUBLIC}/p/${slug}/cover.jpg` : "";
  const m = (k, c) => c ? `<meta property="${k}" content="${escAttr(c)}">` : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escAttr(v.title)}</title>${m("og:site_name", "Pacific Rim Athletics")}${m("og:type", "website")}${m("og:url", pageUrl)}${m("og:title", v.title)}${m("og:description", desc)}${m("og:image", image)}<meta name="description" content="${escAttr(desc)}"><meta name="twitter:card" content="summary_large_image"></head><body><a href="${escAttr(pageUrl)}">${escAttr(v.title)}</a><script>location.replace(document.querySelector("a").href)</script></body></html>`;
}

// ── Visits: which page a new student came from ────────────────────────
// Alexis texts each new student one of these pages; they tap "Get the app"
// on it and sign up in the app. The app asks GET /api/bridge/protocol-page
// (below) which page that was, to start them on the matching protocol.
//
//   pra_pvid   first-party visitor id cookie on THIS domain (server-set,
//              HttpOnly, 1 year), set on the first /p/ page view.
//   VISITS     every human view (kind "view") and "Get the app" tap (kind
//              "app", via /p/<slug>/get/<ios|android>): slug, visitor id,
//              time, IP, user agent. Kept 60 days.
//   VISITORS   visitor id -> contact, learned when that same browser sends a
//              CRM form (forms_backend.js save-step / submit call
//              linkProtocolVisitor). The contact's "PROTOCOL PAGE" field
//              then holds the latest page that browser viewed, and later
//              views by it keep the field current.
const VISITS_FILE = "saved_protocol_visits.json";
const VISITORS_FILE = "saved_protocol_visitors.json";
const VID_COOKIE = "pra_pvid";
const VISITS_KEEP_MS = 60 * 86400000, VISITS_MAX = 20000;
const IP_WINDOW_MS = 14 * 86400000;
const FIELD_LABEL = "PROTOCOL PAGE";
const VID_RE = /^[0-9a-f-]{36}$/;
// Link previews (iMessage, WhatsApp, Slack...) and crawlers aren't the student.
const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|preview|whatsapp|telegram|discord|curl|wget|python|node-fetch|headless/i;

function readVisits() { const v = readJson(VISITS_FILE, []); return Array.isArray(v) ? v : []; }
function logVisit(rec) {
  try {
    const cutoff = Date.now() - VISITS_KEEP_MS;
    const all = readVisits().filter(v => Date.parse(v.at) > cutoff);
    all.push(rec);
    writeJson(VISITS_FILE, all.length > VISITS_MAX ? all.slice(-VISITS_MAX) : all);
  } catch (e) { console.error("[saved-protocols] visit log:", e.message); }
}
function readVisitors() { const m = readJson(VISITORS_FILE, {}); return m && typeof m === "object" && !Array.isArray(m) ? m : {}; }

// Visitor id from the cookie, or a new one set on this response.
function visitorId(req, res) {
  const have = getCookie(req, VID_COOKIE);
  if (have && VID_RE.test(have)) return have;
  const vid = randomUUID();
  const secure = String(req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${VID_COOKIE}=${vid}; Path=/; Max-Age=${365 * 86400}; SameSite=Lax; HttpOnly${secure}`);
  return vid;
}
const uaOf = req => String(req.headers["user-agent"] || "").slice(0, 300);

// The contact field definition "PROTOCOL PAGE" (seed_protocol_page_field.js).
function protocolFieldId() {
  const defs = readJson("crm_custom_fields.json", []);
  const d = (Array.isArray(defs) ? defs : []).find(x => x.entityType === "contact" && String(x.label || "").trim().toUpperCase() === FIELD_LABEL);
  return d ? d.id : null;
}
// One contact, only when the value changes (never a whole-store write).
function setContactProtocolPage(contactId, slug) {
  const fid = protocolFieldId();
  if (!fid || !contactId || !slug) return false;
  const cur = getContactById(contactId);
  if (!cur || (cur.customFields || {})[fid] === slug) return false;
  const updated = updateContactById(contactId, (c) => {
    c.customFields = { ...(c.customFields || {}), [fid]: slug };
    c.updatedAt = new Date().toISOString();
    return c;
  });
  if (updated) { try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); } }
  console.log(`[saved-protocols] contact ${contactId}: ${FIELD_LABEL} = ${slug}`);
  return !!updated;
}

// A CRM form from a browser that viewed a page: remember who that browser is
// and put the latest page it viewed on the contact. Best-effort, never throws.
export function linkProtocolVisitor(req, contactId) {
  try {
    const vid = getCookie(req, VID_COOKIE);
    if (!contactId || !vid || !VID_RE.test(vid)) return;
    const mine = readVisits().filter(v => v.vid === vid);
    if (!mine.length) return;
    const map = readVisitors();
    if (!map[vid] || map[vid].contactId !== contactId) {
      map[vid] = { contactId, at: new Date().toISOString() };
      writeJson(VISITORS_FILE, map);
    }
    const last = mine.filter(v => v.kind === "view").pop() || mine[mine.length - 1];
    setContactProtocolPage(contactId, last.slug);
  } catch (e) { console.error("[saved-protocols] link visitor:", e.message); }
}

function recordView(req, res, slug) {
  if (BOT_RE.test(uaOf(req))) return;
  const vid = visitorId(req, res);
  logVisit({ at: new Date().toISOString(), kind: "view", slug, vid, ip: clientIp(req), ua: uaOf(req) });
  const known = readVisitors()[vid];
  if (known) setImmediate(() => { try { setContactProtocolPage(known.contactId, slug); } catch (e) { console.error("[saved-protocols] field update:", e.message); } });
}

// ── Matching (the app's bridge call) ──────────────────────────────────
// IPv4 exact; IPv6 by its /64 (a phone's address changes inside its prefix).
function ipKey(ip) {
  let s = String(ip || "").trim().toLowerCase().replace(/^::ffff:/, "");
  if (!s) return "";
  if (!s.includes(":")) return s;
  s = s.split("%")[0];
  const [head, tail = null] = s.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = tail === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).map(x => (x || "0").replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
// Same phone: OS + version (iOS) or OS version + model (Android); the app's
// web view and the phone's browser share these.
function deviceKey(ua) {
  const s = String(ua || "");
  let m = s.match(/(iPhone|iPad)[^)]*OS (\d+[_\d]*)/);
  if (m) return `ios:${m[2]}`;
  m = s.match(/Android (\d+[.\d]*);\s*([^;)]+?)(?:\s+Build\/[^;)]*)?(?:;|\))/);
  if (m) return `android:${m[1]}:${m[2].trim().toLowerCase()}`;
  return "";
}
function knownSlug(slug) {
  if (!SLUG_RE.test(slug || "")) return false;
  const c = cache.get(slug);
  return !!((c && c.t) || savedCopies()[slug]);
}
// "week-1-homework", "/p/week-1-homework", "/homework", or the full page link -> slug.
function slugFromValue(v) {
  const s = String(v || "").trim().toLowerCase();
  const m = s.match(/\/p\/([a-z0-9-]+)/);
  const slug = slugsInText(s)[0] || (m ? m[1] : Object.keys(PAGE_PATHS).find(k => PAGE_PATHS[k] === s) || s);
  return SLUG_RE.test(slug) ? slug : null;
}
const SENT_SOURCES = new Set(["inbox", "manual"]); // 1:1 texts (Inbox / CRM app), not campaigns or flows

export function matchProtocolPage({ email, phone, contactId, ip, ua, at }) {
  let contact = null;
  if (contactId) contact = getContactById(String(contactId));
  if (!contact && (email || phone)) contact = findContactMatchDb(email || "", phone || "");
  const base = { contactId: contact ? contact.id : null };
  // 1. The contact's PROTOCOL PAGE field (their browser viewed it and then
  //    sent a CRM form; staff can also type a slug in by hand).
  if (contact) {
    const fid = protocolFieldId();
    const slug = fid ? slugFromValue((contact.customFields || {})[fid]) : null;
    if (slug) return { ...base, slug, signal: "contact-field", detail: `CRM contact field ${FIELD_LABEL}` };
    // 2. The newest page link we texted them 1:1 (Alexis sends it from the Inbox).
    try {
      const sent = getContactMessages(contact.id).filter(m => m.channel === "sms" && m.direction === "outbound" && SENT_SOURCES.has(m.sourceType) && /https?:\/\//i.test(m.body || ""));
      for (let i = sent.length - 1; i >= 0; i--) {
        const links = slugsInText(sent[i].body).filter(knownSlug);
        if (links.length) return { ...base, slug: links[links.length - 1], signal: "sent-link", detail: `texted ${String(sent[i].createdAt || "").slice(0, 10)}` };
      }
    } catch (e) { console.error("[saved-protocols] sent-link check:", e.message); }
  }
  // 3. Same IP as their app sign-up, within 14 days before it: a "Get the
  //    app" tap first, else a page view; same phone model breaks ties.
  const key = ipKey(ip);
  if (key) {
    const t = Number.isFinite(Date.parse(at)) ? Date.parse(at) : Date.now();
    const hits = readVisits().filter(v => { const vt = Date.parse(v.at); return vt >= t - IP_WINDOW_MS && vt <= t + 86400000 && ipKey(v.ip) === key && knownSlug(v.slug); });
    if (hits.length) {
      const dk = deviceKey(ua);
      const sameDevice = dk ? hits.filter(v => deviceKey(v.ua) === dk) : [];
      const pool = sameDevice.length ? sameDevice : hits;
      const taps = pool.filter(v => v.kind === "app");
      const pick = (taps.length ? taps : pool)[(taps.length ? taps : pool).length - 1];
      return { ...base, slug: pick.slug, signal: taps.length ? "ip-app-button" : "ip-page-view",
        detail: `same IP${sameDevice.length ? " and phone" : ""}, ${pick.kind === "app" ? "tapped Get the app" : "viewed the page"} ${pick.at.slice(0, 16).replace("T", " ")} UTC` };
    }
  }
  return { ...base, slug: null, signal: null, detail: contact ? "no page field, no texted page link, no visit from that IP" : "no CRM contact found, no visit from that IP" };
}
function bridgeKeyOk(req) {
  const want = process.env.PRA_APP_BRIDGE_KEY || "", got = String(req.headers["x-pra-app-key"] || "");
  return !!want && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

function safeSlug(raw) { try { return decodeURIComponent(raw).toLowerCase(); } catch { return ""; } }

export async function handleSavedProtocolsRequest(req, res, url) {
  const p = url.pathname;
  if (p === "/api/bridge/protocol-page" && req.method === "GET") {
    // The PRA app, for a new online student: which page did they come from?
    if (!bridgeKeyOk(req)) return sendJson(res, 401, { error: "Bad key" });
    const q = url.searchParams;
    try {
      return sendJson(res, 200, matchProtocolPage({ email: q.get("email") || "", phone: q.get("phone") || "", contactId: q.get("contactId") || "", ip: q.get("ip") || "", ua: q.get("ua") || "", at: q.get("at") || "" }));
    } catch (e) {
      console.error("[saved-protocols] match:", e.message);
      return sendJson(res, 500, { error: e.message });
    }
  }
  if (!p.startsWith("/p/") && !p.startsWith("/api/saved-protocol/")) return false;
  const isGet = req.method === "GET" || req.method === "HEAD";

  // "Get the app" taps: logged, then straight on to the store / Google group.
  const getM = p.match(/^\/p\/([^/]+)\/get\/(ios|android)$/);
  if (getM && isGet) {
    const slug = safeSlug(getM[1]), kind = getM[2];
    let t = null;
    if (SLUG_RE.test(slug)) {
      const c = cache.get(slug);
      t = (c && c.t) || savedCopies()[slug] || null; // what the page just showed -- no app round trip
      if (!t) t = await readSavedProtocol(slug).catch(() => null);
    }
    const btn = t ? (buildView(slug, t).appButtons?.buttons || []).find(b => b.kind === kind) : null;
    const dest = btn ? btn.url : (kind === "ios" ? APP_BUTTON_DEFAULTS.iosUrl : APP_BUTTON_DEFAULTS.androidUrl);
    if (t && req.method === "GET" && !BOT_RE.test(uaOf(req))) {
      const vid = visitorId(req, res);
      logVisit({ at: new Date().toISOString(), kind: "app", store: kind, slug, vid, ip: clientIp(req), ua: uaOf(req) });
    }
    res.writeHead(302, { Location: dest, "Cache-Control": "no-store" });
    res.end();
    return true;
  }

  const pageM = p.match(/^\/p\/([^/]+)\/?$/);
  if (pageM && isGet) {
    const slug = safeSlug(pageM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t) { res.writeHead(302, { Location: `${SITE}/404`, "Cache-Control": "no-store" }); res.end(); return true; }
    // Link previews: a quiz / homework page on Framer has its own title and
    // picture. The rest open in the app, so bots get this card instead.
    if (!PAGE_PATHS[slug] && BOT_RE.test(uaOf(req))) {
      const html = previewCard(slug, t);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : html);
      return true;
    }
    // The page is on Framer (Lee, 2026-12-15: no web pages on the CRM).
    res.writeHead(302, { Location: savedProtocolPageUrl(slug), "Cache-Control": "no-store" });
    res.end();
    return true;
  }

  const apiM = p.match(/^\/api\/saved-protocol\/([^/]+)$/);
  if (apiM && req.method === "GET") {
    const slug = safeSlug(apiM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t) return sendJson(res, 404, { error: "Not found" });
    // The page itself is on Framer now: its first data load counts as the view.
    if (url.searchParams.get("view") === "1") recordView(req, res, slug);
    return sendJson(res, 200, buildView(slug, t));
  }

  // The app's own program view, drawn on Framer by the app's program-view.js
  // (Lee, 2026-12-18). App buttons go through /get/ so the taps stay logged.
  const progM = p.match(/^\/api\/saved-protocol\/([^/]+)\/program$/);
  if (progM && req.method === "GET") {
    const slug = safeSlug(progM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t) return sendJson(res, 404, { error: "Not found" });
    if (url.searchParams.get("view") === "1") recordView(req, res, slug);
    try {
      const r = await fetch(`${appBase()}/api/bridge/program-view?slug=${encodeURIComponent(slug)}`, { headers: { "x-pra-app-key": process.env.PRA_APP_BRIDGE_KEY || "" }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      const ab = data.program?.settings?.appButtons;
      if (ab) for (const [k, kind] of [["iosUrl", "ios"], ["androidUrl", "android"]]) if (ab[k]) ab[k] = `${CRM_PUBLIC}/p/${slug}/get/${kind}`;
      return sendJson(res, 200, { ...data, mediaBase: `${CRM_PUBLIC}/p/${slug}/media/` });
    } catch (e) {
      console.error(`[saved-protocols] ${slug}: program-view fetch failed:`, e.message);
      return sendJson(res, 503, { error: "Your protocol is loading. Please refresh in a minute." });
    }
  }

  // The preview picture: Drive's own still of the page's first move.
  const coverM = p.match(/^\/p\/([^/]+)\/cover\.jpg$/);
  if (coverM && isGet) {
    const slug = safeSlug(coverM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    const id = t && coverFile(slug, t);
    if (!id) { res.writeHead(404); res.end(); return true; }
    try {
      const img = await coverImage(id);
      res.writeHead(200, { "Content-Type": img.type, "Content-Length": img.buf.length, "Cache-Control": "public, max-age=86400" });
      res.end(req.method === "HEAD" ? undefined : img.buf);
    } catch (e) { console.error(`[saved-protocols] ${slug}: cover:`, e.message); res.writeHead(502); res.end(); }
    return true;
  }

  const mediaM = p.match(/^\/p\/([^/]+)\/media\/([A-Za-z0-9_-]{10,100})$/);
  if (mediaM && isGet) {
    const slug = safeSlug(mediaM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t || !templateFiles(t).has(mediaM[2])) { res.writeHead(404); res.end(); return true; }
    let tok;
    try { tok = await praDriveToken(); }
    catch (e) { console.error("[saved-protocols] drive token:", e.message); res.writeHead(502); res.end(); return true; }
    if (req.method === "HEAD") await streamDriveHead(res, mediaM[2], tok); else await streamDrive(req, res, mediaM[2], tok);
    return true;
  }

  return false;
}
