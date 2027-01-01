import { statusMatches, statusRefsToIds, builtInStatus, statusLabel } from "./refs.js";
import { randomUUID, randomBytes } from "crypto";
import { notifyAppStatus, notifyAppEnrolled } from "./app_status_bridge.js";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { matchesSegment, findContactMatch, applyAdvancingStatus } from "./segments_shared.js";
import { getAllContacts, createContact, updateContactByField, getContactsMapByIds, findContactMatchDb, findContactCandidatesDb } from "./contacts_db.js";
import { AUTOMATIONS_FILE, enrollContact, checkAutomationGoal, dripClock, dripAllowedSoFar } from "./automations_backend.js";
import { WORKFLOWS_FILE, WF_ENROLLMENTS_FILE, enrollContactInWorkflow, checkConversionGoal } from "./workflows_backend.js";
import { completeActiveEnrollments } from "./automation_enrollments_db.js";
import { pushConversionEvent } from "./conversions_backend.js";
import { syncContactFields, getContactByIdFast } from "./sqlite_inbox.js";
import { sendEmail } from "./email_backend.js";
import { acConfigured, fetchAcListsForPicker, fetchAcAutomationsForPicker, fetchAcCustomFieldsForPicker, pushContactToAc, syncContactToAc } from "./import_backend.js";
import { claimByIdentity, getAdCaptureByIdentity } from "./tracking_backend.js";
import { normalizePhoneForCapture } from "./phone_util.js";
import { applyStatusOptOut, liftBlacklist, BLACKLIST_STATUS_LABEL } from "./compliance_backend.js";
import { afterBlacklistLift } from "./blacklist_restore.js";
import { clearOptOutsOnOptIn } from "./optin_on_engagement.js";
import { fetchChannelFeed, addVideoToPlaylist } from "./youtube_backend.js";
import { addPeopleToAudience, endWindowAndTrim, normPhone } from "./facebook_backend.js";
import { getBookingById, cancelBookingById, applicationFromBooking, findApplicationOnFile, attachApplicationToBooking, applicationLinkFor, applicationText } from "./scheduling_backend.js";
import { getContactMessages } from "./message_index.js";
import { describeContactClick, describeAdClick } from "./contact_clicks.js";
import { sendSms } from "./sms_backend.js";
import { lowTicketText, lowTicketMarkOn, setLowTicketMark, noticeSubjects, markSubject } from "./low_ticket.js";
import { timingSafeEqual } from "crypto";

export const FLOWS_FILE = "crm_flows.json";
export const RUNS_FILE = "crm_flow_runs.json";
const OLD_WEBHOOK_CONFIGS_FILE = "crm_webhook_configs.json"; // retired UI, migrated below

export const TRIGGER_TYPES = ["webhook", "form_submitted", "form_abandoned", "booking_created", "youtube_new_video", "status_changed", "product_purchased", "product_checkout_abandoned", "product_refunded", "product_half_refunded", "level_up"];
export const STEP_TYPES = [
  "filter", "if_then", "delay", "google_sheet", "sheet_upsert",
  "enroll_automation", "enroll_workflow", "unenroll_automation", "unenroll_workflow", "add_update_contact", "send_email",
  "add_tag", "remove_tag", "add_to_list", "remove_from_list", "send_conversion_event", "add_to_ac", "add_update_contact_ac",
  "youtube_add_to_playlist", "drip", "fb_audience_add", "fb_audience_remove", "cancel_if_no_engagement",
  "start_flow",
  // "8 CERTIFICATE" (Lee, 2026-11-21): level_check = is the level still up
  // after the wait (YES) or did the coach put it back (NO);
  // post_certificate_app = make the certificate + post it in their app group
  // (its link lands in {{payload.certificateUrl}}); send_sms = text/MMS.
  "level_check", "post_certificate_app", "send_sms",
  // level_discount = the level-up clothing discount card (code/percent/store
  // link set on the step) -> {{payload.discountCode}}, {{payload.discountPercent}},
  // {{payload.storeUrl}}, {{payload.discountImageUrl}}; posted in their app group too.
  "level_discount",
  // Staff-booked calls (Lee, 2026-11-30): find_application = attach the
  // lead's application on file to the booking (YES) or not found (NO, with
  // {{payload.Application Link}} ready to send); wait_for_application =
  // wait for them to fill it in (YES) or give up after the set time (NO).
  "find_application", "wait_for_application",
];
// Steps with two exits (yesStepId/noStepId) instead of one nextStepId.
// cancel_if_no_engagement: yes = kept (engaged), no = cancelled.
const BRANCH_STEP_TYPES = ["if_then", "cancel_if_no_engagement", "level_check", "find_application", "wait_for_application"];

// ── PRA app bridge for the level-up certificate steps ──
const PRA_APP_BASE = () => String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, "");
async function praAppPost(path, body) {
  const key = process.env.PRA_APP_BRIDGE_KEY;
  if (!key) throw new Error("PRA_APP_BRIDGE_KEY not set");
  const r = await fetch(PRA_APP_BASE() + path, { method: "POST", headers: { "Content-Type": "application/json", "x-pra-app-key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `PRA app ${r.status}`);
  return d;
}
// The event the app sent (or, for a builder test run, enough to fake one).
const levelEventBody = (payload) => ({ eventId: payload.eventId, test: !!payload.test, first: payload.first, last: payload.last, program: payload.program, category: payload.category, level: payload.to });
// A failed call to the app is retried (2 min apart, 5 tries) instead of
// dropping someone's certificate because the app was mid-deploy.
function retryAppStep(run, step, e) {
  const n = (run.appRetries?.[step.id] || 0) + 1;
  run.appRetries = { ...(run.appRetries || {}), [step.id]: n };
  run.history.push({ stepId: step.id, at: new Date().toISOString(), error: e.message, retry: n });
  console.error(`[flows] ${step.type} failed (try ${n})`, e.message);
  if (n >= 5) return false;
  run.history.pop(); // the step re-logs itself when it runs again
  run.waitUntil = new Date(Date.now() + 2 * 60000).toISOString();
  return true;
}

// send_email's Body is still just a flat string (not the block editor's
// real HTML) -- escape it like real text first, so nothing a lead typed
// into a form answer (or the literal text of the field itself) can inject
// markup, THEN convert the flow-builder's own **bold** markers (see
// flow-builder.html's toggleBoldSelection/insertQaPair -- its Bold button
// and the Body field's "insert as Q&A pair" token action both produce
// this marker, not real stored HTML) to real <b> tags, safe to do after
// escaping since escaping never touches `*` characters. Line breaks last,
// so paragraphs still read as paragraphs once it's wrapped in a single
// "text" block for sendEmail() (block_editor_shared.js just injects a
// text block's html raw).
function escapeHtmlForEmail(s) {
  return String(s || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\n/g, "<br>");
}

// Bounds any single external call (Sheets API, SES) a step makes -- without
// this, a stalled connection just hangs the awaiting advanceFlowRun call
// forever with no rejection to .catch(), silently wedging the ENTIRE run
// (and every step after it) in "active" limbo permanently. Confirmed live:
// several runs stuck mid-flow with no error logged anywhere, no way to tell
// something had gone wrong short of noticing they never completed.
// Sheet steps retry a transient Google failure (Lee, 2026-11-13: four
// enrollment rows were silently lost to "fetch failed" in one minute).
// Network errors, timeouts, 429 and 5xx only -- a real error (bad range,
// no access) fails once as before. Each attempt re-reads the tab, so an
// upsert that did land the first time just matches its own row.
const TRANSIENT_SHEET_ERROR = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket|network|(429|500|502|503|504)|rate limit|quota|backend error|internal error|unavailable/i;
async function withSheetRetry(fn, label) {
  const waits = [2000, 6000, 15000];
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (attempt >= waits.length || !TRANSIENT_SHEET_ERROR.test(e?.message || "")) throw e;
      console.error(`[flows] ${label} failed (${e.message}) -- retry ${attempt + 1}/${waits.length}`);
      await new Promise(r => setTimeout(r, waits[attempt]));
    }
  }
}
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

// Was readJson(CONTACTS_FILE, []).find(...) -- a full parse of this file's
// real size (~3.7s, confirmed live) EVERY step of EVERY flow run touches a
// contact, including the synchronous portion of kicking a flow off (this
// runs before advanceFlowRun's first await, so the caller -- e.g. a
// booking's own request handler firing "booking_created" -- sits through
// it too, even though that call itself is never awaited). getContactByIdFast
// is the same indexed lookup already used elsewhere for exactly this.
function getContact(id) { return getContactByIdFast(id); }
function saveContact(contact) {
  contact.updatedAt = new Date().toISOString();
  const updated = updateContactByField("id", contact.id, c => Object.assign(c, contact));
  if (updated) {
    // Every step below (add_tag/change_status/add_update_contact/etc) used
    // to skip this -- confirmed live the sidebar's SQLite snapshot just
    // silently never picked up a status/name/email change made by a flow
    // step until something else happened to re-sync that contact.
    try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }
  }
}

// ── One-time migration: the old Settings > Webhook Forms UI (crm_webhook_configs.json,
// webhooks_backend.js) is retired in favor of this engine. Each old config becomes a
// Flow with a "webhook" trigger carrying the SAME webhookToken, so any Framer form
// already pointed at /api/webhooks/framer/<token> keeps working with zero changes on
// the Framer side -- its defaultStatusId/defaultTagIds/defaultListIds become the
// equivalent change_status/add_tag/add_to_list steps. Runs once per config (skipped
// if a flow with that token already exists), safe to leave this call in permanently.
function migrateOldWebhookConfigs() {
  const oldConfigs = readJson(OLD_WEBHOOK_CONFIGS_FILE, []);
  if (!oldConfigs.length) return;
  const flows = readJson(FLOWS_FILE, []);
  let changed = false;
  for (const config of oldConfigs) {
    if (flows.some(f => f.trigger?.type === "webhook" && f.trigger.config?.webhookToken === config.webhookToken)) continue;
    const steps = {};
    let startStepId = null, prevId = null;
    const addStep = (type, cfg) => {
      const id = randomUUID();
      steps[id] = { id, type, config: cfg, nextStepId: null, yesStepId: null, noStepId: null };
      if (prevId) steps[prevId].nextStepId = id; else startStepId = id;
      prevId = id;
    };
    if (config.defaultStatusId) addStep("add_update_contact", { statusId: config.defaultStatusId });
    (config.defaultTagIds || []).forEach(tagId => addStep("add_tag", { tagId }));
    (config.defaultListIds || []).forEach(listId => addStep("add_to_list", { listId }));
    flows.push({
      id: randomUUID(), name: config.name || "Migrated Webhook Form", active: true,
      trigger: { type: "webhook", config: { webhookToken: config.webhookToken, fieldMap: config.fieldMap || {} } },
      steps, startStepId,
      createdAt: config.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    changed = true;
  }
  if (changed) writeJson(FLOWS_FILE, statusRefsToIds(flows));
}
migrateOldWebhookConfigs();

// ── Google Sheets (google_sheet step) — same connected account/scopes as
// ../update_ads_tracking_daily.js's Sheets writes (GOOGLE_REFRESH_TOKEN_LW
// already carries the spreadsheets scope), copied rather than imported
// since this is a separate deployment.
export function sheetsConfigured() {
  return !!(process.env.GOOGLE_REFRESH_TOKEN_LW && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}
async function getSheetsAccessToken() {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN_LW, grant_type: "refresh_token",
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Sheets token refresh failed: " + JSON.stringify(d));
  return d.access_token;
}
// ── Renamed tabs (Lee, 2026-11-17): every step stores a tab by NAME, so
// renaming a tab in Google Sheets used to break every write to it. The
// first time a configured name resolves, its tab id (gid, which never
// changes) is remembered in crm_sheet_tab_ids.json; after that the tab is
// found by id and written under whatever it's called now. A tab that was
// deleted (id gone) falls back to the name again.
const SHEET_TAB_IDS_FILE = "crm_sheet_tab_ids.json";
const sheetMetaCache = new Map(); // spreadsheetId -> { at, tabs: [{ sheetId, title }] }
async function sheetTabsMeta(spreadsheetId, accessToken) {
  const hit = sheetMetaCache.get(spreadsheetId);
  if (hit && Date.now() - hit.at < 120000) return hit.tabs;
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties(sheetId,title)`, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!r.ok) return null;
  const tabs = ((await r.json()).sheets || []).map(s => s.properties);
  sheetMetaCache.set(spreadsheetId, { at: Date.now(), tabs });
  return tabs;
}
async function resolveSheetTab(spreadsheetId, sheetName, accessToken) {
  if (!spreadsheetId || !sheetName) return sheetName;
  try {
    const tabs = await sheetTabsMeta(spreadsheetId, accessToken);
    if (!tabs) return sheetName;
    const ids = readJson(SHEET_TAB_IDS_FILE, {});
    const key = `${spreadsheetId}::${sheetName}`;
    if (ids[key] != null) {
      const byId = tabs.find(t => t.sheetId === ids[key]);
      if (byId) {
        if (byId.title !== sheetName) console.log(`[flows] sheet tab '${sheetName}' is now '${byId.title}' -- writing there`);
        return byId.title;
      }
    }
    const byName = tabs.find(t => t.title === sheetName);
    if (byName && ids[key] !== byName.sheetId) { ids[key] = byName.sheetId; writeJson(SHEET_TAB_IDS_FILE, ids); }
    return sheetName;
  } catch (e) { console.error("[flows] sheet tab resolve failed", e.message); return sheetName; }
}

async function getSheetHeaders(spreadsheetId, tabName) {
  const accessToken = await getSheetsAccessToken();
  tabName = await resolveSheetTab(spreadsheetId, tabName, accessToken);
  const range = encodeURIComponent(`'${tabName || "Sheet1"}'!1:1`);
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "Could not read that tab");
  return (d.values && d.values[0]) || [];
}
function columnLetter(n) {
  let s = "";
  while (n > 0) { const rem = (n - 1) % 26; s = String.fromCharCode(65 + rem) + s; n = Math.floor((n - 1) / 26); }
  return s || "A";
}

// Read-the-count-then-write-that-row is two separate round trips, not one
// atomic operation -- two flow runs (e.g. two real bookings/submissions
// landing close together, or someone testing the flow while a real one
// fires) can both read the SAME "current last row" before either has
// written, both compute the SAME nextRow, and the second PUT silently
// overwrites the first's row instead of erroring -- confirmed live: a real
// booking's row was simply never on the sheet (verified via direct read),
// while a bunch of near-simultaneous test rows from the same window were.
// perSheetQueue below serializes every append for the SAME spreadsheet+tab
// through this one Node process so the read-then-write sequence can never
// interleave with another one -- doesn't help across multiple server
// instances, but this app runs as one, so that's the actual failure mode
// this closes.
const perSheetQueue = new Map();
function withSheetLock(key, fn) {
  const prev = perSheetQueue.get(key) || Promise.resolve();
  const settled = prev.catch(() => {});
  const result = settled.then(fn);
  perSheetQueue.set(key, result.catch(() => {}));
  return result;
}
// Deliberately NOT the Sheets API's own values.append endpoint -- append
// finds "the table" by scanning from the given range until it hits the
// first blank row, so on any real-world sheet with a stray blank row
// somewhere in the middle (routine after years of manual edits/deletes on a
// large sheet) it silently writes there instead of at the true bottom,
// invisible unless someone happens to scroll to that exact row. Reading the
// full column range first and writing to an EXPLICIT row number instead
// sidesteps that entirely -- values.length reflects the true last row with
// data (Google preserves gap rows as [] within the array), regardless of
// any gaps earlier in the sheet.
async function appendSheetRow(spreadsheetId, sheetName, rowValues, valueInputOption = "USER_ENTERED") {
  return withSheetLock(`${spreadsheetId}::${sheetName}`, async () => {
    const accessToken = await getSheetsAccessToken();
    sheetName = await resolveSheetTab(spreadsheetId, sheetName, accessToken);
    const endCol = columnLetter(rowValues.length);
    const colRange = encodeURIComponent(`'${sheetName}'!A:${endCol}`);
    const colRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${colRange}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const colData = await colRes.json();
    if (!colRes.ok) throw new Error("Sheets read failed: " + JSON.stringify(colData));
    const nextRow = (colData.values?.length || 0) + 1;

    const writeRange = encodeURIComponent(`'${sheetName}'!A${nextRow}:${endCol}${nextRow}`);
    const put = () => fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${writeRange}?valueInputOption=${valueInputOption}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ values: [rowValues] }),
    });
    let r = await put();
    let d = await r.json();
    // An explicit-row write (unlike values.append, which Zapier used) never
    // grows the tab: once the last row of the grid is filled it fails with
    // "exceeds grid limits" (the ONLINE LEADS tab hit its 178,217-row limit
    // 2026-09-19 and every new lead silently missed the sheet). Add rows and retry.
    if (!r.ok && /exceeds grid limits/i.test(d?.error?.message || "")) {
      const metaRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties(sheetId,title)`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const meta = await metaRes.json();
      const sheetId = meta.sheets?.find(s => s.properties.title === sheetName)?.properties.sheetId;
      if (sheetId == null) throw new Error("Sheets write failed: " + JSON.stringify(d));
      const grow = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ appendDimension: { sheetId, dimension: "ROWS", length: 1000 } }] }),
      });
      if (!grow.ok) throw new Error("Sheets could not add rows: " + JSON.stringify(await grow.json()));
      console.log(`[flows] '${sheetName}' was out of rows -- added 1000`);
      r = await put();
      d = await r.json();
    }
    if (!r.ok) throw new Error("Sheets write failed: " + JSON.stringify(d));
    return d;
  });
}

// ── sheet_upsert step: find-or-create a row keyed by contact fields, then
// write only the columns this run actually has a value for -- a generalized,
// user-configurable port of what used to be hardcoded enrollment-recording
// logic (calls_sheet_backend.js's old findRow()/enroll-sheet handler,
// retired in favor of this real, editable step type).
function matchFieldValue(field, raw) {
  // Phone compares by last-10-digits (formatting/country-code drift between
  // the contact record and whatever's typed in the sheet shouldn't break a
  // match); everything else is a trimmed, case-insensitive string compare.
  if (field === "phone") return String(raw || "").replace(/\D/g, "").slice(-10);
  return String(raw || "").trim().toLowerCase();
}
function contactValueForMatch(contact, field) {
  const raw = field.startsWith("customFields.") ? contact.customFields?.[field.slice(13)] : contact[field];
  return matchFieldValue(field, raw);
}
// matchGroups is an OR of AND-groups (a row matches if EVERY field in ANY ONE
// group matches) -- NOT a flat OR of independent fields, which would let e.g.
// a contact named "John" match any row with First="John" regardless of Last.
// Scans every row and keeps the LAST match rather than stopping at the
// first, same as the hardcoded findRow() this replaces: rows are added
// call-by-call, so the most recently added matching row is the relevant one.
function findSheetUpsertRow(rows, contact, matchGroups) {
  const hdr = (rows[0] || []).map(c => String(c).trim().toLowerCase());
  const groups = (matchGroups || [])
    .map(g => (g.fields || []).map(f => ({ ...f, col: hdr.indexOf(String(f.header || "").trim().toLowerCase()) })))
    .filter(fields => fields.length && fields.every(f => f.col >= 0 && f.contactField));
  if (!groups.length) return -1;
  let rowIndex = -1;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const matched = groups.some(fields => fields.every(f => {
      const want = contactValueForMatch(contact, f.contactField);
      return want && matchFieldValue(f.contactField, row[f.col]) === want;
    }));
    if (matched) rowIndex = i;
  }
  return rowIndex;
}
async function batchUpdateSheetCells(spreadsheetId, writes, accessToken) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ valueInputOption: "RAW", data: writes }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error?.message || "Sheets write failed");
  return d;
}
// A wide, fixed upper bound (not derived from the step's own configured
// columns) -- this reads the WHOLE real tab so header lookups can find any
// column the sheet actually has, including ones this step's config never
// references (Origin, Date Of Call, etc, which must never be touched).
async function readSheetTabForUpsert(spreadsheetId, sheetName) {
  const accessToken = await getSheetsAccessToken();
  sheetName = await resolveSheetTab(spreadsheetId, sheetName, accessToken);
  const range = encodeURIComponent(`'${sheetName}'!A1:ZZ5000`);
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error?.message || "Sheets read failed");
  return { rows: d.values || [[]], accessToken, tab: sheetName };
}

// ── Facebook audience steps' log sheet: a row each time someone enters the
// audience; REMOVED/STATUS get filled in on that row when they leave.
export const AUDIENCE_SHEET_HEADERS = ["FIRST", "LAST", "EMAIL", "PHONE", "ADDED", "REMOVED", "STATUS"];
export function audienceSheetDate(iso) {
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/Anchorage", dateStyle: "medium", timeStyle: "short" });
}
export function audienceSheetRow(m) {
  return [m.first, m.last, m.email, m.phone, audienceSheetDate(m.addedAt), m.removedAt ? audienceSheetDate(m.removedAt) : "", m.removedAt ? "Removed" : "In audience"];
}
async function appendAudienceSheetRows(spreadsheetId, sheetName, members) {
  const headers = await getSheetHeaders(spreadsheetId, sheetName);
  if (!headers.some(h => String(h).trim())) await appendSheetRow(spreadsheetId, sheetName, AUDIENCE_SHEET_HEADERS, "RAW");
  for (const m of members) await appendSheetRow(spreadsheetId, sheetName, audienceSheetRow(m), "RAW");
}
// updates: [{ email, phone, removedAt?, status }] -- each lands on that
// person's most recent row that isn't already marked removed.
async function markAudienceSheetRows(spreadsheetId, sheetName, updates) {
  if (!updates.length) return;
  const { rows, accessToken, tab } = await readSheetTabForUpsert(spreadsheetId, sheetName);
  sheetName = tab;
  const hdr = (rows[0] || []).map(h => String(h).trim().toUpperCase());
  const [ei, pi, ri, si] = ["EMAIL", "PHONE", "REMOVED", "STATUS"].map(h => hdr.indexOf(h));
  const writes = [];
  for (const u of updates) {
    let idx = -1;
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (ri >= 0 && String(r[ri] || "").trim()) continue;
      const match = u.email
        ? ei >= 0 && String(r[ei] || "").trim().toLowerCase() === u.email
        : pi >= 0 && u.phone && String(r[pi] || "").replace(/\D/g, "") === u.phone;
      if (match) idx = i;
    }
    if (idx < 0) continue;
    if (ri >= 0 && u.removedAt) writes.push({ range: `'${sheetName}'!${columnLetter(ri + 1)}${idx + 1}`, values: [[audienceSheetDate(u.removedAt)]] });
    if (si >= 0 && u.status) writes.push({ range: `'${sheetName}'!${columnLetter(si + 1)}${idx + 1}`, values: [[u.status]] });
  }
  if (writes.length) await batchUpdateSheetCells(spreadsheetId, writes, accessToken);
}

// {{first}}/{{email}}/{{customFields.x}} resolve against the contact;
// {{payload.rawFieldName}} reaches into the original trigger payload (the
// raw webhook body, or {} for form/booking triggers) for anything not
// mapped onto the contact itself; {{timestamp}} is when the run's trigger
// actually fired (run.enteredAt) -- not "whenever this step happens to
// execute", which would read differently if an earlier delay step pushed
// this step minutes/hours/days past the real capture time.
// {{clickIds.gclid}} / {{clickIds.fbclid}}: the ad behind the click, never the
// raw click ID -- see describeAdClick in contact_clicks.js.
// {{tokens}} inside a visual-editor block's HTML. Values are HTML-escaped
// (newlines -> <br>) so a form answer can't break the email's markup, and
// &nbsp; inside a token (contenteditable inserts it around spaces) is
// normalized so "{{payload.First&nbsp;Name}}" still matches.
function resolveTemplateInHtml(html, ctx) {
  return String(html || "").replace(/\{\{([^{}]+?)\}\}/g, (_, inner) => {
    const path = inner.replace(/&nbsp;| /g, " ").replace(/&amp;/g, "&").trim();
    return resolveTemplate(`{{${path}}}`, ctx)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
      .replace(/\n/g, "<br>");
  });
}
function resolveBlockTokens(block, ctx) {
  if (block.type === "text") return { ...block, html: resolveTemplateInHtml(block.html, ctx) };
  if (block.type === "button") return { ...block, text: resolveTemplate(block.text || "", ctx), link: resolveTemplate(block.link || "", ctx) };
  if (block.type === "image") return { ...block, src: resolveTemplate(block.src || "", ctx), link: resolveTemplate(block.link || "", ctx) };
  return block;
}

function resolveTemplate(str, { contact, payload, timestamp }) {
  // A level-up for a student matched to someone else's contact (a kid on the
  // parent's): {{contact.first}} greets the student, not the parent.
  if (payload?.contactFirst && contact) contact = { ...contact, first: payload.contactFirst };
  // [^{}]+ (not [\w.]+) -- a raw webhook field name is often a human label
  // like "First Name" or "Work Email", spaces and all. The old \w-only
  // pattern silently failed to match those at all, leaving the literal
  // "{{payload.First Name}}" text sitting in the sheet cell instead of
  // resolving (or even blanking) it.
  return String(str || "").replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, path) => {
    if (path === "timestamp") return timestamp || "";
    if (path === "lowTicket") return lowTicketText(contact);
    if (path === "click.first" || path === "click.last") return describeContactClick(contact, path === "click.first" ? "first" : "last");
    if (path === "clickIds.gclid" || path === "clickIds.fbclid") return describeAdClick(contact, path === "clickIds.gclid" ? "google" : "meta");
    if (path.startsWith("payload.")) {
      // Payload keys are always flat (the raw webhook body / form answers /
      // booking fields) -- no further dot-splitting, so a field literally
      // named e.g. "Company.Name" still matches as one key, not a nested lookup.
      const key = path.slice("payload.".length);
      let val = payload?.[key];
      // A label typed with a double space is saved with a non-breaking space
      // in it, and resolveTemplateInHtml turns the token's NBSP into a plain
      // space -- so the token and the payload's label key stop matching
      // exactly and the answer silently blanked. Compare NBSP-insensitively.
      if (val === undefined && payload) {
        const norm = (s) => String(s).split(String.fromCharCode(160)).join(" ");
        const want = norm(key);
        const hit = Object.keys(payload).find(k => norm(k) === want);
        if (hit !== undefined) val = payload[hit];
      }
      return val === undefined || val === null ? "" : String(val);
    }
    const parts = path.split(".");
    if (parts[0] === "contact") parts.shift();
    let obj = contact;
    for (const p of parts) obj = obj == null ? undefined : obj[p];
    return obj === undefined || obj === null ? "" : String(obj);
  });
}

// ── Flow run engine — same step-graph shape (steps keyed by id, each with
// its own next-pointer field(s)) and pause/resume-via-scheduler mechanism
// as automations_backend.js's advanceEnrollment/advanceDueEnrollments, so
// a "delay" step pauses a run exactly like a "wait" step pauses an
// enrollment, resumed by advanceDueFlowRuns() below on the next tick.
function saveRun(run) {
  const runs = readJson(RUNS_FILE, []);
  const idx = runs.findIndex(r => r.id === run.id);
  if (idx >= 0) runs[idx] = run; else runs.push(run);
  writeJson(RUNS_FILE, runs);
}
function completeRun(run) { run.status = "completed"; run.updatedAt = new Date().toISOString(); saveRun(run); }

async function advanceFlowRun(run, flow) {
  flow = flow || readJson(FLOWS_FILE, []).find(f => f.id === run.flowId);
  if (!flow) return;
  let guard = 0;
  while (run.status === "active" && run.currentStepId && guard++ < 200) {
    const step = flow.steps[run.currentStepId];
    if (!step) { completeRun(run); return; }
    run.history.push({ stepId: step.id, at: new Date().toISOString(), skipped: !!step.skipped });
    if (step.skipped) {
      // Bypasses the step's action (and, for filter/delay, the thing that
      // would otherwise end or pause the run) entirely -- the toggle in
      // flow-builder.html is meant to "smoothly skip" a step without
      // deleting it, so a skipped filter can't dead-end the run and a
      // skipped delay doesn't pause it. if_then has no single "next" to
      // fall through to, so a skipped one just always takes its YES path
      // (or NO if that's the only one wired) rather than stalling.
      run.currentStepId = BRANCH_STEP_TYPES.includes(step.type) ? (step.yesStepId || step.noStepId || null) : (step.nextStepId || null);
      if (!run.currentStepId) { completeRun(run); return; }
      saveRun(run);
      continue;
    }
    const contact = getContact(run.contactId);
    const ctx = {
      contact, payload: run.triggerPayload || {},
      timestamp: new Date(run.enteredAt).toLocaleString("en-US", { timeZone: "America/Anchorage", dateStyle: "medium", timeStyle: "short" }),
    };

    if (step.type === "delay") {
      const ms = step.config.unit === "days" ? step.config.amount * 86400000
        : step.config.unit === "hours" ? step.config.amount * 3600000
        : step.config.amount * 60000;
      // from "after_meeting": wait until X after the booked call/session
      // ends (Lee, 2026-12-01: post-call emails 24h after the call). A
      // cancelled booking stops the run; a reschedule is picked up when the
      // wait comes due (advanceDueFlowRuns re-parks it).
      if (step.config.from === "after_meeting") {
        const target = afterMeetingTargetMs(run, step);
        if (target === null) { run.history.push({ stepId: step.id, at: new Date().toISOString(), note: run.bookingId ? "booking cancelled -- stopped" : "no booking on this run -- stopped" }); completeRun(run); return; }
        run.waitUntil = new Date(target).toISOString();
        saveRun(run);
        return;
      }
      run.waitUntil = new Date(Date.now() + (Number(ms) || 0)).toISOString();
      saveRun(run);
      return; // pauses here -- advanceDueFlowRuns() resumes it
    }

    if (step.type === "cancel_if_no_engagement") {
      // Parks the run until the cutoff before the meeting; advanceDueFlowRuns
      // makes the keep/cancel call then (decideEngagementStep).
      const booking = run.bookingId ? getBookingById(run.bookingId) : null;
      if (booking && booking.status !== "confirmed") { completeRun(run); return; }
      // No booking (not a booking_created flow), or booked inside the
      // cutoff window (e.g. 30 min out with a 1 hour cutoff) -- they never
      // had a chance to engage, so never cancel: straight to KEPT.
      const deadline = booking ? engagementDeadlineMs(booking, step) : 0;
      if (deadline > Date.now()) {
        run.waitUntil = new Date(deadline).toISOString();
        saveRun(run);
        return;
      }
      run.history.push({ stepId: step.id, at: new Date().toISOString(), note: booking ? "booked inside the cutoff -- kept" : "no booking on this run -- nothing to cancel" });
      run.currentStepId = step.yesStepId || null;
      if (!run.currentStepId) { completeRun(run); return; }
      saveRun(run);
      continue;
    }

    if (step.type === "wait_for_application") {
      // Parks the run until the application lands on the booking
      // (applicationSubmitted below) or the wait runs out (advanceDueFlowRuns).
      const booking = run.bookingId ? getBookingById(run.bookingId) : null;
      if (booking && booking.status !== "confirmed") { run.history.push({ stepId: step.id, at: new Date().toISOString(), note: "booking cancelled -- stopped" }); completeRun(run); return; }
      const app = booking ? applicationFromBooking(booking) : null;
      if (app || !booking) {
        if (app) mergeApplicationIntoPayload(run, app, booking.applicationSource);
        run.history.push({ stepId: step.id, at: new Date().toISOString(), note: app ? "application already on the booking" : "no booking on this run -- nothing to wait for" });
        run.currentStepId = (app ? step.yesStepId : step.noStepId) || null;
        if (!run.currentStepId) { completeRun(run); return; }
        saveRun(run);
        continue;
      }
      // Wait at most the set time, and never past the "stop before the
      // meeting" mark, so a cancel-if-no-engagement step after this still
      // gets to make its call.
      const stopAt = Date.parse(booking.startAt) - durationMs(step.config?.stopBefore, 0);
      const until = Math.min(Date.now() + durationMs(step.config, 24 * 3600000), stopAt);
      run.waitUntil = new Date(Math.max(until, Date.now())).toISOString();
      run.waitingApplication = step.id;
      saveRun(run);
      return;
    }

    if (step.type === "drip") {
      // Joins this step's queue -- releaseFlowDripQueues lets config.perDay
      // through per day. dripQueued also keeps recoverStaleFlowRuns from
      // mistaking a queued run (no waitUntil) for an orphaned one.
      run.waitUntil = null;
      run.dripQueued = step.id;
      run.dripQueuedAt = new Date().toISOString();
      saveRun(run);
      return;
    }

    if (step.type === "filter") {
      const matched = contact ? matchesSegment(contact, step.config.filter, ctx.payload) : false;
      if (!matched) { completeRun(run); return; }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "if_then") {
      const matched = contact ? matchesSegment(contact, step.config.filter, ctx.payload) : false;
      run.currentStepId = (matched ? step.yesStepId : step.noStepId) || null;
    } else if (step.type === "find_application") {
      const c = step.config || {};
      const booking = run.bookingId ? getBookingById(run.bookingId) : null;
      let app = booking ? applicationFromBooking(booking) : null, source = booking?.applicationSource || "this booking";
      if (!app) {
        const hit = findApplicationOnFile(run.contactId, { formIds: c.formIds || [], eventTypeIds: c.eventTypeIds || [], excludeBookingId: run.bookingId });
        if (hit) { app = hit.app; source = hit.source; if (booking) attachApplicationToBooking(booking.id, app, source); }
      }
      run.triggerPayload = run.triggerPayload || {};
      if (booking && c.sendFormId) run.triggerPayload["Application Link"] = applicationLinkFor(booking.id, c.sendFormId);
      if (app) mergeApplicationIntoPayload(run, app, source);
      run.history.push({ stepId: step.id, at: new Date().toISOString(), note: app ? `application on file: ${source}` : "no application on file" });
      run.currentStepId = (app ? step.yesStepId : step.noStepId) || null;
    } else if (step.type === "add_tag") {
      if (contact && step.config.tagId && !contact.tags.includes(step.config.tagId)) { contact.tags.push(step.config.tagId); saveContact(contact); }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "remove_tag") {
      if (contact && step.config.tagId) { contact.tags = contact.tags.filter(t => t !== step.config.tagId); saveContact(contact); }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_to_list") {
      if (contact && step.config.listId && !contact.listIds.includes(step.config.listId)) { contact.listIds.push(step.config.listId); saveContact(contact); }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "remove_from_list") {
      if (contact && step.config.listId && contact.listIds.includes(step.config.listId)) { contact.listIds = contact.listIds.filter(l => l !== step.config.listId); saveContact(contact); }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_update_contact") {
      // The one place a contact gets created or matched for a webhook-
      // triggered run -- the trigger itself no longer does this (see
      // framerMatch below), so a webhook flow needs this step, usually
      // first, or every later step has no contact to act on. If the run
      // already has a contact (form/booking triggers always do, since
      // forms_backend.js/scheduling_backend.js resolve one before firing),
      // this just patches it -- same "add/update" behavior either way.
      const cfg = step.config || {};
      let workingContact = contact;
      let optedIn = null; // what an opt-in form (webhook trigger, not a hand-off from another flow) gave us
      if (!workingContact) {
        const resolvedEmail = cfg.email ? resolveTemplate(cfg.email, ctx).toLowerCase() : "";
        const resolvedPhone = cfg.phone ? resolveTemplate(cfg.phone, ctx) : "";
        workingContact = findContactMatchDb(resolvedEmail, resolvedPhone);
        if (!workingContact) {
          workingContact = {
            id: randomUUID(), type: "contact", accountName: "",
            first: "", last: "", email: resolvedEmail, phone: resolvedPhone,
            status: "", tags: [], listIds: [], customFields: {}, source: `flow:${flow.id}`, ownerId: null,
            emailOptOut: false, smsOptOut: false, externalIds: { acContactId: null, closeLeadId: null },
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          };
          createContact(workingContact);
        }
        run.contactId = workingContact.id;
        if (flow.trigger?.type === "webhook") optedIn = { email: resolvedEmail, phone: resolvedPhone };
        // Claims whatever vid a client-side submit beacon already reported
        // for this email/phone (see tracking_backend.js's TRACK_SNIPPET +
        // /api/track/identify) -- this webhook's own payload never carries
        // a vid itself, so linkage has to come from that separate signal.
        // This was the only contact-creation path that had never done any
        // claim-back at all, so a webhook lead's prior ad click/page
        // visits (and thus its whole attribution story) went permanently
        // unclaimed.
        claimByIdentity(resolvedEmail, resolvedPhone, workingContact.id);
        // Replaces (not merges) so a returning lead's newest click isn't
        // mixed with an older click's other ID. Persisted by saveContact below.
        const capture = getAdCaptureByIdentity(resolvedEmail, resolvedPhone);
        if (capture) {
          const clickIds = { ...(capture.clickIds || {}), capturedAt: new Date().toISOString() };
          // fbc_id marks a Meta click, gc_id a Google one (same rule as
          // reporting_backend.js's attributionKeyForVisit). The lookup is
          // bounded and best-effort -- without it the tokens still print the click ID.
          const ap = capture.adParams;
          const platform = ap?.fbc_id ? "meta" : ap?.gc_id ? "google" : null;
          if (platform) {
            const { lookupAdInfo } = await import("./ads_backend.js");
            const info = await withTimeout(lookupAdInfo(platform, ap.h_ad_id), 8000, "ad name lookup").catch(() => null);
            clickIds.ads = { [platform]: { id: ap.h_ad_id, ...(info || {}) } };
          }
          // clickIds keeps only the newest click, so the first one is held on to separately.
          workingContact.firstClickIds = workingContact.firstClickIds || workingContact.clickIds || clickIds;
          workingContact.clickIds = clickIds;
        }
      }
      const prevStatus = workingContact.status;
      // A product flow's type never overrides a current student's (a gym student
      // who buys an online protocol stays GYM), and an unpaid checkout only
      // fills a blank one (Lee, 2026-12-27).
      const keepType = !!workingContact.programType && (flow.trigger?.type === "product_checkout_abandoned"
        || (flow.trigger?.type === "product_purchased" && ["ENROLLED", builtInStatus("ON HOLD")].includes(workingContact.status)));
      for (const field of ["first", "last", "email", "phone", "programType"]) {
        if (field === "programType" && keepType) continue;
        if (cfg[field]) {
          const resolved = resolveTemplate(cfg[field], ctx);
          if (resolved) workingContact[field] = (field === "email" || field === "programType") ? resolved.toLowerCase() : resolved;
        }
      }
      // Statuses are a hierarchy (Settings order): a flow only ever moves a
      // contact UP it, never back down -- a LOW TICKET buyer who opts in again
      // through "1 GYM LEAD" stays LOW TICKET instead of dropping to POTENTIAL
      // (Logan Mitchell, 2026-12-14). Only a person changes a status backward.
      // The one exception: a 100% refund is the end, so its flow's status goes on
      // from BOOKED, REFUND 1/2 etc. too (Lee, 2027-01-01). Students, past
      // students and blacklisted people keep theirs.
      const refundSticks = flow.trigger?.type === "product_refunded" && !["ENROLLED", "BLACKLIST", "FINISHED", "ON HOLD"].some(s => builtInStatus(s) === workingContact.status);
      if (cfg.statusId && refundSticks) workingContact.status = statusLabel(cfg.statusId) || workingContact.status;
      else if (cfg.statusId) applyAdvancingStatus(workingContact, cfg.statusId);
      // A flow that moves someone to BLACKLIST gets the same opt-outs,
      // hidden conversation, and Blacklist-sheet row a manual status change
      // does -- applyStatusOptOut's own contract is "any path", but this one
      // wrote the status directly and skipped it.
      if (workingContact.status !== prevStatus) {
        if (prevStatus === BLACKLIST_STATUS_LABEL) liftBlacklist(workingContact);
        applyStatusOptOut(workingContact);
      }
      if (optedIn) clearOptOutsOnOptIn(workingContact, optedIn);
      // Extra emails/phones beyond the primary -- same altEmails/
      // altPhones arrays segments_shared.js's findContactMatch and every
      // inbound-matching function now checks (SMS, Gmail), not a second
      // primary field.
      if (cfg.altEmail) {
        const resolved = resolveTemplate(cfg.altEmail, ctx).toLowerCase();
        if (resolved && resolved !== workingContact.email && !(workingContact.altEmails || []).includes(resolved)) {
          workingContact.altEmails = [...(workingContact.altEmails || []), resolved];
        }
      }
      if (cfg.altPhone) {
        const resolved = resolveTemplate(cfg.altPhone, ctx);
        const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
        if (resolved && digits(resolved) !== digits(workingContact.phone) && !(workingContact.altPhones || []).some(p => digits(p) === digits(resolved))) {
          workingContact.altPhones = [...(workingContact.altPhones || []), resolved];
        }
      }
      if (cfg.customFields && typeof cfg.customFields === "object") {
        workingContact.customFields = workingContact.customFields || {};
        for (const [fieldId, tpl] of Object.entries(cfg.customFields)) {
          const resolved = resolveTemplate(tpl, ctx);
          if (resolved) workingContact.customFields[fieldId] = resolved;
        }
      }
      saveContact(workingContact);
      // Deliberately does NOT also fireFlowTrigger("status_changed", ...) here
      // -- that trigger only fires from contacts_backend.js's PATCH endpoint,
      // which this step bypasses entirely (saveContact writes directly). That
      // asymmetry is the actual loop-safety boundary: a flow that sets status
      // here can never recursively re-trigger a status_changed flow. Adding
      // it here "for consistency" would reopen that cross-flow cycle.
      if (workingContact.status !== prevStatus) {
        if (prevStatus === BLACKLIST_STATUS_LABEL) afterBlacklistLift(workingContact, flow.name || "a flow");
        notifyAppStatus(workingContact, prevStatus);
        notifyAppEnrolled(workingContact);
        checkConversionGoal("lead_status_change", workingContact.id, workingContact.status);
        checkAutomationGoal("lead_status_change", workingContact.id, workingContact.status);
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "enroll_automation") {
      const target = readJson(AUTOMATIONS_FILE, []).find(a => a.id === step.config.automationId);
      if (target && contact) enrollContact(target, contact.id);
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "enroll_workflow") {
      const target = readJson(WORKFLOWS_FILE, []).find(w => w.id === step.config.workflowId);
      if (target && contact) enrollContactInWorkflow(target, contact.id);
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "start_flow") {
      // Hands the contact to another flow (Lee, 2026-11-17: Handstand buyers
      // -> wait 7 days -> "1 ONLINE LEAD"). The new run gets a payload built
      // from the contact through the target's own webhook field map (so its
      // {{payload.First Name}}-style tokens fill in), plus this run's payload.
      // Never itself, inactive flows or chains deeper than 3.
      const target = readJson(FLOWS_FILE, []).find(f => f.id === step.config.flowId);
      const depth = Number(run.triggerPayload?._flowDepth || 0);
      if (target && target.active && contact && target.id !== flow.id && depth < 3) {
        const mapped = {};
        for (const [key, field] of Object.entries(target.trigger?.config?.fieldMap || {})) mapped[key] = contact[field] ?? "";
        startFlowRun(target, contact.id, {
          "First Name": contact.first || "", "Last Name": contact.last || "", Email: contact.email || "", Phone: contact.phone || "",
          ...mapped, ...(run.triggerPayload || {}), _fromFlow: flow.name || flow.id, _flowDepth: depth + 1,
        });
      } else if (!target || !target.active) console.warn("[flows] start_flow: target flow missing or off", step.config.flowId);
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "unenroll_automation") {
      // Ends their active enrollment, so no further emails from it.
      if (contact && step.config.automationId) completeActiveEnrollments(step.config.automationId, contact.id, new Date().toISOString());
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "unenroll_workflow") {
      if (contact && step.config.workflowId) {
        const enrollments = readJson(WF_ENROLLMENTS_FILE, []), now = new Date().toISOString();
        let n = 0;
        for (const e of enrollments) if (e.workflowId === step.config.workflowId && e.contactId === contact.id && (e.status === "active" || e.status === "blacklisted")) { e.status = "completed"; e.completedAt = now; e.nextStepDueAt = null; n++; }
        if (n) writeJson(WF_ENROLLMENTS_FILE, enrollments);
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "google_sheet") {
      if (step.config.spreadsheetId && step.config.sheetName) {
        const row = (step.config.columns || []).map(tpl => resolveTemplate(tpl, ctx));
        try { await withSheetRetry(() => withTimeout(appendSheetRow(step.config.spreadsheetId, step.config.sheetName, row), 20000, "google_sheet append"), "sheet append"); }
        catch (e) { console.error("[flows] sheet append failed", e.message); }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "sheet_upsert") {
      const cfg = step.config || {};
      if (cfg.spreadsheetId && cfg.sheetName && contact) {
        try {
          await withSheetRetry(() => withTimeout((async () => {
            const { rows, accessToken, tab: upsertTab } = await readSheetTabForUpsert(cfg.spreadsheetId, cfg.sheetName);
            const hdr = (rows[0] || []).map(c => String(c).trim().toLowerCase());
            // alwaysAppend: a renewal/travel sale is its own event, not a
            // correction to a prior row -- every run is a fresh row, found-row
            // matching never even runs (so there's nothing to accidentally
            // overwrite on a sheet meant to be a running log, e.g. ONLINE/GYM
            // RENEWALS & PAYOFFS).
            const rowIndex = cfg.alwaysAppend ? -1 : findSheetUpsertRow(rows, contact, cfg.matchGroups || []);
            // Only a column this run actually resolved to something gets
            // written -- an empty template result never blanks a cell that
            // already has data in it (matched row), and just leaves that
            // cell out of a freshly appended row. digitsOnly (a per-column
            // checkbox in the builder) strips everything but digits AFTER
            // resolving -- e.g. a phone column stored as "+1 951-488-2045"
            // writes as "19514882045" instead of carrying the + and hyphens
            // into the sheet.
            const resolvedCols = (cfg.columns || [])
              .map(col => {
                let value = resolveTemplate(col.value, ctx);
                if (col.digitsOnly) value = value.replace(/\D/g, "");
                return { header: col.header, value };
              })
              .filter(c => c.header && c.value !== "");
            if (rowIndex > 0) {
              const sheetRow = rowIndex + 1; // 1-based for A1 notation
              const writes = resolvedCols
                .map(c => { const i = hdr.indexOf(String(c.header).trim().toLowerCase()); return i >= 0 ? { range: `'${upsertTab}'!${columnLetter(i + 1)}${sheetRow}`, values: [[c.value]] } : null; })
                .filter(Boolean);
              if (writes.length) await batchUpdateSheetCells(cfg.spreadsheetId, writes, accessToken);
            } else if (cfg.updateOnly) {
              // "Only update an existing row": no match = nothing written (never a new row).
            } else {
              const byLowerHeader = {};
              resolvedCols.forEach(c => { byLowerHeader[String(c.header).trim().toLowerCase()] = c.value; });
              const newRow = hdr.map(h => byLowerHeader[h] ?? "");
              // RAW, not the default USER_ENTERED -- a date/number-looking
              // string here should land as literal text, not get parsed into
              // a Sheets serial number (confirmed live in the code this
              // replaces: USER_ENTERED silently turned a written date into a
              // bare number like "46287" on a column with no date format).
              await appendSheetRow(cfg.spreadsheetId, cfg.sheetName, newRow, "RAW");
            }
          })(), 20000, "sheet_upsert"), "sheet_upsert");
        } catch (e) { console.error("[flows] sheet_upsert failed", e.message); }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "send_email") {
      const cfg = step.config || {};
      const toRaw = resolveTemplate(cfg.to || "", ctx);
      // Free-typed, unlike Automations' own send_email step which always
      // mails contact.email -- this one's just as likely aimed at staff
      // (a "new lead" notification) as at the contact, so it accepts
      // however many comma/whitespace-separated addresses got typed in.
      const toAddresses = toRaw.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
      if (toAddresses.length) {
        const fromResolved = cfg.from ? resolveTemplate(cfg.from, ctx).trim() : "";
        const subjectResolved = resolveTemplate(markSubject(cfg.subject || "", { flow, step, contact }), ctx);
        // Visual-editor steps carry blocks; a step saved before that still has
        // a plain-text body (rendered the old way until it's re-saved).
        const blocks = Array.isArray(cfg.blocks) && cfg.blocks.length
          ? cfg.blocks.map(b => resolveBlockTokens(b, ctx))
          : [{ type: "text", html: escapeHtmlForEmail(resolveTemplate(cfg.body || "", ctx)) }];
        const previewResolved = cfg.previewText ? resolveTemplate(cfg.previewText, ctx) : undefined;
        for (const to of toAddresses) {
          await withTimeout(sendEmail({
            to, subject: subjectResolved, previewText: previewResolved, blocks, theme: cfg.theme || {},
            contactId: contact?.id || null, sourceType: "flow_step", sourceId: `${flow.id}:${step.id}`,
            from: fromResolved || undefined, footerTemplateId: cfg.footerTemplateId || undefined,
          }), 20000, "send_email").catch(e => console.error("[flows] send_email failed", e.message));
        }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "level_check") {
      // YES = still at (or above) the new level, NO = put back (a slip).
      try {
        const d = await praAppPost("/api/bridge/level-check", levelEventBody(ctx.payload));
        run.history.push({ stepId: step.id, at: new Date().toISOString(), note: d.still ? `still ${d.label} (now ${d.current ?? "?"})` : `put back (now ${d.current ?? "blank"}) -- no certificate` });
        run.currentStepId = (d.still ? step.yesStepId : step.noStepId) || null;
      } catch (e) {
        if (retryAppStep(run, step, e)) { saveRun(run); return; }
        run.currentStepId = step.noStepId || null;
      }
    } else if (step.type === "post_certificate_app") {
      const cfg = step.config || {};
      try {
        const d = await praAppPost("/api/bridge/certificate", { ...levelEventBody(ctx.payload), postToApp: cfg.postToApp !== false, message: resolveTemplate(cfg.message || "", ctx) });
        run.triggerPayload = { ...(run.triggerPayload || {}), certificateUrl: d.url, levelLabel: d.label || ctx.payload.label || "" };
        run.history.push({ stepId: step.id, at: new Date().toISOString(), note: (d.posted ? "posted in their app group" : d.appUser ? "no app group to post in" : "not in the app -- certificate made only") + " · " + d.url });
      } catch (e) {
        if (retryAppStep(run, step, e)) { saveRun(run); return; }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "level_discount") {
      const cfg = step.config || {};
      run.triggerPayload = { ...(run.triggerPayload || {}), discountCode: String(cfg.code || "").trim(), discountPercent: Number(cfg.percent) || 30, storeUrl: String(cfg.storeUrl || "https://www.pacificrimathletics.com/shop").trim() };
      const dctx = { ...ctx, payload: run.triggerPayload };
      try {
        const d = await praAppPost("/api/bridge/discount-card", { ...levelEventBody(dctx.payload), code: dctx.payload.discountCode, percent: dctx.payload.discountPercent, storeUrl: dctx.payload.storeUrl, postToApp: cfg.postToApp !== false, message: resolveTemplate(cfg.message || "", dctx) });
        run.triggerPayload.discountImageUrl = d.url;
        run.history.push({ stepId: step.id, at: new Date().toISOString(), note: `${dctx.payload.discountCode} ${dctx.payload.discountPercent}% · ` + (d.posted ? "posted in their app group" : d.appUser ? "no app group to post in" : "not in the app") + " · " + d.url });
      } catch (e) {
        if (retryAppStep(run, step, e)) { saveRun(run); return; }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "send_sms") {
      const cfg = step.config || {};
      const to = resolveTemplate(cfg.to || "{{contact.phone}}", ctx).trim();
      const body = resolveTemplate(cfg.body || "", ctx).trim();
      const media = cfg.mediaUrl ? resolveTemplate(cfg.mediaUrl, ctx).trim() : "";
      if (to && (body || media)) {
        const r = await withTimeout(sendSms({ to, body, contactId: contact?.id || null, sourceType: "flow_step", sourceId: `${flow.id}:${step.id}`, mediaUrl: /^(https?:\/\/|\/uploads\/)/.test(media) ? media : undefined }), 20000, "send_sms")
          .catch(e => ({ ok: false, reason: e.message }));
        if (r && r.ok === false) run.history.push({ stepId: step.id, at: new Date().toISOString(), error: r.reason || "not sent" });
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "send_conversion_event") {
      if (contact && step.config.eventKey) {
        await pushConversionEvent(step.config.eventKey, contact.id).catch(e => console.error("[flows] conversion push failed", e.message));
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_to_ac") {
      const cfg = step.config || {};
      if (contact && (cfg.acListId || cfg.acAutomationId)) {
        try {
          const result = await withTimeout(pushContactToAc(contact, cfg), 20000, "add_to_ac");
          if (result.ok && result.acContactId && !contact.externalIds?.acContactId) {
            contact.externalIds = { ...(contact.externalIds || {}), acContactId: result.acContactId };
            saveContact(contact);
          } else if (!result.ok) {
            console.error("[flows] add_to_ac failed:", result.reason);
          }
        } catch (e) { console.error("[flows] add_to_ac failed", e.message); }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_update_contact_ac") {
      const cfg = step.config || {};
      const resolvedEmail = cfg.email ? resolveTemplate(cfg.email, ctx).trim().toLowerCase() : "";
      if (resolvedEmail) {
        const fieldValues = Object.entries(cfg.customFields || {})
          .map(([fieldId, tpl]) => ({ field: fieldId, value: resolveTemplate(tpl, ctx) }))
          .filter(fv => fv.value);
        try {
          await withTimeout(syncContactToAc({
            email: resolvedEmail,
            first: cfg.first ? resolveTemplate(cfg.first, ctx) : "",
            last: cfg.last ? resolveTemplate(cfg.last, ctx) : "",
            phone: cfg.phone ? resolveTemplate(cfg.phone, ctx) : "",
            fieldValues,
          }), 20000, "add_update_contact_ac");
        } catch (e) { console.error("[flows] add_update_contact_ac failed", e.message); }
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "youtube_add_to_playlist") {
      const cfg = step.config || {};
      const videoId = resolveTemplate(cfg.videoId || "", ctx).trim();
      if (cfg.playlistId && videoId) {
        // A video processed seconds ago can briefly 404/5xx on playlistItems,
        // so a few spaced attempts (worst case ~50s, well under STALE_RUN_MS)
        // before giving up; the last error lands on this step's history entry.
        let lastErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const r = await withTimeout(addVideoToPlaylist(cfg.playlistId, videoId), 20000, "youtube_add_to_playlist");
            console.log(`[flows] youtube_add_to_playlist ${videoId} -> ${cfg.playlistId}: ${r.alreadyThere ? "already there" : "added"}`);
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
            if (attempt < 3) await new Promise(r => setTimeout(r, 10000));
          }
        }
        if (lastErr) {
          console.error("[flows] youtube_add_to_playlist failed", videoId, lastErr.message);
          run.history[run.history.length - 1].error = lastErr.message;
        }
      } else {
        run.history[run.history.length - 1].error = "Missing playlist or video ID";
      }
      run.currentStepId = step.nextStepId || null;
    } else if (step.type === "fb_audience_add" || step.type === "fb_audience_remove") {
      const cfg = step.config || {};
      const hist = run.history[run.history.length - 1];
      const person = contact ? { email: contact.email, phone: contact.phone, first: contact.first, last: contact.last, contactId: contact.id } : null;
      const sheetOn = !!(cfg.spreadsheetId && cfg.sheetName);
      if (!cfg.audienceId) hist.error = "No audience picked";
      else if (!person || (!person.email && !person.phone)) hist.error = "Contact has no email or phone";
      else {
        try {
          await withTimeout((async () => {
            if (step.type === "fb_audience_add") {
              const r = await addPeopleToAudience(cfg.audienceId, [person]);
              if (!r.ok) { hist.error = r.reason; return; }
              if (sheetOn && r.added.length) await appendAudienceSheetRows(cfg.spreadsheetId, cfg.sheetName, r.added);
            } else {
              const floor = Number(cfg.keepAtLeast ?? 200) || 0;
              const r = await endWindowAndTrim(cfg.audienceId, person, floor);
              if (!r.ok) { hist.error = r.reason; return; }
              if (sheetOn) {
                const updates = r.removed.map(m => ({ email: m.email, phone: m.phone, removedAt: m.removedAt, status: "Removed" }));
                if (r.personKept) updates.push({ email: String(person.email || "").trim().toLowerCase(), phone: normPhone(person.phone), status: `Window over -- kept to stay at ${floor}` });
                await markAudienceSheetRows(cfg.spreadsheetId, cfg.sheetName, updates);
              }
            }
          })(), 60000, step.type);
        } catch (e) {
          hist.error = e.message;
          console.error(`[flows] ${step.type} failed`, e.message);
        }
      }
      run.currentStepId = step.nextStepId || null;
    } else {
      run.currentStepId = step.nextStepId || null;
    }

    if (!run.currentStepId) { completeRun(run); return; }
    // Persisted after EVERY step, not just at the natural exit points
    // (delay/complete) below -- confirmed live that skipping this let a
    // stale-run resume (recoverStaleFlowRuns above) re-execute steps that
    // had already genuinely succeeded on an earlier attempt, because the
    // only on-disk record of progress was the run's state from BEFORE this
    // step started. A step with a real side effect (send_email, in this
    // case) isn't idempotent, so re-running it on every retry sent dozens
    // of duplicate emails to the same recipients before the run finally
    // got past whatever kept failing later in the chain.
    saveRun(run);
  }
  saveRun(run);
}

function startFlowRun(flow, contactId, triggerPayload, bookingId) {
  const run = {
    id: randomUUID(), flowId: flow.id, contactId, status: "active",
    currentStepId: flow.startStepId || null, triggerPayload: triggerPayload || {},
    ...(bookingId ? { bookingId } : {}),
    enteredAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    waitUntil: null, history: [],
  };
  const runs = readJson(RUNS_FILE, []);
  runs.push(run);
  writeJson(RUNS_FILE, runs);
  if (!run.currentStepId) { completeRun(run); return run; }
  advanceFlowRun(run, flow).catch(e => console.error("[flows] advance failed", e.message));
  return run;
}

// Called from forms_backend.js (after a submission resolves to a contact)
// and scheduling_backend.js (after a booking resolves to a contact) --
// same "fire after contact resolution" convention as fireTrigger/
// fireWorkflowTrigger, just for this engine's own Flow set.
export function fireFlowTrigger(type, { contactId, formId, eventTypeId, bookingId, payload }) {
  if (!TRIGGER_TYPES.includes(type) || !contactId) return 0;
  const flows = readJson(FLOWS_FILE, []).filter(f => f.active && f.trigger?.type === type);
  let started = 0;
  for (const flow of flows) {
    const cfg = flow.trigger.config || {};
    let matches = true;
    if ((type === "form_submitted" || type === "form_abandoned") && cfg.formId) matches = cfg.formId === formId;
    // eventTypeIds: "any of these calendars" (e.g. every online Body Mastery
    // Call calendar); the older single eventTypeId still works.
    if (type === "booking_created") { const ids = bookingTriggerEventTypeIds(cfg); if (ids.length) matches = ids.includes(eventTypeId); }
    if (type === "status_changed" && cfg.statusId) matches = statusMatches(cfg.statusId, payload?.status);
    // Products (challenge_backend.js): blank = any product.
    if (type.startsWith("product_") && cfg.productSku) matches = cfg.productSku === payload?.productSku;
    // Level up: blank = any category.
    if (type === "level_up" && cfg.category) matches = String(cfg.category).toUpperCase() === String(payload?.category || "").toUpperCase();
    if (matches) { startFlowRun(flow, contactId, payload || {}, bookingId); started++; }
  }
  return started;
}

// Runs one named flow for an already-resolved contact, from server code (the
// Handstand Protocol purchase: challenge_backend.js -> "Handstand Protocol
// Purchase" -> add to list + enroll in the 21-day automation). The flow's own
// trigger is irrelevant here; it only has to exist and be active. Returns the
// run, or null when there's no such active flow (the caller falls back).
// The flow's id is remembered the first time its name matches, so renaming
// the flow later doesn't stop it starting (Lee, 2026-11-17).
const FLOW_NAME_IDS_FILE = "crm_flow_name_ids.json";
export function startFlowByName(name, contactId, payload) {
  if (!name || !contactId) return null;
  const key = String(name).trim().toLowerCase();
  const flows = readJson(FLOWS_FILE, []);
  const ids = readJson(FLOW_NAME_IDS_FILE, {});
  let flow = ids[key] && flows.find(f => f.id === ids[key]);
  if (!flow) {
    flow = flows.find(f => String(f.name || "").trim().toLowerCase() === key);
    if (flow && ids[key] !== flow.id) { ids[key] = flow.id; writeJson(FLOW_NAME_IDS_FILE, ids); }
  }
  if (!flow || !flow.active) return null;
  return startFlowRun(flow, contactId, payload || {});
}

// ── cancel_if_no_engagement ──────────────────────────────────────────────
// config: { amount, unit, signals: { emailOpen, smsClick, emailReply,
// smsReply }, notify }. Engagement counts from when the booking was made.
function engagementDeadlineMs(booking, step) {
  const c = step.config || {};
  const amount = Number(c.amount) > 0 ? Number(c.amount) : 1;
  const ms = c.unit === "minutes" ? amount * 60000 : c.unit === "days" ? amount * 86400000 : amount * 3600000;
  return new Date(booking.startAt).getTime() - ms;
}
// -> the first signal found ("opened an email", ...) or null. Reads the
// contact's own per-contact message file (getContactMessages), never the
// full message log.
export function findEngagementSince(contact, sinceMs, signals) {
  const s = signals || {};
  const after = (iso) => { const t = new Date(iso).getTime(); return t >= sinceMs; };
  if (s.emailOpen !== false) {
    const eng = contact.emailEngagement || {};
    if ((eng.openedAt && after(eng.openedAt)) || (eng.clickedAt && after(eng.clickedAt))) return "opened an email";
  }
  if (s.smsClick !== false && contact.smsEngagement?.clickedAt && after(contact.smsEngagement.clickedAt)) return "clicked a texted link";
  const messages = getContactMessages(contact.id);
  for (const m of messages) {
    if (m.direction === "inbound" && after(m.createdAt)) {
      if (m.channel === "email" && s.emailReply !== false) return "replied by email";
      if (m.channel === "sms" && s.smsReply !== false) return "replied by text";
    }
    if (s.emailOpen !== false && m.channel === "email" && m.direction === "outbound" &&
        (m.statusHistory || []).some(h => (h.status === "opened" || h.status === "clicked") && h.at && after(h.at))) return "opened an email";
  }
  return null;
}
// Runs when a run parked at a cancel_if_no_engagement step hits its
// cutoff. Returns false if it re-parked the run instead of deciding.
async function decideEngagementStep(run, flow, step) {
  const booking = run.bookingId ? getBookingById(run.bookingId) : null;
  if (!booking || booking.status !== "confirmed") { completeRun(run); return false; }
  const deadline = engagementDeadlineMs(booking, step);
  // Cutoff moved later since the run parked (meeting rescheduled, or the
  // step's cutoff shortened) -- wait for the new one.
  if (deadline > Date.now() + 60000) { run.waitUntil = new Date(deadline).toISOString(); saveRun(run); return false; }
  const contact = getContact(run.contactId);
  const sinceMs = new Date(booking.createdAt || run.enteredAt).getTime();
  const engaged = contact ? findEngagementSince(contact, sinceMs, step.config?.signals) : null;
  const at = new Date().toISOString();
  if (engaged) {
    run.history.push({ stepId: step.id, at, note: `kept -- ${engaged}` });
    run.currentStepId = step.yesStepId || null;
  } else {
    const cancelled = await cancelBookingById(booking.id, {
      by: "auto_no_engagement",
      byLabel: `the "${flow.name}" flow (no email open, link click, or reply before the cutoff)`,
      notify: step.config?.notify !== false,
    });
    run.history.push({ stepId: step.id, at, note: cancelled ? "cancelled -- no engagement" : "booking was no longer confirmed" });
    if (!cancelled) { completeRun(run); return false; }
    run.currentStepId = step.noStepId || null;
  }
  return true;
}

// ── YouTube "new video" trigger. Called by scheduler.js every tick; each
// active youtube_new_video flow is only actually checked every ~2 minutes.
// The FIRST check of a flow just records what's already on the channel (no
// backfill -- only uploads after activation fire), and a flow that goes
// inactive drops its record so re-activating later starts fresh the same way,
// instead of firing for everything uploaded while it was off. Each new video
// is marked seen BEFORE its run starts, so a crash can only skip one, never
// fire it twice. Contactless run: payload = {videoId, title, url, ...}.
const YT_POLL_STATE_FILE = "crm_youtube_poll_state.json";
const YT_POLL_EVERY_MS = 2 * 60 * 1000;
export async function pollYoutubeFlows() {
  const flows = readJson(FLOWS_FILE, []).filter(f => f.active && f.trigger?.type === "youtube_new_video" && f.trigger.config?.channelId);
  const state = readJson(YT_POLL_STATE_FILE, {}) || {};
  let dirty = false;
  for (const id of Object.keys(state)) {
    if (!flows.some(f => f.id === id)) { delete state[id]; dirty = true; }
  }
  for (const flow of flows) {
    const st = state[flow.id] || (state[flow.id] = { seen: [], seededAt: null, lastPollAt: 0, recent: [], lastError: null });
    if (Date.now() - (st.lastPollAt || 0) < YT_POLL_EVERY_MS) continue;
    st.lastPollAt = Date.now();
    dirty = true;
    try {
      const channelId = flow.trigger.config.channelId;
      const { channelTitle, videos } = await fetchChannelFeed(channelId);
      st.lastError = null;
      const asPayload = (v) => ({ videoId: v.videoId, title: v.title, url: `https://www.youtube.com/watch?v=${v.videoId}`, publishedAt: v.publishedAt, channelId, channelTitle });
      if (!st.seededAt) {
        st.seen = videos.map(v => v.videoId);
        st.seededAt = new Date().toISOString();
        st.recent = videos.slice(0, 5).map(asPayload);
        continue;
      }
      const fresh = videos.filter(v => !st.seen.includes(v.videoId)).reverse(); // oldest first
      for (const v of fresh) {
        st.seen.push(v.videoId);
        st.recent = [asPayload(v), ...st.recent].slice(0, 5);
        writeJson(YT_POLL_STATE_FILE, state);
        console.log(`[flows] new YouTube video ${v.videoId} ("${v.title}") -> flow "${flow.name}"`);
        startFlowRun(flow, null, asPayload(v));
      }
      st.seen = st.seen.slice(-200);
    } catch (e) {
      st.lastError = e.message;
      console.error(`[flows] YouTube poll failed for flow "${flow.name}":`, e.message);
    }
  }
  if (dirty) writeJson(YT_POLL_STATE_FILE, state);
}

// Drip step: same pacing as automations_backend.js's releaseDripQueues (at
// most config.perDay per Alaska day, spread across it or all at a set time --
// see dripAllowedSoFar -- in arrival order).
// A released run gets waitUntil = now and leaves the drip on the same pass
// below, exactly like a finished delay. Own state file -- this runs on the
// scheduler thread, the automation one on the send worker.
const FLOW_DRIP_STATE_FILE = "crm_flow_drip_state.json";
function releaseFlowDripQueues() {
  const flows = readJson(FLOWS_FILE, []).filter(f => f.active && Object.values(f.steps || {}).some(s => s.type === "drip"));
  if (!flows.length) return;
  const runs = readJson(RUNS_FILE, []);
  const now = new Date();
  const { day, secs } = dripClock(now);
  const state = readJson(FLOW_DRIP_STATE_FILE, {});
  let changed = false;
  for (const flow of flows) {
    for (const step of Object.values(flow.steps).filter(s => s.type === "drip")) {
      const key = `${flow.id}:${step.id}`;
      const entry = state[key]?.day === day ? state[key] : { day, released: 0 };
      // A drip toggled to skipped lets everyone already queued there go.
      const allowed = step.skipped ? Infinity : dripAllowedSoFar(step.config, secs) - entry.released;
      if (allowed <= 0) continue;
      const queue = runs.filter(r => r.flowId === flow.id && r.status === "active" && r.currentStepId === step.id && r.dripQueued === step.id && !r.waitUntil)
        .sort((a, b) => String(a.dripQueuedAt).localeCompare(String(b.dripQueuedAt)))
        .slice(0, allowed);
      if (!queue.length) continue;
      for (const r of queue) { r.waitUntil = now.toISOString(); delete r.dripQueued; r.updatedAt = now.toISOString(); }
      entry.released += queue.length;
      state[key] = entry;
      changed = true;
    }
  }
  if (changed) { writeJson(RUNS_FILE, runs); writeJson(FLOW_DRIP_STATE_FILE, state); }
}

// -- Application on file / wait for application helpers --
const durationMs = (c, fallback) => {
  const n = Number(c?.amount);
  if (!(n > 0)) return fallback;
  return c.unit === "days" ? n * 86400000 : c.unit === "minutes" ? n * 60000 : n * 3600000;
};
// The application's answers become {{payload.X}} tokens for the steps after
// it (booking fields win a same-named clash), plus the whole thing as
// {{payload.Application}}.
function mergeApplicationIntoPayload(run, app, source) {
  run.triggerPayload = { ...(app.formAnswers || {}), ...(run.triggerPayload || {}), "Application": applicationText(app), "Application Source": source || "" };
}
// forms_backend.js calls this after every form submission: a run waiting on
// wait_for_application for this contact (or this exact booking) moves on
// down YES once the application is on its booking.
export async function applicationSubmitted({ contactId, formId, bookingId }) {
  const runs = readJson(RUNS_FILE, []).filter(r => r.status === "active" && r.waitingApplication && (r.contactId === contactId || (bookingId && r.bookingId === bookingId)));
  if (!runs.length) return;
  const flows = readJson(FLOWS_FILE, []);
  for (const run of runs) {
    const flow = flows.find(f => f.id === run.flowId);
    const step = flow?.steps?.[run.currentStepId];
    if (!step || step.type !== "wait_for_application") continue;
    const ids = step.config?.formIds || [];
    if (run.bookingId !== bookingId && ids.length && !ids.includes(formId)) continue;
    const booking = run.bookingId ? getBookingById(run.bookingId) : null;
    if (!booking) continue;
    let app = applicationFromBooking(booking), source = booking.applicationSource;
    if (!app) {
      const hit = findApplicationOnFile(run.contactId, { formIds: [formId] });
      if (!hit) continue;
      app = hit.app; source = hit.source;
      attachApplicationToBooking(booking.id, app, source);
    }
    mergeApplicationIntoPayload(run, app, source);
    delete run.waitingApplication;
    run.waitUntil = null;
    run.history.push({ stepId: step.id, at: new Date().toISOString(), note: `application received: ${source || "form"}` });
    run.currentStepId = step.yesStepId || null;
    if (!run.currentStepId) { completeRun(run); continue; }
    saveRun(run);
    await advanceFlowRun(run, flow);
  }
}

// Called by scheduler.js every tick -- resumes any run whose delay step has expired.
export async function advanceDueFlowRuns() {
  try { releaseFlowDripQueues(); } catch (e) { console.error("[flows] drip release failed", e.message); }
  const runs = readJson(RUNS_FILE, []);
  const due = runs.filter(r => r.status === "active" && r.waitUntil && new Date(r.waitUntil).getTime() <= Date.now());
  for (const run of due) {
    const flow = readJson(FLOWS_FILE, []).find(f => f.id === run.flowId);
    if (!flow) continue;
    const delayStep = flow.steps[run.currentStepId];
    run.waitUntil = null;
    if (delayStep?.type === "wait_for_application") {
      // Waited the whole time with no application: take the NO path (one
      // last look first, in case it landed between ticks).
      delete run.waitingApplication;
      const booking = run.bookingId ? getBookingById(run.bookingId) : null;
      const app = booking ? applicationFromBooking(booking) : null;
      if (app) mergeApplicationIntoPayload(run, app, booking.applicationSource);
      run.history.push({ stepId: delayStep.id, at: new Date().toISOString(), note: app ? "application received" : "no application by the deadline" });
      run.currentStepId = (app ? delayStep.yesStepId : delayStep.noStepId) || null;
      if (!run.currentStepId) { completeRun(run); continue; }
      await advanceFlowRun(run, flow);
      continue;
    }
    if (delayStep?.type === "cancel_if_no_engagement") {
      const decided = await decideEngagementStep(run, flow, delayStep).catch(e => { console.error("[flows] engagement check failed", run.id, e.message); run.waitUntil = new Date(Date.now() + 60000).toISOString(); saveRun(run); return false; });
      if (!decided) continue;
      if (!run.currentStepId) { completeRun(run); continue; }
      await advanceFlowRun(run, flow);
      continue;
    }
    if (delayStep?.type === "delay" && delayStep.config?.from === "after_meeting") {
      const target = afterMeetingTargetMs(run, delayStep);
      if (target === null) { run.history.push({ stepId: delayStep.id, at: new Date().toISOString(), note: "booking cancelled -- stopped" }); completeRun(run); continue; }
      if (target > Date.now() + 60000) { run.waitUntil = new Date(target).toISOString(); run.history.push({ stepId: delayStep.id, at: new Date().toISOString(), note: "meeting rescheduled -- waiting for the new time" }); saveRun(run); continue; }
    }
    run.currentStepId = delayStep?.nextStepId || null;
    if (!run.currentStepId) { completeRun(run); continue; }
    await advanceFlowRun(run, flow);
  }
}

// Booking trigger calendars: eventTypeIds (any of these) or the older single
// eventTypeId. Empty = any booking.
export function bookingTriggerEventTypeIds(cfg) {
  const ids = Array.isArray(cfg?.eventTypeIds) ? cfg.eventTypeIds.filter(Boolean) : [];
  return ids.length ? ids : (cfg?.eventTypeId ? [cfg.eventTypeId] : []);
}
// Delay "after the call/session": the booking's end + the step's amount, or
// null when the run has no booking or the booking was cancelled.
function afterMeetingTargetMs(run, step) {
  const booking = run.bookingId ? getBookingById(run.bookingId) : null;
  if (!booking || booking.status === "cancelled") return null;
  const c = step.config || {};
  const ms = c.unit === "days" ? c.amount * 86400000 : c.unit === "hours" ? c.amount * 3600000 : c.amount * 60000;
  const end = new Date(booking.endAt || booking.startAt).getTime();
  return end + (Number(ms) || 0);
}

// Called by scheduler.js every tick -- resumes any run that's been "active"
// with no waitUntil (so NOT a legitimate delay pause) for way longer than a
// normal run should ever take. A real run finishes in well under a second
// once external calls are bounded by withTimeout above; anything still
// "active" after several minutes almost certainly got orphaned mid-flight
// -- e.g. a deploy restarting the container while a request was still
// awaiting a step (confirmed live: several runs frozen at different steps,
// all from webhook hits that landed right around a deploy). Resuming from
// run.currentStepId means whatever step it was stuck ON re-runs -- an
// at-least-once retry, not guaranteed-exactly-once -- but a duplicate
// email/sheet-row is a far smaller problem than a run stuck forever with
// nothing downstream of it ever executing and no record anywhere that
// something went wrong.
const STALE_RUN_MS = 3 * 60 * 1000;
export async function recoverStaleFlowRuns() {
  const runs = readJson(RUNS_FILE, []);
  const stale = runs.filter(r => r.status === "active" && !r.waitUntil && !r.dripQueued && Date.now() - new Date(r.enteredAt).getTime() > STALE_RUN_MS);
  for (const run of stale) {
    const flow = readJson(FLOWS_FILE, []).find(f => f.id === run.flowId);
    if (!flow) { completeRun(run); continue; } // flow deleted since -- nothing left to resume
    console.error(`[flows] resuming stale run ${run.id} (flow "${flow.name}", stuck at step ${run.currentStepId} since ${run.enteredAt})`);
    await advanceFlowRun(run, flow).catch(e => console.error("[flows] stale-run resume failed", run.id, e.message));
  }
}

function readRawBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => resolve(body));
  });
}

function newFlow(name) {
  return { id: randomUUID(), name: name || "Untitled Flow", active: false, trigger: { type: "webhook", config: {} }, steps: {}, startStepId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
function runCounts(flowId) {
  const runs = readJson(RUNS_FILE, []).filter(r => r.flowId === flowId);
  return { totalRuns: runs.length, activeRuns: runs.filter(r => r.status === "active").length };
}
// Per-step "how many active runs currently sit here" for the builder's step
// cards -- previously never wired up at all (the frontend's runCounts stayed
// permanently {}), so every card showed "0 here"/"0 waiting" regardless of
// real data.
function stepCounts(flowId) {
  const runs = readJson(RUNS_FILE, []).filter(r => r.flowId === flowId && r.status === "active");
  const counts = {};
  runs.forEach(r => { if (r.currentStepId) counts[r.currentStepId] = (counts[r.currentStepId] || 0) + 1; });
  return counts;
}

export async function handleFlowsRequest(req, res, url) {
  const p = url.pathname;

  // ── PRA app: a student moved up a level on the Levels sheet ("8 CERTIFICATE").
  // Key-auth (x-pra-app-key = PRA_APP_BRIDGE_KEY). Finds the contact by the
  // app account's email/phone and fires the level_up trigger.
  if (p === "/api/bridge/level-up" && req.method === "POST") {
    const want = process.env.PRA_APP_BRIDGE_KEY || "", got = String(req.headers["x-pra-app-key"] || "");
    if (!want || got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return sendJson(res, 401, { error: "Bad key" });
    const ev = await readJsonBody(req);
    // The student's OWN contact, not the oldest one sharing their email/phone
    // (Lee 2026-12-17: Brad got "Congrats Polly", Kev Polk matched Sabrie Polk,
    // Julian Maroldt matched Scott Ellyson). Name match first, then the email
    // match, then the phone match. A kid with no contact of their own lands on
    // the parent's (right phone/email) but is greeted by their own name.
    const nm = s => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    const sf = nm(ev.first), sl = nm(ev.last);
    const firstOk = c => { const f = nm(c.first); return !!f && !!sf && (f === sf || f.startsWith(sf) || sf.startsWith(f)); };
    let match = null;
    try {
      const email = String(ev.email || "").trim().toLowerCase(), phone = String(ev.phone || "");
      const byEmail = email ? findContactCandidatesDb(email, "") : [], byPhone = findContactCandidatesDb("", phone);
      const all = [...byEmail, ...byPhone.filter(c => !byEmail.some(x => x.id === c.id))];
      match = all.find(c => firstOk(c) && (!sl || nm(c.last) === sl)) || all.find(firstOk) || byEmail[0] || byPhone[0] || null;
    } catch (e) { console.error("[level-up] contact match", e.message); }
    const contactId = match?.id || null;
    if (!contactId) { console.log("[level-up] no CRM contact for", ev.first, ev.last, ev.email || "", ev.phone || ""); return sendJson(res, 200, { ok: true, matched: false }); }
    const payload = { ...ev, eventId: ev.id, first_name: ev.first, last_name: ev.last, ...(firstOk(match) ? {} : { contactFirst: String(ev.first || "").trim() }) };
    const started = fireFlowTrigger("level_up", { contactId, payload });
    console.log(`[level-up] ${ev.first} ${ev.last} ${ev.label} -> contact ${contactId}, ${started} flow(s)`);
    return sendJson(res, 200, { ok: true, matched: true, contactId, started });
  }

  // ── Public: no Zapier in the middle -- point a Framer form's "Send to a
  // URL" action (or anything else) straight at this. Same URL contract as
  // the retired webhooks_backend.js so nothing external needs to change.
  const framerMatch = p.match(/^\/api\/webhooks\/framer\/([^/]+)$/);
  if (framerMatch && req.method === "POST") {
    const flows = readJson(FLOWS_FILE, []);
    const flow = flows.find(f => f.trigger?.type === "webhook" && f.trigger.config?.webhookToken === framerMatch[1]);
    if (!flow) { res.writeHead(404); res.end("Unknown form"); return true; }

    const contentType = req.headers["content-type"] || "";
    let fields = {};
    if (contentType.includes("application/json")) fields = await readJsonBody(req);
    else { const raw = await readRawBody(req); fields = Object.fromEntries(new URLSearchParams(raw)); }

    if (!flow.active) { res.writeHead(200); res.end(); return true; } // accept + no-op so a paused flow doesn't error the external form

    // Framer (or whatever's calling this) retries on a slow/failed
    // response -- up to 5 times, confirmed live: a real lead's single form
    // submission produced 5 separate flow runs within 17 seconds, each
    // independently emailing/texting the same person, because nothing here
    // was idempotent against a retried call. Dedup against an identical
    // payload already submitted to this same flow in the last couple
    // minutes, rather than trying to make every downstream step itself
    // idempotent -- still responds 200 either way, so a genuine retry stops
    // erroring on the sender's end too. Checked via disk (not an in-memory
    // cache) specifically so it survives this process restarting mid-retry-
    // storm, which is exactly the kind of moment a retry storm happens in.
    const recentRuns = readJson(RUNS_FILE, []);
    const payloadKey = JSON.stringify(fields);
    const dedupeCutoffMs = Date.now() - 2 * 60 * 1000;
    const isDuplicate = recentRuns.some(r => r.flowId === flow.id &&
      JSON.stringify(r.triggerPayload || {}) === payloadKey &&
      new Date(r.enteredAt).getTime() > dedupeCutoffMs);

    // Respond BEFORE any writes -- confirmed live, this volume's per-file-
    // write latency alone was regularly eating 5-8+ seconds (writeJson on
    // an array writes it one element at a time, see writeJsonToDisk's own
    // comment on why -- each of those small writeSync calls apparently
    // costs real wall-clock time here), consistently landing close to or
    // past whatever window Framer/the caller waits before deciding to
    // retry. Two reads (above) is now the only I/O left before this
    // response; everything that WRITES happens after, since nothing past
    // this point can make the caller retry anymore -- it already has its
    // 2xx.
    sendJson(res, 200, { ok: true, deduped: isDuplicate });
    if (isDuplicate) return true;

    // A Framer phone field sends whatever was typed -- national format ("07497
    // 519636", "0431 414 124") with no country code -- and nothing after this
    // point (the flow's Add/Update Contact step, the notification email, the
    // Sheet row) ever adds one. Fixed here, once, before it fans out. Number
    // shape only (see phone_util.js) -- deliberately no IP guess, because this
    // request may come from Framer's servers rather than the visitor's browser.
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v === "string" && v.trim() && (flow.trigger.config?.fieldMap?.[k] === "phone" || /^(phone|mobile|cell|tel)/i.test(k))) fields[k] = normalizePhoneForCapture(v);
    }

    // Captured even while the flow is still being built (inactive) -- same
    // "send a real test hit and we'll show you what arrived" flow Zapier's
    // trigger step uses, so the field-mapping UI has real field names to
    // work with instead of the builder guessing them blind. Kept to the 5
    // most recent so this can't grow unbounded on a busy form.
    flow.trigger.config = { ...flow.trigger.config, samples: [fields, ...(flow.trigger.config.samples || [])].slice(0, 5) };
    writeJson(FLOWS_FILE, statusRefsToIds(flows));

    // No contact resolution here anymore -- that's now an explicit
    // "Add/Update Contact" step the flow itself contains (usually first),
    // so it's visible/editable in the builder instead of an implicit
    // upsert baked into the trigger. A flow with no such step just never
    // gets a contact, and every contact-dependent step downstream no-ops.
    startFlowRun(flow, null, fields);
    return true;
  }

  // ── Authed: flow management ───────────────────────────────────────────
  if (!p.startsWith("/api/flows")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/flows" && req.method === "GET") {
    const flows = readJson(FLOWS_FILE, []);
    return sendJson(res, 200, { flows: flows.map(f => ({ ...f, ...runCounts(f.id) })) });
  }
  // The "$ = bought low ticket" switch (low-ticket-toggle.js), one per flow:
  // asked for by flow, by calendar, or by form (its own flows plus those of a
  // calendar step inside it).
  if (p === "/api/flows/low-ticket-mark" && req.method === "GET") {
    const q = k => url.searchParams.get(k) || "";
    let calendars = [q("eventTypeId")].filter(Boolean);
    if (q("formId")) {
      const slugs = (readJson("crm_forms.json", []).find(f => f.id === q("formId"))?.fields || []).filter(f => f.type === "calendar" && f.eventTypeSlug).map(f => f.eventTypeSlug);
      if (slugs.length) calendars = readJson("crm_event_types.json", []).filter(e => slugs.some(s => e.slug === s || (e.previousSlugs || []).includes(s))).map(e => e.id);
    }
    const hits = f => {
      const c = f.trigger?.config || {};
      if (q("flowId")) return f.id === q("flowId");
      if (f.trigger?.type === "booking_created") return [...(c.eventTypeIds || []), c.eventTypeId].some(id => id && calendars.includes(id));
      return f.trigger?.type === "form_submitted" && !!q("formId") && c.formId === q("formId");
    };
    const flows = readJson(FLOWS_FILE, []).filter(hits).map(f => ({ id: f.id, name: f.name, on: lowTicketMarkOn(f), subject: noticeSubjects(f)[0] })).filter(f => f.subject);
    return sendJson(res, 200, { flows });
  }
  if (p === "/api/flows/low-ticket-mark" && req.method === "POST") {
    const { flowId, on } = await readJsonBody(req);
    if (!readJson(FLOWS_FILE, []).some(f => f.id === flowId)) return sendJson(res, 404, { error: "Flow not found" });
    setLowTicketMark(flowId, on);
    return sendJson(res, 200, { ok: true, on: !!on });
  }
  if (p === "/api/flows" && req.method === "POST") {
    const { name } = await readJsonBody(req);
    const flows = readJson(FLOWS_FILE, []);
    const flow = newFlow(name);
    flows.push(flow);
    writeJson(FLOWS_FILE, statusRefsToIds(flows));
    return sendJson(res, 200, { ok: true, flow });
  }

  // ── Google Sheets browsing -- powers the google_sheet step's visual
  // picker (search a spreadsheet by name -> pick a real tab -> map real
  // column headers) instead of making someone paste a spreadsheet ID and
  // guess column order blind. Placed ahead of the generic /api/flows/:id
  // matcher below since these are multi-segment paths under /api/flows/
  // that would otherwise never be reached (same shadowing bug already hit
  // once with /api/flows/sheets-status).
  if (p === "/api/flows/sheets/search" && req.method === "GET") {
    if (!sheetsConfigured()) return sendJson(res, 200, { files: [] });
    try {
      const accessToken = await getSheetsAccessToken();
      const q = (url.searchParams.get("q") || "").trim();
      const nameClause = q ? ` and name contains '${q.replace(/[\\']/g, "\\$&")}'` : "";
      const driveQuery = `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false${nameClause}`;
      const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(driveQuery)}&fields=files(id,name)&pageSize=20&orderBy=modifiedTime desc`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const d = await r.json();
      if (!r.ok) return sendJson(res, 200, { files: [], error: d.error?.message });
      return sendJson(res, 200, { files: d.files || [] });
    } catch (e) {
      return sendJson(res, 200, { files: [], error: e.message });
    }
  }
  const sheetTabsMatch = p.match(/^\/api\/flows\/sheets\/([^/]+)\/tabs$/);
  if (sheetTabsMatch && req.method === "GET") {
    try {
      const accessToken = await getSheetsAccessToken();
      const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetTabsMatch[1]}?fields=sheets.properties.title,sheets.properties.hidden`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const d = await r.json();
      if (!r.ok) return sendJson(res, 400, { error: d.error?.message || "Could not read that spreadsheet" });
      // Excludes tabs hidden in the sheet itself -- someone browsing a
      // spreadsheet full of scratch/archive tabs shouldn't have to pick
      // through ones nobody's meant to see.
      return sendJson(res, 200, { tabs: (d.sheets || []).filter(s => !s.properties.hidden).map(s => s.properties.title) });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  // Title + each tab's gid, so a sheet step can link straight to its tab.
  const sheetMetaMatch = p.match(/^\/api\/flows\/sheets\/([^/]+)\/meta$/);
  if (sheetMetaMatch && req.method === "GET") {
    try {
      const accessToken = await getSheetsAccessToken();
      const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetMetaMatch[1])}?fields=properties.title,sheets.properties.title,sheets.properties.sheetId`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const d = await r.json();
      if (!r.ok) return sendJson(res, 400, { error: d.error?.message || "Could not read that spreadsheet" });
      return sendJson(res, 200, { title: d.properties?.title || "", tabs: (d.sheets || []).map(s => ({ title: s.properties.title, gid: s.properties.sheetId })) });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  const sheetHeadersMatch = p.match(/^\/api\/flows\/sheets\/([^/]+)\/headers$/);
  if (sheetHeadersMatch && req.method === "GET") {
    try {
      const headers = await getSheetHeaders(sheetHeadersMatch[1], url.searchParams.get("tab") || "Sheet1");
      return sendJson(res, 200, { headers });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  if (p === "/api/flows/sheets-status" && req.method === "GET") {
    return sendJson(res, 200, { configured: sheetsConfigured() });
  }

  if (p === "/api/flows/ac-refs" && req.method === "GET") {
    if (!acConfigured()) return sendJson(res, 200, { configured: false, lists: [], automations: [], customFields: [] });
    const [lists, automations, customFields] = await Promise.all([fetchAcListsForPicker(), fetchAcAutomationsForPicker(), fetchAcCustomFieldsForPicker()]);
    return sendJson(res, 200, { configured: true, lists, automations, customFields });
  }

  const flowMatch = p.match(/^\/api\/flows\/([^/]+)$/);
  if (flowMatch) {
    const flows = readJson(FLOWS_FILE, []);
    const flow = flows.find(f => f.id === flowMatch[1]);
    if (req.method === "GET") {
      if (!flow) return sendJson(res, 404, { error: "Flow not found" });
      return sendJson(res, 200, { flow, webhookUrlBase: "/api/webhooks/framer/", stepCounts: stepCounts(flow.id) });
    }
    if (req.method === "PATCH") {
      if (!flow) return sendJson(res, 404, { error: "Flow not found" });
      const body = await readJsonBody(req);
      // Captured up front: the trigger-config editor (flow-builder.html)
      // rebuilds trigger.config from scratch on every save (webhookToken +
      // fieldMap only) with no idea "samples" exists on it -- without this,
      // saving the trigger silently deletes whatever Pull Sample Data had
      // captured.
      const oldSamples = flow.trigger?.type === "webhook" ? flow.trigger.config?.samples : undefined;
      // A Delay step's own waitUntil is a snapshot computed once, when a
      // run first reaches that step, from whatever amount/unit it had at
      // that moment (see the "delay" branch that advances runs forward).
      // Editing the step afterward silently did nothing for anyone already
      // parked there -- only new arrivals would see the new duration, which
      // reads as the edit not working. automations_backend.js and
      // workflows_backend.js's own PATCH handlers already fix this exact
      // gap for their own Wait steps (confirmed live for both: changing a
      // 10,000-day placeholder down to 1 day left already-enrolled contacts
      // waiting on their original due date) -- Flows never got the same
      // fix. Detect a changed Delay step's amount/unit here (matched by
      // step id, stable across saves) and re-anchor every run currently
      // sitting at that step to when IT entered the step + the new duration.
      if ("steps" in body && body.steps && typeof body.steps === "object") {
        const oldSteps = flow.steps || {};
        const newSteps = body.steps;
        const changedDelayStepIds = Object.keys(newSteps).filter(id => {
          const oldStep = oldSteps[id], newStep = newSteps[id];
          return oldStep?.type === "delay" && newStep?.type === "delay" &&
            (oldStep.config?.amount !== newStep.config?.amount || oldStep.config?.unit !== newStep.config?.unit || oldStep.config?.from !== newStep.config?.from);
        });
        if (changedDelayStepIds.length) {
          const runs = readJson(RUNS_FILE, []);
          let touched = false;
          for (const run of runs) {
            if (run.flowId === flow.id && run.status === "active" && run.waitUntil && changedDelayStepIds.includes(run.currentStepId)) {
              const step = newSteps[run.currentStepId];
              if (step.config?.from === "after_meeting") {
                const target = afterMeetingTargetMs(run, step);
                if (target !== null) { run.waitUntil = new Date(target).toISOString(); touched = true; }
                continue;
              }
              const ms = step.config.unit === "days" ? step.config.amount * 86400000
                : step.config.unit === "hours" ? step.config.amount * 3600000
                : step.config.amount * 60000;
              // From when THIS run reached the delay, not from the edit --
              // each run keeps its own timer (see automations_backend.js's
              // identical wait-step re-anchor).
              const entered = [...(run.history || [])].reverse().find(h => h.stepId === run.currentStepId)?.at;
              const base = entered && !isNaN(new Date(entered)) ? new Date(entered).getTime() : Date.now();
              run.waitUntil = new Date(base + (Number(ms) || 0)).toISOString();
              touched = true;
            }
          }
          if (touched) writeJson(RUNS_FILE, runs);
        }
        // Same idea for a cancel_if_no_engagement step whose cutoff changed:
        // re-park waiting runs at the new "N before the meeting" time.
        const changedCutoffStepIds = Object.keys(newSteps).filter(id => {
          const oldStep = oldSteps[id], newStep = newSteps[id];
          return oldStep?.type === "cancel_if_no_engagement" && newStep?.type === "cancel_if_no_engagement" &&
            (oldStep.config?.amount !== newStep.config?.amount || oldStep.config?.unit !== newStep.config?.unit);
        });
        if (changedCutoffStepIds.length) {
          const runs = readJson(RUNS_FILE, []);
          let touched = false;
          for (const run of runs) {
            if (run.flowId !== flow.id || run.status !== "active" || !run.waitUntil || !changedCutoffStepIds.includes(run.currentStepId)) continue;
            const booking = run.bookingId ? getBookingById(run.bookingId) : null;
            if (!booking) continue;
            run.waitUntil = new Date(Math.max(Date.now(), engagementDeadlineMs(booking, newSteps[run.currentStepId]))).toISOString();
            touched = true;
          }
          if (touched) writeJson(RUNS_FILE, runs);
        }
      }
      for (const k of ["name", "trigger", "steps", "startStepId", "active"]) if (k in body) flow[k] = body[k];
      // Lazily mint the webhook's URL token the first time a flow's trigger
      // becomes "webhook" -- the client never invents this itself so the
      // URL can't collide/be predicted.
      if (flow.trigger?.type === "webhook" && !flow.trigger.config?.webhookToken) {
        flow.trigger.config = { ...flow.trigger.config, webhookToken: randomBytes(12).toString("hex") };
      }
      if (flow.trigger?.type === "webhook" && !flow.trigger.config?.samples && oldSamples?.length) {
        flow.trigger.config = { ...flow.trigger.config, samples: oldSamples };
      }
      flow.updatedAt = new Date().toISOString();
      writeJson(FLOWS_FILE, statusRefsToIds(flows));
      return sendJson(res, 200, { ok: true, flow });
    }
    if (req.method === "DELETE") {
      writeJson(FLOWS_FILE, flows.filter(f => f.id !== flowMatch[1]));
      writeJson(RUNS_FILE, readJson(RUNS_FILE, []).filter(r => r.flowId !== flowMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  // Relocates every active run currently sitting at the step being deleted --
  // called by the builder right before it actually deletes that step, so
  // contacts mid-flow don't just vanish into a dangling currentStepId.
  // toStepId=null means "no destination", so those runs are simply marked
  // done instead. Reuses the real advanceFlowRun engine (not a fake state
  // copy) so a destination step's own side effects (send_email, add_to_ac,
  // etc.) and pause behavior (delay's waitUntil) work exactly like a normal
  // arrival, rather than leaving a run "active" with no waitUntil -- which
  // advanceDueFlowRuns() would never pick up, silently stranding it forever.
  const moveRunsMatch = p.match(/^\/api\/flows\/([^/]+)\/steps\/([^/]+)\/move-runs$/);
  if (moveRunsMatch && req.method === "POST") {
    const flows = readJson(FLOWS_FILE, []);
    const flow = flows.find(f => f.id === moveRunsMatch[1]);
    if (!flow) return sendJson(res, 404, { error: "Flow not found" });
    const { toStepId } = await readJsonBody(req);
    const runs = readJson(RUNS_FILE, []).filter(r => r.flowId === flow.id && r.currentStepId === moveRunsMatch[2] && r.status === "active");
    for (const run of runs) {
      if (!toStepId) { completeRun(run); continue; }
      run.currentStepId = toStepId;
      run.waitUntil = null;
      saveRun(run);
      await advanceFlowRun(run, flow).catch(e => console.error("[flows] move-runs advance failed", e.message));
    }
    return sendJson(res, 200, { moved: runs.length });
  }

  const activeMatch = p.match(/^\/api\/flows\/([^/]+)\/active$/);
  if (activeMatch && req.method === "POST") {
    const flows = readJson(FLOWS_FILE, []);
    const flow = flows.find(f => f.id === activeMatch[1]);
    if (!flow) return sendJson(res, 404, { error: "Flow not found" });
    const { active } = await readJsonBody(req);
    flow.active = !!active;
    flow.updatedAt = new Date().toISOString();
    writeJson(FLOWS_FILE, statusRefsToIds(flows));
    return sendJson(res, 200, { ok: true, flow });
  }

  const runsMatch = p.match(/^\/api\/flows\/([^/]+)\/runs$/);
  if (runsMatch && req.method === "GET") {
    const runs = readJson(RUNS_FILE, []).filter(r => r.flowId === runsMatch[1]).sort((a, b) => new Date(b.enteredAt) - new Date(a.enteredAt)).slice(0, 100);
    const contactsById = getContactsMapByIds(runs.map(r => r.contactId));
    const withContact = runs.map(r => {
      const c = contactsById.get(r.contactId);
      return { ...r, contact: c ? { first: c.first, last: c.last, email: c.email } : null };
    });
    return sendJson(res, 200, { runs: withContact });
  }

  // Recent real trigger data, same idea as Zapier's "test trigger" step --
  // lets the builder show real field names/values instead of the user
  // guessing them blind, and offers them as click-to-insert tokens for
  // other steps' template fields (e.g. google_sheet columns). Filenames are
  // inlined rather than imported from forms_backend.js/scheduling_backend.js
  // to avoid a circular import (both of those already import fireFlowTrigger
  // from this file).
  const samplesMatch = p.match(/^\/api\/flows\/([^/]+)\/samples$/);
  if (samplesMatch && req.method === "GET") {
    const flow = readJson(FLOWS_FILE, []).find(f => f.id === samplesMatch[1]);
    if (!flow) return sendJson(res, 404, { error: "Flow not found" });
    const type = flow.trigger?.type;

    if (type === "webhook") {
      return sendJson(res, 200, { samples: flow.trigger.config?.samples || [] });
    }
    // form_abandoned ("started but not finished") carries the same answer
    // shape as a submission, so its samples are that form's real unfinished
    // captures first, topped up with its completed submissions.
    if (type === "form_submitted" || type === "form_abandoned") {
      const forms = readJson("crm_forms.json", []);
      let responses = readJson("crm_form_responses.json", []).filter(r => !r.partial); // not "save after every step" drafts
      if (type === "form_abandoned") {
        const unfinished = readJson("crm_form_partials.json", []).filter(x => x.status === "abandoned").map(x => ({ formId: x.formId, answers: x.answers || {}, timezone: x.timezone, submittedAt: x.firedAt || x.lastActivityAt }));
        responses = [...unfinished, ...responses];
      }
      const formId = flow.trigger.config?.formId;
      if (formId) responses = responses.filter(r => r.formId === formId);
      responses = responses.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt)).slice(0, 5);
      // fieldLabels (code -> current question wording) is for the token
      // picker's display text ONLY -- every sample itself is still
      // dual-keyed (code AND label, same as the real trigger payload -- see
      // forms_backend.js's own labeledAnswers) so an ALREADY-built
      // template's {{payload.<old label>}} token still finds a match here
      // too, not just at actual send time.
      const fieldLabels = {};
      // From the form's own definition (not just the answered fields of the
      // last few responses), so the picker can always tell a code from its
      // label-keyed duplicate -- including on a form with no submissions yet.
      const configuredForm = formId ? forms.find(f => f.id === formId) : null;
      (configuredForm?.fields || []).forEach(f => { if (f.label && f.type !== "headline" && f.type !== "statement" && f.type !== "page_break") fieldLabels[f.code || f.label || f.type] = f.label; });
      // Full question metadata (not just code->label) for the If/Then step's
      // Field dropdown (flow-builder.html) -- lets it offer this form's own
      // dropdown/multiple_choice questions with their REAL configured
      // options as Value choices, same quality bar as the built-in Status/
      // Program Type fields, instead of a free-text guess.
      const answerableFields = (configuredForm?.fields || [])
        .filter(f => !["statement", "headline", "image", "video", "calendar", "page_break"].includes(f.type))
        .map(f => ({ code: f.code || f.label || f.type, label: f.label || f.type, type: f.type, options: (f.options || []).map(o => o.label) }));
      const samples = responses.map(r => {
        const form = forms.find(f => f.id === r.formId);
        const labeled = {};
        (form?.fields || []).forEach(f => {
          if (r.answers[f.id] !== undefined && r.answers[f.id] !== "") {
            const val = Array.isArray(r.answers[f.id]) ? r.answers[f.id].join(", ") : r.answers[f.id];
            const key = f.code || f.label || f.type;
            labeled[key] = val;
            if (f.label) { labeled[f.label] = val; fieldLabels[key] = f.label; }
          }
        });
        // Always present (blank for a response taken before this was
        // captured) so "Timezone" is offered in the token picker right away,
        // not only after the next submission -- see forms_backend.js.
        if (!("Timezone" in labeled)) labeled["Timezone"] = r.timezone || "";
        return labeled;
      });
      return sendJson(res, 200, { samples, fieldLabels, fields: answerableFields });
    }
    if (type === "booking_created") {
      const eventTypes = readJson("crm_event_types.json", []);
      let bookings = readJson("crm_bookings.json", []);
      const triggerIds = bookingTriggerEventTypeIds(flow.trigger.config || {});
      if (triggerIds.length) bookings = bookings.filter(b => triggerIds.includes(b.eventTypeId));
      bookings = bookings.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 5);
      // fieldLabels merged newest-first (bookings is already sorted that
      // way) -- only fills in a code the first time it's seen, so the most
      // recent booking's wording for a given question wins, same "favors
      // the latest" precedence the trigger-payload example lookups already
      // use elsewhere in this file.
      const fieldLabels = {};
      bookings.forEach(b => {
        const labels = b.formAnswerLabels && typeof b.formAnswerLabels === "object" ? b.formAnswerLabels : {};
        for (const [k, v] of Object.entries(labels)) if (!(k in fieldLabels)) fieldLabels[k] = v;
      });
      // Same precedence as the real trigger payload (scheduling_backend.js)
      // -- b.formAnswers spread first so the fixed fields always win a
      // same-named collision, and so a calendar-embedded form's OTHER
      // questions (Career, Goals, ...) show up here as pickable tokens too,
      // not just the fixed booking fields.
      const samples = bookings.map(b => ({
        ...(b.formAnswers && typeof b.formAnswers === "object" ? b.formAnswers : {}),
        "Event Type": eventTypes.find(e => e.id === b.eventTypeId)?.name || "",
        "When": new Date(b.startAt).toLocaleString(),
        "Name": b.name, "Email": b.email, "Phone": b.phone, "Notes": b.notes || "",
        "Timezone": b.timezone || "",
        // Same rendering as scheduling_backend.js's formatWhenWithZoneName --
        // only bookings saved after calendarTimezone was recorded have one.
        ...(b.calendarTimezone ? { "Calendar Time": new Date(b.startAt).toLocaleString("en-US", { timeZone: b.calendarTimezone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) } : {}),
      }));
      return sendJson(res, 200, { samples, fieldLabels });
    }
    if (type === "youtube_new_video") {
      // Real recent uploads once the poller has seen the channel; before that,
      // one blank row so {{payload.videoId}} etc. are still pickable tokens.
      const recent = readJson(YT_POLL_STATE_FILE, {})?.[flow.id]?.recent || [];
      return sendJson(res, 200, { samples: recent.length ? recent : [{ videoId: "", title: "", url: "", publishedAt: "", channelId: "", channelTitle: "" }] });
    }
    if (type === "status_changed") {
      // No real "recent hits" history for this trigger (unlike a webhook/
      // form/booking) -- one blank row so {{payload.status}}/{{payload.
      // prevStatus}} are still pickable tokens in later steps.
      return sendJson(res, 200, { samples: [{ status: "", prevStatus: "" }] });
    }
    if (type === "level_up") {
      // The newest real run's payload (its certificate + discount card links),
      // so the step editors show what students actually got. Falls back to a
      // made-up row (no pictures) before the first run.
      const latest = readJson(RUNS_FILE, [])
        .filter(r => r.flowId === flow.id && r.triggerPayload && (r.triggerPayload.certificateUrl || r.triggerPayload.discountImageUrl))
        .sort((a, b) => String(b.enteredAt || "").localeCompare(String(a.enteredAt || "")))[0];
      if (latest) return sendJson(res, 200, { samples: [latest.triggerPayload] });
      return sendJson(res, 200, { samples: [{ first: "Lee", last: "Weiland", program: "Gym", category: "HANDSTAND", from: "9", to: "10", label: "HANDSTAND · LEVEL 10", certificateUrl: "", discountCode: "LEVELUP30", discountPercent: 30, storeUrl: "https://www.pacificrimathletics.com/shop", discountImageUrl: "" }] });
    }
    return sendJson(res, 200, { samples: [] });
  }

  return false;
}
