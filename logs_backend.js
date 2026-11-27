// Logs page (Lee, 2026-11-27): one place for the day-to-day sales logs --
// booked online calls + gym sessions, online/gym enrollments, online/gym
// renewals (as a reminder sheet), travel -- each with the same money tiles
// (ad spend, revenue entered, ROAS, MAR, processor cash, True ROAS, True MAR).
//
// Read-only. Everything comes from data the CRM already keeps:
//   bookings          crm_bookings.json (+ event types; /gym/i = gym session)
//   enrollments etc.  contacts.extra.enrollmentHistory (popup + sheet backfills)
//   money tiles       ads_backend.js fetchAdsReport (same numbers as Reporting)
// The enrollment scan is one async Postgres query (never a walk of the
// in-memory contacts cache), cached for a minute.
import { readJson, sendJson, getSessionUser } from "./auth_backend.js";
import { BOOKINGS_FILE, getEventTypes, linkedFormAnswers } from "./scheduling_backend.js";
import { getContactsMapByIds, contactsPool } from "./contacts_db.js";
import { fetchAdsReport } from "./ads_backend.js";

const START_FIELD = "4e47ce5a-087d-44e6-85e1-e47eb54ac669"; // START DATE (current block)
const END_FIELD = "d49b092b-3054-4d5c-b7fa-d4ac32e9df3b";   // END DATE
const DAY = 24 * 60 * 60 * 1000;
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

// Any stored date ("2026-09-22", "2026-09-22T...", "September 22, 2026") -> "YYYY-MM-DD".
function ymd(v) {
  if (!v) return "";
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function monthsBetween(a, b) {
  if (!a || !b) return null;
  const da = new Date(a + "T00:00:00Z"), db = new Date(b + "T00:00:00Z");
  const m = (db.getUTCFullYear() - da.getUTCFullYear()) * 12 + (db.getUTCMonth() - da.getUTCMonth()) + (db.getUTCDate() - da.getUTCDate()) / 30;
  return Math.max(0, Math.round(m * 2) / 2);
}
const kindOf = (k) => (k === "new" || k === "enrollment") ? "new" : k === "renewal" ? "renewal" : k === "travel" ? "travel" : null;
const num = (v) => { const n = Number(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : 0; };

// ── contacts with enrollment history (one query, 60s cache) ───────────────
let histCache = { at: 0, rows: null, pending: null };
async function historyContacts(fresh) {
  if (!fresh && histCache.rows && Date.now() - histCache.at < 60000) return histCache.rows;
  if (histCache.pending) return histCache.pending;
  histCache.pending = (async () => {
    const r = await contactsPool.query(
      `SELECT id, first, last, email, phone, status, program_type,
              custom_fields -> $1 AS cur_start, custom_fields -> $2 AS cur_end,
              extra -> 'enrollmentHistory' AS history
         FROM contacts WHERE extra ? 'enrollmentHistory'`, [START_FIELD, END_FIELD]);
    histCache = { at: Date.now(), rows: r.rows, pending: null };
    return r.rows;
  })().catch(e => { histCache.pending = null; throw e; });
  return histCache.pending;
}
const person = (c) => ({ contactId: c.id, first: c.first || "", last: c.last || "", email: c.email || "", phone: c.phone || "", status: c.status || "" });

// New enrollments (kind "new") or travel sales in [start, end], by sale date.
async function enrollmentRows(start, end, program, wantKind, fresh) {
  const out = [];
  for (const c of await historyContacts(fresh)) {
    for (const e of Array.isArray(c.history) ? c.history : []) {
      if (kindOf(e?.kind) !== wantKind) continue;
      const prog = e.programType || c.program_type || "";
      if (program && prog !== program) continue;
      const date = ymd(e.enrolledOn) || ymd(e.start) || ymd(e.at);
      if (!date || date < start || date > end) continue;
      const s = ymd(e.start), en = ymd(e.end);
      out.push({ ...person(c), date, programType: prog, program: e.program || "", start: s, end: en,
        durationMonths: monthsBetween(s, en), amount: num(e.amount), payment: e.payment || "", source: e.source || "" });
    }
  }
  // Same sale logged twice (popup + sheet backfill) -> keep one.
  const seen = new Set();
  return out.filter(r => { const k = `${r.contactId}|${r.date}|${r.amount}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.date.localeCompare(a.date));
}

// Renewal reminder sheet: every block (new or renewal) whose END date falls
// in [start, end], with the renewal that followed it (if any yet).
async function renewalRows(start, end, program, fresh) {
  const out = [];
  for (const c of await historyContacts(fresh)) {
    const prog = c.program_type || "";
    const blocks = [];
    for (const e of Array.isArray(c.history) ? c.history : []) {
      const k = kindOf(e?.kind);
      if (k !== "new" && k !== "renewal") continue;
      if (program && (e.programType || prog) !== program) continue;
      const s = ymd(e.start), en = ymd(e.end);
      if (!en) continue;
      blocks.push({ kind: k, start: s, end: en, amount: num(e.amount), program: e.program || "" });
    }
    // The current block from START/END DATE when history doesn't have it yet.
    const curEnd = ymd(c.cur_end), curStart = ymd(c.cur_start);
    if (curEnd && (!program || prog === program) && !blocks.some(b => b.end === curEnd)) blocks.push({ kind: "current", start: curStart, end: curEnd, amount: 0, program: "" });
    // Dedupe by start|end, keeping the copy with an amount.
    const byKey = new Map();
    for (const b of blocks) { const k = `${b.start}|${b.end}`; const prev = byKey.get(k); if (!prev || (!prev.amount && b.amount)) byKey.set(k, b); }
    const sorted = [...byKey.values()].sort((a, b) => (a.end || "").localeCompare(b.end || "") || (a.start || "").localeCompare(b.start || ""));
    sorted.forEach((b, i) => {
      if (b.end < start || b.end > end) return;
      const next = sorted.slice(i + 1).find(n => n.kind === "renewal" && (!n.start || n.start >= (b.start || "")));
      out.push({ ...person(c), programType: prog, oldStart: b.start, oldEnd: b.end, oldProgram: b.program,
        newStart: next?.start || "", newEnd: next?.end || "", newProgram: next?.program || "", revenue: next ? next.amount : 0, renewed: !!next });
    });
  }
  return out.sort((a, b) => a.oldEnd.localeCompare(b.oldEnd));
}

// Booked online calls + gym sessions in [start, end] (calendar day of startAt, Anchorage).
function bookingRows(start, end) {
  const ets = new Map(getEventTypes().map(e => [e.id, e]));
  const fromMs = Date.parse(start + "T00:00:00-09:00") - DAY, toMs = Date.parse(end + "T23:59:59-09:00") + DAY;
  const list = (readJson(BOOKINGS_FILE, []) || []).filter(b => b.eventTypeId && b.startAt && (() => { const t = Date.parse(b.startAt); return t >= fromMs && t <= toMs; })());
  const contacts = getContactsMapByIds(list.map(b => b.contactId));
  const out = [];
  for (const b of list) {
    const localDay = new Date(Date.parse(b.startAt) - 9 * 3600 * 1000).toISOString().slice(0, 10); // AK day, close enough for a log
    if (localDay < start || localDay > end) continue;
    const et = ets.get(b.eventTypeId) || {};
    const isGym = /gym/i.test(`${et.name || ""} ${et.slug || ""}`);
    const c = contacts.get(b.contactId) || {};
    let fa = b.formAnswers, labels = b.formAnswerLabels;
    if ((!fa || !Object.keys(fa).length) && et.linkedFormId) { const l = linkedFormAnswers(et, b.contactId); if (l) { fa = l.formAnswers; labels = l.formAnswerLabels; } }
    const codeKeys = new Set(Object.keys(labels || {}).filter(k => labels[k]));
    const application = Object.entries(fa || {}).filter(([k, v]) => v !== "" && v != null && !codeKeys.has(k)).map(([q, a]) => ({ q, a: Array.isArray(a) ? a.join(", ") : String(a) }));
    const [nf, ...nl] = String(b.name || "").trim().split(/\s+/);
    out.push({
      bookingId: b.id, contactId: b.contactId || null, startAt: b.startAt, timezone: b.timezone || "",
      kind: isGym ? "gym" : "online", eventName: et.name || et.title || "", status: b.status || "confirmed",
      first: c.first || nf || "", last: c.last || nl.join(" "), email: c.email || b.email || "", phone: c.phone || b.phone || "",
      contactStatus: c.status || "", application,
    });
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

// Money tiles -- the Reporting tab's own numbers for the same range.
const kpiCache = new Map();
async function kpis(start, end) {
  const key = `${start}|${end}`;
  const hit = kpiCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60000) return hit.data;
  const r = await fetchAdsReport("custom", start, end);
  if (!r.ok) throw new Error(r.error || "report failed");
  const pick = (s) => ({ spend: s.spend || 0, revenue: s.all || 0, newRevenue: s.coll || 0,
    cash: s.procCash ?? null, newCash: s.procNew ?? null });
  const data = { online: pick(r.online), gym: pick(r.gym), combined: pick(r.combined), salesError: r.salesError || null, liveSpendError: r.liveSpendError || null };
  kpiCache.set(key, { at: Date.now(), data });
  if (kpiCache.size > 50) kpiCache.delete(kpiCache.keys().next().value);
  return data;
}

export async function handleLogsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/logs/")) return false;
  if (!getSessionUser(req)) return sendJson(res, 401, { error: "Not logged in" });
  const start = url.searchParams.get("start"), end = url.searchParams.get("end");
  if (!isDate(start) || !isDate(end) || start > end) return sendJson(res, 400, { error: "start and end must be YYYY-MM-DD" });
  const program = ["online", "gym"].includes(url.searchParams.get("program")) ? url.searchParams.get("program") : "";
  const fresh = url.searchParams.get("fresh") === "1";
  try {
    if (p === "/api/logs/kpis") return sendJson(res, 200, await kpis(start, end));
    if (p === "/api/logs/bookings") return sendJson(res, 200, { rows: bookingRows(start, end) });
    if (p === "/api/logs/enrollments") return sendJson(res, 200, { rows: await enrollmentRows(start, end, program, "new", fresh) });
    if (p === "/api/logs/travel") return sendJson(res, 200, { rows: await enrollmentRows(start, end, "", "travel", fresh) });
    if (p === "/api/logs/renewals") return sendJson(res, 200, { rows: await renewalRows(start, end, program, fresh) });
  } catch (e) {
    console.error("[logs]", p, e.message);
    return sendJson(res, 500, { error: e.message });
  }
  return sendJson(res, 404, { error: "Unknown logs endpoint" });
}
