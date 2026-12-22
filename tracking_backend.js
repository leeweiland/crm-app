import { readJson, writeJson, appendJsonRecordFast, getCookie } from "./auth_backend.js";
import { fireTrigger } from "./automations_backend.js";
import { fireWorkflowTrigger } from "./workflows_backend.js";
import { getPublicBaseUrl } from "./integrations_backend.js";
import { markContactVisitedPage } from "./contacts_backend.js";
import { queueBehavioralTrigger, parseVisitContext } from "./behavioral_triggers_backend.js";
import { findContactMatch } from "./segments_shared.js";
import { getAllContacts, findContactMatchDb } from "./contacts_db.js";
import { isPgRecordFile, claimVisits, contactForVisitor, readByVisitor } from "./records_db.js";

export const PAGE_VISITS_FILE = "crm_page_visits.json";
const IP_LOCATION_CACHE_FILE = "crm_ip_location_cache.json";

// Page-visit tracking, two layers of identity:
//   crm_cid ("contact id") -- set once a visitor is DEFINITELY a known
//     contact (clicked a tracked email link, or identified via a form/
//     booking -- see below). Every subsequent pageview fires "page_visit"
//     automation triggers for them.
//   crm_vid ("visitor id") -- set on literally every visit, identified or
//     not, so an anonymous visitor's journey (every ad click, every page,
//     in order) is never lost just because they haven't opted in yet. When
//     they DO opt in (form submission or booking -- the two events that
//     create/match a contact), that contact id gets "claimed" back onto
//     every PRIOR anonymous visit carrying the same crm_vid (see
//     claimVisitorHistory below) -- so the ad click that brought them here
//     shows up in their journey retroactively, not just from the moment
//     they opted in. This is what makes "which ad drove this booking"
//     answerable at all: without it, an ad click is permanently anonymous,
//     forever disconnected from whatever they did 10 minutes later.
//
// This has to run entirely on the FRAMER origin, not the CRM's -- a cookie
// set via a Set-Cookie header on a response FROM the CRM's own domain
// (crm-app-production-eb8f.up.railway.app) is invisible to document.cookie
// on the Framer site's domain; browsers scope cookies strictly per-origin
// unless a shared parent domain is explicitly declared, which isn't the
// case here. Confirmed live (2026-09-02): the CRM's own /api/email/click
// redirect was setting crm_cid via Set-Cookie on ITS OWN origin, which
// this script (running on the Framer origin) could never actually read --
// meaning email-click attribution had never worked. Fixed at both ends:
// - /api/email/click now passes crm_cid as a query param on the
//   destination URL instead of (only) a header -- plain text in a URL
//   crosses origins fine, and THIS script (already running on the
//   destination's own origin) picks it up and sets the cookie itself.
// - public-form.html/the booking widget (both iframes on the CRM's origin)
//   can't set a cookie the parent Framer page will see either, so on a
//   successful submission/booking they postMessage the contact id to the
//   parent window instead; this script listens for that and sets the
//   cookie the same way. The SAME cross-origin problem applies in reverse
//   for crm_vid -- the iframe needs to know the PARENT page's visitor id
//   to submit it along with the form/booking, so the widget embed scripts
//   (forms-widget.js, scheduling's equivalent) read crm_vid from THIS
//   page's cookie (same origin as this script) and append it as a query
//   param on the iframe's own src URL.
// Sends location.search too (not just the path) now -- with Hyros retired,
// this CRM is the only thing left reading the "el=..." tag on every link it
// (and ads/social/YouTube, tagged by hand) already carries, so the visit
// log is where that signal has to land to be useful for anything.
const TRACK_SNIPPET = `(function(){
  function getCookie(name){var m=document.cookie.match(new RegExp('(?:^|; )'+name+'=([^;]*)'));return m?decodeURIComponent(m[1]):null;}
  function setCid(id){document.cookie='crm_cid='+encodeURIComponent(id)+'; max-age=2592000; path=/; SameSite=Lax';}
  function randomId(){
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    var s = ''; for (var i=0;i<32;i++) s += Math.floor(Math.random()*16).toString(16);
    return s;
  }
  var vid = getCookie('crm_vid');
  if (!vid) { vid = randomId(); document.cookie = 'crm_vid=' + vid + '; max-age=31536000; path=/; SameSite=Lax'; }
  var urlCid = new URLSearchParams(location.search).get('crm_cid');
  if (urlCid) setCid(urlCid);
  window.addEventListener('message', function(e){
    if (e.data && e.data.type === 'pf-identify' && e.data.contactId) setCid(e.data.contactId);
  });
  // Ad click IDs (Google gclid/gbraid/wbraid, Meta fbclid) only exist in the
  // landing URL, and the visitor has usually navigated on by the time they
  // submit a form -- so they're kept in first-party cookies (90 days, like
  // Google's own _gcl_aw) and sent along with the submit beacon below.
  var CLICK_KEYS = ['gclid','gbraid','wbraid','fbclid'];
  // The ad's own ID rides in the ad-platform URL templates (Settings ->
  // Tracking): h_ad_id, plus fbc_id (Meta) or gc_id (Google) saying which platform.
  var AD_KEYS = ['h_ad_id','fbc_id','gc_id'];
  var qs = new URLSearchParams(location.search);
  function saveParam(k, v){ document.cookie = 'crm_'+k+'='+encodeURIComponent(v)+'; max-age=7776000; path=/; SameSite=Lax'; }
  function dropParam(k){ document.cookie = 'crm_'+k+'=; max-age=0; path=/; SameSite=Lax'; }
  for (var ck=0; ck<CLICK_KEYS.length; ck++){
    var cv = qs.get(CLICK_KEYS[ck]);
    if (cv) saveParam(CLICK_KEYS[ck], cv);
  }
  // A new ad click replaces the previous one's ad params outright, so a stale
  // fbc_id can't sit next to a newer Google click's h_ad_id.
  if (qs.get('h_ad_id') && (qs.get('fbc_id') || qs.get('gc_id'))){
    for (var ak=0; ak<AD_KEYS.length; ak++){ var av = qs.get(AD_KEYS[ak]); if (av) saveParam(AD_KEYS[ak], av); else dropParam(AD_KEYS[ak]); }
  }
  function adParams(){
    var out = {}, any = false;
    for (var i=0;i<AD_KEYS.length;i++){ var v = getCookie('crm_'+AD_KEYS[i]); if (v){ out[AD_KEYS[i]] = v; any = true; } }
    return any ? out : null;
  }
  function clickIds(){
    var out = {}, any = false;
    for (var i=0;i<CLICK_KEYS.length;i++){ var v = getCookie('crm_'+CLICK_KEYS[i]); if (v){ out[CLICK_KEYS[i]] = v; any = true; } }
    // Google's/Meta's own cookies cover a click that landed before this script
    // started saving its own: _gcl_aw = GCL.<ts>.<gclid>, _fbc = fb.1.<ts>.<fbclid>
    var aw = getCookie('_gcl_aw');
    if (!out.gclid && aw){ var a = aw.split('.'); if (a.length >= 3){ out.gclid = a.slice(2).join('.'); any = true; } }
    var fbc = getCookie('_fbc');
    if (!out.fbclid && fbc){ var f = fbc.split('.'); if (f.length >= 4){ out.fbclid = f.slice(3).join('.'); any = true; } }
    return any ? out : null;
  }
  // Watches every form submit on the page (any form, anywhere on the
  // site -- no per-form setup) and reports this visit's vid plus whatever
  // email/phone it can find among the submitted fields straight to our own
  // backend, entirely independent of wherever the form's own submission
  // goes (a Framer webhook, a third party, whatever). Same approach Hyros
  // used: observe the DOM directly instead of depending on carrying a
  // field through someone else's integration payload.
  function looksLikeEmail(v){ return /.+@.+\\..+/.test(v); }
  function looksLikePhone(v){ return /\\d{7,}/.test(String(v).replace(/\\D/g, '')); }
  document.addEventListener('submit', function(e){
    var form = e.target;
    if (!form || !form.querySelectorAll) return;
    var email = null, phone = null;
    var els = form.querySelectorAll('input,textarea');
    for (var i=0;i<els.length;i++){
      var el = els[i], val = (el.value || '').trim();
      if (!val) continue;
      var type = (el.type || '').toLowerCase(), name = (el.name || '').toLowerCase();
      if (!email && (type === 'email' || name.indexOf('email') !== -1 || looksLikeEmail(val))) email = val;
      else if (!phone && (type === 'tel' || name.indexOf('phone') !== -1) && looksLikePhone(val)) phone = val;
    }
    if (email || phone) {
      fetch('${"__BASE_URL__"}/api/track/identify', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ vid: vid, email: email, phone: phone, clickIds: clickIds(), adParams: adParams() })
      }).catch(function(){});
    }
  }, true);
  fetch('${"__BASE_URL__"}/api/track/pageview', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ cid: urlCid || getCookie('crm_cid'), vid: vid, path: location.pathname, search: location.search })
  }).catch(function(){});
})();`;

// Railway (and most hosts) sit behind a proxy -- the real visitor IP
// arrives via x-forwarded-for (first entry in the comma-separated chain,
// since a proxy may append its own), not the raw socket address, which
// would just be the proxy's own IP.
export function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return req.socket?.remoteAddress || "";
}

// Rough city/region lookup, not precise geolocation -- used only as a
// possible-duplicate-contact signal (see duplicates_backend.js), never
// shown as an exact address. ip-api.com's free tier needs no API key,
// which matches this app's "settings-configured or falls back to nothing"
// pattern for every other integration -- except here, there's nothing to
// configure at all, so it either works or a lookup silently no-ops.
// Cached per IP on disk since the same visitor's IP repeats across every
// pageview in a session.
export async function lookupIpLocation(ip) {
  if (!ip || ip === "127.0.0.1" || ip === "::1") return null;
  const cache = readJson(IP_LOCATION_CACHE_FILE, {});
  // Entries cached before countryCode was added (needed for phone-number
  // country detection, see phone_util.js) are re-fetched once.
  if (ip in cache && (cache[ip] === null || cache[ip].countryCode)) return cache[ip];
  let location = null;
  try {
    const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country,countryCode`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const d = await r.json();
      if (d.status === "success") location = { city: d.city || "", region: d.regionName || "", country: d.country || "", countryCode: d.countryCode || "" };
    }
  } catch { /* lookup is best-effort -- a failed/rate-limited call just means no location signal for this visit, not a broken pageview log */ }
  cache[ip] = location;
  writeJson(IP_LOCATION_CACHE_FILE, cache);
  return location;
}

export async function handleTrackingRequest(req, res, url) {
  const p = url.pathname;

  if (p === "/track.js" && req.method === "GET") {
    const baseUrl = getPublicBaseUrl() || `${url.protocol}//${url.host}`;
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    // replaceAll, not replace: the snippet references the base URL twice
    // (identify + pageview), and a string-pattern replace() only swaps the first.
    res.end(TRACK_SNIPPET.replaceAll("__BASE_URL__", baseUrl));
    return true;
  }

  // TRACK_SNIPPET runs on the FRAMER origin (pacificrimathletics.com), not
  // this one -- a cross-origin POST with a JSON content-type isn't a CORS
  // "simple request", so the browser sends an OPTIONS preflight before the
  // real POST. Confirmed live (2026-09-03): with no route answering that
  // preflight, it 404'd with no Access-Control-Allow-* headers, so the
  // browser silently blocked every real POST from ever going out --
  // swallowed by the snippet's own .catch(), so it looked like nothing was
  // wrong anywhere. This is why essentially no real site traffic ever
  // produced a page-visit row, independent of (and on top of) the stale
  // snippet issue fixed alongside this.
  if (p === "/api/track/pageview" && req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return true;
  }

  if (p === "/api/track/pageview" && req.method === "POST") {
    let body = "";
    await new Promise(resolve => { req.on("data", d => body += d); req.on("end", resolve); });
    let parsed = {};
    try { parsed = JSON.parse(body || "{}"); } catch { /* ignore malformed beacon */ }
    const cid = parsed.cid || getCookie(req, "crm_cid");
    // "page_visit" automation/workflow triggers only make sense for a KNOWN
    // contact -- an anonymous visit has nothing to enroll or advance.
    if (cid) {
      const visitCtx = parseVisitContext(parsed.search || "");
      markContactVisitedPage(cid, parsed.path || "", { smsClick: visitCtx.isSmsClick });
      fireTrigger("page_visit", { contactId: cid, path: parsed.path || "" });
      fireWorkflowTrigger("page_visit", { contactId: cid, path: parsed.path || "" });
      // Behavioral-trigger AI outbound -- an SMS-tagged (el=sms-<slug>) or
      // video-tagged (yt=<id>, a convention you tag yourself when sending
      // video links -- no separate SMS-click or video-player tracking
      // exists or is needed) visit is queued as that more specific source;
      // anything else is a plain page visit. Cheap/synchronous, never
      // calls the model here -- only decides whether a later scheduler
      // tick should.
      const source = visitCtx.videoId ? "video_watch" : visitCtx.isSmsClick ? "sms_click" : "page_visit";
      queueBehavioralTrigger({ contactId: cid, source, context: { path: parsed.path || "", ...visitCtx } });
    }

    // The visit itself is logged either way -- el= on an anonymous visit is
    // still a real signal (which send/ad/social post drove it), even
    // before/without a contact identified yet. visitorId is stamped on
    // EVERY visit (see TRACK_SNIPPET) so an anonymous one can be claimed
    // later -- see claimVisitorHistory.
    let el = null;
    try { el = new URLSearchParams(parsed.search || "").get("el"); } catch { /* malformed search string -- no el signal for this visit */ }
    // Stored raw too, not just the el= extraction -- confirmed live
    // (2026-09-03) that real Meta/Google ad clicks never carry el= at all;
    // they carry whatever's in the Ad Platform Link Tracking settings'
    // templates instead (e.g. fbc_id/h_ad_id for this account specifically).
    // Extracting only "el" at write time meant every real ad click's actual
    // tracking params were silently discarded the moment they landed --
    // keeping the whole query string means reporting_backend.js's
    // attribution report can derive a grouping key from whichever
    // convention is actually present (el=, h_ad_id, or anything else typed
    // into a future ad platform's tracking template) without another
    // schema change every time that changes.
    const search = typeof parsed.search === "string" ? parsed.search.slice(0, 500) : "";
    const ip = clientIp(req);
    const location = await lookupIpLocation(ip);
    // appendJsonRecordFast, not readJson+push+writeJson -- this file is
    // small today but gets a write on every single pageview, so it's
    // built the same way message_log.js's live-send path had to be fixed
    // to be (see that file's history) rather than repeating the mistake
    // of finding out the hard way once traffic grows.
    // No contact cookie, but this browser already belongs to someone (an earlier
    // opt-in claimed it): save the visit under them, so a known person's later
    // ad click isn't stored anonymous. Record only -- page_visit triggers above
    // still fire for a cookie-identified visitor alone, as before.
    let ownerId = cid || null;
    if (!ownerId && parsed.vid && isPgRecordFile(PAGE_VISITS_FILE)) {
      try { ownerId = contactForVisitor(PAGE_VISITS_FILE, String(parsed.vid)); } catch (e) { console.error("[track] visitor lookup:", e.message); }
    }
    appendJsonRecordFast(PAGE_VISITS_FILE, { contactId: ownerId, visitorId: parsed.vid || null, path: parsed.path || "", el, search, ip, location, at: new Date().toISOString() });

    // Backstop for bookings: the calendar redirects to a thank-you page with
    // ?email=... on the URL. If this browser is still anonymous there, the
    // booking didn't link it (e.g. the embed loaded before track.js set crm_vid),
    // so link it now -- otherwise the ad click that brought them in counts for
    // nobody (2026-11-15: an ONLINE WARM click -> booking 4 min later, uncredited).
    if (!ownerId && parsed.vid && /thank-you/i.test(parsed.path || "")) {
      try {
        const email = String(new URLSearchParams(search).get("email") || "").trim().toLowerCase();
        const match = email.includes("@") ? findContactMatchDb(email, null) : null;
        if (match) claimVisitorHistory(parsed.vid, match.id);
      } catch (e) { console.error("[track] thank-you claim:", e.message); }
    }

    // Low-ticket welcome page (?lt=<order access token> or /welcome|access/<token>):
    // this browser just paid. Link its visits to the buyer and credit the order to
    // the ad it last clicked, like the online/gym forms do (2026-12-07: 16 of 44
    // handstand orders had no ad, so the black columns showed 15 of 25 sales).
    try { creditLowTicketOrderFromVisit(parsed.vid, parsed.path || "", search); } catch (e) { console.error("[track] low-ticket credit:", e.message); }

    res.writeHead(204, { "Access-Control-Allow-Origin": "*" }); res.end();
    return true;
  }

  // Same cross-origin preflight as pageview above -- TRACK_SNIPPET's
  // submit listener fires this from the Framer origin.
  if (p === "/api/track/identify" && req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return true;
  }

  // A client-observed (vid, email/phone) pairing from ANY form submit
  // site-wide (see TRACK_SNIPPET) -- independent of whatever that form's
  // own submission target (a Framer webhook, a third party, etc.) actually
  // receives. Claims immediately if a matching contact already exists;
  // otherwise logs it so flows_backend.js's add_update_contact step can
  // claim it moments later once the webhook itself creates/matches the
  // contact -- covers both possible arrival orders.
  if (p === "/api/track/identify" && req.method === "POST") {
    let body = "";
    await new Promise(resolve => { req.on("data", d => body += d); req.on("end", resolve); });
    let parsed = {};
    try { parsed = JSON.parse(body || "{}"); } catch { /* ignore malformed beacon */ }
    const vid = parsed.vid || null;
    const email = parsed.email ? String(parsed.email).trim().toLowerCase() : "";
    const phone = parsed.phone ? String(parsed.phone).trim() : "";
    if (vid && (email || phone)) {
      recordVisitorIdentity(vid, email, phone, sanitizeClickIds(parsed.clickIds), sanitizeAdParams(parsed.adParams));
      const match = findContactMatchDb(email, phone);
      if (match) claimVisitorHistory(vid, match.id);
    }
    res.writeHead(204, { "Access-Control-Allow-Origin": "*" }); res.end();
    return true;
  }

  return false;
}

// Called when a form submission or booking identifies a visitor (creates
// or matches a contact) -- retroactively attributes every PRIOR anonymous
// visit carrying the same crm_vid to that contact, so an ad click 10
// minutes (or 10 days) before someone opts in still shows up in their
// journey instead of being permanently orphaned. Safe to call with a
// missing/unknown vid (e.g. an older browser, or the widget embed script
// hasn't been updated on every page yet) -- just finds nothing to claim.
export function claimVisitorHistory(vid, contactId) {
  if (!vid || !contactId) return 0;
  if (isPgRecordFile(PAGE_VISITS_FILE)) return claimVisits(PAGE_VISITS_FILE, vid, contactId);
  const visits = readJson(PAGE_VISITS_FILE, []);
  let claimed = 0;
  for (const v of visits) {
    if (v.visitorId === vid && !v.contactId) { v.contactId = contactId; claimed++; }
  }
  if (claimed) writeJson(PAGE_VISITS_FILE, visits);
  return claimed;
}

export const LOW_TICKET_ORDER_FILES_ALL = ["crm_challenge_orders.json", "crm_hca_orders.json", "crm_bsp_orders.json", "crm_ss_orders.json", "crm_jsk_orders.json"];
const metaAdIdOfVisit = (v) => {
  try { const q = new URLSearchParams(v.search || ""); const id = String(q.get("h_ad_id") || "").replace(/\D/g, ""); return id && q.get("fbc_id") ? id : null; } catch { return null; }
};
// The order a welcome/access page view belongs to: claim the browser's visits
// for its buyer, and if the order has no ad id, stamp the ad from this browser's
// newest Meta ad click at or before payment.
export function creditLowTicketOrderFromVisit(vid, path, search) {
  if (!vid || !/welcome|access/i.test(path + " " + search)) return null;
  let token = null;
  try { const q = new URLSearchParams(search || ""); token = q.get("lt") || q.get("t"); } catch {} // ?t= = links sent before 2026-12-22
  if (!/^[a-f0-9]{32}$/.test(token || "")) token = (String(path).match(/\/(?:welcome|access)\/([a-f0-9]{32})/) || [])[1] || null;
  if (!token) return null;
  for (const file of LOW_TICKET_ORDER_FILES_ALL) {
    const orders = readJson(file, []);
    const i = orders.findIndex(o => o.access === token);
    if (i < 0) continue;
    const o = orders[i];
    if (o.contactId) claimVisitorHistory(vid, o.contactId);
    if (o.attr?.h_ad_id || !o.paidAt) return o;
    const paidMs = new Date(o.paidAt).getTime() + 60000;
    const visits = isPgRecordFile(PAGE_VISITS_FILE) ? readByVisitor(PAGE_VISITS_FILE, vid) : readJson(PAGE_VISITS_FILE, []).filter(v => v.visitorId === vid);
    let adId = null, fbc = null;
    for (const v of visits) {
      if (new Date(v.at).getTime() > paidMs) continue;
      const id = metaAdIdOfVisit(v);
      if (id) { adId = id; fbc = new URLSearchParams(v.search).get("fbc_id"); }
    }
    if (!adId) return o;
    orders[i] = { ...o, attr: { ...(o.attr || {}), h_ad_id: adId, fbc_id: fbc, attrSrc: "visitor-history" } };
    writeJson(file, orders);
    return orders[i];
  }
  return null;
}

const VISITOR_IDENTITIES_FILE = "crm_visitor_identities.json";
const normPhoneDigits = (p) => String(p || "").replace(/\D/g, "").slice(-10);

// A client-observed (vid, email/phone) pairing from TRACK_SNIPPET's submit
// listener -- bridges the gap between a form submit (which only this
// tracking script sees) and the contact that gets created/matched moments
// later through a totally separate path (e.g. a Framer form's own
// webhook, whose payload carries none of this). Pruned to the last 48h on
// every write since this only has to survive that few-second race, not
// live forever.
export function recordVisitorIdentity(vid, email, phone, clickIds = null, adParams = null) {
  if (!vid || (!email && !phone)) return;
  const all = readJson(VISITOR_IDENTITIES_FILE, []);
  const cutoff = Date.now() - 48 * 3600000;
  const fresh = all.filter(e => new Date(e.at).getTime() > cutoff);
  fresh.push({ vid, email: email ? String(email).toLowerCase() : null, phone: phone ? normPhoneDigits(phone) : null, clickIds, adParams, at: new Date().toISOString() });
  writeJson(VISITOR_IDENTITIES_FILE, fresh);
}

// The beacon body is client-supplied, so only known keys with plain
// id-shaped values are kept.
const CLICK_ID_KEYS = ["gclid", "gbraid", "wbraid", "fbclid"];
function sanitizeClickIds(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const k of CLICK_ID_KEYS) {
    const v = typeof raw[k] === "string" ? raw[k].trim() : "";
    if (v && v.length <= 300 && /^[A-Za-z0-9_\-.=]+$/.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}
// Ad IDs are numeric in practice, but only the shape is enforced here.
const AD_PARAM_KEYS = ["h_ad_id", "fbc_id", "gc_id"];
function sanitizeAdParams(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const k of AD_PARAM_KEYS) {
    const v = typeof raw[k] === "string" ? raw[k].trim() : "";
    if (v && v.length <= 64 && /^[A-Za-z0-9_\-.]+$/.test(v)) out[k] = v;
  }
  return out.h_ad_id ? out : null;
}

// What the submit beacon reported for this email/phone (newest record that
// carried anything wins): the ad click IDs and the ad's own ID params.
// flows_backend.js's add_update_contact stamps these onto the contact so a
// flow step can use {{clickIds.gclid}}/{{clickIds.fbclid}}.
export function getAdCaptureByIdentity(email, phone) {
  const all = readJson(VISITOR_IDENTITIES_FILE, []);
  const normEmail = email ? String(email).toLowerCase() : null;
  const normPhoneVal = phone ? normPhoneDigits(phone) : null;
  let found = null;
  for (const e of all) {
    if ((e.clickIds || e.adParams) && ((normEmail && e.email === normEmail) || (normPhoneVal && e.phone === normPhoneVal))) found = { clickIds: e.clickIds || null, adParams: e.adParams || null };
  }
  return found;
}

// Called once a contact is created/matched (flows_backend.js's
// add_update_contact step, for the webhook-lead path this all exists
// for) -- finds any identity record(s) matching this email/phone and
// claims that visitor's history onto the contact. Covers the ordering
// where the webhook's own contact-creation runs before the identify
// beacon got a chance to find a contact to claim against directly.
export function claimByIdentity(email, phone, contactId) {
  if (!contactId) return 0;
  const all = readJson(VISITOR_IDENTITIES_FILE, []);
  const normEmail = email ? String(email).toLowerCase() : null;
  const normPhoneVal = phone ? normPhoneDigits(phone) : null;
  let claimed = 0;
  for (const e of all) {
    if ((normEmail && e.email === normEmail) || (normPhoneVal && e.phone === normPhoneVal)) claimed += claimVisitorHistory(e.vid, contactId);
  }
  return claimed;
}
