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
import { readJson, sendJson, getSessionUser, USERS_FILE } from "./auth_backend.js";
import { BOOKINGS_FILE, getEventTypes, linkedFormAnswers, notesToApplication, savedApplication } from "./scheduling_backend.js";
import { getContactsMapByIds, contactsPool } from "./contacts_db.js";
import { fetchAdsReport, callsTrackingRows } from "./ads_backend.js";

const START_FIELD = "4e47ce5a-087d-44e6-85e1-e47eb54ac669"; // START DATE (current block)
const END_FIELD = "d49b092b-3054-4d5c-b7fa-d4ac32e9df3b";   // END DATE
const DAY = 24 * 60 * 60 * 1000;
const addDaysYmd = (ymdStr, n) => { const d = new Date(ymdStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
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
              custom_fields ->> 'scheduledPayments' AS payments, custom_fields ->> 'enrollProgram' AS cur_program,
              extra -> 'enrollmentHistory' AS history
         FROM contacts WHERE extra ? 'enrollmentHistory' OR custom_fields ? $2 OR custom_fields ? 'scheduledPayments'`, [START_FIELD, END_FIELD]);
    histCache = { at: Date.now(), rows: r.rows, pending: null };
    return r.rows;
  })().catch(e => { histCache.pending = null; throw e; });
  return histCache.pending;
}

// Sheet rows -> contacts in one indexed query (email first, then last-10 phone).
async function linkRows(rows) {
  const keys = new Set();
  for (const r of rows) {
    if (r.email) keys.add("e:" + r.email.toLowerCase());
    const p = String(r.phone || "").replace(/\D/g, "").slice(-10);
    if (p.length === 10) keys.add("p:" + p);
  }
  const byKey = new Map();
  if (keys.size) {
    const res = await contactsPool.query(
      `SELECT id, first, last, email, phone, status, program_type, contact_identity_keys(email, phone, extra) AS keys
         FROM contacts WHERE contact_identity_keys(email, phone, extra) && $1::text[]`, [[...keys]]);
    for (const c of res.rows) for (const k of c.keys || []) if (keys.has(k) && !byKey.has(k)) byKey.set(k, c);
  }
  return rows.map(r => {
    const p = String(r.phone || "").replace(/\D/g, "").slice(-10);
    const c = (r.email && byKey.get("e:" + r.email.toLowerCase())) || (p.length === 10 && byKey.get("p:" + p)) || null;
    return { r, c };
  });
}
// The CRM contact's own name wins over whatever was typed on the sheet row
// (Lee, 2026-11-27: "Dora Deniz" on the sheet is the contact Dora Laureano).
const sheetPerson = ({ r, c }) => ({
  contactId: c?.id || null, first: c?.first || r.first || "", last: c?.last || r.last || "",
  email: r.email || c?.email || "", phone: c?.phone || r.phone || "", status: c?.status || "",
});

// New enrollments / travel sales: the CALLS TRACKING sheet rows behind
// "Revenue Entered" (Enrolled rows on ONLINE / GYM, the TRAVEL tabs), so the
// log always adds up to the tile.
async function enrollmentRows(start, end, program, fresh) {
  const data = await callsTrackingRows(fresh);
  const rows = (data[program]?.closes || []).filter(x => x.d >= start && x.d <= end);
  return (await linkRows(rows)).map(x => {
    const s = ymd(x.r.start), en = ymd(x.r.end);
    return { ...sheetPerson(x), date: x.r.d, programType: program, program: x.r.program || "", start: s, end: en,
      durationMonths: monthsBetween(s, en), amount: x.r.amt || 0 };
  }).sort((a, b) => b.date.localeCompare(a.date));
}
async function travelRows(start, end, fresh) {
  const data = await callsTrackingRows(fresh);
  const rows = [...(data.online?.travel || []).map(r => ({ ...r, programType: "online" })), ...(data.gym?.travel || []).map(r => ({ ...r, programType: "gym" }))]
    .filter(x => x.d >= start && x.d <= end);
  return (await linkRows(rows)).map(x => ({ ...sheetPerson(x), date: x.r.d, programType: x.r.programType, program: "",
    start: ymd(x.r.start), end: ymd(x.r.end), amount: x.r.amt || 0 })).sort((a, b) => b.date.localeCompare(a.date));
}

// Renewals (Lee, 2026-11-27):
//   1. every renewal / payoff ENTERED in the range -- the sheet's RENEWALS &
//      PAYOFFS rows dated in [start, end], the same rows behind Revenue
//      Entered, newest first (entered: true; these alone make the revenue);
//   2. then the reminder list: client blocks (current START/END DATE or a
//      logged new/renewal block) whose END date falls in [start, end] and
//      that haven't been renewed yet (or were renewed outside the range).
async function renewalRows(start, end, program, fresh) {
  const data = await callsTrackingRows(fresh);
  const entered = (await linkRows((data[program]?.renew || []).filter(x => x.d >= start && x.d <= end))).map(x => ({
    ...sheetPerson(x), programType: program, oldStart: "", oldEnd: "", oldProgram: "",
    newStart: ymd(x.r.start), newEnd: ymd(x.r.end), revenue: x.r.amt || 0, renewed: true, entered: true, renewedOn: x.r.d,
  }));
  const { out: reminders, blocksByContact } = await renewalReminderRows(start, end, program, fresh, data);
  // The block each entered renewal followed, from the reminder scan's blocks.
  for (const e of entered) {
    const prev = e.contactId && (blocksByContact.get(e.contactId) || [])
      .filter(b => !(b.start === e.newStart && b.end === e.newEnd) && (!e.newEnd || b.end < e.newEnd) && b.end <= addDaysYmd(e.renewedOn, 120)).pop();
    if (prev) { e.oldStart = prev.start; e.oldEnd = prev.end; e.oldProgram = prev.program; }
  }
  // A reminder whose renewal was entered in this range is already above.
  const rest = reminders.filter(r => !(r.renewed && r.renewedOn >= start && r.renewedOn <= end));
  entered.sort((a, b) => b.renewedOn.localeCompare(a.renewedOn));
  rest.sort((a, b) => Number(a.renewed) - Number(b.renewed) || b.oldEnd.localeCompare(a.oldEnd));
  return [...entered, ...rest];
}
async function renewalReminderRows(start, end, program, fresh, data) {
  const lo = addDaysYmd(start, -75), hi = addDaysYmd(end, 120);
  const blocksByContact = new Map();
  const sheetRenew = (await linkRows((data[program]?.renew || []).filter(x => x.d >= lo && x.d <= hi))).filter(x => x.c);
  const renewByContact = new Map();
  for (const x of sheetRenew) { const a = renewByContact.get(x.c.id) || []; a.push(x.r); renewByContact.set(x.c.id, a); }

  const out = [];
  for (const c of await historyContacts(fresh)) {
    const prog = c.program_type || "";
    const blocks = [];
    for (const e of Array.isArray(c.history) ? c.history : []) {
      const k = kindOf(e?.kind);
      if (k !== "new" && k !== "renewal") continue;
      if ((e.programType || prog) !== program) continue;
      const s = ymd(e.start), en = ymd(e.end);
      if (en) blocks.push({ kind: k, start: s, end: en, amount: num(e.amount), program: e.program || "", soldOn: ymd(e.enrolledOn) || ymd(e.at) || s });
    }
    const curEnd = ymd(c.cur_end), curStart = ymd(c.cur_start);
    if (curEnd && prog === program && !blocks.some(b => b.end === curEnd)) blocks.push({ kind: "current", start: curStart, end: curEnd, amount: 0, program: "" });
    const byKey = new Map();
    for (const b of blocks) { const k = `${b.start}|${b.end}`; const prev = byKey.get(k); if (!prev || (!prev.amount && b.amount)) byKey.set(k, b); }
    const sorted = [...byKey.values()].sort((a, b) => a.end.localeCompare(b.end) || (a.start || "").localeCompare(b.start || ""));
    blocksByContact.set(c.id, sorted);
    sorted.forEach((b, i) => {
      if (b.end < start || b.end > end) return;
      let next = sorted.slice(i + 1).find(n => n.kind === "renewal" && (!n.start || n.start >= (b.start || "")));
      if (!next) {
        const winLo = addDaysYmd(b.end, -75), winHi = addDaysYmd(b.end, 120);
        const cands = (renewByContact.get(c.id) || []).filter(r => r.d >= winLo && r.d <= winHi && (!ymd(r.end) || ymd(r.end) > b.end));
        const pick = cands.find(r => ymd(r.start) || ymd(r.end)) || cands[0];
        if (pick) next = { start: ymd(pick.start), end: ymd(pick.end), amount: cands.reduce((s, r) => s + (r.amt || 0), 0), program: "", soldOn: pick.d };
      }
      out.push({ contactId: c.id, first: c.first || "", last: c.last || "", email: c.email || "", phone: c.phone || "", status: c.status || "",
        programType: prog, oldStart: b.start, oldEnd: b.end, oldProgram: b.program,
        newStart: next?.start || "", newEnd: next?.end || "", revenue: next ? next.amount : 0, renewed: !!next, renewedOn: next?.soldOn || "" });
    });
  }
  return { out, blocksByContact };
}

// Scheduled payments (Lee, 2026-12-30): every installment due in the range,
// from customFields.scheduledPayments (Enroll popup / "Add payments"). A
// contact with no type set counts as online, like the Enroll popup's default.
async function paymentRows(start, end, program, fresh) {
  const out = [];
  for (const c of await historyContacts(fresh)) {
    if (!c.payments || (c.program_type === "gym" ? "gym" : "online") !== program) continue;
    let list; try { list = JSON.parse(c.payments); } catch { continue; }
    for (const p of Array.isArray(list) ? list : []) {
      const due = ymd(p?.due);
      if (!due || due < start || due > end) continue;
      out.push({ contactId: c.id, first: c.first || "", last: c.last || "", email: c.email || "", phone: c.phone || "", status: c.status || "",
        programType: program, program: c.cur_program || "", due, amount: num(p.amount), paidOn: ymd(p.paidOn) });
    }
  }
  return out.sort((a, b) => a.due.localeCompare(b.due) || a.last.localeCompare(b.last));
}

// Booked online calls + gym sessions in [start, end] (calendar day of startAt, Anchorage).
function bookingRows(start, end) {
  const ets = new Map(getEventTypes().map(e => [e.id, e]));
  const fromMs = Date.parse(start + "T00:00:00-09:00") - DAY, toMs = Date.parse(end + "T23:59:59-09:00") + DAY;
  const list = (readJson(BOOKINGS_FILE, []) || []).filter(b => b.eventTypeId && b.startAt && (() => { const t = Date.parse(b.startAt); return t >= fromMs && t <= toMs; })());
  const contacts = getContactsMapByIds(list.map(b => b.contactId));
  // Which staff member's calendar each booking sits on (Reschedule opens there).
  const users = readJson(USERS_FILE, []);
  const hostOf = (cal) => { const c = String(cal || "").toLowerCase(); return (users.find(u => String(u.calendarEmail || u.email || "").toLowerCase() === c) || {}).id || ""; };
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
    let application = Object.entries(fa || {}).filter(([k, v]) => v !== "" && v != null && !codeKeys.has(k)).map(([q, a]) => ({ q, a: Array.isArray(a) ? a.join(", ") : String(a) }));
    // Calendars that ask their own questions (3 ONLINE BOOKING & APPLICATION)
    // keep the answers in booking.notes, not formAnswers -- those showed
    // "No application on file" (2026-11-28).
    if (!application.length && b.notes) { const parsed = notesToApplication(b.notes, et); application = parsed.length ? parsed : [{ q: "Notes", a: String(b.notes) }]; }
    if (!application.length) application = savedApplication(c)?.qa || [];
    const [nf, ...nl] = String(b.name || "").trim().split(/\s+/);
    out.push({
      bookingId: b.id, contactId: b.contactId || null, startAt: b.startAt, endAt: b.endAt || "", eventTypeId: b.eventTypeId, hostUserId: hostOf(b.calendarId), timezone: b.timezone || "",
      kind: isGym ? "gym" : "online", eventName: et.name || et.title || "", status: b.status || "confirmed",
      first: c.first || nf || "", last: c.last || nl.join(" "), email: c.email || b.email || "", phone: c.phone || b.phone || "",
      contactStatus: c.status || "", application, createdAt: b.createdAt || b.startAt,
    });
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.startAt.localeCompare(a.startAt));
}

// Money tiles -- the Reporting tab's own numbers for the same range.
const kpiCache = new Map();
async function kpis(start, end) {
  const key = `${start}|${end}`;
  const hit = kpiCache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60000) return hit.data;
  const r = await fetchAdsReport("custom", start, end);
  if (!r.ok) throw new Error(r.error || "report failed");
  const pick = (s) => ({ bills: s.bills ?? null, spend: s.spend || 0, revenue: (s.all || 0) + (s.lowTicket || 0), newRevenue: (s.coll || 0) + (s.lowTicket || 0),
    enrolled: s.coll || 0, lowTicket: s.lowTicket || 0, unlinked: s.unlinked || 0,
    cash: s.procCash ?? null, newCash: s.procNew ?? null, nonProc: s.nonProc ?? null, nonProcNew: s.nonProcNew ?? null });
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
    if (p === "/api/logs/enrollments") return sendJson(res, 200, { rows: await enrollmentRows(start, end, program || "online", fresh) });
    if (p === "/api/logs/travel") return sendJson(res, 200, { rows: await travelRows(start, end, fresh) });
    if (p === "/api/logs/payments") return sendJson(res, 200, { rows: await paymentRows(start, end, program || "online", fresh) });
    if (p === "/api/logs/renewals") return sendJson(res, 200, { rows: await renewalRows(start, end, program || "online", fresh) });
  } catch (e) {
    console.error("[logs]", p, e.message);
    return sendJson(res, 500, { error: e.message });
  }
  return sendJson(res, 404, { error: "Unknown logs endpoint" });
}
