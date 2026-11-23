// BACK CHANNEL: fills each contact's enrollmentHistory (every enrollment /
// renewal term, oldest first) from the "ONLINE BUYERS" and "GYM BUYERS" sheet
// tabs -- each enrollment or renewal there is its own row (Lee, 2026-11-23).
//
//   node --no-warnings enrollment_history.mjs            dry run: prints the plan, writes nothing
//   node --no-warnings enrollment_history.mjs --apply    writes it
//
// Same safety model as kickoff_dates.mjs: own process (never the web server),
// reads contacts from Postgres, writes a row-level extra merge per contact +
// NOTIFY so the app refreshes those rows. Only touches extra.enrollmentHistory:
// rows it wrote before (source "sheet") are replaced, entries the Enrolled
// popup recorded (source "popup") are kept. Matching: email, then a unique
// phone. First term per contact = "enrollment", later ones = "renewal".
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

const APPLY = process.argv.includes("--apply");
const SHEET_ID = "1SQPcRayDql4Fe4BJ5kcHUczMzJGCocy6jAblt3hPplI";
const TABS = ["ONLINE BUYERS", "GYM BUYERS"];
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.cwd();
const REPORT = path.join(DATA_DIR, "_enrollment_history_report.json");

function parseSheetDateMs(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  let y, m, d, mt;
  if ((mt = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t))) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
  else if ((mt = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2}|\d{4})$/.exec(t))) {
    y = +mt[3]; if (y < 100) y += 2000;
    m = +mt[1]; d = +mt[2];
    if (m > 12 && d <= 12) { const x = m; m = d; d = x; }
  } else {
    const dt = new Date(t.replace(/(\d)(st|nd|rd|th)\b/gi, "$1") + " 12:00 UTC");
    if (isNaN(dt) || !/\d{4}/.test(t)) return null;
    y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate();
  }
  if (y < 2015 || y > 2040) return null;
  const ms = Date.UTC(y, m - 1, d), chk = new Date(ms);
  return chk.getUTCFullYear() === y && chk.getUTCMonth() === m - 1 && chk.getUTCDate() === d ? ms : null;
}
const isoOf = ms => new Date(ms).toISOString().slice(0, 10);
const digits10 = p => String(p || "").replace(/\D/g, "").slice(-10);

async function fetchSheetRows() {
  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: process.env.GOOGLE_REFRESH_TOKEN_LW, grant_type: "refresh_token" }),
  });
  const token = (await tr.json()).access_token;
  if (!token) throw new Error("Sheets token refresh failed");
  const rows = [];
  for (const tab of TABS) {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(`'${tab}'!A1:T`)}`, { headers: { Authorization: `Bearer ${token}` } });
    const values = (await r.json()).values || [];
    if (!values.length) continue;
    const hdr = values[0].map(h => String(h).trim().toLowerCase());
    const col = n => hdr.indexOf(n);
    const ci = { first: col("first name"), last: col("last name"), start: col("start date"), end: col("end date"), status: col("status"), email: col("email"), phone: col("phone") };
    values.slice(1).forEach((v, i) => rows.push({ tab, row: i + 2, first: v[ci.first] || "", last: v[ci.last] || "", startRaw: v[ci.start] || "", endRaw: v[ci.end] || "", status: v[ci.status] || "", email: String(v[ci.email] || "").trim().toLowerCase(), phone: digits10(v[ci.phone]) }));
  }
  return rows;
}

function buildPlan(contacts, rows) {
  const sheetEmails = new Set(rows.map(r => r.email).filter(Boolean));
  const sheetPhones = new Set(rows.map(r => r.phone).filter(p => p.length === 10));
  const byEmail = new Map(), byPhone = new Map(), byId = new Map();
  for (const c of contacts) {
    const em = String(c.email || "").trim().toLowerCase(), ph = digits10(c.phone);
    if (em && sheetEmails.has(em)) (byEmail.get(em) || byEmail.set(em, []).get(em)).push(c);
    if (ph.length === 10 && sheetPhones.has(ph)) (byPhone.get(ph) || byPhone.set(ph, []).get(ph)).push(c);
  }
  const namesByKey = new Map();
  for (const r of rows) { const k = r.email || "p:" + r.phone; const f = String(r.first || "").trim().toLowerCase().slice(0, 3); if (f) (namesByKey.get(k) || namesByKey.set(k, new Set()).get(k)).add(f); }
  const terms = new Map(); // contactId -> [term]
  const unmatched = [];
  for (const r of rows) {
    if (!(r.first || r.last) || /^example$/i.test(r.first) || /acme\.inc|example\.com/.test(r.email)) continue;
    const startMs = parseSheetDateMs(r.startRaw), endMs = parseSheetDateMs(r.endRaw);
    if (startMs == null && endMs == null) continue;
    let hits = byEmail.get(r.email);
    if (!hits?.length) { const ph = byPhone.get(r.phone); hits = ph?.length === 1 ? ph : null; }
    if (!hits) { unmatched.push(`${r.first} ${r.last} (${r.tab} row ${r.row})`); continue; }
    // A shared family email (rows under 2+ different first names): the row
    // belongs to the contact with that first name. Otherwise nicknames etc.
    // don't matter -- the email/phone is the match.
    const fn = (x) => String(x || "").trim().toLowerCase().slice(0, 3);
    if ((namesByKey.get(r.email || "p:" + r.phone)?.size || 0) > 1) {
      const named = hits.filter(c => !fn(c.first) || !fn(r.first) || fn(c.first) === fn(r.first));
      if (!named.length) { unmatched.push(`${r.first} ${r.last} (${r.tab} row ${r.row}, shared email, name differs)`); continue; }
      hits = named;
    }
    for (const c of hits) {
      byId.set(c.id, c);
      const list = terms.get(c.id) || terms.set(c.id, []).get(c.id);
      const t = { startMs, endMs, tab: r.tab, row: r.row, status: r.status };
      // same term twice (a duplicate row, or listed on both tabs) = one term
      if (!list.some(x => x.startMs === t.startMs && x.endMs === t.endMs)) list.push(t);
    }
  }
  const changes = [];
  let mergedDupes = 0;
  for (const [id, list] of terms) {
    const c = byId.get(id);
    list.sort((a, b) => (a.startMs ?? a.endMs) - (b.startMs ?? b.endMs));
    // A row starting within 45 days of the one before it is that same term
    // entered again (a corrected end date, or listed on both tabs), not a
    // renewal: keep the later row -- it's the correction.
    for (let i = list.length - 1; i > 0; i--) {
      const a = list[i - 1], b = list[i];
      if (a.startMs != null && b.startMs != null && b.startMs - a.startMs <= 45 * 86400000) { list.splice(i - 1, 1); mergedDupes++; }
    }
    const sheetEntries = list.map((t, i) => ({
      kind: i === 0 ? "enrollment" : "renewal",
      programType: t.tab.startsWith("GYM") ? "gym" : "online",
      start: t.startMs != null ? isoOf(t.startMs) : "", end: t.endMs != null ? isoOf(t.endMs) : "",
      sheetStatus: t.status, source: "sheet", sheetRow: `${t.tab} row ${t.row}`,
    }));
    // The latest term: borrow amount / payment / program from the contact's
    // current enroll* fields when they describe the same term.
    const cf = c.customFields || {};
    const last = sheetEntries[sheetEntries.length - 1];
    const cfStart = parseSheetDateMs(cf.enrollStartDate), cfEnd = parseSheetDateMs(cf.enrollEndDate);
    if (last && cfEnd != null && last.end === isoOf(cfEnd) && (cfStart == null || last.start === isoOf(cfStart))) {
      Object.assign(last, { program: cf.enrollProgram || "", amount: cf.enrollAmountPaid || "", payment: cf.enrollPayment || "", enrolledOn: cf.enrollDate || "" });
      if (cf.enrollKind && cf.enrollKind !== "manual") last.kind = cf.enrollKind;
    }
    const kept = (Array.isArray(c.enrollmentHistory) ? c.enrollmentHistory : []).filter(e => e.source !== "sheet");
    // A popup entry for the same term wins over the sheet's copy of it.
    const merged = [...sheetEntries.filter(s => !kept.some(k => parseSheetDateMs(k.end) != null && isoOf(parseSheetDateMs(k.end)) === s.end)), ...kept]
      .sort((a, b) => (parseSheetDateMs(a.start) ?? parseSheetDateMs(a.end) ?? 0) - (parseSheetDateMs(b.start) ?? parseSheetDateMs(b.end) ?? 0));
    if (JSON.stringify(merged) === JSON.stringify(c.enrollmentHistory || [])) continue;
    changes.push({ id, name: `${c.first || ""} ${c.last || ""}`.trim(), terms: merged.length, history: merged });
  }
  return { matched: terms.size, changes, unmatched, mergedDupes };
}

const t0 = Date.now();
const rows = await fetchSheetRows();
console.log(`sheet rows read: ${rows.length}`);
const { patchContactsPg, closeContactsPg } = await import(pathToFileURL(path.join(import.meta.dirname, "contacts_pg.mjs")).href);
// Only the contacts whose email / phone is on the sheet (not all ~177k).
const { contactsPool, rowToContact } = await import(pathToFileURL(path.join(process.env.APP_DIR || "/app", "contacts_db.js")).href);
const emails = [...new Set(rows.map(r => r.email).filter(Boolean))];
const phones = [...new Set(rows.map(r => r.phone).filter(p => p.length === 10))];
const contacts = (await contactsPool.query(
  "SELECT * FROM contacts WHERE lower(email) = ANY($1) OR right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ANY($2)", [emails, phones]
)).rows.map(rowToContact);
console.log(`contacts loaded: ${contacts.length}`);
const plan = buildPlan(contacts, rows);
const multi = plan.changes.filter(c => c.terms > 1).length;
console.log(`contacts matched ${plan.matched} | to update ${plan.changes.length} (${multi} with 2+ terms) | duplicate rows merged ${plan.mergedDupes} | sheet rows matching no contact ${plan.unmatched.length}`);
if (!APPLY) {
  for (const ch of plan.changes.filter(c => c.terms > 1).slice(0, 12)) console.log(ch.name, JSON.stringify(ch.history.map(e => `${e.kind} ${e.start}->${e.end}${e.amount ? " $" + e.amount : ""}`)));
  console.log("DRY RUN -- nothing written.");
  await closeContactsPg(); process.exit(0);
}
let edited = [];
for (let i = 0; i < plan.changes.length; i += 200) {
  const chunk = plan.changes.slice(i, i + 200);
  edited = edited.concat(await patchContactsPg(chunk.map(ch => ({ id: ch.id, extra: { enrollmentHistory: ch.history } }))));
}
console.log(`postgres updated: ${edited.length} contacts (app notified)`);
// The contact page / popup read the sqlite copy first: keep it in step.
try {
  const sq = await import(pathToFileURL(path.join(process.env.APP_DIR || "/app", "sqlite_inbox.js")).href);
  for (const c of edited) sq.syncContactFields(c.id, c);
  console.log(`sqlite synced for ${edited.length} contacts`);
} catch (e) { console.error("sqlite sync failed:", e.message); }
fs.writeFileSync(REPORT, JSON.stringify({ ranAt: new Date().toISOString(), sheetRows: rows.length, matched: plan.matched, updated: edited.length, unmatchedRows: plan.unmatched, changes: plan.changes.map(c => ({ id: c.id, name: c.name, terms: c.terms })) }, null, 2));
console.log(`done in ${Date.now() - t0}ms -- report: ${REPORT}`);
await closeContactsPg();
process.exit(0);
