// BACK CHANNEL: the full block-by-block history behind the contact popup's
// "Enrollment, renewals, travel" card -- every enrollment, renewal, hold and
// travel purchase -- pulled from every sheet the team kept it in (Lee,
// 2026-11-24: "doug's got several renewals ... it should show a color coded
// history, so everyone's renewal dates need to be updated"). Supersedes
// enrollment_history.mjs (which only read the BUYERS tabs).
//
//   node --no-warnings renewal_history_all.mjs                 dry run: prints the plan, writes nothing
//   node --no-warnings renewal_history_all.mjs --apply         writes it
//   node --no-warnings renewal_history_all.mjs --who "doug lockwood"   dry run, prints that person's rows + result
//
// Sources (one batchGet per spreadsheet, paced -- the read quota is shared
// with the live apps):
//   1. EMAIL LISTS      ONLINE BUYERS / GYM BUYERS             each enrollment / renewal is a row
//   CALLS TRACKING      ONLINE / GYM                           enrollment calls (start / end)
//                       ONLINE|GYM RENEWALS & PAYOFFS          renewal + payoff payments (date, amount)
//                       ONLINE|GYM TRAVEL                      travel purchases
//   3. CHECKINS ONLINE  every coach caseload tab (current + old copies + HOLDS / NEW COMPLETED / FEB 2022):
//                       kickoff, program, HOLDS start/end/reason, extensions, end date ("+ 1 yr mod" = renewed)
//   HOLDS, BIRTHDAYS & RENEWELS   Online / Gym (start + duration), HOLD's (block + hold dates)
//   Client Status       RENEWAL STATUS (end date, renewed program, renew start date)
//   3. RENEWALS (sh CMO) GYM / ONLINE (2021 renewal dates)
//
// Matching, in order: email; a unique phone; then exact first + last name,
// but only when exactly ONE contact with that name is a student (has a
// history / an end date / a student status). Anything else is reported,
// never guessed. Writes, per matched contact:
//   extra.enrollmentHistory  -- entries from this script (source "sheet" /
//     "tracker") are rebuilt; entries the Enrolled / Hold popups recorded
//     (source "popup") are always kept and win over a sheet copy of the same term.
//   END DATE / START DATE custom fields -- only when the sheets show a LATER
//     end than the contact has now (never moved earlier).
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";

const APPLY = process.argv.includes("--apply");
const WHO = (() => { const i = process.argv.indexOf("--who"); return i > 0 ? String(process.argv[i + 1] || "").toLowerCase().trim() : ""; })();
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.cwd();
const APP_DIR = process.env.APP_DIR || "/app";
const REPORT = path.join(DATA_DIR, "_renewal_history_all_report.json");
const DAY = 86400000;
const TODAY = Date.now();

// ── dates ────────────────────────────────────────────────────────────────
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
// First m/d/yy date inside free text ("6/5/26 + 1 yr mod", "HOLD 5/27/26-6/27/26").
const DATE_RE = /(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/g;
function datesIn(text) { const out = []; for (const m of String(text || "").matchAll(DATE_RE)) { const ms = parseSheetDateMs(m[0]); if (ms != null) out.push({ ms, at: m.index, len: m[0].length }); } return out; }
const isoOf = ms => new Date(ms).toISOString().slice(0, 10);
const digits10 = p => String(p || "").replace(/\D/g, "").slice(-10);
// "1 year", "4 mo reg", "6 Months", "2 yr" -> months
function monthsIn(text) {
  const t = String(text || "").toLowerCase();
  let m = /(\d+(?:\.\d+)?)\s*(?:years?|yrs?)\b/.exec(t); if (m) return Math.round(+m[1] * 12);
  m = /(\d+)\s*(?:months?|mos?)\b/.exec(t); if (m) return +m[1];
  m = /(\d+)\s*(?:weeks?|wks?)\b/.exec(t); if (m) return +m[1] / 4.345;
  if (/\byear\b/.test(t)) return 12;
  return null;
}
function addMonths(ms, months) { const d = new Date(ms); const whole = Math.floor(months); d.setUTCMonth(d.getUTCMonth() + whole); return d.getTime() + Math.round((months - whole) * 30.44) * DAY; }
const plausibleStart = ms => ms != null && ms <= TODAY + 120 * DAY;
const plausibleEnd = ms => ms != null && ms <= TODAY + 3 * 366 * DAY;

// ── sheets ───────────────────────────────────────────────────────────────
async function token() {
  for (const rt of [process.env.GOOGLE_REFRESH_TOKEN_LW, process.env.GOOGLE_REFRESH_TOKEN_PRA].filter(Boolean)) {
    const r = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: rt, grant_type: "refresh_token" }) })).json();
    if (r.access_token) return r.access_token;
  }
  throw new Error("Sheets token refresh failed");
}
const TOKEN = await token();
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Returns [{ title, hidden, values }] for the chosen tabs of a spreadsheet.
async function readBook(id, pick = () => true) {
  const H = { Authorization: `Bearer ${TOKEN}` };
  const meta = await (await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title,sheets.properties(title,hidden)`, { headers: H })).json();
  if (meta.error) throw new Error(`${id}: ${meta.error.message}`);
  const tabs = meta.sheets.map(s => s.properties).filter(t => pick(t.title));
  if (!tabs.length) return [];
  const qs = tabs.map(t => "ranges=" + encodeURIComponent(`'${t.title}'!A1:AD5000`)).join("&");
  const v = await (await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet?${qs}`, { headers: H })).json();
  if (v.error) throw new Error(`${meta.properties.title}: ${v.error.message}`);
  await sleep(2500);
  return tabs.map((t, i) => ({ book: meta.properties.title, title: t.title, hidden: !!t.hidden, values: v.valueRanges[i].values || [] }));
}
const cell = (r, i) => (i >= 0 && r[i] != null ? String(r[i]).replace(/\s+/g, " ").trim() : "");
const hdrIdx = (hdr, ...names) => { for (const n of names) { const i = hdr.findIndex(h => h === n); if (i >= 0) return i; } for (const n of names) { const i = hdr.findIndex(h => h.includes(n)); if (i >= 0) return i; } return -1; };

// Every source row becomes a "fact":
//   { src, first, last, email, phone, type: "block"|"hold"|"payment"|"travel",
//     programType, program, start, end, amount, note, renewedMonths, renewedProgram }
const facts = [];
const srcCounts = {};
function add(f) {
  if (!f.first && !f.last && !f.email) return;
  if (/^(example|first name|first|name|online|gym|media|morgan'?s|total)$/i.test(f.first)) return;
  f.first = String(f.first || "").trim(); f.last = String(f.last || "").trim();
  f.email = String(f.email || "").trim().toLowerCase(); f.phone = digits10(f.phone);
  facts.push(f); srcCounts[f.srcName] = (srcCounts[f.srcName] || 0) + 1;
}
// Hold ranges inside a free-text HOLDS cell: "HOLD 5/27/26-6/27/26 BACK SURGERY", "1/4/24-1/10/24 FOR VACATION"
function holdsIn(text) {
  const t = String(text || ""); const ds = datesIn(t); const out = [];
  for (let i = 0; i < ds.length; i++) {
    const a = ds[i], b = ds[i + 1];
    const between = b ? t.slice(a.at + a.len, b.at) : "";
    if (b && /^\s*(-|–|to|thru|through)\s*$/i.test(between)) {
      out.push({ start: a.ms, end: b.ms, reason: t.slice(b.at + b.len).replace(/^[\s,.:-]+/, "").split(/\d{1,2}[\/.]\d{1,2}[\/.]\d{2,4}/)[0].trim().slice(0, 80) });
      i++;
    } else out.push({ start: a.ms, end: null, reason: t.replace(DATE_RE, "").replace(/^[\s,.:-]+/, "").trim().slice(0, 80) });
  }
  return out;
}

// The older coach tabs use the HOLDS column as a running journal:
//   "4 months regular - CUSTOM PROGRAM PROVIDED 10/09/23 RENEWED FOR 6 MOS, BI WEEKLY 1/29/24 renewed 1 yr"
//   "1 year reg, ON HOLD 9/1/24-10/24/24 (END DATE UPDATED)", "ON HOLD AS OF 9/29/23 ..., RESTART ON 12/8/23"
// Each date belongs to the keyword just before it. A renewal date is when they
// renewed; the new block starts when the one before it ends (or on that date
// if they had lapsed). An undated "renewed 1 yr" follows on from the block before.
// The row's end date (RENEWAL DATE column) is the end of the last block.
const KW_RE = /(on hold|hold|restart(?:ing|ed)?|resum\w*|renew\w*|provided|kick(?:ed)?\s*off|kicked|start(?:ed|ing)?)/ig;
function parseJournal(text, progText, kickMs, rowEndMs) {
  const t = String(text || ""); const ds = datesIn(t);
  const events = [], holds = [];
  let cursor = 0;
  // length of a renewal: within its own clause, dates removed ("RENEWED 1/2/24 FOR 1 YEAR")
  const renewMonths = (from) => { let b = t.slice(from).search(/[,;]/); b = b < 0 ? t.length : from + b; const seg = t.slice(from, b).replace(DATE_RE, " "); const nx = seg.slice(5).search(KW_RE); return monthsIn(nx >= 0 ? seg.slice(0, nx + 5) : seg); };
  const clause = (at) => { const a = Math.max(t.lastIndexOf(",", at), t.lastIndexOf(";", at)) + 1; let b = t.slice(at).search(/[,;]/); b = b < 0 ? t.length : at + b; return t.slice(a, b).replace(DATE_RE, "").replace(/\s+/g, " ").trim().slice(0, 80); };
  for (let i = 0; i < ds.length; i++) {
    const d = ds[i], win = t.slice(cursor, d.at), next = ds[i + 1];
    const kws = [...win.matchAll(KW_RE)].map(m => ({ k: m[1].toLowerCase(), at: cursor + m.index }));
    const kw = kws.length ? kws[kws.length - 1] : null;
    // extra "renewed ..." phrases in the same stretch without their own date
    kws.slice(0, -1).filter(x => /^renew/.test(x.k)).forEach(x => events.push({ type: "renew", ms: null, months: renewMonths(x.at) }));
    const isRange = next && /^\s*(-|–|to|thru|through)\s*$/i.test(t.slice(d.at + d.len, next.at));
    cursor = d.at + d.len;
    if (isRange && (!kw || /hold|^start|restart|resum/.test(kw.k) || !/renew|provided|kick/.test(kw.k))) {
      holds.push({ start: d.ms, end: next.ms, reason: clause(d.at) }); cursor = next.at + next.len; i++; continue;
    }
    if (!kw) continue;
    if (/hold/.test(kw.k)) holds.push({ start: d.ms, end: null, reason: clause(d.at) });
    else if (/restart|resum/.test(kw.k)) { const open = [...holds].reverse().find(h => h.end == null && h.start < d.ms); if (open) open.end = d.ms; }
    else if (/^renew/.test(kw.k)) events.push({ type: "renew", ms: d.ms, months: renewMonths(kw.at) });
    else events.push({ type: "start", ms: d.ms });
  }
  [...t.slice(cursor).matchAll(KW_RE)].filter(m => /^renew/i.test(m[1])).forEach(m => events.push({ type: "renew", ms: null, months: renewMonths(cursor + m.index) }));
  if (!events.length) return { blocks: [], holds };
  // first block: "PROVIDED/kicked off <date>" or the CURRENT KICKOFF column
  const firstKw = t.search(KW_RE);
  const baseMonths = monthsIn(progText) || monthsIn(firstKw > 0 ? t.slice(0, firstKw) : t.slice(0, 30));
  const blocks = [];
  const startEv = events.find(e => e.type === "start");
  const s0 = startEv ? startEv.ms : kickMs;
  if (s0 != null) blocks.push({ start: s0, end: baseMonths ? addMonths(s0, baseMonths) : null, program: baseMonths ? `${baseMonths} mo` : "" });
  for (const e of events.filter(x => x.type === "renew")) {
    const prev = blocks[blocks.length - 1];
    let start = e.ms;
    if (prev?.end != null && (start == null || start <= prev.end + 30 * DAY)) start = prev.end;
    if (start == null) continue; // undated renewal with nothing to follow on from
    blocks.push({ start, end: e.months ? addMonths(start, e.months) : null, program: e.months ? `renewed ${e.months} mo` : "renewed", kindHint: "renewal" });
  }
  const last = blocks[blocks.length - 1];
  // The row's end date closes the last block when it fits it (holds /
  // extensions push it out a few months at most); otherwise it's its own block.
  let rowEndUsed = false;
  if (last && rowEndMs != null && rowEndMs > last.start && (last.end == null || Math.abs(rowEndMs - last.end) <= 120 * DAY)) { last.end = rowEndMs; rowEndUsed = true; }
  return { blocks, holds, rowEndUsed };
}

const books = {};
async function loadAll() {
  // 1. EMAIL LISTS -- BUYERS tabs
  for (const t of await readBook("1SQPcRayDql4Fe4BJ5kcHUczMzJGCocy6jAblt3hPplI", n => n === "ONLINE BUYERS" || n === "GYM BUYERS")) {
    const hdr = (t.values[0] || []).map(h => String(h).trim().toLowerCase());
    const ci = { first: hdrIdx(hdr, "first name"), last: hdrIdx(hdr, "last name"), start: hdrIdx(hdr, "start date"), end: hdrIdx(hdr, "end date"), status: hdrIdx(hdr, "status"), email: hdrIdx(hdr, "email"), phone: hdrIdx(hdr, "phone"), program: hdrIdx(hdr, "program") };
    t.values.slice(1).forEach((r, i) => add({ srcName: t.title, src: `${t.title} row ${i + 2}`, prio: 2, type: "block", programType: t.title.startsWith("GYM") ? "gym" : "online",
      first: cell(r, ci.first), last: cell(r, ci.last), email: cell(r, ci.email), phone: cell(r, ci.phone), program: cell(r, ci.program),
      start: parseSheetDateMs(cell(r, ci.start)), end: parseSheetDateMs(cell(r, ci.end)), note: cell(r, ci.status) }));
  }
  // CALLS TRACKING
  for (const t of await readBook("1ue2wI4Nm5StnRhOSCYvMCjwiDMgqnWOuifGWbUQB92w", n => /^(ONLINE|GYM)( RENEWALS & PAYOFFS| TRAVEL)?$/.test(n))) {
    const hdr = (t.values[0] || []).map(h => String(h).trim().toLowerCase());
    const ci = { first: hdrIdx(hdr, "first", "first name"), last: hdrIdx(hdr, "last", "last name"), email: hdrIdx(hdr, "email"), phone: hdrIdx(hdr, "phone"), start: hdrIdx(hdr, "start date"), end: hdrIdx(hdr, "end date"), date: hdrIdx(hdr, "date"), amount: hdrIdx(hdr, "amount"), program: hdrIdx(hdr, "program type", "program") };
    const pt = t.title.startsWith("GYM") ? "gym" : "online";
    const type = /TRAVEL/.test(t.title) ? "travel" : /RENEWALS/.test(t.title) ? "payment" : "block";
    t.values.slice(1).forEach((r, i) => {
      const f = { srcName: `CALLS TRACKING ${t.title}`, src: `CALLS TRACKING ${t.title} row ${i + 2}`, prio: 3, type, programType: pt,
        first: cell(r, ci.first), last: cell(r, ci.last), email: cell(r, ci.email), phone: cell(r, ci.phone), program: ci.program >= 0 ? cell(r, ci.program) : "",
        start: parseSheetDateMs(cell(r, ci.start)), end: parseSheetDateMs(cell(r, ci.end)), amount: cell(r, ci.amount) };
      if (type !== "block") { f.date = parseSheetDateMs(cell(r, ci.date)); if (f.start != null && f.end != null && type === "payment") f.type = "block", f.kindHint = "renewal"; }
      add(f);
    });
  }
  // Coach caseload tabs (current + old copies + hidden) in 3. CHECKINS ONLINE,
  // Client Status and its Working Copy; RENEWAL STATUS in both Client Status books.
  for (const [bookId, bookLabel] of [["1AQTUQ2c5wbSLWj0LlhKzz11XJtcJb9WfujD3c0xkso0", "3. CHECKINS ONLINE"], ["1FDttRSDU5-X-_qFdtv65eY62cfhqX3ftIKm_EpK1Ir4", "Client Status"], ["1jY0aC6wu_-zoCCsKwGPY_4d2PEDWRGY-K6x3VvJAdXY", "Working Copy of Client Status"]])
  for (const t of await readBook(bookId)) {
    const h0 = (t.values[0] || []).map(h => String(h).replace(/\s+/g, " ").trim().toUpperCase());
    if (t.title === "RENEWAL STATUS") { renewalStatus(t, bookLabel); continue; }
    if (/^HOLDS START/.test(h0[7] || "")) {
      t.values.slice(1).forEach((r, i) => {
        const first = cell(r, 0), last = cell(r, 1);
        if (!first || !last || /KICKOFF/i.test(cell(r, 5))) return;
        const kick = parseSheetDateMs(cell(r, 5)), c7 = cell(r, 7), endTxt = cell(r, 9);
        // a program typed into the HOLDS column ("4 months regular - CUSTOM") is the program
        const prog = cell(r, 6) || (!datesIn(c7).length && monthsIn(c7) ? c7 : "");
        const endDates = datesIn(endTxt);
        const end = endDates.length ? endDates[0].ms : null;
        const after = endDates.length ? endTxt.slice(endDates[0].at + endDates[0].len) : "";
        const renewedMonths = /\+/.test(after) ? monthsIn(after) : null;
        const src = `${bookLabel} ${t.title} row ${i + 2}`;
        const base = { src, prio: 4, programType: "online", first, last, noMedia: /NO MEDIA/i.test(prog + " " + c7) };
        const j = parseJournal(c7, cell(r, 6), kick, end);
        if (j.blocks.length && (j.rowEndUsed || end == null)) {
          j.blocks.forEach((b, k) => add({ ...base, srcName: `${bookLabel} journal`, type: "block", start: b.start, end: b.end, program: b.program, kindHint: b.kindHint,
            ...(k === j.blocks.length - 1 && renewedMonths ? { renewedMonths, renewedProgram: after.replace(/^[\s+]+/, "").trim() } : {}) }));
        } else {
          j.blocks.forEach(b => add({ ...base, srcName: `${bookLabel} journal`, type: "block", start: b.start, end: b.end, program: b.program, kindHint: b.kindHint }));
          // The current tabs keep the ORIGINAL kickoff while the end date already
          // includes later renewals (kickoff 3/24/24, "1 year reg", ends 3/24/26 =
          // two 1-year blocks). Split into program-length blocks, the later ones
          // marked estimated; the last one ends on the sheet's end date.
          const pm = monthsIn(prog);
          if (kick != null && end != null && pm && end - kick > (pm + 3) * 30.44 * DAY) {
            const n = Math.max(2, Math.round((end - kick) / (pm * 30.44 * DAY)));
            let s = kick;
            for (let k = 0; k < n; k++) {
              const e = k === n - 1 ? end : addMonths(s, pm);
              add({ ...base, srcName: `${bookLabel} ${t.title} (split)`, type: "block", start: s, end: e, program: prog.replace(/\s*-\s*NO MEDIA/i, "").trim(), estimated: k > 0, kindHint: k > 0 ? "renewal" : undefined,
                ...(k === n - 1 && renewedMonths ? { renewedMonths, renewedProgram: after.replace(/^[\s+]+/, "").trim() } : {}) });
              s = e;
            }
          } else
          add({ ...base, srcName: `${bookLabel} ${t.title}`, programMonths: monthsIn(prog), type: "block", program: prog.replace(/\s*-\s*NO MEDIA/i, "").trim(),
            start: kick, end, renewedMonths, renewedProgram: renewedMonths ? after.replace(/^[\s+]+/, "").trim() : "", extensions: cell(r, 8) });
        }
        for (const h of j.holds) add({ ...base, srcName: `${bookLabel} holds`, type: "hold", start: h.start, end: h.end, note: h.reason });
      });
    } else if (t.title === "FEB 2022" && bookLabel === "3. CHECKINS ONLINE") {
      const hi = t.values.findIndex(r => r.some(c => /FIRST NAME/i.test(c)));
      t.values.slice(hi + 1).forEach((r, i) => add({ srcName: "CHECKINS FEB 2022", src: `3. CHECKINS ONLINE FEB 2022 row ${hi + i + 2}`, prio: 4, type: "block", programType: "online",
        first: cell(r, 1), last: cell(r, 2), start: parseSheetDateMs(cell(r, 4)), end: parseSheetDateMs(cell(r, 5)) }));
    }
  }
  // HOLDS, BIRTHDAYS & RENEWELS
  for (const t of await readBook("1M8X31PqhW10RNvmrA10NSdZzWmNlH88Az09eZ3_u4g4")) {
    if (t.title === "Online" || t.title === "Gym") {
      t.values.slice(1).forEach((r, i) => {
        const start = parseSheetDateMs(cell(r, 2)), months = monthsIn(cell(r, 4));
        add({ srcName: `HOLDS-BDAYS ${t.title}`, src: `HOLDS, BIRTHDAYS & RENEWELS ${t.title} row ${i + 2}`, prio: 5, type: "block", programType: t.title.toLowerCase(),
          first: cell(r, 0), last: cell(r, 1), start, end: start != null && months ? addMonths(start, months) : null, program: cell(r, 4) });
      });
    } else if (/^HOLD/i.test(t.title)) {
      t.values.slice(1).forEach((r, i) => {
        for (const [off, pt] of [[0, "online"], [6, "gym"]]) {
          const first = cell(r, off), last = cell(r, off + 1);
          if (!first) continue;
          const src = `HOLDS, BIRTHDAYS & RENEWELS HOLD's row ${i + 2}`;
          const s = parseSheetDateMs(cell(r, off + 2)), e = parseSheetDateMs(cell(r, off + 3));
          if (s != null || e != null) add({ srcName: "HOLDS-BDAYS HOLD's", src, prio: 5, type: "block", programType: pt, first, last, start: s, end: e });
          const hs = parseSheetDateMs(cell(r, off + 4)), he = parseSheetDateMs(cell(r, off + 5));
          if (hs != null) add({ srcName: "HOLDS-BDAYS HOLD's holds", src, prio: 5, type: "hold", programType: pt, first, last, start: hs, end: he });
        }
      });
    }
  }
  await loadRenewals2021();
}
function renewalStatus(t, bookLabel) {
  {
    const hdr = (t.values[0] || []).map(h => String(h).trim().toLowerCase());
    const ci = { name: hdrIdx(hdr, "name"), end: hdrIdx(hdr, "end date"), paid: hdrIdx(hdr, "date paid"), orig: hdrIdx(hdr, "original program"), ren: hdrIdx(hdr, "renewed program"), rstart: hdrIdx(hdr, "renew start date"), notes: hdrIdx(hdr, "notes") };
    t.values.slice(1).forEach((r, i) => {
      const full = cell(r, ci.name); if (!full) return;
      const sp = full.split(" "); const first = sp.shift(), last = sp.join(" ");
      const end = parseSheetDateMs(cell(r, ci.end)), rstart = parseSheetDateMs(cell(r, ci.rstart)) ?? (cell(r, ci.ren) ? end : null);
      const months = monthsIn(cell(r, ci.ren));
      const src = `${bookLabel} RENEWAL STATUS row ${i + 2}`;
      if (end != null) add({ srcName: "CLIENT STATUS end", src, prio: 6, type: "block", programType: "online", first, last, start: null, end, program: cell(r, ci.orig) });
      if (rstart != null && cell(r, ci.ren)) add({ srcName: "CLIENT STATUS renewed", src, prio: 6, type: "block", kindHint: "renewal", programType: "online", first, last, start: rstart, end: months ? addMonths(rstart, months) : null, program: cell(r, ci.ren), paidOn: cell(r, ci.paid) });
    });
  }
}
async function loadRenewals2021() {
  // 3. RENEWALS (sh CMO) -- 2021, no header: FIRST, LAST, renewal date
  for (const t of await readBook("1cASpNfPos6AG5uSsG8sWmNcHgPqB0TSUpSPhi2i8XRk", n => n === "GYM" || n === "ONLINE")) {
    t.values.forEach((r, i) => add({ srcName: `2021 RENEWALS ${t.title}`, src: `3. RENEWALS (sh CMO) ${t.title} row ${i + 1}`, prio: 7, type: "block", kindHint: "renewal", programType: t.title.toLowerCase(),
      first: cell(r, 0), last: cell(r, 1), start: parseSheetDateMs(cell(r, 2)), end: null }));
  }
}

// ── contacts ─────────────────────────────────────────────────────────────
const nameKey = (f, l) => `${String(f || "").toLowerCase().replace(/[^a-zÀ-ɏ' -]/g, "").replace(/\s+/g, " ").trim()}|${String(l || "").toLowerCase().replace(/[^a-zÀ-ɏ' -]/g, "").replace(/\s+/g, " ").trim()}`;
const STUDENT_STATUS = /ENROLL|HOLD|COMPLET|ALUM|RENEW|STUDENT|GRAD|EXPIR|CANCEL|REFUND|PAST|FORMER|FINISH|PAUSE|TRAVEL/i;
function isStudent(c, endFieldId) {
  const cf = c.customFields || {};
  return (Array.isArray(c.enrollmentHistory) && c.enrollmentHistory.length) || !!cf[endFieldId] || !!cf.enrollEndDate || STUDENT_STATUS.test(String(c.status || ""));
}

function buildHistory(c, myFacts) {
  const blocks = [], holds = [], extras = [];
  for (const f of myFacts) {
    if (f.type === "hold") { if (f.start != null && plausibleStart(f.start)) holds.push(f); continue; }
    if (f.type === "travel" || f.type === "payment") { extras.push(f); continue; }
    let { start, end } = f;
    if (start != null && !plausibleStart(start)) start = null;
    if (end != null && !plausibleEnd(end)) end = null;
    if (start != null && end != null && end <= start) end = null; // typo'd end (e.g. a 2/9/2023 -> 2/9/2023 row)
    if (start == null && end == null) continue;
    // No kickoff on the row but the program length is known: start = end - length (shown as estimated).
    let estimated = !!f.estimated;
    if (start == null && end != null && f.programMonths) { start = addMonths(end, -f.programMonths); estimated = true; }
    blocks.push({ ...f, start, end, estimated });
    // "6/5/26 + 1 yr mod" on a coach tab = already renewed for the next block
    if (f.renewedMonths && end != null) blocks.push({ ...f, src: f.src + " (+renewal)", kindHint: "renewal", start: end, end: addMonths(end, f.renewedMonths), program: f.renewedProgram, renewedMonths: null });
  }
  const key = b => b.start ?? (b.end != null ? b.end - 120 * DAY : 0);
  blocks.sort((a, b) => key(a) - key(b) || a.prio - b.prio);
  // Same block listed in several places: starts within 45 days of each other
  // (or, with no start, ends within 45 days). Most trusted source's start
  // wins; the LATEST end wins (holds / extensions push the end out).
  const merged = [];
  for (const b of blocks) {
    const same = merged.find(m =>
      (m.start != null && b.start != null && Math.abs(m.start - b.start) <= 45 * DAY && (m.end == null || b.end == null || Math.abs(m.end - b.end) <= 75 * DAY)) ||
      ((m.start == null || b.start == null) && m.end != null && b.end != null && Math.abs(m.end - b.end) <= 45 * DAY));
    if (!same) { merged.push({ ...b, srcs: [b.src] }); continue; }
    same.srcs.push(b.src);
    if (b.start != null && (same.start == null || (same.estimated && !b.estimated) || (b.prio < same.prio && !b.estimated))) { same.start = b.start; same.estimated = b.estimated; }
    if (b.end != null && (same.end == null || b.end > same.end)) same.end = b.end;
    if (!same.program && b.program) same.program = b.program;
    if (!same.amount && b.amount) same.amount = b.amount;
    if (b.prio < same.prio) { same.prio = b.prio; same.programType = b.programType || same.programType; }
    if (b.kindHint === "renewal") same.kindHint = "renewal";
  }
  merged.sort((a, b) => key(a) - key(b));
  // Overlaps: a block starting well inside the one before it but running past
  // it is the next block (its start was the renewal / payment date) -- it
  // begins when the one before ends. One wholly inside the one before is that
  // same term again.
  for (let i = 1; i < merged.length; i++) {
    const p = merged[i - 1], b = merged[i];
    if (p.end == null || b.start == null || b.start >= p.end - 45 * DAY) continue;
    if (b.end != null && b.end > p.end + 45 * DAY) { b.start = p.end; b.estimated = false; }
    else { p.srcs.push(...b.srcs); if (!p.amount && b.amount) p.amount = b.amount; merged.splice(i, 1); i--; }
  }
  // An end-only row whose end falls inside a known block is that block.
  for (let i = merged.length - 1; i >= 0; i--) {
    const x = merged[i];
    if (x.start != null || x.end == null) continue;
    const host = merged.find(m => m !== x && m.start != null && m.start <= x.end && (m.end == null || x.end <= m.end + 45 * DAY));
    if (host) { host.srcs.push(...x.srcs); merged.splice(i, 1); continue; }
    // ...or a later end for the block right before it (holds / extensions)
    const prev = merged.filter(m => m !== x && m.start != null && m.end != null && m.end < x.end).sort((a, b) => b.end - a.end)[0];
    if (prev && x.end - prev.end <= 8 * 30.44 * DAY && !merged.some(m => m !== x && m.start != null && m.start > prev.start && m.start < x.end && m !== prev)) { prev.end = x.end; prev.srcs.push(...x.srcs); merged.splice(i, 1); }
  }
  // Renewal / payoff payments: the amount goes on the block that starts
  // within 60 days of the payment; otherwise it's its own line.
  const entries = [];
  for (const p of extras) {
    if (p.type === "payment" && p.date != null) {
      const blk = merged.find(m => m.start != null && Math.abs(m.start - p.date) <= 60 * DAY && m !== merged[0]);
      if (blk && !blk.amount) { blk.amount = p.amount; blk.srcs.push(p.src); continue; }
    }
    const d = p.date ?? p.start;
    if (d == null) continue;
    entries.push({ kind: p.type === "travel" ? "travel" : "payment", programType: p.programType, start: isoOf(d), end: p.type === "travel" && p.end != null ? isoOf(p.end) : "", amount: p.amount || "", source: "tracker", sheetRow: p.src });
  }
  merged.forEach((b, i) => entries.push({
    kind: i === 0 ? "enrollment" : "renewal", programType: b.programType || "", program: b.program || "",
    start: b.start != null ? isoOf(b.start) : "", end: b.end != null ? isoOf(b.end) : "", amount: b.amount || "", ...(b.estimated ? { startEstimated: true } : {}),
    source: b.srcs.some(s => /BUYERS/.test(s)) ? "sheet" : "tracker", sheetRow: [...new Set(b.srcs)].join("; "),
  }));
  // Holds: dedupe (same start within 7 days)
  const hs = [];
  for (const h of holds.sort((a, b) => a.start - b.start)) {
    const same = hs.find(x => Math.abs(x.start - h.start) <= 7 * DAY);
    if (same) { if (h.end != null && (same.end == null || h.end > same.end)) same.end = h.end; if (!same.note && h.note) same.note = h.note; continue; }
    hs.push({ ...h });
  }
  for (const h of hs) entries.push({ kind: "hold", programType: h.programType || "", start: isoOf(h.start), end: h.end != null ? isoOf(h.end) : "", reason: h.note || "", source: "tracker", sheetRow: h.src });
  // Popup-recorded entries are kept; a popup term wins over the sheet copy of it.
  const sortMs = e => parseSheetDateMs(e.start) ?? parseSheetDateMs(e.end) ?? 0;
  const kept = (Array.isArray(c.enrollmentHistory) ? c.enrollmentHistory : []).filter(e => e.source === "popup");
  const keptEnds = kept.map(k => parseSheetDateMs(k.end)).filter(x => x != null);
  const fromSheets = entries.filter(s => !(s.kind === "enrollment" || s.kind === "renewal") || !keptEnds.some(k => s.end && Math.abs(k - parseSheetDateMs(s.end)) <= 45 * DAY));
  const all = [...fromSheets, ...kept].sort((a, b) => sortMs(a) - sortMs(b));
  // First block = the enrollment, every later block a renewal (popup entries keep their own kind).
  let seen = false;
  for (const e of all) if (e.kind === "enrollment" || e.kind === "renewal") { if (e.source !== "popup") e.kind = seen ? "renewal" : "enrollment"; seen = true; }
  const latestEnd = Math.max(...all.filter(e => e.kind === "enrollment" || e.kind === "renewal").map(e => parseSheetDateMs(e.end) ?? -1), -1);
  const latestBlock = all.filter(e => (e.kind === "enrollment" || e.kind === "renewal") && parseSheetDateMs(e.end) === latestEnd).pop();
  return { history: all, latestEnd: latestEnd > 0 ? latestEnd : null, latestStart: latestBlock ? parseSheetDateMs(latestBlock.start) : null };
}

// ── main ─────────────────────────────────────────────────────────────────
const t0 = Date.now();
await loadAll();
console.log(`source rows: ${facts.length} ->`, JSON.stringify(srcCounts));
const defs = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "crm_custom_fields.json"), "utf8")).filter(d => d.entityType === "contact");
const ids = { start: defs.find(d => String(d.label).trim().toUpperCase() === "START DATE")?.id, end: defs.find(d => String(d.label).trim().toUpperCase() === "END DATE")?.id };
if (!ids.start || !ids.end) { console.error("START DATE / END DATE contact fields not found"); process.exit(1); }

const { patchContactsPg, closeContactsPg } = await import(pathToFileURL(path.join(import.meta.dirname, "contacts_pg.mjs")).href);
const { contactsPool, rowToContact } = await import(pathToFileURL(path.join(APP_DIR, "contacts_db.js")).href);
const emails = [...new Set(facts.map(f => f.email).filter(Boolean))];
const phones = [...new Set(facts.map(f => f.phone).filter(p => p.length === 10))];
const names = [...new Set(facts.map(f => nameKey(f.first, f.last)).filter(k => !/^\||\|$/.test(k)))];
const contacts = (await contactsPool.query(
  `SELECT * FROM contacts WHERE lower(email) = ANY($1)
     OR right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ANY($2)
     OR (lower(regexp_replace(trim(coalesce(first, '')), '\\s+', ' ', 'g')) || '|' || lower(regexp_replace(trim(coalesce(last, '')), '\\s+', ' ', 'g'))) = ANY($3)
     OR lower(regexp_replace(coalesce(last, ''), '[^A-Za-z]', '', 'g')) = ANY($4)`,
  [emails, phones, names.map(k => k.replace(/[^a-zÀ-ɏ' |-]/g, "")), [...new Set(facts.filter(f => !f.email || true).map(f => String(f.last || "").toLowerCase().replace(/[^a-z]/g, "")).filter(x => x.length >= 3))]]
)).rows.map(rowToContact);
console.log(`contacts loaded: ${contacts.length}`);
const byEmail = new Map(), byPhone = new Map(), byName = new Map(), byId = new Map();
for (const c of contacts) {
  byId.set(c.id, c);
  const em = String(c.email || "").trim().toLowerCase(), ph = digits10(c.phone), nk = nameKey(c.first, c.last);
  if (em) (byEmail.get(em) || byEmail.set(em, []).get(em)).push(c);
  if (ph.length === 10) (byPhone.get(ph) || byPhone.set(ph, []).get(ph)).push(c);
  (byName.get(nk) || byName.set(nk, []).get(nk)).push(c);
}
// Nicknames: "Doug" on a coach tab is "Douglas" in the CRM.
const NICK = { mike: "michael", mikey: "michael", bob: "robert", rob: "robert", bobby: "robert", bill: "william", will: "william", billy: "william", liz: "elizabeth", beth: "elizabeth", jim: "james", jimmy: "james", joe: "joseph", joey: "joseph", dick: "richard", rick: "richard", rich: "richard", tom: "thomas", tony: "anthony", kate: "katherine", katie: "katherine", kathy: "katherine", jen: "jennifer", jenny: "jennifer", chris: "christopher", nick: "nicholas", steve: "steven", dave: "david", dan: "daniel", danny: "daniel", ben: "benjamin", sam: "samuel", alex: "alexander", andy: "andrew", drew: "andrew", greg: "gregory", jeff: "jeffrey", matt: "matthew", pat: "patrick", tim: "timothy", ted: "edward", ed: "edward", eddie: "edward", sue: "susan", peggy: "margaret", meg: "margaret", jon: "jonathan", ron: "ronald", don: "donald", ken: "kenneth", larry: "lawrence", jerry: "gerald", gabe: "gabriel", zach: "zachary", zack: "zachary", vicky: "victoria", tori: "victoria", becky: "rebecca", abby: "abigail", mandy: "amanda", cindy: "cynthia", deb: "deborah", debbie: "deborah", pam: "pamela", val: "valerie", fred: "frederick", hank: "henry", harry: "henry", jack: "john", johnny: "john", lou: "louis", nate: "nathan", phil: "phillip", ray: "raymond", walt: "walter", wes: "wesley", stu: "stuart" };
const firstSame = (a, b) => { a = String(a || "").toLowerCase().trim().split(" ")[0]; b = String(b || "").toLowerCase().trim().split(" ")[0]; if (!a || !b) return false; if (a === b) return true; const na = NICK[a] || a, nb = NICK[b] || b; return na === nb || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))); };
const lastKey = l => String(l || "").toLowerCase().replace(/[^a-zÀ-ɏ]/g, "");
const byLast = new Map();
for (const c of contacts) { const lk = lastKey(c.last); if (lk) (byLast.get(lk) || byLast.set(lk, []).get(lk)).push(c); }
const fn3 = x => String(x || "").trim().toLowerCase().slice(0, 3);
const factsById = new Map(), unmatched = new Map(), ambiguous = new Map(), matchedBy = { email: 0, phone: 0, name: 0, nick: 0 };
// Contacts the BUYERS / CALLS TRACKING rows matched by email/phone count as
// students for the name pass even when their status says otherwise.
const strongIds = new Set();
const pending = [];
for (const f of facts) {
  let hits = f.email ? byEmail.get(f.email) : null, by = "email";
  if (hits?.length > 1 && f.first) { const named = hits.filter(c => fn3(c.first) === fn3(f.first)); if (named.length) hits = named; }
  if (!hits?.length && f.phone.length === 10) { const ph = byPhone.get(f.phone); if (ph?.length === 1) { hits = ph; by = "phone"; } }
  if (hits?.length) { matchedBy[by]++; for (const c of hits) { strongIds.add(c.id); (factsById.get(c.id) || factsById.set(c.id, []).get(c.id)).push(f); } }
  else pending.push(f);
}
for (const f of pending) {
  const nk = nameKey(f.first, f.last), label = `${f.first} ${f.last}`.trim();
  const all = (byName.get(nk) || []);
  let students = all.filter(c => strongIds.has(c.id) || isStudent(c, ids.end));
  if (!students.length) { students = (byLast.get(lastKey(f.last)) || []).filter(c => firstSame(c.first, f.first) && (strongIds.has(c.id) || isStudent(c, ids.end))); if (students.length === 1) matchedBy.nick++; }
  if (students.length === 1) { matchedBy.name++; (factsById.get(students[0].id) || factsById.set(students[0].id, []).get(students[0].id)).push(f); continue; }
  const bucket = students.length > 1 ? ambiguous : unmatched;
  const e = bucket.get(nk) || bucket.set(nk, { name: label, rows: [], contacts: students.length > 1 ? students.map(c => `${c.first} ${c.last} <${c.status || "-"}> ${c.id}`) : all.map(c => `${c.first} ${c.last} <${c.status || "-"}> (not a student)`) }).get(nk);
  e.rows.push(f.src);
}

const changes = [];
let endFixes = 0;
for (const [id, myFacts] of factsById) {
  const c = byId.get(id);
  const { history, latestEnd, latestStart } = buildHistory(c, myFacts);
  const cf = c.customFields || {};
  const curEnd = parseSheetDateMs(cf[ids.end]);
  const cfPatch = {};
  // The HOLD popup already moved this person's end date: leave it.
  if (latestEnd != null && (curEnd == null || latestEnd > curEnd + 2 * DAY) && String(c.status || "").toUpperCase() !== "ON HOLD") {
    cfPatch[ids.end] = isoOf(latestEnd);
    if (latestStart != null) cfPatch[ids.start] = isoOf(latestStart);
    endFixes++;
  }
  const histChanged = JSON.stringify(history) !== JSON.stringify(c.enrollmentHistory || []);
  if (!histChanged && !Object.keys(cfPatch).length) continue;
  changes.push({ id, name: `${c.first || ""} ${c.last || ""}`.trim(), status: c.status, history, cfPatch, fromEnd: cf[ids.end] || "", histChanged });
}

const blocksOf = h => h.filter(e => e.kind === "enrollment" || e.kind === "renewal").length;
console.log(`matched contacts ${factsById.size} (rows by email ${matchedBy.email}, phone ${matchedBy.phone}, unique student name ${matchedBy.name}, of which nickname/short first name ${matchedBy.nick})`);
console.log(`to update ${changes.length} | with 2+ blocks ${changes.filter(c => blocksOf(c.history) > 1).length} | with holds ${changes.filter(c => c.history.some(e => e.kind === "hold")).length} | END DATE moved later ${endFixes}`);
console.log(`names not matched (no student contact with that exact name) ${unmatched.size} | ambiguous names (2+ students) ${ambiguous.size}`);
{
  const bl = changes.flatMap(c => c.history.filter(e => e.kind === "enrollment" || e.kind === "renewal"));
  const len = e => (parseSheetDateMs(e.end) - parseSheetDateMs(e.start)) / (30.44 * DAY);
  console.log(`blocks ${bl.length} | no start ${bl.filter(e => !e.start).length} | no end ${bl.filter(e => !e.end).length} | over 15 months ${bl.filter(e => e.start && e.end && len(e) > 15).length} | estimated start ${bl.filter(e => e.startEstimated).length}`);
}
const show = ch => `${ch.name} <${ch.status}> END ${ch.fromEnd || "-"}${ch.cfPatch[ids.end] ? " => " + ch.cfPatch[ids.end] : ""}\n    ` + ch.history.map(e => `${e.kind} ${e.start || "?"}->${e.end || "?"}${e.amount ? " $" + e.amount : ""}${e.program ? " [" + e.program + "]" : ""}${e.reason ? " (" + e.reason + ")" : ""}`).join("\n    ");
if (WHO) {
  for (const ch of changes.filter(c => WHO.split(",").some(w => c.name.toLowerCase().includes(w.trim())))) { console.log(show(ch)); console.log("    sources:", JSON.stringify(ch.history.map(e => e.sheetRow))); }
  for (const [k, v] of [...unmatched, ...ambiguous]) if (WHO.split(",").some(w => v.name.toLowerCase().includes(w.trim()))) console.log("NOT MATCHED:", JSON.stringify(v));
}
if (!APPLY) {
  if (!WHO) {
    for (const ch of changes.filter(c => blocksOf(c.history) > 2 && c.history.some(e => e.kind === "hold")).slice(0, 6)) console.log(show(ch));
    console.log("ambiguous sample:", JSON.stringify([...ambiguous.values()].slice(0, 8)));
    console.log("unmatched sample:", JSON.stringify([...unmatched.values()].slice(0, 15).map(u => `${u.name} (${u.rows.length} rows; ${u.contacts.length ? u.contacts.join(" / ") : "no contact by that name"})`)));
  }
  fs.writeFileSync(REPORT.replace(".json", ".dryrun.json"), JSON.stringify({ ranAt: new Date().toISOString(), srcCounts, matched: factsById.size, changes: changes.map(c => ({ id: c.id, name: c.name, status: c.status, fromEnd: c.fromEnd, cfPatch: c.cfPatch, history: c.history })), unmatched: [...unmatched.values()], ambiguous: [...ambiguous.values()] }, null, 1));
  console.log("DRY RUN -- nothing written.");
  await closeContactsPg(); process.exit(0);
}
let edited = [];
const now = new Date().toISOString();
for (let i = 0; i < changes.length; i += 200) {
  const chunk = changes.slice(i, i + 200);
  edited = edited.concat(await patchContactsPg(chunk.map(ch => ({ id: ch.id, extra: { enrollmentHistory: ch.history }, ...(Object.keys(ch.cfPatch).length ? { customFields: ch.cfPatch } : {}), set: { updated_at: now } }))));
}
console.log(`postgres updated: ${edited.length} contacts (app notified)`);
try {
  const sq = await import(pathToFileURL(path.join(APP_DIR, "sqlite_inbox.js")).href);
  for (const c of edited) sq.syncContactFields(c.id, c);
  console.log(`sqlite synced for ${edited.length} contacts`);
} catch (e) { console.error("sqlite sync failed:", e.message); }
fs.writeFileSync(REPORT, JSON.stringify({ ranAt: now, srcCounts, matched: factsById.size, updated: edited.length, endDateMovedLater: endFixes,
  changes: changes.map(c => ({ id: c.id, name: c.name, fromEnd: c.fromEnd, cfPatch: c.cfPatch, blocks: blocksOf(c.history) })), unmatched: [...unmatched.values()], ambiguous: [...ambiguous.values()] }, null, 1));
console.log(`done in ${Date.now() - t0}ms -- report: ${REPORT}`);
await closeContactsPg();
process.exit(0);
