// Saved protocols (2026-11-30): public, no-login pages for PRA app program
// templates that have a "Public page link" (settings.publicSlug) set in the
// app's Programs Editor -- e.g. the 10 Move Quiz, Week 1 Homework.
//
//   GET /p/<slug>                     the page (challenge/saved_protocol.html)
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
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, sendJson } from "./auth_backend.js";
import { praDriveToken, streamDrive, streamDriveHead } from "./challenge_backend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PAGE_FILE = join(__dirname, "challenge", "saved_protocol.html");
const SAVED_FILE = "saved_protocol_templates.json";
const TTL_MS = 60000;
const MISS_TTL_MS = 60000;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/; // same rule as the app's PUBLIC_SLUG_RE

function appBase() { return String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, ""); }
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
  androidLabel: "Android", androidUrl: "https://groups.google.com/g/pra-app-android",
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
      .filter(([, , u]) => /^https?:\/\//i.test(String(u || ""))).map(([kind, label, url]) => ({ kind, label, url })),
  };
  return {
    name: t.name || "", kicker: s.kicker || "Powerbatics",
    title: s.displayTitle || String(t.name || "").replace(/^Powerbatics\s+/i, ""),
    goal: t.goal || "", dayLabel: s.dayLabel || "Day",
    appButtons: appButtons && appButtons.buttons.length ? appButtons : null,
    sections: sections.filter(x => x.steps.length), days,
  };
}

function safeSlug(raw) { try { return decodeURIComponent(raw).toLowerCase(); } catch { return ""; } }
function notFoundPage(res) {
  res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/challenge/hc.css"></head><body class="hc"><header class="hc-top"><span class="hc-brand">PACIFIC RIM ATHLETICS</span></header><div class="wrap"><section class="hero"><h1>Page not found</h1><p class="fine">This link isn't active. Questions? <a href="mailto:lee@pacificrimathletics.com">lee@pacificrimathletics.com</a></p></section></div></body></html>`);
  return true;
}

export async function handleSavedProtocolsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/p/") && !p.startsWith("/api/saved-protocol/")) return false;
  const isGet = req.method === "GET" || req.method === "HEAD";

  const pageM = p.match(/^\/p\/([^/]+)\/?$/);
  if (pageM && isGet) {
    const slug = safeSlug(pageM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t) return notFoundPage(res);
    if (!existsSync(PAGE_FILE)) { res.writeHead(500); res.end("Page missing"); return true; }
    const title = (t.settings && t.settings.displayTitle) || t.name || "Pacific Rim Athletics";
    const html = readFileSync(PAGE_FILE, "utf8").split("{{TITLE}}").join(escapeHtml(title)).split("{{SLUG}}").join(slug);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  }

  const apiM = p.match(/^\/api\/saved-protocol\/([^/]+)$/);
  if (apiM && req.method === "GET") {
    const slug = safeSlug(apiM[1]);
    const t = SLUG_RE.test(slug) ? await readSavedProtocol(slug) : null;
    if (!t) return sendJson(res, 404, { error: "Not found" });
    return sendJson(res, 200, buildView(slug, t));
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
