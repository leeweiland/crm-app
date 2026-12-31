import { statusLabel, statusId as statusId_, statusRefsToIds, builtInStatus } from "./refs.js";
import { randomUUID, randomBytes, createHmac, createHash, timingSafeEqual } from "crypto";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, updateJsonArrayRecordsByIds, USERS_FILE } from "./auth_backend.js";
import { findContactMatch, applyAdvancingStatus } from "./segments_shared.js";
import { getAllContacts, createContact, updateContactsByIds, findContactMatchDb, getContactById, getContactsMapByIds, anyIdentityMatchHasStatus } from "./contacts_db.js";
import { STATUSES_FILE } from "./statuses_backend.js";
import { logMessage } from "./message_log.js";
import { fireTrigger, checkAutomationGoal } from "./automations_backend.js";
import { fireWorkflowTrigger, checkConversionGoal } from "./workflows_backend.js";
import { syncContactFields, getContactByIdFast, getContactRawByEmail } from "./sqlite_inbox.js";
import { sendEmail } from "./email_backend.js";
import { sendSms } from "./sms_backend.js";
import { applyMergeTags } from "./block_editor_shared.js";
import { fireFlowTrigger } from "./flows_backend.js";
import { claimVisitorHistory } from "./tracking_backend.js";
import { normalizePhoneForRequest } from "./phone_util.js";
import { resolveContactTimezone } from "./contact_timezone.js";
import { getPublicBaseUrl } from "./integrations_backend.js";
import { buildGoogleCalendarLink, buildOutlookCalendarLink, buildIcs } from "./calendar_links.js";
import { clearOptOutsOnEngagement } from "./optin_on_engagement.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const EVENT_TYPES_FILE = "crm_event_types.json";
export const BOOKINGS_FILE = "crm_bookings.json";
export const AVAILABILITY_FILE = "crm_availability.json"; // legacy global availability -- read once to seed the "default" calendar below, never written again
export const TEAM_CALENDARS_FILE = "crm_team_calendars.json"; // legacy flat name+email list -- read once to seed CALENDARS_FILE, never written again
export const CALENDARS_FILE = "crm_calendars.json";

// Availability is per-calendar now, not one global setting -- different
// people (different Google Calendars) have different hours, notice,
// buffers, and how far out they want to take bookings.
const DEFAULT_CALENDAR_AVAILABILITY = {
  timezone: "America/Anchorage",
  minNoticeMinutes: 120,
  // 0 = Sunday ... 6 = Saturday. null = closed that day.
  weekly: {
    "0": null,
    "1": { start: "09:00", end: "17:00" },
    "2": { start: "09:00", end: "17:00" },
    "3": { start: "09:00", end: "17:00" },
    "4": { start: "09:00", end: "17:00" },
    "5": { start: "09:00", end: "17:00" },
    "6": null,
  },
  dateOverrides: {}, // "YYYY-MM-DD": { closed: true }
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  // How far apart candidate start times are offered, independent of the
  // event type's own duration -- a 30-min meeting on a 15-min interval
  // still shows a new start every 15 minutes (9:00, 9:15, 9:30...); booking
  // one just uses up however many of those 15-min slots its duration +
  // buffers actually span (real conflict-checking below, not this number).
  slotIntervalMinutes: 15,
  // "days": show every open slot in the next rollingAmount days, even if
  // that's zero on a slow month. "slots": keep searching forward (capped at
  // SEARCH_CAP_DAYS) until rollingAmount actual slots have been found, so a
  // booked-solid person still always has *something* bookable to show.
  rollingMode: "days",
  rollingAmount: 21,
  // What to do when the exact slot someone picked gets taken by someone
  // else in the gap between them seeing it as open and this calendar's
  // booking request actually being processed -- real now that a
  // redirect-configured event type leaves the page before the server's
  // even heard back (see book.html's submitBooking), so there's no one
  // left to show a "pick another time" error to. "doubleBook": book the
  // exact time anyway, same as if there'd been no conflict -- simplest,
  // never loses or delays a lead, at the cost of occasionally overlapping
  // two people on one calendar (rare: it only fires on a genuine same-
  // second race, not routine volume). "nextAvailable": silently move them
  // to the next open slot instead. Default is doubleBook; switch a
  // calendar to nextAvailable if double-bookings turn out to be a real
  // problem for it.
  conflictResolution: "doubleBook",
};
const SLOT_GRID_MINUTES = 15;
const SEARCH_CAP_DAYS = 180;

// Same two embed patterns Calendly offers: an inline widget (auto-scans for
// `.scheduling-inline-widget[data-url]` on load and injects an iframe) and
// a popup widget (`SchedulingWidget.initPopupWidget({url})`, called from an
// onclick). Kept dependency-free and small enough to inline-review at a glance.
const WIDGET_JS = `(function(){
  // Same reasoning as forms-widget.js's withVid -- hands the parent Framer
  // page's crm_vid (visitor id) across to this iframe (a different origin)
  // via a query param, since the iframe can't read a cookie set on the
  // parent's own origin.
  function withVid(url){
    var m = document.cookie.match(/(?:^|; )crm_vid=([^;]*)/);
    var vid = m && m[1];
    // First visit: this embed can run before track.js has set crm_vid, and the
    // booking/submission then can't be linked to the ad click that brought the
    // visitor in. Set it here instead -- track.js reuses an existing crm_vid.
    if (!vid) {
      vid = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : (function(){ var s = ''; for (var i = 0; i < 32; i++) s += Math.floor(Math.random()*16).toString(16); return s; })();
      document.cookie = 'crm_vid=' + vid + '; max-age=31536000; path=/; SameSite=Lax';
    }
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'vid=' + vid;
  }
  function injectStyles(){
    if (document.getElementById('scheduling-widget-styles')) return;
    var s = document.createElement('style');
    s.id = 'scheduling-widget-styles';
    s.textContent = '.scheduling-overlay{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:999999;display:flex;align-items:center;justify-content:center;padding:20px}.scheduling-overlay iframe{width:100%;max-width:900px;height:90vh;border:0;border-radius:12px;background:#fff}.scheduling-overlay .scheduling-close{position:absolute;top:20px;right:24px;color:#fff;font-size:32px;cursor:pointer;background:none;border:none;line-height:1}';
    document.head.appendChild(s);
  }
  function openPopup(opts){
    injectStyles();
    var overlay = document.createElement('div');
    overlay.className = 'scheduling-overlay';
    var close = document.createElement('button');
    close.className = 'scheduling-close';
    close.innerHTML = '\\u00d7';
    close.onclick = function(){ document.body.removeChild(overlay); };
    var iframe = document.createElement('iframe');
    iframe.src = withVid(opts.url);
    overlay.appendChild(iframe);
    overlay.appendChild(close);
    overlay.addEventListener('click', function(e){ if (e.target === overlay) document.body.removeChild(overlay); });
    document.body.appendChild(overlay);
  }
  function initInlineWidgets(){
    var els = document.querySelectorAll('.scheduling-inline-widget[data-url]');
    for (var i = 0; i < els.length; i++){
      var el = els[i];
      if (el.getAttribute('data-scheduling-initialized')) continue;
      el.setAttribute('data-scheduling-initialized', '1');
      // Same reasoning as forms-widget.js's identical fallback -- a
      // flex-based site builder can otherwise shrink this div to its
      // content instead of filling its column.
      if (!el.style.width) el.style.width = '100%';
      var iframe = document.createElement('iframe');
      iframe.src = withVid(el.getAttribute('data-url'));
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = '0';
      iframe.style.minHeight = el.style.height || '700px';
      el.appendChild(iframe);
    }
  }
  // The clamp()-based fallback height on the container div (set by whatever
  // rendered the .scheduling-inline-widget) is just what's shown before
  // book.html measures its own real content and posts it here -- once that
  // arrives, the box fits the actual calendar/times view instead of
  // floating small in a too-tall clamp() guess either way.
  window.addEventListener('message', function(e){
    if (!e.data || e.data.type !== 'bk-resize' || !e.data.height) return;
    var frames = document.querySelectorAll('.scheduling-inline-widget iframe');
    for (var i = 0; i < frames.length; i++){
      if (frames[i].contentWindow === e.source) { frames[i].parentElement.style.height = e.data.height + 'px'; break; }
    }
  });
  window.SchedulingWidget = { initPopupWidget: openPopup };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initInlineWidgets);
  else initInlineWidgets();
})();`;

// Lazily seeds a "default" calendar (the connected account's own) from the
// legacy global crm_availability.json the first time it's needed, and
// migrates any legacy flat team-calendars entries into full calendar
// records (their own default availability to start) -- both one-time,
// idempotent (re-checked by id/email presence, not a version flag).
function getCalendars() {
  let calendars = readJson(CALENDARS_FILE, []);
  let changed = false;
  if (!calendars.some(c => c.id === "default")) {
    const legacyAvailability = readJson(AVAILABILITY_FILE, null);
    calendars.unshift({
      id: "default", name: "My Calendar", email: "", isDefault: true,
      availability: { ...DEFAULT_CALENDAR_AVAILABILITY, ...(legacyAvailability || {}) },
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }
  for (const t of readJson(TEAM_CALENDARS_FILE, [])) {
    if (!calendars.some(c => c.email === t.email)) {
      calendars.push({ id: t.id, name: t.name, email: t.email, isDefault: false, availability: { ...DEFAULT_CALENDAR_AVAILABILITY }, createdAt: t.createdAt || new Date().toISOString() });
      changed = true;
    }
  }
  if (changed) writeJson(CALENDARS_FILE, calendars);
  return calendars;
}
function getCalendarById(id) {
  const calendars = getCalendars();
  return calendars.find(c => c.id === id) || calendars.find(c => c.id === "default");
}
// Event types created before calendars existed only have the old
// calendarEmail field -- resolved here rather than force-migrated on write,
// so a stale event type keeps working even if nobody's opened its Design
// page since this shipped.
// Hours, notice, buffers, rolling window, timezone and conflict handling
// belong to the event type (et.availability) -- the calendar only decides
// which Google Calendar gets booked and checked for conflicts, so switching
// an event type's calendar never changes its hours. calendar.availability
// is just the starting point a new event type is seeded from.
function eventTypeAvailability(et, calendar) {
  return { ...DEFAULT_CALENDAR_AVAILABILITY, ...(calendar?.availability || {}), ...(et?.availability || {}) };
}
function seedAvailabilityFromCalendar(calendar) {
  return JSON.parse(JSON.stringify({ ...DEFAULT_CALENDAR_AVAILABILITY, ...(calendar?.availability || {}) }));
}

function resolveCalendarForEventType(et) {
  if (et.calendarId) return getCalendarById(et.calendarId);
  if (et.calendarEmail) {
    const match = getCalendars().find(c => c.email === et.calendarEmail);
    if (match) return match;
  }
  return getCalendarById("default");
}

// Reads event types, resolving+persisting a real calendarId (and dropping
// the legacy calendarEmail/bufferMinutes fields) for any record still in
// the pre-calendars shape -- one-time per event type, same lazy-migration
// pattern as getCalendars() above. Every other route reads through this
// instead of the raw file so a stale record never lingers past its first load.
export function getEventTypes() {
  const eventTypes = readJson(EVENT_TYPES_FILE, []);
  let changed = false;
  for (const et of eventTypes) {
    if ("calendarEmail" in et || "bufferMinutes" in et) {
      if (!et.calendarId) et.calendarId = resolveCalendarForEventType(et).id;
      delete et.calendarEmail;
      delete et.bufferMinutes;
      changed = true;
    }
    // Event types from before the booking form's fields became fully
    // editable had Name/Email/Phone/Notes hardcoded in book.html itself --
    // any "questions" they'd already added (from the brief window where
    // that meant "extras beyond the fixed fields") were custom ones only.
    // Prepending the same four core fields these always effectively had
    // keeps their live booking page looking identical post-migration.
    if (!(et.questions || []).some(q => q.type === "email")) {
      const seed = defaultQuestions();
      const core = seed.slice(0, 4); // first_name/last_name/email/phone
      const notes = (et.questions || []).some(q => q.type === "long_text") ? [] : [seed[4]]; // "Anything we should know?"
      et.questions = [...core, ...(et.questions || []), ...notes];
      changed = true;
    }
    if (!et.confirmation) { et.confirmation = { ...DEFAULT_CONFIRMATION }; changed = true; }
    if (!et.cancellation) { et.cancellation = { ...DEFAULT_CANCELLATION }; changed = true; }
    // Before hours moved onto the event type: take over whatever its
    // calendar has right now, so the live booking page doesn't change.
    if (!et.availability) { et.availability = seedAvailabilityFromCalendar(resolveCalendarForEventType(et)); changed = true; }
    // subject/previewText/footerTemplateId were added after email/sms --
    // an event type saved between the two ships would otherwise be missing
    // them entirely rather than getting the "" / null defaults.
    if (et.confirmation.email && (et.confirmation.email.subject === undefined || et.confirmation.email.previewText === undefined || et.confirmation.email.footerTemplateId === undefined)) {
      et.confirmation.email = { subject: "", previewText: "", footerTemplateId: null, ...et.confirmation.email };
      changed = true;
    }
    // Reminders used to be one flat list firing both channels together;
    // now email/SMS reminders are configured (and timed) independently, so
    // a legacy list gets split into both -- same effective behavior as
    // before, just with fresh per-channel ids since remindersSent dedups
    // by id and the two channels now need to track separately.
    if (!et.reminders || Array.isArray(et.reminders)) {
      const legacy = Array.isArray(et.reminders) ? et.reminders : [];
      et.reminders = {
        email: legacy.map(r => ({ id: randomUUID(), amount: r.amount, unit: r.unit })),
        sms: legacy.map(r => ({ id: randomUUID(), amount: r.amount, unit: r.unit })),
      };
      changed = true;
    }
  }
  if (changed) writeJson(EVENT_TYPES_FILE, statusRefsToIds(eventTypes));
  return eventTypes;
}

// ── Timezone-aware wall-clock <-> UTC, same DST-aware Intl trick used by
// ../update_ads_tracking_daily.js -- reimplemented here since scheduling_backend.js
// is its own deployment with no import path to that script. Takes the
// timezone as a parameter (each calendar has its own, editable in the
// Design panel) rather than assuming America/Anchorage for every calendar.
function tzOffsetHours(atMs, timezone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "shortOffset" }).formatToParts(new Date(atMs));
  const m = (parts.find(p => p.type === "timeZoneName")?.value || "GMT-8").match(/GMT([+-]\d+)/);
  return m ? parseInt(m[1], 10) : -8;
}
function localTimeToUTC(dateStr, hhmm, timezone) {
  const [h, m] = hhmm.split(":").map(Number);
  const offset = tzOffsetHours(Date.parse(dateStr + "T20:00:00Z"), timezone); // midday-ish instant, safely inside dateStr
  const [y, mo, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h - offset, m));
}
function ymd(d) { return d.toISOString().slice(0, 10); }
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}

// ── Google Calendar — same connected account (lee@pacificrimathletics.com,
// via ../get_calendar_token.js) and request shapes as chat-app/chat_backend.js's
// appointment booking, copied rather than imported (separate deployments).
export function calendarConfigured() {
  return !!(process.env.GOOGLE_REFRESH_TOKEN_PRA_CALENDAR && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}
function getCalendarId() { return process.env.GOOGLE_CALENDAR_ID || "primary"; }
// A booking does a freeBusy recheck AND creates the actual event -- two
// separate Google API calls, each of which used to do its OWN full OAuth
// token exchange first, doubling the round trips a visitor sat waiting
// through on every single booking. Cached in-memory (this is a single
// long-running server process, not serverless) with a 60s safety margin
// before Google's real expiry so a near-expiry token is never handed out.
let cachedAccessToken = null, cachedAccessTokenExpiresAt = 0;
async function getCalendarAccessToken() {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt) return cachedAccessToken;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN_PRA_CALENDAR, grant_type: "refresh_token",
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Calendar token refresh failed: " + JSON.stringify(d));
  cachedAccessToken = d.access_token;
  cachedAccessTokenExpiresAt = Date.now() + ((d.expires_in || 3600) - 60) * 1000;
  return cachedAccessToken;
}
// The "connected" pill just says yes/no -- it never surfaced WHICH Google
// account that actually is, so a blank "your connected account" email field
// on the default calendar looked like nothing was really wired up. This
// fetches that account's own address (Google Calendar's "primary" calendar
// id IS the owning account's email) so the UI can show it plainly.
async function getConnectedCalendarEmail() {
  if (!calendarConfigured()) return null;
  const accessToken = await getCalendarAccessToken();
  const r = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const d = await r.json();
  if (!r.ok) throw new Error("Fetching connected calendar identity failed: " + JSON.stringify(d));
  return d.id || null; // "id" on the primary calendar is the account's email
}
// The calendars the connected account can actually see in Google Calendar
// (its own + anything shared/subscribed to it), so the editor's Calendar
// picker can offer them directly instead of requiring someone to already
// know a teammate's exact Workspace email to type in. minAccessRole=writer
// since a calendar this app can't create/delete events on isn't usable here.
async function listGoogleCalendars() {
  if (!calendarConfigured()) return [];
  const accessToken = await getCalendarAccessToken();
  const r = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=writer", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const d = await r.json();
  if (!r.ok) throw new Error("Listing calendars failed: " + JSON.stringify(d));
  return (d.items || []).map(c => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary }));
}
// Busy intervals for [startISO, endISO) on the given calendar -- merged into
// slot computation so a real conflict (including events not created by this
// scheduler, e.g. someone blocking off vacation directly in Google
// Calendar) blocks a slot, not just bookings this app made itself.
// calendarId defaults to the connected account's own calendar, but an event
// type can target any other Workspace member's calendar instead (see
// TEAM_CALENDARS_FILE below) -- the single connected OAuth token can read/
// write any calendar in the same Google Workspace domain without a
// per-person auth flow, same as chat-app's appointment booking relies on.
async function fetchFreeBusy(startISO, endISO, calendarId) {
  calendarId = calendarId || getCalendarId();
  const accessToken = await getCalendarAccessToken();
  const r = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ timeMin: startISO, timeMax: endISO, items: [{ id: calendarId }] }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error("freeBusy failed: " + JSON.stringify(d));
  return (d.calendars?.[calendarId]?.busy || []).map(b => ({ start: new Date(b.start).getTime(), end: new Date(b.end).getTime() }));
}
export async function createCalendarEvent({ summary, description, startISO, durationMinutes, attendees, timezone, calendarId, location, sendUpdates = "all" }) {
  calendarId = calendarId || getCalendarId();
  const accessToken = await getCalendarAccessToken();
  const start = new Date(startISO);
  const end = new Date(start.getTime() + durationMinutes * 60000);
  const body = {
    summary, description,
    start: { dateTime: start.toISOString(), timeZone: timezone },
    end: { dateTime: end.toISOString(), timeZone: timezone },
    attendees: (attendees || []).map(a => ({ email: a.email, displayName: a.name })),
    reminders: { useDefault: true },
  };
  if (location) body.location = location;
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=${encodeURIComponent(sendUpdates)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) throw new Error("Calendar event creation failed: " + JSON.stringify(d));
  return { id: d.id, htmlLink: d.htmlLink };
}
export async function deleteCalendarEvent(eventId, calendarId) {
  calendarId = calendarId || getCalendarId();
  const accessToken = await getCalendarAccessToken();
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${eventId}?sendUpdates=all`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok && r.status !== 404 && r.status !== 410) {
    const d = await r.json().catch(() => ({}));
    throw new Error("Calendar event deletion failed: " + JSON.stringify(d));
  }
}

// Add-to-calendar link/.ics builders live in calendar_links.js (shared with campaigns).

// ── Event types ──────────────────────────────────────────────────────────
// fontPrimary/fontSecondary are keys into book.html/scheduling-editor.html's
// shared FONT_OPTIONS map (same set form-builder.html uses, for one
// consistent font list across the whole CRM). pageBackgroundColor is the
// color around the card; backgroundColor is the card itself.
const DEFAULT_BRANDING = {
  brandName: "Pacific Rim Athletics", logoUrl: "",
  pageBackgroundColor: "#f2f2f5", backgroundColor: "#ffffff", textColor: "#0a0a0a", accentColor: "#009bff",
  fontPrimary: "default", fontSecondary: "aldrich",
  redirectUrl: "",
};

// The confirmation email/SMS a booking triggers, plus however many
// reminder sends before the appointment -- all admin-only (never part of
// publicEventType below). email.blocks empty / sms blank means "use the
// built-in fallback template" (see sendBookingEmail/sendBookingSms), so an
// event type nobody's customized yet keeps behaving exactly as before this
// existed. reminders is { email: [...], sms: [...] } -- two independent
// lists (not one list firing both channels) since an event type may
// reasonably want, say, an email a day out and a text an hour out. Each
// reminder is its own {id, amount, unit} row -- amount/unit
// (minutes/hours/days) "before the appointment", not a fixed list, since
// different event types reasonably want different reminder cadences.
const DEFAULT_CONFIRMATION = { email: { blocks: [], theme: {}, subject: "", previewText: "", footerTemplateId: null }, sms: "" };

// Sent whenever a booking is cancelled, whichever side does it (the
// invitee's own "Need to cancel?" link, staff cancelling from the CRM, or a
// flow's cancel_if_no_engagement step). Same block-editor email shape as
// DEFAULT_CONFIRMATION. `body` is the older plain-text version, still read
// when an event type has no blocks saved yet. `enabled: false` skips both
// channels together.
const DEFAULT_CANCELLATION = { enabled: true, email: { subject: "", previewText: "", blocks: [], theme: {}, footerTemplateId: null, body: "" }, sms: "" };

// The booking form's whole question list -- NOT just extras beyond a fixed
// Name/Email/Phone/Notes, those are now ordinary entries in this same list
// (types "first_name"/"last_name"/"email"/"phone") so every one of them is
// just as editable, reorderable, and removable as a custom question. Same
// object shape as forms_backend.js's field objects (id/label/type/required/
// placeholder/options/mapToCustomFieldId) and the same AUTO_MAPPED_TYPES
// split form-builder.html uses: the four core types write straight to the
// matching contact.first/last/email/phone property, never to customFields.
const QUESTION_TYPES = ["first_name", "last_name", "email", "phone", "short_text", "long_text", "dropdown", "multiple_choice"];
const CORE_QUESTION_TYPES = ["first_name", "last_name", "email", "phone"];
const QUESTION_TYPE_LABELS = { first_name: "First name", last_name: "Last name", email: "Email", phone: "Phone", short_text: "Short answer", long_text: "Long answer", dropdown: "Dropdown", multiple_choice: "Multiple choice" };
function newQuestion(type, overrides) {
  return { id: randomUUID(), type, label: QUESTION_TYPE_LABELS[type] || "", required: false, placeholder: "", options: [], mapToCustomFieldId: "", ...(overrides || {}) };
}
// Every event type needs exactly this shape to always have somewhere for a
// name/email to land -- newEventType() seeds it fresh, and getEventTypes()
// below prepends it onto any older event type that predates this (their
// booking form used to hardcode these same four fields plus Notes, so this
// keeps that same default layout, just now as real, editable rows).
function defaultQuestions() {
  return [
    newQuestion("first_name", { required: true }),
    newQuestion("last_name"),
    newQuestion("email", { required: true }),
    newQuestion("phone"),
    newQuestion("long_text", { label: "Anything we should know?" }),
  ];
}

function newEventType({ name, description, durationMinutes, location, branding, statusId, calendarId }) {
  const slugBase = String(name || "meeting").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "meeting";
  // Defaults to the "BOOKED" status if one exists, same behavior as before
  // this became configurable -- an event type with no explicit statusId
  // still moves a contact into something sensible on booking. Saved by ID
  // (refs.js), so a rename never breaks it.
  const defaultStatusId = statusId_(builtInStatus("BOOKED"));
  return {
    id: randomUUID(), slug: slugBase, name: name || "Meeting", description: description || "",
    durationMinutes: Number(durationMinutes) || 30,
    location: location || { type: "zoom", detail: "" },
    branding: { ...DEFAULT_BRANDING, ...(branding || {}) },
    statusId: statusId !== undefined ? statusId : defaultStatusId,
    // References a crm_calendars.json entry -- the Google Calendar this
    // books onto. Defaults to the connected account's own calendar.
    calendarId: calendarId || "default",
    availability: seedAvailabilityFromCalendar(getCalendarById(calendarId || "default")),
    questions: defaultQuestions(),
    confirmation: { ...DEFAULT_CONFIRMATION },
    reminders: { email: [], sms: [] },
    active: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}
// What leads see (booking page, invites, emails, %EVENTNAME%): the public
// title, set separately from the internal name. Falls back to the name.
export function eventTitle(et) { return String((et && (et.title || et.name)) || ""); }
function publicEventType(et) {
  // An ai_disqualify rule's criteria text stays server-side (same as
  // forms_backend.js does for forms) -- the page only needs to know a
  // screen exists, not what it screens for.
  const questions = (et.questions || []).map(q => !(q.logic || []).some(r => r.op === "ai_disqualify") ? q
    : { ...q, logic: q.logic.map(r => r.op === "ai_disqualify" ? { ...r, value: undefined } : r) });
  return { id: et.id, slug: et.slug, name: eventTitle(et), description: et.description, durationMinutes: et.durationMinutes, location: et.location, branding: { ...DEFAULT_BRANDING, ...(et.branding || {}) }, questions, screening: et.screening || null };
}

// ── Question logic (Lee, 2026-11-14) -- same rule shape and op set as form
// fields (public-form.html's evalCondition): { op, value, action,
// redirectUrl }. Actions on a calendar: "hide_submit" (the Confirm button
// disappears, e.g. the career filter) and "redirect" (checked on Confirm;
// ai_disqualify always behaves as a redirect). Enforced again here since the
// booking endpoint is public.
function evalQuestionRule(rule, value) {
  const lc = (x) => String(x ?? "").toLowerCase();
  const target = lc(rule.value);
  const scalar = lc(value);
  if (rule.op === "is_answered") return !!scalar.trim();
  if (rule.op === "is_empty") return !scalar.trim();
  if (rule.op === "equals") return scalar.trim() === target.trim();
  if (rule.op === "not_equals") return scalar.trim() !== target.trim();
  if (rule.op === "contains") return scalar.includes(target);
  const candidates = target.split(",").map(x => x.trim()).filter(Boolean);
  if (rule.op === "any_of") return candidates.includes(scalar.trim());
  if (rule.op === "contains_any_of") return candidates.some(c => scalar.includes(c));
  return false;
}
async function askClaudeScreen(criteria, label, answer) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-sonnet-5", max_tokens: 10,
      system: `You are screening one answer to a single booking-form question against a business's disqualification criteria. Given the criteria and the respondent's answer, decide whether the answer PASSES (does not match the disqualifying criteria) or FAILS (matches it). Reply with EXACTLY one word: PASS or FAIL. Nothing else.\n\nDisqualification criteria: ${criteria}`,
      messages: [{ role: "user", content: `Respondent's answer to "${label || "this question"}": ${String(answer ?? "")}` }],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Anthropic error ${r.status}`);
  const d = await r.json();
  return String((d.content || []).find(b => b.type === "text")?.text || "").trim().toUpperCase().startsWith("PASS");
}
// A pass from /api/scheduling/screen is handed back as a signed token so the
// booking itself doesn't re-ask the AI (a second, possibly different answer
// would drop a visitor who was already sent to the thank-you page).
const SCREEN_SECRET = process.env.SCREEN_TOKEN_SECRET || randomBytes(32).toString("hex");
function screenAnswersHash(et, answers) {
  const parts = (et.questions || []).filter(q => (q.logic || []).some(r => r.op === "ai_disqualify")).map(q => `${q.id}=${String((answers || {})[q.id] ?? "")}`);
  return createHash("sha256").update(`${et.id}|${parts.join("|")}`).digest("hex");
}
function signScreen(et, answers) {
  const exp = Date.now() + 2 * 3600e3;
  return `${exp}.${createHmac("sha256", SCREEN_SECRET).update(`${exp}|${screenAnswersHash(et, answers)}`).digest("hex")}`;
}
function screenTokenValid(et, answers, token) {
  const [exp, sig] = String(token || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return sig === createHmac("sha256", SCREEN_SECRET).update(`${exp}|${screenAnswersHash(et, answers)}`).digest("hex");
}
// { pass, redirectUrl, hidden } -- hidden = a hide_submit rule matched (the
// page never showed a Confirm button, so there's nowhere to send them).
// AI checks run concurrently and fail OPEN (an outage blocks nobody), same
// as the forms engine.
async function screenBookingAnswers(et, answers, { skipAi = false, onlyAi = false } = {}) {
  const ai = [];
  for (const q of et.questions || []) {
    const val = (answers || {})[q.id];
    for (const rule of q.logic || []) {
      if (rule.op === "ai_disqualify") {
        if (!skipAi && rule.value && process.env.ANTHROPIC_API_KEY && String(val ?? "").trim()) {
          ai.push(askClaudeScreen(rule.value, q.label, val).then(pass => (pass ? null : rule)).catch(e => { console.error("[scheduling] AI screen failed (letting through):", e.message); return null; }));
        }
        continue;
      }
      if (onlyAi || !evalQuestionRule(rule, val)) continue;
      if (rule.action === "hide_submit") return { pass: false, hidden: true, redirectUrl: "" };
      if (rule.action === "redirect") return { pass: false, hidden: false, redirectUrl: rule.redirectUrl || "" };
    }
  }
  const failed = (await Promise.all(ai)).find(Boolean);
  // An AI rule set to "Hide submit button" (Lee, 2026-11-14) blocks without
  // sending anywhere -- the page just never shows Confirm.
  if (failed) return failed.action === "hide_submit" ? { pass: false, hidden: true, redirectUrl: "" } : { pass: false, hidden: false, redirectUrl: failed.redirectUrl || "" };
  return { pass: true };
}
// Flow tokens for this event type's own questions -- {{payload.<code>}} and
// {{payload.<question text>}}, same dual keying as a form's answers.
function questionPayload(et, answers) {
  const out = {};
  for (const q of et.questions || []) {
    if (CORE_QUESTION_TYPES.includes(q.type)) continue;
    const v = (answers || {})[q.id];
    if (v === undefined || v === null || v === "") continue;
    out[q.code || slugQuestion(q)] = v;
    if (q.label) out[q.label] = v;
  }
  return out;
}
function slugQuestion(q) {
  const base = String(q.label || q.type || q.id).toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return base || q.id;
}
// Pulls the booking's name/email/phone out of the dynamic question list --
// same idea as forms_backend.js's upsertContactFromSubmission, which finds
// `form.fields.find(f => f.type === 'email')` etc. rather than assuming
// fixed field ids, since which questions exist (and in what order) is
// entirely up to whoever configured this event type's Questions.
function extractBookingIdentity(questions, answers) {
  const firstQ = (questions || []).find(q => q.type === "first_name");
  const lastQ = (questions || []).find(q => q.type === "last_name");
  const emailQ = (questions || []).find(q => q.type === "email");
  const phoneQ = (questions || []).find(q => q.type === "phone");
  const first = firstQ ? String((answers || {})[firstQ.id] || "").trim() : "";
  const last = lastQ ? String((answers || {})[lastQ.id] || "").trim() : "";
  return {
    name: [first, last].filter(Boolean).join(" "),
    email: emailQ ? String((answers || {})[emailQ.id] || "").trim() : "",
    phone: phoneQ ? String((answers || {})[phoneQ.id] || "").trim() : "",
  };
}
// Everything that isn't the core identity fields -- custom questions plus
// whatever long-answer "notes" field exists -- formatted as one block, used
// for both the Google Calendar event description and the Inbox log entry,
// and kept on the booking record as `notes` so sendBookingConfirmation's
// existing "Notes:" block in the confirmation email needs no changes.
// The calendar's own questions are saved on the booking as `notes` text
// ("Question:\nAnswer" blocks, or one run-on line on older bookings):
// split them back into {q, a} by the event type's question labels. Used by
// the Calendar's event details and the Logs application accordion.
export function notesToApplication(notes, et) {
  const text = String(notes);
  const labels = (et.questions || []).filter(q => !CORE_QUESTION_TYPES.includes(q.type) && q.label).map(q => String(q.label).trim());
  const hits = [];
  for (const l of labels) { const i = text.indexOf(l + ":"); if (i >= 0) hits.push({ l, i }); }
  hits.sort((a, b) => a.i - b.i);
  if (hits.length) {
    const out = [];
    const pre = text.slice(0, hits[0].i).trim();
    if (pre) out.push({ q: "Notes", a: pre });
    hits.forEach((h, k) => { const a = text.slice(h.i + h.l.length + 1, k + 1 < hits.length ? hits[k + 1].i : text.length).trim(); if (a) out.push({ q: h.l, a }); });
    return out;
  }
  // No labels known: "Question:\nAnswer" blocks split by blank lines.
  const blocks = text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  const out = blocks.map(s => { const m = s.match(/^([^\n]{2,300}?):\s*\n([\s\S]+)$/); return m ? { q: m[1].trim(), a: m[2].trim() } : null; });
  return out.every(Boolean) ? out : [];
}
function formatExtraAnswers(questions, answers) {
  return (questions || [])
    .filter(q => !CORE_QUESTION_TYPES.includes(q.type) && (answers || {})[q.id] !== undefined && (answers || {})[q.id] !== "")
    // Value on its own line under the question, not inline after the colon
    // -- Google Calendar (and Outlook/.ics) descriptions are plain text with
    // no bold available, so this line break is the only visual separation
    // a real calendar event can actually show; confirmed live it was
    // otherwise a long run-on "Question: Answer" line.
    .map(q => `${q.label || "Question"}:\n${answers[q.id]}`).join("\n\n");
}
// The OUTER form's answers when this calendar is embedded inside a
// multi-step form (see book.html's prefillFormAnswersJson) -- distinct
// from formatExtraAnswers above, which only covers questions defined on
// THIS event type itself. An event type with no long_text question (e.g.
// Body Mastery Call, which only asks name/email/phone) has nowhere for
// the outer form's answers to land in `notes`, so they'd otherwise never
// reach the booking notification or the calendar event at all.
// formAnswers is dual-keyed on purpose (both the stable code AND the
// current question wording map to the same value -- see forms_backend.js's
// labeledAnswers/flows_backend.js's /samples endpoint, which need the code
// to survive a reworded question). Printed as-is, that means every single
// answer shows up TWICE here -- once as an ugly snake_case key, once as the
// readable label -- confirmed live on a real calendar event. fieldLabels
// (booking.formAnswerLabels: code -> current label) is what lets this drop
// the code-keyed duplicate and keep only the human-readable one; a key with
// no code->label mapping (a fixed field like "Timezone", or an event type
// with no separate outer form) was never duplicated and always stays.
function formatFormAnswers(formAnswers, fieldLabels) {
  if (!formAnswers || typeof formAnswers !== "object") return "";
  const codeKeysWithLabel = new Set(Object.keys(fieldLabels || {}).filter(k => fieldLabels[k]));
  return Object.entries(formAnswers)
    .filter(([k, v]) => v !== undefined && v !== null && v !== "" && !codeKeysWithLabel.has(k))
    // Same reasoning as formatExtraAnswers above -- value on its own line,
    // the only real separation a plain-text calendar description can show.
    .map(([label, v]) => `${label}:\n${v}`).join("\n\n");
}
// A standalone calendar (e.g. the gym session page, booked after a separate
// application form) gets no answers handed to it the way an in-form
// calendar step does (public-form.html's bookingWidgetUrl). et.linkedFormId
// fills that gap: the contact's latest submission of that form is turned
// into the same dual-keyed formAnswers/formAnswerLabels shape that step
// sends, so %INTAKEANSWERS%, flow {{payload.X}} tokens and the staff
// notification all work the same way. Identity fields are skipped, same
// as bookingWidgetUrl (the booking already carries name/email/phone).
const LINKED_FORM_SKIP_TYPES = ["statement", "headline", "image", "video", "calendar", "page_break", "email", "phone", "first_name", "last_name"];
export function eventTypeLinkedForm(et) {
  const forms = readJson("crm_forms.json", []);
  if (et.linkedFormId) return forms.find(f => f.id === et.linkedFormId) || null;
  return forms.find(f => (f.fields || []).some(fl => fl.type === "calendar" && eventTypeHasSlug(et, fl.eventTypeSlug))) || null;
}
export function linkedFormAnswers(et, contactId) {
  if (!et.linkedFormId || !contactId) return null;
  const form = readJson("crm_forms.json", []).find(f => f.id === et.linkedFormId);
  if (!form) return null;
  const latest = readJson("crm_form_responses.json", [])
    .filter(r => r.formId === form.id && r.contactId === contactId && !r.partial)
    .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))[0];
  if (!latest) return null;
  const formAnswers = {}, formAnswerLabels = {};
  for (const f of form.fields || []) {
    if (LINKED_FORM_SKIP_TYPES.includes(f.type)) continue;
    const v = (latest.answers || {})[f.id];
    if (v === undefined || v === null || v === "") continue;
    const flat = Array.isArray(v) ? v.join(", ") : v;
    formAnswers[f.code || f.id] = flat;
    if (f.label) { formAnswers[f.label] = flat; formAnswerLabels[f.code || f.id] = f.label; }
  }
  return Object.keys(formAnswers).length ? { formAnswers, formAnswerLabels } : null;
}
// ── Application on file (Lee, 2026-11-30) ─────────────────────────────────
// Staff-booked calls ("3 ONLINE STAFF BOOKING" / "3 GYM STAFF BOOKING") have
// no questions of their own. The flow's "Application on file?" step
// (flows_backend.js find_application) looks for the lead's latest
// application -- a submission of one of the picked forms, or the answers on
// one of their bookings on the picked calendars -- and attaches it to the
// new booking, so the staff notification email ({{payload.Application}}),
// the chat panel / Logs / Calendar details (booking.formAnswers) and the
// Google Calendar event description all show it. No application = the flow
// texts/emails a personal link (applicationLinkFor) to the application
// form; when they submit it, forms_backend.js attaches it the same way.
export function formResponseApplication(form, response) {
  if (!form || !response) return null;
  const formAnswers = {}, formAnswerLabels = {};
  for (const f of form.fields || []) {
    if (LINKED_FORM_SKIP_TYPES.includes(f.type)) continue;
    const v = (response.answers || {})[f.id];
    if (v === undefined || v === null || v === "") continue;
    const flat = Array.isArray(v) ? v.join(", ") : v;
    formAnswers[f.code || f.id] = flat;
    if (f.label) { formAnswers[f.label] = flat; formAnswerLabels[f.code || f.id] = f.label; }
  }
  return Object.keys(formAnswers).length ? { formAnswers, formAnswerLabels } : null;
}
// A booking's own application: the form answers it was saved with, else its
// calendar's questions (answers by question id, or the `notes` text the
// application calendar keeps them in).
export function applicationFromBooking(b, et) {
  if (!b) return null;
  if (b.formAnswers && Object.keys(b.formAnswers).length) return { formAnswers: { ...b.formAnswers }, formAnswerLabels: { ...(b.formAnswerLabels || {}) } };
  et = et || getEventTypes().find(e => e.id === b.eventTypeId) || {};
  const formAnswers = {}, formAnswerLabels = {};
  const put = (code, label, v) => {
    if (v === undefined || v === null || v === "") return;
    const flat = Array.isArray(v) ? v.join(", ") : String(v);
    if (code) formAnswers[code] = flat;
    if (label) { formAnswers[label] = flat; if (code) formAnswerLabels[code] = label; }
  };
  for (const q of et.questions || []) {
    if (CORE_QUESTION_TYPES.includes(q.type)) continue;
    put(q.code || slugQuestion(q), q.label, (b.answers || {})[q.id]);
  }
  if (!Object.keys(formAnswers).length && b.notes) {
    const byLabel = new Map((et.questions || []).filter(q => q.label).map(q => [String(q.label).trim(), q]));
    for (const { q, a } of notesToApplication(b.notes, et)) { const qq = byLabel.get(q); put(qq ? (qq.code || slugQuestion(qq)) : null, q, a); }
  }
  return Object.keys(formAnswers).length ? { formAnswers, formAnswerLabels } : null;
}
export function findApplicationOnFile(contactId, { formIds = [], eventTypeIds = [], excludeBookingId = null } = {}) {
  if (!contactId) return null;
  const hits = [];
  if (formIds.length) {
    const forms = readJson("crm_forms.json", []);
    for (const r of readJson("crm_form_responses.json", [])) {
      if (r.partial || r.contactId !== contactId || !formIds.includes(r.formId)) continue;
      const form = forms.find(f => f.id === r.formId);
      const app = formResponseApplication(form, r);
      if (app) hits.push({ at: r.submittedAt || "", app, source: `form "${form?.name || r.formId}"` });
    }
  }
  if (eventTypeIds.length) {
    const ets = getEventTypes();
    for (const b of readJson(BOOKINGS_FILE, [])) {
      if (b.contactId !== contactId || b.id === excludeBookingId || !eventTypeIds.includes(b.eventTypeId)) continue;
      const et = ets.find(e => e.id === b.eventTypeId);
      const app = applicationFromBooking(b, et);
      if (app) hits.push({ at: b.applicationAttachedAt || b.createdAt || "", app, source: `booking on "${et?.name || b.eventTypeId}"` });
    }
  }
  hits.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return hits[0] || null;
}
// Answers that only live on the contact's own fields (Close import, the old
// bookings sheets, a coach's kickoff intake). The Application button and Logs
// fall back to these, so a student with saved answers never reads "No
// application on file" (Lee, 2026-12-31, Natasha Koranda).
const SAVED_APP_FIELDS = /^(APPLIED WHEN\??|AGE, HEIGHT, WEIGHT, ETC\.?|CAREER|INJURIES|STRESS|GOALS|WHAT HELP DO THEY WANT\??|WHAT HAVE THEY TRIED\??|CURRENT SITUATION\??|READYINESS LEVEL|READY TODAY\??|WILL SCHEDULE|INTAKE: .+)$/i;
export function savedApplication(contact) {
  const cf = contact?.customFields;
  if (!cf) return null;
  let applied = "";
  const qa = [], seen = new Set();
  for (const f of readJson("crm_custom_fields.json", [])) {
    const label = String(f.name || f.label || "").trim(), v = cf[f.id];
    if (!SAVED_APP_FIELDS.test(label) || v == null || String(v).trim() === "" || seen.has(label)) continue;
    if (/^APPLIED WHEN/i.test(label)) { applied = applied || String(v); continue; }
    seen.add(label);
    qa.push({ q: label.replace("READYINESS", "READINESS"), a: String(v) });
  }
  if (!qa.length) return null;
  const src = contact.applicationSource || {};
  if (src.note) qa.push({ q: "SOURCE", a: src.note });
  return { title: src.title || (applied ? "Application" : "Intake answers"), at: src.at || applied || null, qa };
}
// "Question:\nAnswer" blocks -- what {{payload.Application}} prints.
export function applicationText(app) { return app ? formatFormAnswers(app.formAnswers, app.formAnswerLabels) : ""; }

// Personal application link: /f/<form>?ab=<booking>&at=<signature>. The
// signature ties the link to one booking + form, so the form can prefill
// the lead's name/email/phone and the submission lands on that booking.
const APP_LINK_SECRET_FILE = "crm_application_link_secret.json";
function appLinkSecret() {
  let sec = readJson(APP_LINK_SECRET_FILE, null)?.secret;
  if (!sec) { sec = randomBytes(32).toString("hex"); writeJson(APP_LINK_SECRET_FILE, { secret: sec, createdAt: new Date().toISOString() }); }
  return sec;
}
const appLinkSig = (bookingId, formId) => createHmac("sha256", appLinkSecret()).update(`${bookingId}|${formId}`).digest("hex").slice(0, 32);
export function applicationLinkFor(bookingId, formId) {
  if (!bookingId || !formId) return "";
  return `${getPublicBaseUrl()}/f/${encodeURIComponent(formId)}?ab=${encodeURIComponent(bookingId)}&at=${appLinkSig(bookingId, formId)}`;
}
export function verifyApplicationLink(bookingId, formId, sig) {
  if (!bookingId || !formId || !sig) return null;
  const want = Buffer.from(appLinkSig(bookingId, formId)), got = Buffer.from(String(sig));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  return getBookingById(bookingId);
}

// Saves the application onto the booking and rewrites the Google Calendar
// event's description to include it.
export function attachApplicationToBooking(bookingId, app, source) {
  if (!bookingId || !app) return null;
  const [saved] = updateJsonArrayRecordsByIds(BOOKINGS_FILE, [bookingId], (b) => {
    b.formAnswers = app.formAnswers; b.formAnswerLabels = app.formAnswerLabels || {};
    b.applicationSource = source || null; b.applicationAttachedAt = new Date().toISOString();
    b.updatedAt = new Date().toISOString();
    return b;
  });
  if (saved) refreshBookingCalendarEvent(bookingId);
  return saved || null;
}
async function patchCalendarEvent(eventId, calendarId, fields) {
  const accessToken = await getCalendarAccessToken();
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId || getCalendarId())}/events/${encodeURIComponent(eventId)}?sendUpdates=none`, {
    method: "PATCH", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(fields),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error("Calendar event update failed: " + JSON.stringify(d).slice(0, 300)); }
}
// The staff event is created in the background right after booking, so it
// may not exist yet when the flow attaches the application -- wait for it
// (up to ~2 minutes) before rewriting the description.
export function refreshBookingCalendarEvent(bookingId, tries = 0) {
  if (!calendarConfigured()) return;
  const b = getBookingById(bookingId);
  if (!b || b.status !== "confirmed") return;
  if (!b.calendarEventId) {
    if (tries < 24 && !b.calendarError) setTimeout(() => refreshBookingCalendarEvent(bookingId, tries + 1), 5000).unref?.();
    return;
  }
  const description = getGuestCalendarId() ? buildStaffCalendarDescription(b) : buildCalendarDescription(b);
  patchCalendarEvent(b.calendarEventId, b.calendarId, { description })
    .catch(e => console.error(`[scheduling] calendar description refresh failed for booking ${bookingId}:`, e.message));
}

// Same rule as forms_backend.js's validateAnswers -- a required question
// with no answer blocks the booking, checked server-side since the public
// booking form is unauthenticated and easy to hit directly. Email is
// structurally required regardless of its own `required` flag -- there's no
// contact to create or confirmation to send without one.
function validateQuestionAnswers(questions, answers) {
  for (const q of questions || []) {
    if (!q.required && q.type !== "email") continue;
    const val = (answers || {})[q.id];
    if (val === undefined || val === null || String(val).trim() === "") return `"${q.label || "Question"}" is required`;
  }
  return null;
}
// A renamed event type keeps answering on its old links (previousSlugs) --
// Framer embeds, form calendar steps, and manage/cancel links in emails
// already sent all hold the slug they were created with. The Bookings page
// lists them with a Remove button, so no link works without being seen there
// (Lee, 2026-12-18).
export function eventTypeHasSlug(e, slug) {
  return !!slug && (e.slug === slug || (e.previousSlugs || []).includes(slug));
}
function uniqueSlug(base, existing, excludeId) {
  let slug = base, n = 2;
  while (existing.some(e => eventTypeHasSlug(e, slug) && e.id !== excludeId)) slug = `${base}-${n++}`;
  return slug;
}

// ── Slot computation ─────────────────────────────────────────────────────
// A day's rule is { start, end } (its first time block) plus optional
// extraBlocks: [{ start, end }, ...] for days with several windows
// (e.g. 4:00-4:30pm, 5:30-5:45pm, 6:15-7:00pm). null = closed.
function dayBlocks(rule) {
  if (!rule) return [];
  return [{ start: rule.start, end: rule.end }, ...(Array.isArray(rule.extraBlocks) ? rule.extraBlocks : [])]
    .filter(b => b && b.start && b.end && b.end > b.start);
}
// opts.previewStart/previewEnd (admin editor preview only): a fixed window,
// ignoring the calendar's rolling mode, so the Design page can browse any
// month freely. The real public booking page never passes these -- it
// always gets however-far-forward the calendar's own rolling setting says.
async function computeAvailableSlots(eventType, opts = {}) {
  const calendar = resolveCalendarForEventType(eventType);
  const avail = eventTypeAvailability(eventType, calendar);
  const calendarId = calendar.email || getCalendarId();
  const bookings = readJson(BOOKINGS_FILE, []).filter(b => b.status === "confirmed" && (b.calendarId || getCalendarId()) === calendarId);
  const now = Date.now();
  const minNoticeMs = (avail.minNoticeMinutes ?? 120) * 60000;
  const bufferBeforeMs = (avail.bufferBeforeMinutes ?? 0) * 60000;
  const bufferAfterMs = (avail.bufferAfterMinutes ?? 0) * 60000;

  const today = ymd(new Date());
  const previewMode = !!(opts.previewStart && opts.previewEnd);
  const searchEnd = previewMode ? opts.previewEnd : addDays(today, SEARCH_CAP_DAYS);

  const rangeStartISO = localTimeToUTC(previewMode ? opts.previewStart : today, "00:00", avail.timezone).toISOString();
  const rangeEndISO = localTimeToUTC(addDays(searchEnd, 1), "00:00", avail.timezone).toISOString();
  let calendarBusy = [];
  if (calendarConfigured()) {
    try { calendarBusy = await fetchFreeBusy(rangeStartISO, rangeEndISO, calendarId); }
    catch { /* degrade to internal-bookings-only conflict checking below */ }
  }
  const internalBusy = bookings.map(b => ({ start: new Date(b.startAt).getTime(), end: new Date(b.endAt).getTime() }));
  // Buffer is a calendar-level setting applied once here, not snapshotted
  // per booking -- padding every busy interval (real calendar events and
  // internal bookings alike) the same way regardless of which event type
  // originally created it.
  const busy = [...calendarBusy, ...internalBusy].map(b => ({ start: b.start - bufferBeforeMs, end: b.end + bufferAfterMs }));

  const byDate = {};
  let totalSlots = 0;
  let cursor = previewMode ? opts.previewStart : today;
  while (cursor <= searchEnd) {
    const override = avail.dateOverrides?.[cursor];
    const dow = String(new Date(cursor + "T12:00:00Z").getUTCDay());
    // Blocked days (Lee, 2026-12-17): date ranges set per calendar in the
    // event editor -- no openings at all on those days (holidays, trips).
    const blockedDay = (avail.blockedRanges || []).some(r => r && r.from && cursor >= r.from && cursor <= (r.to || r.from));
    const rule = blockedDay || override?.closed ? null : (override?.hours || avail.weekly[dow]);
    const daySlots = [];
    for (const block of dayBlocks(rule)) {
      const dayStart = localTimeToUTC(cursor, block.start, avail.timezone).getTime();
      const dayEnd = localTimeToUTC(cursor, block.end, avail.timezone).getTime();
      const durationMs = eventType.durationMinutes * 60000;
      // Candidate start times step by the calendar's own interval, not the
      // event's duration -- a 30-min meeting on a 15-min interval still
      // offers a new start every 15 minutes (9:00, 9:15, 9:30...). Booking
      // one doesn't need the grid itself to skip ahead: the busy/buffer
      // conflict check just below naturally excludes however many of those
      // 15-min candidates its duration + buffers actually span (30 min +
      // 15 before + 15 after = a 60-min padded block = the 3 candidates
      // inside it all correctly disappear once it's booked).
      const stepMs = (avail.slotIntervalMinutes || SLOT_GRID_MINUTES) * 60000;
      for (let t = dayStart; t + durationMs <= dayEnd; t += stepMs) {
        if (t < now + minNoticeMs) continue;
        const slotEnd = t + durationMs;
        const conflict = busy.some(b => t < b.end && slotEnd > b.start);
        if (!conflict) daySlots.push(new Date(t).toISOString());
      }
    }
    // Overlapping blocks would otherwise list the same start twice.
    const uniqueSlots = [...new Set(daySlots)].sort();
    if (uniqueSlots.length) { byDate[cursor] = uniqueSlots; totalSlots += uniqueSlots.length; }
    cursor = addDays(cursor, 1);

    if (!previewMode) {
      if (avail.rollingMode === "slots") { if (totalSlots >= (avail.rollingAmount || 20)) break; }
      else if (cursor > addDays(today, avail.rollingAmount || 21)) break;
    }
  }
  return { byDate, timezone: avail.timezone, calendar };
}

// The "nextAvailable" conflictResolution strategy: earliest slot at or after
// the one that just got taken, out of the SAME byDate map computeAvailableSlots
// already returned for this request (no second calendar round trip). Day
// keys are inserted in chronological cursor order above, and .sort() costs
// nothing at this size -- cheap insurance against relying on object key
// order rather than a reason to expect it's ever actually out of order.
function findNextAvailableSlot(byDate, requestedISO) {
  const requestedMs = new Date(requestedISO).getTime();
  for (const day of Object.keys(byDate).sort()) {
    for (const iso of byDate[day]) {
      if (new Date(iso).getTime() >= requestedMs) return iso;
    }
  }
  return null;
}

function upsertContactFromBooking({ name, email, phone, statusId, questions, answers }) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const normalizedPhone = String(phone || "").trim();
  // Fast path first: the overwhelming common case here is someone who just
  // opted in minutes ago (same email) and is now booking a call -- confirmed
  // live, readJson(CONTACTS_FILE) alone (needed below for the exhaustive
  // match) costs ~3.7s on this file's real size, which turned out to be
  // MOST of what was left of a booking request's latency after the calendar
  // sync was moved off this path. getContactRawByEmail is an indexed lookup
  // (contacts_idx.email), effectively instant, and covers exactly that case.
  // A miss here only means "not found by primary email" (that index has no
  // altEmails/altPhones/Hyros-import fields) -- NOT "no match exists" -- so
  // it never skips the real, exhaustive findContactMatch below; it only
  // sometimes lets a booking skip straight past needing it.
  let existing = getContactRawByEmail(normalizedEmail);
  let contacts = null; // only loaded if the fast path misses
  if (existing === undefined || existing === null) {
    // Matching still needs the full array (findContactMatch checks email,
    // phone, altEmails, altPhones, and Hyros-imported fields) -- but readJson
    // is mtime-cached, so this costs nothing extra when nothing else has
    // written the file since the last read. What used to also happen here --
    // pushing onto that same in-memory array and writeJson-ing the WHOLE
    // thing back -- is the part that's gone: on this file's real size that's
    // a full JSON.stringify of ~190MB, single-threaded, blocking every other
    // request (including a concurrent booking) until it finishes. Confirmed
    // live 2026-09-21/22: a bulk write elsewhere froze the CRM for ~140s, and
    // no booking saved for the ~30 hours after. appendJsonRecordFast/
    // updateJsonArrayRecordsByIds below touch only the one record involved.
    existing = findContactMatchDb(normalizedEmail, normalizedPhone);
  }
  const [first, ...rest] = String(name || "").trim().split(/\s+/);
  const last = rest.join(" ");

  // Same mapping rule as forms_backend.js's upsertContactFromSubmission --
  // a question explicitly mapped (mapToCustomFieldId, set in the Design
  // panel's Questions section) lands in that real custom field definition;
  // an unmapped one falls back to its code, then a key auto-slugged from its label.
  const customFields = {};
  for (const q of questions || []) {
    if (CORE_QUESTION_TYPES.includes(q.type)) continue; // first/last/email/phone go to the core properties above, not customFields
    const val = (answers || {})[q.id];
    if (val === undefined || val === null || val === "") continue;
    customFields[q.mapToCustomFieldId || q.code || slugQuestion(q)] = val; // q.code: a question copied from a form saves to the form's own field
  }

  let contact;
  if (existing) {
    // Re-applied against whatever updateJsonArrayRecordsByIds re-reads off
    // disk for this id -- not the `existing` object above -- so a change
    // made to this same contact between the read and here (another
    // request, a flow step) is patched onto, not clobbered by, a stale copy.
    [contact] = updateContactsByIds([existing.id], (c) => {
      if (first) c.first = first;
      if (last) c.last = last;
      if (normalizedEmail) c.email = normalizedEmail;
      if (normalizedPhone) c.phone = normalizedPhone;
      // Never downgrades -- see applyAdvancingStatus's own comment. An
      // already-ENROLLED contact who mistakenly books a second call must
      // stay ENROLLED, not get knocked back down to this event type's
      // BOOKED status.
      if (statusId) applyAdvancingStatus(c, statusId);
      c.customFields = { ...c.customFields, ...customFields };
      clearOptOutsOnEngagement(c); // booking a call = they want to hear from us
      c.updatedAt = new Date().toISOString();
      return c;
    });
    contact = contact || existing; // record vanished between the read and the patch (deleted) -- fall back rather than crash
  } else {
    contact = {
      id: randomUUID(), type: "lead", accountName: "",
      first: first || "", last: last || "", email: normalizedEmail, phone: normalizedPhone,
      status: statusLabel(statusId) || "", tags: [], listIds: [], customFields,
      source: "scheduling", ownerId: null, emailOptOut: false, smsOptOut: false,
      externalIds: { acContactId: null, closeLeadId: null },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    createContact(contact);
  }
  // Without this, a booking's real status/name/email change (new contact
  // or existing one advanced via applyAdvancingStatus) never reaches the
  // Inbox sidebar's SQLite snapshot until something else happens to touch
  // this contact -- same gap as forms_backend.js had.
  try { syncContactFields(contact.id, contact); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }
  return contact;
}

// The invitee picks their own timezone on the booking page, and every
// customer-facing time (confirmation, staff notification email) is rendered in
// it -- with no label, so a staff member reading "Monday at 12:45 AM" had no
// way to know it was the LEAD's clock and not the calendar's. These give the
// flow payload / calendar description a labeled version of both clocks.
function formatWhenInZone(date, timeZone) {
  return date.toLocaleString("en-US", { timeZone, dateStyle: "full", timeStyle: "short" });
}
function formatWhenWithZoneName(date, timeZone) {
  return date.toLocaleString("en-US", { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

// Staff bookings (Schedule popup): the lead's own timezone, so their
// confirmation + reminders read in their clock while the staff calendar stays
// in Alaska (Alexis, 2026-12-04). Staff can pick it by hand (travel); the
// default is the zone they last chose themselves on a public booking page,
// then their phone's area code / country code, then the calendar's zone.
function validTimezone(tz) {
  const t = String(tz || "").trim();
  if (!t || t.length > 64) return "";
  try { new Intl.DateTimeFormat("en-US", { timeZone: t }); return t; } catch { return ""; }
}
function guessContactTimezone(contact, fallbackTz) {
  if (contact?.id) {
    const mine = readJson(BOOKINGS_FILE, []).filter(b => b.contactId === contact.id && b.timezone && (b.source !== "staff" || b.timezoneChosen))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    const tz = validTimezone(mine[0]?.timezone);
    if (tz) return { timezone: tz, source: mine[0].source === "staff" ? "last booking" : "their last booking" };
  }
  const byPhone = resolveContactTimezone(contact?.phone);
  if (byPhone && validTimezone(byPhone.tz)) return { timezone: byPhone.tz, source: byPhone.source };
  return { timezone: fallbackTz || "America/Anchorage", source: "calendar" };
}

// Default layout for a brand-new event type (nothing typed into
// calendarDescriptionTemplate yet) -- same content the hardcoded version
// used to always produce, just expressed as an editable template now.
const DEFAULT_CALENDAR_DESCRIPTION_TEMPLATE =
`Name: %FIRSTNAME% %LASTNAME%
Email: %EMAIL%
Phone: %PHONE%
Invitee's timezone: %INVITEETIMEZONE%

%INTAKEANSWERS%

Booked via CRM scheduling.

Need to cancel? %MANAGEURL%`;
// Default event title on the actual Google Calendar event -- same order the
// hardcoded version always used, now an editable template so staff can put
// the contact's name first (calendars/agendas often truncate long titles,
// so leading with the name reads better at a glance).
const DEFAULT_CALENDAR_TITLE_TEMPLATE = "%EVENTNAME% — %FIRSTNAME% %LASTNAME%";
// Calendar-description-only tokens (%FIRSTNAME% etc, %INTAKEANSWERS%,
// %INVITEETIMEZONE%, %MANAGEURL%) -- deliberately separate from the shared
// applyBookingTokens/applyMergeTags pair those other confirmation/reminder
// sends use, since this is the one template built from just the SAVED
// booking record with no live contact lookup (see buildCalendarDescription's
// own comment on why: the admin "retry calendar sync" path needs to be able
// to rebuild the exact same event later from that record alone).
function renderCalendarDescription(template, booking, et) {
  const start = new Date(booking.startAt);
  const manageUrl = `${getPublicBaseUrl()}/book/${booking.eventTypeSlug}/manage?booking=${booking.id}&token=${booking.cancelToken}`;
  const nameParts = String(booking.name || "").trim().split(/\s+/);
  // Off switches %INTAKEANSWERS% to blank regardless of what the template
  // says -- for staff who'd rather glance at the CRM for full intake
  // answers than scroll a long calendar description. Defaults on (unset ===
  // true) so nothing changes for an event type saved before this existed.
  const includeAnswers = et?.includeFormAnswersInCalendar !== false;
  const formAnswersText = includeAnswers ? formatFormAnswers(booking.formAnswers, booking.formAnswerLabels) : "";
  const intakeAnswers = [formAnswersText, includeAnswers ? booking.notes : ""].filter(Boolean).join("\n\n");
  return String(template || "")
    .replace(/%FIRSTNAME%/gi, nameParts[0] || "")
    .replace(/%LASTNAME%/gi, nameParts.slice(1).join(" "))
    .replace(/%EMAIL%/gi, booking.email || "")
    .replace(/%PHONE%/gi, booking.phone || "")
    .replace(/%INVITEETIMEZONE%/gi, `${booking.timezone} (their time: ${formatWhenInZone(start, booking.timezone)})`)
    .replace(/%INTAKEANSWERS%/gi, intakeAnswers)
    .replace(/%MANAGEURL%/gi, manageUrl);
}

// Everything staff sees on the Google Calendar event. Built from the saved
// booking record (not local variables of the POST handler) so the admin
// "retry calendar sync" path can rebuild the exact same event later.
function buildCalendarDescription(booking) {
  const et = getEventTypes().find(e => e.id === booking.eventTypeId);
  const template = et?.calendarDescriptionTemplate || DEFAULT_CALENDAR_DESCRIPTION_TEMPLATE;
  // applyBookingTokens/getBookingTokenValues cover %EVENTNAME%/%WHEN%/
  // %DATE%/%TIME%/%LOCATION%/%NOTES% the exact same way the confirmation
  // email/SMS templates already do, so someone customizing this can use
  // those same familiar tokens here too.
  const withBookingTokens = et ? applyBookingTokens(template, getBookingTokenValues(booking, et)) : template;
  return renderCalendarDescription(withBookingTokens, booking, et);
}

// The staff Google Calendar event's title -- reuses renderCalendarDescription
// for token substitution (%FIRSTNAME%/%LASTNAME%/etc. resolve identically to
// the description above; unused tokens like %INTAKEANSWERS% just don't match
// anything in a one-line title template and are left alone).
function buildCalendarTitle(booking) {
  const et = getEventTypes().find(e => e.id === booking.eventTypeId);
  const template = et?.calendarTitleTemplate || DEFAULT_CALENDAR_TITLE_TEMPLATE;
  const withBookingTokens = et ? applyBookingTokens(template, getBookingTokenValues(booking, et)) : template;
  return renderCalendarDescription(withBookingTokens, booking, et);
}

// Guest-invite calendar: a secondary calendar of the connected Google
// account, created once by setup and stored here. Its NAME is what the lead
// sees as the organizer of their invite.
const GUEST_CALENDAR_FILE = "crm_scheduling_guest_calendar.json"; // { id, name, createdAt }
function getGuestCalendarId() { return readJson(GUEST_CALENDAR_FILE, {})?.id || null; }
// Staff event description: the usual template + staff-only links. Only ever
// used on the guest-free staff event (see syncBookingToCalendar) -- never on
// anything the lead receives.
function buildStaffCalendarDescription(booking) {
  const base = buildCalendarDescription(booking);
  const manageUrl = `${getPublicBaseUrl()}/book/${booking.eventTypeSlug}/manage?booking=${booking.id}&token=${booking.cancelToken}`;
  const links = [`Cancel / reschedule: ${manageUrl}`];
  if (booking.contactId) links.push(`Open in CRM: ${getPublicBaseUrl()}/inbox.html?contact=${encodeURIComponent(booking.contactId)}`);
  return `${links.join("\n")}\n\n${base}`;
}
// The lead's own invite: event name and where -- no intake answers, staff
// links, or cancel/reschedule link (Lee, 2026-11-14: leads don't get a
// one-click cancel on the calendar invite).
async function syncGuestInvite(booking, et, guestCalendarId, timezone) {
  const brand = (et.branding && et.branding.brandName) || DEFAULT_BRANDING.brandName;
  const where = locationText(et.location);
  const description = [`Your ${eventTitle(et)} with ${brand}.`, where ? `Where: ${where}` : ""].filter(Boolean).join("\n\n");
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const created = await createCalendarEvent({
        summary: `${eventTitle(et)} \u2014 ${brand}`, description,
        startISO: booking.startAt, durationMinutes: et.durationMinutes,
        attendees: [{ email: booking.email, name: booking.name }], timezone,
        calendarId: guestCalendarId, location: where || undefined, sendUpdates: "all",
      });
      booking.guestEventId = created.id; booking.guestCalendarId = guestCalendarId; booking.guestCalendarError = null;
      return;
    } catch (e) {
      lastError = e;
      console.error(`[scheduling] guest invite failed (attempt ${attempt}) for booking ${booking.id}: ${e.message}`);
      if (attempt < 2) await new Promise(r => setTimeout(r, 1200));
    }
  }
  booking.guestCalendarId = guestCalendarId;
  booking.guestCalendarError = String(lastError?.message || lastError || "Unknown error").slice(0, 500);
}

// Creates the staff Google Calendar event for a saved booking and records the
// outcome ON the booking. This used to be a bare try/catch inside the POST
// handler that swallowed every failure -- a booking whose calendar write
// failed looked identical to a good one, with nothing anywhere saying it
// never reached the calendar. One retry covers a transient Google/network
// blip; anything still failing is kept as booking.calendarError so the admin
// Bookings tab can flag it and offer a manual retry.
async function syncBookingToCalendar(booking, et, calendar) {
  if (!calendarConfigured()) return;
  const calendarId = calendar.email || getCalendarId();
  const timezone = booking.timezone || eventTypeAvailability(et, calendar).timezone;
  // Separate guest calendar configured (Lee, 2026-11-14): the staff event
  // gets NO guests -- so its description (intake answers + the staff-only
  // Cancel / Open in CRM links) is never seen by the lead -- and the lead's
  // Google invite comes from its own event on the guest calendar instead.
  // Without one, the original single shared event (lead as guest).
  const guestCalendarId = getGuestCalendarId();
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // Extra invitees typed on the Calendar's New event (inviteEmails) get
      // the staff event (2026-11-28).
      const invites = (booking.inviteEmails || []).map(email => ({ email }));
      const created = await createCalendarEvent({
        summary: buildCalendarTitle(booking),
        description: guestCalendarId ? buildStaffCalendarDescription(booking) : buildCalendarDescription(booking),
        startISO: booking.startAt, durationMinutes: et.durationMinutes,
        attendees: guestCalendarId ? invites : [{ email: booking.email, name: booking.name }, ...invites], timezone,
        calendarId, sendUpdates: guestCalendarId && !invites.length ? "none" : "all",
      });
      booking.calendarEventId = created.id; booking.calendarId = calendarId; booking.calendarError = null;
      if (guestCalendarId) await syncGuestInvite(booking, et, guestCalendarId, timezone);
      return;
    } catch (e) {
      lastError = e;
      console.error(`[scheduling] calendar event creation failed (attempt ${attempt}) for booking ${booking.id} on ${calendarId}: ${e.message}`);
      if (attempt < 2) await new Promise(r => setTimeout(r, 1200));
    }
  }
  booking.calendarId = calendarId;
  booking.calendarError = String(lastError?.message || lastError || "Unknown error").slice(0, 500);
}

// Runs syncBookingToCalendar AFTER the booking is already saved and the
// visitor already has their response, instead of making them wait through
// it (a real Google Calendar round trip, occasionally two of them with the
// 1.2s retry gap above -- confirmed live, this was most of a booking
// request's ~10s). The booking record's own calendarEventId already exists
// as null; this just fills it in once we have it, the same way the admin
// "sync-calendar" retry button (below) already does for an older booking
// whose sync failed outright. Guards against a booking cancelled in the
// few seconds this takes: never resurrects a cancelled row with calendar
// data, and deletes the event if one got created anyway before the
// cancellation landed.
function syncBookingToCalendarInBackground(booking, et, calendar) {
  syncBookingToCalendar(booking, et, calendar).then(() => {
    const [persisted] = updateJsonArrayRecordsByIds(BOOKINGS_FILE, [booking.id], (b) => {
      if (b.status !== "confirmed") return b;
      b.calendarEventId = booking.calendarEventId; b.calendarId = booking.calendarId; b.calendarError = booking.calendarError;
      b.guestEventId = booking.guestEventId || null; b.guestCalendarId = booking.guestCalendarId || null; b.guestCalendarError = booking.guestCalendarError || null;
      b.updatedAt = new Date().toISOString();
      return b;
    });
    if (persisted && persisted.status !== "confirmed" && booking.calendarEventId) {
      deleteCalendarEvent(booking.calendarEventId, booking.calendarId).catch(() => {});
    }
    if (persisted && persisted.status !== "confirmed" && booking.guestEventId) {
      deleteCalendarEvent(booking.guestEventId, booking.guestCalendarId).catch(() => {});
    }
  }).catch(e => console.error(`[scheduling] background calendar sync failed for booking ${booking.id}:`, e.message));
}

// Cancellations used to leave no trace beyond status flipping to
// "cancelled" -- no record of WHO cancelled, and nothing in the contact's
// Inbox thread -- so "why isn't this booking on the calendar?" had no
// answer short of reading the raw file.
function logBookingCancellation(booking, et, by) {
  try {
    logMessage({
      channel: "booking", direction: "inbound", contactId: booking.contactId,
      sourceType: "booking", sourceId: booking.id,
      subject: `Cancelled: ${et?.name || "Booking"}`,
      body: `${formatWhenInZone(new Date(booking.startAt), booking.timezone)} (${booking.timezone}) — cancelled by ${by}`,
      bodyPreview: `Cancelled by ${by}`,
      status: "received",
    });
  } catch { /* the cancellation itself already succeeded */ }
}

function locationText(location) {
  // "none" is a deliberate blank -- the admin chose not to show a location at all.
  if (!location || location.type === "none") return "";
  if (location.type === "zoom") return location.detail || "Zoom link will be sent by email";
  if (location.type === "phone") return "Phone call — we'll call you";
  if (location.type === "in_person") return location.detail || "In person";
  return location.detail || "";
}

// %EVENTNAME%/%WHEN%/%DATE%/%TIME%/%LOCATION%/%NOTES% -- same percent-tag
// convention applyMergeTags already uses for contact fields (%FIRSTNAME%
// etc.), just for the booking-specific values that aren't a property of
// the contact. %WHEN% is the combined "Thursday, September 3, 2026 at
// 1:00 PM" for a single-token drop-in; %DATE%/%TIME% split it in two for
// templates that want to place them separately ("on %DATE% at %TIME%").
// Order relative to applyMergeTags doesn't matter -- the two never touch
// the same token names, so either can run first. Exported: automations_backend.js
// and workflows_backend.js reuse this for their own send_email/sms steps
// when a booking_created-triggered enrollment carries a bookingId (see
// their fireTrigger/fireWorkflowTrigger and enrollContact call sites).
export function applyBookingTokens(text, { eventType, when, date, time, notes, addToCalendarGoogle, addToCalendarOutlook, addToCalendarApple }) {
  return String(text || "")
    .replace(/%EVENTNAME%/gi, eventTitle(eventType))
    .replace(/%WHEN%/gi, when || "")
    .replace(/%DATE%/gi, date || "")
    .replace(/%TIME%/gi, time || "")
    .replace(/%LOCATION%/gi, locationText(eventType.location) || "")
    .replace(/%NOTES%/gi, notes || "")
    .replace(/%ADDTOCALENDARGOOGLE%/gi, addToCalendarGoogle || "")
    .replace(/%ADDTOCALENDAROUTLOOK%/gi, addToCalendarOutlook || "")
    .replace(/%ADDTOCALENDARAPPLE%/gi, addToCalendarApple || "");
}

// Same {eventType, when, date, time, notes, addToCalendar...} shape
// applyBookingTokens expects, computed once here so every caller (this
// file's own confirmation/reminder sends, plus automations/workflows steps)
// formats dates and links identically instead of each re-deriving them.
// The add-to-calendar links here intentionally use a plain description
// (the event type's own name), NOT buildCalendarDescription(booking) --
// that function itself calls getBookingTokenValues to resolve the
// calendar-description template's own tokens, so reusing it here would
// recurse infinitely. These links are a convenience for email recipients
// who want to manually add the event; the REAL calendar event (native
// Google Calendar invite) already carries the full description separately.
export function getBookingTokenValues(booking, eventType) {
  const start = new Date(booking.startAt);
  const end = new Date(booking.endAt);
  const tz = booking.timezone || "America/Anchorage";
  return {
    eventType,
    when: start.toLocaleString("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "short" }),
    date: start.toLocaleDateString("en-US", { timeZone: tz, dateStyle: "full" }),
    time: start.toLocaleTimeString("en-US", { timeZone: tz, timeStyle: "short" }),
    notes: booking.notes,
    addToCalendarGoogle: buildGoogleCalendarLink({ summary: eventTitle(eventType), description: eventTitle(eventType), start, end, timezone: tz }),
    addToCalendarOutlook: buildOutlookCalendarLink({ summary: eventTitle(eventType), description: eventTitle(eventType), start, end }),
    addToCalendarApple: `${getPublicBaseUrl()}/api/scheduling/bookings/${booking.id}/ics?token=${booking.cancelToken}`,
  };
}

// Sends either the instant booking confirmation email or a scheduled
// reminder email -- same content either way (the event type's own
// confirmation.email, or the original hardcoded template when it hasn't
// been customized), just a different subject/lead-in so a reminder doesn't
// read like a second, confusing "you're booked" notice repeated verbatim.
export async function sendBookingEmail(booking, eventType, contact, isReminder) {
  const tokens = getBookingTokenValues(booking, eventType);
  const { when } = tokens;
  const cfg = eventType.confirmation || {};
  // A customized subject applies to both confirmation and reminder sends,
  // reminders just get "Reminder: " prefixed onto it -- same relationship
  // as the built-in fallback subjects below, so a custom subject doesn't
  // have to be typed twice to cover both.
  const customSubject = cfg.email?.subject ? applyMergeTags(applyBookingTokens(cfg.email.subject, tokens), contact) : "";
  const subject = customSubject
    ? (isReminder ? `Reminder: ${customSubject}` : customSubject)
    : (isReminder ? `Reminder: ${eventTitle(eventType)} is coming up` : `Confirmed: ${eventTitle(eventType)}`);
  const previewText = cfg.email?.previewText ? applyMergeTags(applyBookingTokens(cfg.email.previewText, tokens), contact) : undefined;

  const customBlocks = (cfg.email?.blocks || []).length ? cfg.email.blocks : null;
  const blocks = customBlocks
    // sendEmail() already runs applyMergeTags(html, contact) over the fully
    // rendered HTML for %FIRSTNAME% etc. -- only the booking-specific
    // tokens need substituting here, per block, before that happens.
    ? customBlocks.map(b => (b.type === "text" && b.html) ? { ...b, html: applyBookingTokens(b.html, tokens) } : b)
    : [{
        id: "b1", type: "text", html: `<p>Hi ${contact.first || "there"},</p>
    <p>${isReminder ? "Just a reminder — you're booked for" : "You're booked for"} <b>${eventTitle(eventType)}</b>.</p>
    <p><b>When:</b> ${when}${locationText(eventType.location) ? `<br/><b>Where:</b> ${locationText(eventType.location)}` : ""}</p>
    ${booking.notes ? `<p><b>Notes:</b> ${booking.notes}</p>` : ""}`,
      }];

  await sendEmail({
    to: contact.email, subject, previewText,
    blocks, theme: customBlocks ? (cfg.email.theme || {}) : {}, footerTemplateId: cfg.email?.footerTemplateId || null,
    contactId: contact.id, sourceType: "booking", sourceId: booking.id,
  });
}

// Sends either the instant booking confirmation SMS or a scheduled
// reminder SMS -- same event type confirmation.sms content either way (or
// the original hardcoded template when it's blank), just a "Reminder: "
// prefix on the fallback so an unconfigured event type still reads right.
export async function sendBookingSms(booking, eventType, contact, isReminder) {
  const tokens = getBookingTokenValues(booking, eventType);
  const cfg = eventType.confirmation || {};
  const smsTemplate = cfg.sms || `${isReminder ? "Reminder: " : ""}You're booked for %EVENTNAME% on %WHEN%.`;
  // sendSms(), unlike sendEmail(), doesn't apply contact merge tags itself
  // -- same caller-resolves-it convention workflows_backend.js's SMS steps
  // already follow.
  const smsBody = applyMergeTags(applyBookingTokens(smsTemplate, tokens), contact);
  await sendSms({
    to: contact.phone, body: smsBody,
    contactId: contact.id, sourceType: "booking", sourceId: booking.id,
  });
}

async function sendBookingConfirmation(booking, eventType, contact) {
  const cfg = eventType.confirmation || {};
  // Instant send is opt-out (defaults true) so an event type saved before
  // this toggle existed keeps behaving exactly as it always did. Flat
  // siblings of email/sms (not nested under either) since confirmation.sms
  // is itself just the template string, not an object.
  const emailInstant = cfg.emailSendInstant !== false;
  const smsInstant = cfg.smsSendInstant !== false;
  // Independent sends -- no reason the SMS should wait on the email
  // finishing first (or vice versa) now that this whole function already
  // runs unawaited by its caller.
  await Promise.all([
    emailInstant ? sendBookingEmail(booking, eventType, contact, false).catch(() => {}) : Promise.resolve(),
    (smsInstant && contact.phone) ? sendBookingSms(booking, eventType, contact, false).catch(() => {}) : Promise.resolve(),
  ]);
}

// Cancellation notice -- same token substitution and block handling as
// sendBookingEmail. Called from every cancel path via cancelBookingById, so
// there's exactly one place this can drift from what's actually configured.
async function sendCancellationNotification(booking, eventType, contact) {
  const cfg = eventType.cancellation || DEFAULT_CANCELLATION;
  if (cfg.enabled === false) return;
  const tokens = getBookingTokenValues(booking, eventType);
  const { when } = tokens;
  const customSubject = cfg.email?.subject ? applyMergeTags(applyBookingTokens(cfg.email.subject, tokens), contact) : "";
  const subject = customSubject || `Cancelled: ${eventTitle(eventType)}`;
  const previewText = cfg.email?.previewText ? applyMergeTags(applyBookingTokens(cfg.email.previewText, tokens), contact) : undefined;
  const customBlocks = (cfg.email?.blocks || []).length ? cfg.email.blocks : null;
  const legacyBody = !customBlocks && cfg.email?.body ? applyMergeTags(applyBookingTokens(cfg.email.body, tokens), contact) : "";
  const blocks = customBlocks
    ? customBlocks.map(b => (b.type === "text" && b.html) ? { ...b, html: applyBookingTokens(b.html, tokens) } : b)
    : [{
        id: "b1", type: "text",
        html: legacyBody || `<p>Hi ${contact.first || "there"},</p><p>Your <b>${eventTitle(eventType)}</b> for <b>${when}</b> has been cancelled.</p>`,
      }];
  const smsTemplate = cfg.sms || `Your ${eventTitle(eventType)} for %WHEN% has been cancelled.`;
  const smsBody = applyMergeTags(applyBookingTokens(smsTemplate, tokens), contact);
  await Promise.all([
    contact.email ? sendEmail({
      to: contact.email, subject, previewText, blocks,
      theme: customBlocks ? (cfg.email.theme || {}) : {}, footerTemplateId: cfg.email?.footerTemplateId || null,
      contactId: contact.id, sourceType: "booking", sourceId: booking.id,
    }).catch(() => {}) : Promise.resolve(),
    contact.phone ? sendSms({ to: contact.phone, body: smsBody, contactId: contact.id, sourceType: "booking", sourceId: booking.id }).catch(() => {}) : Promise.resolve(),
  ]);
}

const BLACKLIST_BOOKING_MESSAGE = "Sorry, no times are available right now.";
function isBlacklistedBooker(email, phone) {
  return anyIdentityMatchHasStatus(email, phone, "BLACKLIST");
}

// A booking counts as reaching the calendar's status (BOOKED), even when the
// contact already had it: the booking code sets the status itself, so the
// booking flow's Add/Update Contact step sees no change and never fired the
// goal -- booked people kept getting "pick your time" / "your booking did not
// go through" (Lee, 2026-12-29).
function bookingGoalReached(contactId, statusId) {
  checkConversionGoal("meeting_booked", contactId);
  if (!statusId) return;
  statusId = statusLabel(statusId);
  checkConversionGoal("lead_status_change", contactId, statusId);
  checkAutomationGoal("lead_status_change", contactId, statusId);
}

export function getBookingById(id) {
  return readJson(BOOKINGS_FILE, []).find(b => b.id === id) || null;
}

// The one cancel path every caller goes through (invitee link, staff, a
// flow step). `by` is the short code stored on the booking (cancelledBy);
// byLabel is the human wording in the contact's Inbox thread. Returns the
// cancelled booking, or null if it wasn't confirmed (already cancelled,
// or never existed) -- so a double cancel never re-notifies.
export async function cancelBookingById(bookingId, { by, byLabel, notify = true } = {}) {
  const bookings = readJson(BOOKINGS_FILE, []);
  const booking = bookings.find(b => b.id === bookingId);
  if (!booking || booking.status !== "confirmed") return null;
  booking.status = "cancelled"; booking.cancelledAt = new Date().toISOString(); booking.updatedAt = new Date().toISOString();
  booking.cancelledBy = by;
  writeJson(BOOKINGS_FILE, bookings);
  const et = getEventTypes().find(e => e.id === booking.eventTypeId);
  logBookingCancellation(booking, et, byLabel || by);
  if (booking.calendarEventId && calendarConfigured()) await deleteCalendarEvent(booking.calendarEventId, booking.calendarId).catch(() => {});
  if (booking.guestEventId && calendarConfigured()) await deleteCalendarEvent(booking.guestEventId, booking.guestCalendarId).catch(() => {});
  const contact = getContactByIdFast(booking.contactId);
  if (notify && et && contact) sendCancellationNotification(booking, et, contact).catch(() => {});
  return booking;
}

export function reminderDueMs(reminder) {
  return reminder.unit === "minutes" ? reminder.amount * 60000
    : reminder.unit === "days" ? reminder.amount * 86400000
    : reminder.amount * 3600000; // "hours", also the fallback for an old/unrecognized unit
}

// Called by scheduler.js every tick -- finds every not-yet-happened,
// confirmed booking whose event type has reminders configured, and sends
// whichever are now due. Email and SMS reminders are independent lists
// (different timing, either or both configured) rather than one list
// firing both channels together. remindersSent (an array of reminder ids,
// on the booking itself) is the same idempotent-dedup technique
// meetings_backend.js's checkMeetingReminders() already uses: a reminder
// only ever fires once per booking, re-polled harmlessly every tick until
// it's actually due, and a failed send just gets silently retried next
// tick (not marked sent) rather than lost.
export async function sendDueBookingReminders() {
  const bookings = readJson(BOOKINGS_FILE, []);
  const eventTypes = getEventTypes();
  const now = Date.now();
  let changed = false;
  for (const booking of bookings) {
    if (booking.status !== "confirmed") continue;
    const startMs = new Date(booking.startAt).getTime();
    if (!(startMs > now)) continue; // already happened (or malformed) -- nothing left to remind about
    const et = eventTypes.find(e => e.id === booking.eventTypeId);
    const emailReminders = et?.reminders?.email || [];
    const smsReminders = et?.reminders?.sms || [];
    if (!emailReminders.length && !smsReminders.length) continue;
    // Indexed single-contact lookup, not a ~190MB readJson(CONTACTS_FILE)
    // per tick -- this loop used to build a full-file Map the moment any
    // one booking needed it, which was still a per-tick cost on every tick
    // any confirmed future booking with reminders existed. Confirmed live:
    // 4 bookings was enough to turn into Inbox-hanging-for-a-minute
    // territory under concurrent load. See getContactByIdFast's own
    // comment (sqlite_inbox.js).
    const contact = getContactByIdFast(booking.contactId);
    if (!contact) continue;
    const createdMs = new Date(booking.createdAt).getTime();
    booking.remindersSent = booking.remindersSent || [];
    for (const reminder of emailReminders) {
      if (booking.remindersSent.includes(reminder.id)) continue;
      const dueAt = startMs - reminderDueMs(reminder);
      // A reminder whose "before" window had already elapsed by the time
      // the booking was even made (booked same-day, a few hours out, with
      // a 24-hours-before reminder configured) never had a real advance-
      // notice window to fill -- firing it retroactively right alongside
      // the instant confirmation (and any other already-overdue reminders)
      // just reads as a burst of duplicate-looking texts/emails. Skip it
      // permanently instead of catching it up.
      if (dueAt < createdMs) continue;
      if (now < dueAt) continue; // not due yet
      await sendBookingEmail(booking, et, contact, true).catch(() => {});
      booking.remindersSent.push(reminder.id);
      changed = true;
    }
    for (const reminder of smsReminders) {
      if (booking.remindersSent.includes(reminder.id)) continue;
      if (!contact.phone) continue;
      const dueAt = startMs - reminderDueMs(reminder);
      if (dueAt < createdMs) continue; // see emailReminders above
      if (now < dueAt) continue; // not due yet
      await sendBookingSms(booking, et, contact, true).catch(() => {});
      booking.remindersSent.push(reminder.id);
      changed = true;
    }
  }
  if (changed) writeJson(BOOKINGS_FILE, bookings);
}

export async function handleSchedulingRequest(req, res, url) {
  const p = url.pathname;

  // ── Clean public URL (/book/:slug) -- same static-SPA-shell pattern as
  // forms_backend.js's /f/:id, the slug is read client-side from location.pathname.
  const bookPageMatch = p.match(/^\/book\/[^/]+(?:\/manage)?$/);
  if (bookPageMatch && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(readFileSync(join(__dirname, "book.html")));
    return true;
  }

  // ── Embed widget -- same "one small self-contained script" pattern as
  // tracking_backend.js's /track.js, but this one's meant to be referenced
  // by <script src>, not inlined: it needs to run fresh on every page load
  // (bugfixes land automatically) and its whole job is DOM injection, which
  // only works loaded live in the embedding page, not copy-pasted as text.
  if (p === "/widget.js" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    res.end(WIDGET_JS);
    return true;
  }

  // ── Public: event type lookup, availability, booking create/cancel ──────
  const publicEtMatch = p.match(/^\/api\/scheduling\/event-types\/([^/]+)$/);
  if (publicEtMatch && req.method === "GET") {
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => eventTypeHasSlug(e, publicEtMatch[1]) && e.active);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    return sendJson(res, 200, { eventType: publicEventType(et) });
  }

  if (p === "/api/scheduling/availability" && req.method === "GET") {
    const slug = url.searchParams.get("slug");
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => eventTypeHasSlug(e, slug) && e.active);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    // start/end are an optional fixed-window override (only the admin
    // Design-page preview passes these, to browse any month) -- the real
    // public booking page always omits them and gets the calendar's own
    // rolling-days/rolling-slots window instead.
    const previewStart = url.searchParams.get("start");
    const previewEnd = url.searchParams.get("end");
    try {
      const { byDate, timezone } = await computeAvailableSlots(et, previewStart && previewEnd ? { previewStart, previewEnd } : {});
      return sendJson(res, 200, { timezone, slots: byDate });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  if (p === "/api/scheduling/screen" && req.method === "POST") {
    const { slug, answers, onlyAi } = await readJsonBody(req);
    const et = getEventTypes().find(e => eventTypeHasSlug(e, slug) && e.active);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    const r = await screenBookingAnswers(et, answers, { onlyAi: !!onlyAi });
    return sendJson(res, 200, r.pass ? { pass: true, token: signScreen(et, answers) } : { pass: false, hidden: !!r.hidden, redirectUrl: r.redirectUrl || "" });
  }

  // Blacklist check while the visitor types (Lee, 2026-12-08). The page hides
  // Confirm on {blocked:true}, so a blacklisted person never reaches the
  // thank-you page (and its pixel) at all. Says nothing about why.
  if (p === "/api/scheduling/check-contact" && req.method === "POST") {
    const { email, phone } = await readJsonBody(req);
    let blocked = false;
    try { blocked = isBlacklistedBooker(email, phone); } catch (e) { console.error("[scheduling] blacklist check failed (letting through):", e.message); }
    return sendJson(res, 200, { blocked });
  }

  if (p === "/api/scheduling/bookings" && req.method === "POST") {
    const { slug, startAt, timezone, answers, formAnswers, formAnswerLabels, vid, screenToken } = await readJsonBody(req);
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => eventTypeHasSlug(e, slug) && e.active);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    if (!startAt) return sendJson(res, 400, { error: "startAt is required" });
    const questionError = validateQuestionAnswers(et.questions, answers);
    if (questionError) return sendJson(res, 400, { error: questionError });
    if ((et.questions || []).some(q => (q.logic || []).length)) {
      const screen = await screenBookingAnswers(et, answers, { skipAi: screenTokenValid(et, answers, screenToken) });
      if (!screen.pass) return sendJson(res, 403, { error: "Not eligible to book", disqualified: true, redirectUrl: screen.redirectUrl || "" });
    }
    const identity = extractBookingIdentity(et.questions, answers);
    const { name, email } = identity;
    // Made internationally dialable once, here (see phone_util.js) -- so the
    // contact, the calendar event, the staff email/Sheet row and any later
    // SMS all carry the same "+44…" instead of a UK "07…" nobody outside the
    // UK can dial. Written back into answers too, since booking.answers keeps
    // the raw answer set.
    const phone = await normalizePhoneForRequest(req, identity.phone, timezone);
    const phoneQ = (et.questions || []).find(q => q.type === "phone");
    if (phoneQ && phone && answers && typeof answers === "object") answers[phoneQ.id] = phone;
    const notes = formatExtraAnswers(et.questions, answers);
    if (!name || !email) return sendJson(res, 400, { error: "Name and email are required" });
    // Backstop for the page's own check: a blacklisted person's booking is
    // never saved (no contact change, calendar event, reminders or flows).
    let blacklisted = false;
    try { blacklisted = isBlacklistedBooker(email, phone); } catch (e) { console.error("[scheduling] blacklist check failed (letting through):", e.message); }
    if (blacklisted) {
      console.log(`[scheduling] blocked a booking from a blacklisted contact (${et.slug || et.id})`);
      return sendJson(res, 403, { error: BLACKLIST_BOOKING_MESSAGE, blocked: true });
    }

    // Race-safe recheck: confirm this exact slot is still open before booking
    // it. A conflict here used to always 409 -- fine when the visitor's own
    // page was still waiting on this response and could show "pick another
    // time", not fine now that a redirect-configured event type has already
    // sent them on their way (see book.html's submitBooking) with no one
    // left to show that error to. What happens instead is this calendar's
    // own choice (Calendars admin -> conflictResolution), not hardcoded:
    // "doubleBook" (default) books the exact requested time regardless --
    // simplest, never loses or delays a lead, at the cost of occasionally
    // overlapping two people on a genuine same-second race (rare; this
    // isn't routine double-booking, only what happens when two people
    // wanted the identical minute). "nextAvailable" moves them to the
    // earliest open slot instead, silently -- the visitor won't see the
    // corrected time on a page that already redirected, only in their
    // confirmation email/SMS (built from the real, corrected booking).
    const dateStr = ymd(new Date(startAt));
    let freshSlots, calendar;
    try { ({ byDate: freshSlots, calendar } = await computeAvailableSlots(et)); }
    catch (e) { return sendJson(res, 500, { error: e.message }); }
    let bookedStartAt = startAt;
    if (!(freshSlots[dateStr] || []).includes(new Date(startAt).toISOString())) {
      const conflictResolution = eventTypeAvailability(et, calendar).conflictResolution || "doubleBook";
      if (conflictResolution === "nextAvailable") {
        // A miss (nothing at all open in the whole rolling window) falls
        // through to double-booking the originally requested time --
        // keeping the lead beats dropping them over an edge case this rare.
        bookedStartAt = findNextAvailableSlot(freshSlots, startAt) || startAt;
      }
    }

    const contact = upsertContactFromBooking({ name, email, phone, statusId: et.statusId, questions: et.questions, answers });
    // Retroactively attribute this browser's prior anonymous page visits
    // (the ad click that brought them here, etc.) to the contact just
    // created/matched -- see claimVisitorHistory's own comment.
    if (contact?.id && vid) claimVisitorHistory(vid, contact.id);
    let bookingFormAnswers = formAnswers && typeof formAnswers === "object" && Object.keys(formAnswers).length ? formAnswers : null;
    let bookingFormAnswerLabels = formAnswerLabels && typeof formAnswerLabels === "object" ? formAnswerLabels : {};
    if (!bookingFormAnswers) {
      const linked = linkedFormAnswers(et, contact?.id);
      if (linked) { bookingFormAnswers = linked.formAnswers; bookingFormAnswerLabels = linked.formAnswerLabels; }
    }
    const start = new Date(bookedStartAt);
    const end = new Date(start.getTime() + et.durationMinutes * 60000);
    // Generated up front (not inline in the booking object below) so the
    // same id/token can also go into the staff calendar event's description
    // -- staff needs a way to cancel from the calendar/notification email
    // without opening the CRM, and this is the same public cancel link the
    // lead's own confirmation already uses (see book.html's "Need to
    // cancel?" link), just handed to staff instead.
    const bookingId = randomUUID();
    const cancelToken = randomBytes(24).toString("hex");
    const manageUrl = `${getPublicBaseUrl()}/book/${et.slug}/manage?booking=${bookingId}&token=${cancelToken}`;

    const booking = {
      id: bookingId, eventTypeId: et.id, contactId: contact.id,
      name, email: String(email).trim().toLowerCase(), phone: phone || "", notes,
      answers: answers || {},
      // Persisted (not just passed straight into the trigger payload below)
      // so a saved booking is also where flows_backend.js's samples
      // endpoint finds these for "Pull Sample Data" to show as pickable
      // {{payload.X}} tokens -- otherwise they'd only ever exist for the
      // instant a flow run actually fires, with no way to discover them.
      formAnswers: bookingFormAnswers || {},
      // code->label snapshot (see book.html's prefillFormAnswerLabels) --
      // ONLY for flows_backend.js's /samples picker to show a real question
      // instead of a raw stable code. Never part of the actual trigger
      // payload (that's formAnswers above), so it can never be mistaken
      // for an answer by resolveTemplate.
      formAnswerLabels: bookingFormAnswerLabels,
      startAt: start.toISOString(), endAt: end.toISOString(),
      timezone: timezone || eventTypeAvailability(et, calendar).timezone,
      status: "confirmed", calendarEventId: null, calendarId: calendar.email || getCalendarId(), calendarError: null,
      eventTypeSlug: et.slug,
      // The staff calendar's own timezone at booking time -- flows_backend.js's
      // samples endpoint needs it to show a real "Calendar Time" example.
      calendarTimezone: eventTypeAvailability(et, calendar).timezone,
      cancelToken,
      remindersSent: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), cancelledAt: null,
    };
    // Calendar sync moved below the response (see
    // syncBookingToCalendarInBackground's comment) -- the booking is already
    // fully valid and recorded with calendarEventId: null, same shape a
    // sync that later fails outright already leaves behind.
    const bookings = readJson(BOOKINGS_FILE, []);
    bookings.push(booking);
    writeJson(BOOKINGS_FILE, bookings);

    // Log the booking itself as an inbound Inbox activity, same as a form
    // submission -- "they booked a call" should be visible in the
    // conversation thread, not just as a row in the Scheduling tab.
    const when = formatWhenInZone(start, booking.timezone);
    logMessage({
      channel: "booking", direction: "inbound", contactId: contact.id,
      sourceType: "booking", sourceId: booking.id,
      subject: `Booked: ${et.name}`, body: `${when}${notes ? `\n\n${notes}` : ""}`,
      bodyPreview: `${when}${notes ? ` — ${notes}` : ""}`.slice(0, 200),
      status: "received",
    });

    fireTrigger("booking_created", { contactId: contact.id, eventTypeId: et.id, bookingId: booking.id });
    fireWorkflowTrigger("booking_created", { contactId: contact.id, eventTypeId: et.id, bookingId: booking.id });
    fireFlowTrigger("booking_created", {
      contactId: contact.id, eventTypeId: et.id, bookingId: booking.id,
      // Spread first so the real booking fields always win a same-named
      // collision (e.g. a form question that happened to be labeled
      // "Email") -- formAnswers is book.html's own forwarded copy of a
      // calendar-embedded form's OTHER answers (see public-form.html's
      // bookingWidgetUrl), individually labeled so a flow triggered off
      // this event can reference {{payload.Career}} etc. directly instead
      // of only the one combined Notes blob.
      payload: {
        ...(bookingFormAnswers || {}),
        ...questionPayload(et, answers),
        "Event Type": et.name, "When": when, "Name": name, "Email": booking.email, "Phone": booking.phone, "Notes": notes || "",
        // "When" is rendered in the INVITEE's timezone. Timezone names it (e.g.
        // "Europe/London"); Calendar Time is the same moment on the staff
        // calendar's own clock, i.e. what they'll actually see in Google Calendar.
        "Timezone": booking.timezone,
        "Calendar Time": formatWhenWithZoneName(start, eventTypeAvailability(et, calendar).timezone),
      },
    });
    bookingGoalReached(contact.id, et.statusId);

    // Not awaited -- sendBookingConfirmation already swallows its own
    // failures (both sendEmail and sendSms are .catch(() => {})'d inside
    // it), so it was never able to fail this response either way. Awaiting
    // it just meant sitting through an email send and, if a phone was
    // given, a second sequential SMS send before the visitor ever saw
    // "You're booked" -- confirmation delivery doesn't need to block that.
    sendBookingConfirmation(booking, et, contact).catch(() => {});
    // The internal staff notification is now the Flows engine's own
    // editable send_email step (booking_created trigger), not a hardcoded
    // backend email nobody could customize -- see e.g. "2 ONLINE BOOKING"'s
    // own send_email step, which fireFlowTrigger below already reaches.

    // Also not awaited, same reasoning: the visitor's own confirmation
    // never depended on the STAFF calendar event existing yet, so there's
    // no reason to make them sit through it.
    syncBookingToCalendarInBackground(booking, et, calendar);

    const startDate = new Date(booking.startAt), endDate = new Date(booking.endAt);
    return sendJson(res, 200, {
      ok: true,
      // name/email/phone are just echoed back to the same visitor who just
      // typed them into this booking form -- not a new exposure -- so that
      // when this booking is embedded as a form's own calendar step (see
      // public-form.html's bookCalendarStep), the outer form's OWN submit
      // can identify the SAME contact just created/matched here instead of
      // failing to match one (the outer form itself often has no email/
      // phone field at all -- see forms_backend.js's upsertContactFromSubmission).
      booking: { id: booking.id, startAt: booking.startAt, endAt: booking.endAt, timezone: booking.timezone, cancelToken: booking.cancelToken, name: booking.name, email: booking.email, phone: booking.phone },
      eventType: publicEventType(et),
      addToCalendar: {
        google: buildGoogleCalendarLink({ summary: eventTitle(et), description: buildCalendarDescription(booking), start: startDate, end: endDate, timezone: booking.timezone }),
        outlook: buildOutlookCalendarLink({ summary: eventTitle(et), description: buildCalendarDescription(booking), start: startDate, end: endDate }),
        icsUrl: `/api/scheduling/bookings/${booking.id}/ics?token=${booking.cancelToken}`,
      },
    });
  }

  const icsMatch = p.match(/^\/api\/scheduling\/bookings\/([^/]+)\/ics$/);
  if (icsMatch && req.method === "GET") {
    const bookings = readJson(BOOKINGS_FILE, []);
    const booking = bookings.find(b => b.id === icsMatch[1]);
    if (!booking || booking.cancelToken !== url.searchParams.get("token")) return sendJson(res, 404, { error: "Not found" });
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => e.id === booking.eventTypeId);
    const ics = buildIcs({ summary: (et && eventTitle(et)) || "Meeting", description: buildCalendarDescription(booking), start: new Date(booking.startAt), end: new Date(booking.endAt), uid: booking.id });
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `attachment; filename="event.ics"` });
    res.end(ics);
    return true;
  }

  const publicBookingMatch = p.match(/^\/api\/scheduling\/bookings\/([^/]+)$/);
  if (publicBookingMatch && req.method === "GET") {
    const bookings = readJson(BOOKINGS_FILE, []);
    const booking = bookings.find(b => b.id === publicBookingMatch[1]);
    if (!booking || booking.cancelToken !== url.searchParams.get("token")) return sendJson(res, 404, { error: "Not found" });
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => e.id === booking.eventTypeId);
    return sendJson(res, 200, { booking, eventType: et ? publicEventType(et) : null });
  }
  const publicCancelMatch = p.match(/^\/api\/scheduling\/bookings\/([^/]+)\/cancel$/);
  if (publicCancelMatch && req.method === "POST") {
    const { token } = await readJsonBody(req);
    const bookings = readJson(BOOKINGS_FILE, []);
    const booking = bookings.find(b => b.id === publicCancelMatch[1]);
    if (!booking || booking.cancelToken !== token) return sendJson(res, 404, { error: "Not found" });
    await cancelBookingById(booking.id, { by: "invitee", byLabel: "the invitee (booking page)" });
    return sendJson(res, 200, { ok: true });
  }

  // ── Authed: admin management ─────────────────────────────────────────────
  if (!p.startsWith("/api/scheduling/admin")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/scheduling/admin/status" && req.method === "GET") {
    let connectedEmail = null;
    if (calendarConfigured()) {
      try { connectedEmail = await getConnectedCalendarEmail(); } catch { /* show as connected but unknown-identity below */ }
    }
    return sendJson(res, 200, { calendarConnected: calendarConfigured(), connectedEmail });
  }

  // Calendars -- each one is a Workspace email (blank = the connected
  // account's own) PLUS its own full availability (hours, notice, buffers,
  // rolling window). The single connected OAuth token can read/write any
  // calendar in the same Google Workspace domain, so adding one here is
  // enough, no per-person auth flow needed (same as chat-app's per-coach
  // appointment calendars). Admin-only, same as everything else past the
  // getSessionUser check above -- one operator manages every calendar.
  if (p === "/api/scheduling/admin/calendars" && req.method === "GET") {
    return sendJson(res, 200, { calendars: getCalendars() });
  }
  if (p === "/api/scheduling/admin/google-calendars" && req.method === "GET") {
    try { return sendJson(res, 200, { googleCalendars: await listGoogleCalendars() }); }
    catch (e) { return sendJson(res, 200, { googleCalendars: [], error: e.message }); }
  }
  if (p === "/api/scheduling/admin/calendars" && req.method === "POST") {
    const { name, email, timezone } = await readJsonBody(req);
    const calendars = getCalendars();
    const entry = {
      id: randomUUID(), name: name || email || "New Calendar", email: String(email || "").trim().toLowerCase(),
      isDefault: false,
      // A new calendar defaults to whichever timezone the admin's own
      // browser sent (autodetected client-side) rather than always
      // inheriting DEFAULT_CALENDAR_AVAILABILITY's Anchorage default --
      // most new calendars belong to someone NOT in Alaska.
      availability: { ...DEFAULT_CALENDAR_AVAILABILITY, ...(timezone ? { timezone } : {}) },
      createdAt: new Date().toISOString(),
    };
    calendars.push(entry);
    writeJson(CALENDARS_FILE, calendars);
    return sendJson(res, 200, { ok: true, calendar: entry });
  }
  const calMatch = p.match(/^\/api\/scheduling\/admin\/calendars\/([^/]+)$/);
  if (calMatch) {
    const calendars = getCalendars();
    const cal = calendars.find(c => c.id === calMatch[1]);
    if (!cal) return sendJson(res, 404, { error: "Calendar not found" });
    if (req.method === "PATCH") {
      const body = await readJsonBody(req);
      if ("name" in body) cal.name = body.name;
      if ("email" in body) cal.email = String(body.email || "").trim().toLowerCase();
      if ("availability" in body) cal.availability = { ...DEFAULT_CALENDAR_AVAILABILITY, ...cal.availability, ...(body.availability || {}) };
      cal.updatedAt = new Date().toISOString();
      writeJson(CALENDARS_FILE, calendars);
      return sendJson(res, 200, { ok: true, calendar: cal });
    }
    if (req.method === "DELETE") {
      if (cal.isDefault) return sendJson(res, 400, { error: "Can't delete the default calendar" });
      writeJson(CALENDARS_FILE, calendars.filter(c => c.id !== calMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  if (p === "/api/scheduling/admin/event-types" && req.method === "GET") {
    // Entries column on the Event Types tab (only that page asks; the booking
    // popups use this same endpoint and skip the count).
    const entryCounts = url.searchParams.get("counts") !== "1" ? null : {};
    if (entryCounts) for (const b of readJson(BOOKINGS_FILE, [])) {
      if (!b.eventTypeId) continue;
      const c = entryCounts[b.eventTypeId] ||= { total: 0, cancelled: 0, last30: 0 };
      c.total++;
      if (b.status === "cancelled") c.cancelled++;
      if (Date.now() - Date.parse(b.createdAt) < 30 * 86400000) c.last30++;
    }
    const eventTypes = entryCounts ? getEventTypes().map(e => ({ ...e, entries: entryCounts[e.id] || { total: 0, cancelled: 0, last30: 0 } })) : getEventTypes();
    return sendJson(res, 200, { eventTypes, defaultCalendarDescriptionTemplate: DEFAULT_CALENDAR_DESCRIPTION_TEMPLATE, defaultCalendarTitleTemplate: DEFAULT_CALENDAR_TITLE_TEMPLATE });
  }
  if (p === "/api/scheduling/admin/event-types" && req.method === "POST") {
    const body = await readJsonBody(req);
    const eventTypes = getEventTypes();
    const et = newEventType(body);
    et.slug = uniqueSlug(et.slug, eventTypes, et.id);
    eventTypes.push(et);
    writeJson(EVENT_TYPES_FILE, statusRefsToIds(eventTypes));
    return sendJson(res, 200, { ok: true, eventType: et });
  }
  // Live preview for the calendar event description editor -- renders the
  // exact same renderCalendarDescription/applyBookingTokens path a real
  // booking would, against ONE fabricated sample booking (this event type's
  // own questions each get a real-looking placeholder answer, not the same
  // literal "Sample answer" repeated under every question regardless of
  // what's actually being asked), so the preview can never drift from what
  // a real booking actually produces. Takes the in-progress, not-yet-saved
  // template text from the request body rather than the persisted event
  // type, so editing it updates the preview immediately, before anything's
  // saved.
  const previewMatch = p.match(/^\/api\/scheduling\/admin\/event-types\/([^/]+)\/calendar-preview$/);
  if (previewMatch && req.method === "POST") {
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => e.id === previewMatch[1]);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    const body = await readJsonBody(req);
    // Wrapped: a bad template or an edge case in token substitution used to
    // throw as an unhandled rejection here, which never sends a response at
    // all -- the request just hangs until the browser gives up, and the
    // preview box silently stays blank forever instead of showing an error.
    try {
    const previewEt = { ...et, includeFormAnswersInCalendar: body.includeFormAnswersInCalendar };
    const template = typeof body.template === "string" && body.template.trim() ? body.template : DEFAULT_CALENDAR_DESCRIPTION_TEMPLATE;
    const titleTemplate = typeof body.titleTemplate === "string" && body.titleTemplate.trim() ? body.titleTemplate : DEFAULT_CALENDAR_TITLE_TEMPLATE;
    const sampleAnswers = {};
    // A real answer where one's available (the question's own placeholder,
    // or one of a dropdown's real configured options) reads as an actual
    // filled-in form instead of the same literal "Sample answer" repeated
    // under every question, which looked obviously fake and identical
    // regardless of what was actually being asked.
    for (const q of et.questions || []) {
      if (CORE_QUESTION_TYPES.includes(q.type)) continue;
      sampleAnswers[q.id] = (q.type === "dropdown" || q.type === "multiple_choice") && (q.options || []).length ? q.options[0]
        : q.placeholder ? q.placeholder
        : q.type === "long_text" ? "This is a sample long-answer response, to show roughly how much room a real one takes up."
        : "Sample answer";
    }
    // The REAL outer form this calendar is embedded in (a form field with
    // type "calendar" and this event type's slug -- see forms_backend.js's
    // hasCalendarStep), if any -- pulls its actual questions so the preview
    // shows real spacing/formatting for what a real booking's formAnswers
    // block looks like, not one fabricated example question that doesn't
    // match reality. Sequentially numbered "Sample 1"/"Sample 2"/... per
    // explicit request, rather than trying to fabricate a realistic-sounding
    // answer for each. Dual-keyed (code AND label, both -> the same sample
    // value) exactly like a real submission's formAnswers/formAnswerLabels,
    // so formatFormAnswers' own dedup (drop the code-keyed duplicate when a
    // label exists) runs here identically to how it runs for a real booking.
    const NON_ANSWERABLE_FORM_TYPES = ["statement", "headline", "image", "video", "calendar", "page_break"];
    const embeddingForm = eventTypeLinkedForm("linkedFormId" in body ? { ...et, linkedFormId: body.linkedFormId } : et);
    const formAnswers = {}, formAnswerLabels = {};
    (embeddingForm?.fields || []).filter(fl => !NON_ANSWERABLE_FORM_TYPES.includes(fl.type)).forEach((fl, i) => {
      const sample = `Sample ${i + 1}`;
      const key = fl.code || fl.label || fl.type;
      formAnswers[key] = sample;
      if (fl.label) { formAnswers[fl.label] = sample; if (fl.code) formAnswerLabels[fl.code] = fl.label; }
    });
    const sampleStart = new Date(Date.now() + 86400000);
    const sampleBooking = {
      name: "Jamie Sample", email: "jamie@example.com", phone: "(555) 123-4567",
      timezone: "America/Anchorage", startAt: sampleStart.toISOString(),
      endAt: new Date(sampleStart.getTime() + (et.durationMinutes || 30) * 60000).toISOString(),
      id: "preview", eventTypeSlug: et.slug, cancelToken: "preview",
      formAnswers, formAnswerLabels,
      notes: formatExtraAnswers(et.questions, sampleAnswers),
    };
    const preview = renderCalendarDescription(applyBookingTokens(template, getBookingTokenValues(sampleBooking, et)), sampleBooking, previewEt);
    const titlePreview = renderCalendarDescription(applyBookingTokens(titleTemplate, getBookingTokenValues(sampleBooking, et)), sampleBooking, previewEt);
    return sendJson(res, 200, { preview, titlePreview });
    } catch (e) {
      console.error(`[scheduling] calendar-preview failed for event type ${et.id}: ${e.message}`);
      return sendJson(res, 500, { error: "Preview failed" });
    }
  }

  // Copies the whole event type under a fresh id and its own unique
  // /book/<slug>. Starts inactive so a half-configured duplicate isn't
  // publicly bookable until it's been reviewed and switched on; drops
  // previousSlugs so old links of the ORIGINAL keep resolving to the original.
  const etDupMatch = p.match(/^\/api\/scheduling\/admin\/event-types\/([^/]+)\/duplicate$/);
  if (etDupMatch && req.method === "POST") {
    const eventTypes = getEventTypes();
    const source = eventTypes.find(e => e.id === etDupMatch[1]);
    if (!source) return sendJson(res, 404, { error: "Event type not found" });
    const now = new Date().toISOString();
    const copy = { ...JSON.parse(JSON.stringify(source)), id: randomUUID(), name: `Copy of ${source.name}`, active: false, createdAt: now, updatedAt: now };
    delete copy.previousSlugs;
    copy.slug = uniqueSlug(`${source.slug}-copy`, eventTypes, copy.id);
    eventTypes.push(copy);
    writeJson(EVENT_TYPES_FILE, statusRefsToIds(eventTypes));
    return sendJson(res, 200, { ok: true, eventType: copy });
  }

  const etMatch = p.match(/^\/api\/scheduling\/admin\/event-types\/([^/]+)$/);
  if (etMatch) {
    const eventTypes = getEventTypes();
    const et = eventTypes.find(e => e.id === etMatch[1]);
    if (!et) return sendJson(res, 404, { error: "Event type not found" });
    if (req.method === "PATCH") {
      const body = await readJsonBody(req);
      const nameBefore = et.name;
      for (const k of ["name", "title", "description", "durationMinutes", "location", "active", "inScheduler", "statusId", "calendarId", "questions", "screening", "notifyEmails", "confirmation", "cancellation", "reminders", "includeFormAnswersInCalendar", "calendarDescriptionTemplate", "calendarTitleTemplate", "availability", "linkedFormId"]) if (k in body) et[k] = body[k];
      if ("branding" in body) et.branding = { ...DEFAULT_BRANDING, ...(et.branding || {}), ...(body.branding || {}) };
      const slugBefore = et.slug;
      // Renaming is internal only (Lee, 2026-11-17): the link never changes
      // with the name (only an explicit slug edit moves it), and the title
      // leads see is frozen at the old name the first time it's renamed.
      if ("name" in body && !("title" in body) && !et.title && String(body.name) !== String(nameBefore)) et.title = nameBefore;
      if ("slug" in body && body.slug) et.slug = uniqueSlug(String(body.slug).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), eventTypes, et.id);
      if (et.slug !== slugBefore) et.previousSlugs = [...new Set([...(et.previousSlugs || []), slugBefore])].filter(x => x && x !== et.slug);
      if (body.removeOldSlug) et.previousSlugs = (et.previousSlugs || []).filter(x => x !== String(body.removeOldSlug));
      et.updatedAt = new Date().toISOString();
      writeJson(EVENT_TYPES_FILE, statusRefsToIds(eventTypes));
      return sendJson(res, 200, { ok: true, eventType: et });
    }
    if (req.method === "DELETE") {
      writeJson(EVENT_TYPES_FILE, eventTypes.filter(e => e.id !== etMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  // ── Staff scheduling from Logs (Lee, 2026-11-27) ──────────────────────
  // Calendar page (2026-11-28): Google events that are CRM bookings carry
  // the booking (lead, application, ids) so a tap can show details and
  // cancel / reschedule. Matched by the Google event id saved on the booking.
  // Google's event palette (colorId -> color), same for every account.
  const GCAL_EVENT_COLORS = { 1: "#7986cb", 2: "#33b679", 3: "#8e24aa", 4: "#e67c73", 5: "#f6bf26", 6: "#f4511e", 7: "#039be5", 8: "#616161", 9: "#3f51b5", 10: "#0b8043", 11: "#d50000" };
  function attachBookingsToEvents(events, hostUserId, calendarId) {
    const ids = new Set(events.map(e => e.id));
    // Match by the Google event id saved on the booking; else (older
    // bookings, a failed id save) a confirmed booking at the same start on
    // this calendar.
    const cal = String(calendarId || "").toLowerCase();
    const all = (readJson(BOOKINGS_FILE, []) || []).filter(b => b.status === "confirmed" && b.startAt);
    const byEvent = new Map();
    for (const b of all) { if (b.calendarEventId && ids.has(b.calendarEventId)) byEvent.set(b.calendarEventId, b); if (b.guestEventId && ids.has(b.guestEventId) && !byEvent.has(b.guestEventId)) byEvent.set(b.guestEventId, b); }
    const used = new Set([...byEvent.values()].map(b => b.id));
    const byStart = new Map();
    for (const b of all) if (!used.has(b.id) && String(b.calendarId || "").toLowerCase() === cal) byStart.set(Math.round(Date.parse(b.startAt) / 60000), b);
    for (const ev of events) if (!byEvent.has(ev.id) && !ev.allDay) { const b = byStart.get(Math.round(Date.parse(ev.start) / 60000)); if (b) { byEvent.set(ev.id, b); byStart.delete(Math.round(Date.parse(ev.start) / 60000)); } }
    describeBookings(events, byEvent, hostUserId);
  }
  // Canceled bookings stay on the calendar, dimmed and crossed out (Lee,
  // 2026-12-28). Canceling deletes the Google event so the time opens up
  // again, so they are drawn from the booking itself. Changes `events`.
  function addCanceledBookings(events, hostUserId, calendarId, timeMin, timeMax, qText = "") {
    const cal = String(calendarId || "").toLowerCase(), from = Date.parse(timeMin), to = Date.parse(timeMax), q = qText.toLowerCase();
    const gone = (readJson(BOOKINGS_FILE, []) || []).filter(b => b.status === "cancelled" && b.startAt && !/test/i.test(b.cancelledBy || ""));
    const goneIds = new Set(gone.flatMap(b => [b.calendarEventId, b.guestEventId]).filter(Boolean));
    for (let i = events.length - 1; i >= 0; i--) if (goneIds.has(events[i].id)) events.splice(i, 1); // Google's copy not deleted (yet)
    const byEvent = new Map(), added = [];
    for (const b of gone) {
      const s = Date.parse(b.startAt), e = Date.parse(b.endAt) || s + 30 * 60000;
      if (s >= to || e <= from || ![b.calendarId, b.guestCalendarId].some(c => String(c || "").toLowerCase() === cal)) continue;
      if (q && !`${b.name} ${b.email} ${b.phone}`.toLowerCase().includes(q)) continue;
      const id = "canceled:" + b.id;
      byEvent.set(id, b);
      added.push({ id, title: b.name || "Booking", allDay: false, start: new Date(s).toISOString(), end: new Date(e).toISOString(), description: "", location: "", color: "", canceled: true, canceledAt: b.cancelledAt || "" });
    }
    describeBookings(added, byEvent, hostUserId);
    events.push(...added);
  }
  function describeBookings(events, byEvent, hostUserId) {
    if (!byEvent.size) return;
    const list = [...byEvent.values()];
    const ets = new Map(getEventTypes().map(e => [e.id, e]));
    const contacts = getContactsMapByIds(list.map(b => b.contactId));
    for (const ev of events) {
      const b = byEvent.get(ev.id);
      if (!b) continue;
      const et = ets.get(b.eventTypeId) || {};
      const c = contacts.get(b.contactId) || {};
      let fa = b.formAnswers, labels = b.formAnswerLabels;
      if ((!fa || !Object.keys(fa).length) && et.linkedFormId) { const l = linkedFormAnswers(et, b.contactId); if (l) { fa = l.formAnswers; labels = l.formAnswerLabels; } }
      const codeKeys = new Set(Object.keys(labels || {}).filter(k => labels[k]));
      let application = Object.entries(fa || {}).filter(([k, v]) => v !== "" && v != null && !codeKeys.has(k)).map(([q, a]) => ({ q, a: Array.isArray(a) ? a.join(", ") : String(a) }));
      let notes = b.notes || "";
      // The calendar's own questions are saved as `notes` text
      // ("Question:\nAnswer" blocks, or one run-on line on older bookings):
      // split them back into questions by the event type's question labels.
      if (!application.length && notes) { const parsed = notesToApplication(notes, et); if (parsed.length) { application = parsed; notes = ""; } }
      const [nf, ...nl] = String(b.name || "").trim().split(/\s+/);
      ev.booking = {
        bookingId: b.id, contactId: b.contactId || null, eventTypeId: b.eventTypeId, eventName: et.name || et.title || "",
        kind: /gym/i.test(`${et.name || ""} ${et.slug || ""}`) ? "gym" : "online", startAt: b.startAt, endAt: b.endAt || "", hostUserId,
        first: c.first || nf || "", last: c.last || nl.join(" "), email: c.email || b.email || "", phone: c.phone || b.phone || "",
        contactStatus: c.status || "", source: b.source || "", notes, application,
      };
    }
  }
  // ── Staff calendars (Calendar page / app, 2026-11-28) ──────────────────
  // CRM users + extra calendars (people without a CRM login, e.g. Alfred),
  // kept in crm_staff_calendars_extra.json: [{ email, name }]. Extras are
  // view + manual events only; bookings always go on a CRM user.
  const EXTRA_CALS_FILE = "crm_staff_calendars_extra.json";
  const STAFF_DOMAIN = /@pacificrimathletics\.com$/i;
  // Gym Sessions (Lee, 2026-12-09): the chat-app books students' gym sessions
  // on the "* GYM 90 MINUTE TRAINING BLOCK" group calendar (chat-app Admin >
  // Appointments gymCalendarId), not on a person's calendar, so it's always
  // listed here and starts switched on (defaultOn).
  const GYM_SESSIONS_CAL = { email: "pacificrimathletics.com_uue4u6hu0ht9ngvh4d5mtob588@group.calendar.google.com", name: "Gym Sessions", defaultOn: true };
  function extraCalendars() {
    const l = readJson(EXTRA_CALS_FILE, null);
    const list = Array.isArray(l) ? l.filter(c => c.email !== GYM_SESSIONS_CAL.email) : [{ email: "alfred@pacificrimathletics.com", name: "Alfred Muros" }];
    return [...list, GYM_SESSIONS_CAL];
  }
  function extraCalendarPerson(email) {
    const e = String(email || "").toLowerCase().replace(/^cal:/, "");
    const x = extraCalendars().find(c => c.email.toLowerCase() === e);
    return x ? { id: "cal:" + x.email, email: x.email, calendarEmail: x.email, first: x.name, last: "" } : null;
  }
  // "a@x.com, b@y.com" (or an array) -> lowercase unique emails; null if one is malformed.
  function cleanInviteEmails(v) {
    const list = (Array.isArray(v) ? v : String(v || "").split(/[\s,;]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
    if (list.some(e => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) return null;
    return [...new Set(list)].slice(0, 25);
  }
  function calendarTarget(id, me) {
    if (String(id || "").startsWith("cal:")) return extraCalendarPerson(id);
    return staffCalendarUser(id, me);
  }
  if (p === "/api/scheduling/admin/staff-calendars" && req.method === "GET") {
    const users = readJson(USERS_FILE, []).filter(u => !u.archived && (u.calendarEmail || u.email) && !/bridge/i.test(u.id));
    const people = users.map(u => ({ id: u.id, name: `${u.first || ""} ${u.last || ""}`.trim() || u.email, email: u.calendarEmail || u.email, kind: "user" }))
      .concat(extraCalendars().map(c => ({ id: "cal:" + c.email, name: c.name || c.email, email: c.email, kind: "extra", ...(c.defaultOn ? { defaultOn: true } : {}) })));
    return sendJson(res, 200, { people, meId: me.id });
  }
  if (p === "/api/scheduling/admin/staff-calendars" && req.method === "POST") {
    const { email, name } = await readJsonBody(req);
    const e = String(email || "").trim().toLowerCase();
    if (!STAFF_DOMAIN.test(e)) return sendJson(res, 400, { error: "Use a @pacificrimathletics.com calendar" });
    try {
      const accessToken = await getCalendarAccessToken();
      const q = new URLSearchParams({ timeMin: new Date().toISOString(), timeMax: new Date(Date.now() + 864e5).toISOString(), maxResults: "1" });
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(e)}/events?${q}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!r.ok) return sendJson(res, 400, { error: "That calendar isn't shared with the PRA calendar account" });
    } catch (err) { return sendJson(res, 502, { error: err.message }); }
    const list = extraCalendars().filter(c => c.email.toLowerCase() !== e && c.email !== GYM_SESSIONS_CAL.email);
    list.push({ email: e, name: String(name || "").trim().slice(0, 60) || e });
    writeJson(EXTRA_CALS_FILE, list);
    return sendJson(res, 200, { ok: true, id: "cal:" + e });
  }
  if (p === "/api/scheduling/admin/staff-calendars" && req.method === "DELETE") {
    const e = String(url.searchParams.get("email") || "").toLowerCase().replace(/^cal:/, "");
    writeJson(EXTRA_CALS_FILE, extraCalendars().filter(c => c.email.toLowerCase() !== e && c.email !== GYM_SESSIONS_CAL.email));
    return sendJson(res, 200, { ok: true });
  }
  // A plain event on a staff calendar (no lead, no notifications). Tagged
  // praCrm=manual so only these can be deleted from the CRM.
  if (p === "/api/scheduling/admin/manual-event" && req.method === "POST") {
    const { calendarUserId, title, startAt, durationMinutes, description, inviteEmails } = await readJsonBody(req);
    const host = calendarTarget(calendarUserId, me);
    if (!host) return sendJson(res, 404, { error: "No such calendar" });
    const invites = cleanInviteEmails(inviteEmails);
    if (invites === null) return sendJson(res, 400, { error: "Check the invite emails" });
    const start = new Date(startAt), mins = Math.max(5, Math.min(24 * 60, Number(durationMinutes) || 30));
    if (!String(title || "").trim() || isNaN(start)) return sendJson(res, 400, { error: "Title and start time are required" });
    try {
      const accessToken = await getCalendarAccessToken();
      const calId = host.calendarEmail || host.email;
      const body = {
        summary: String(title).trim().slice(0, 200), description: String(description || "").slice(0, 4000),
        start: { dateTime: start.toISOString() }, end: { dateTime: new Date(+start + mins * 60000).toISOString() },
        extendedProperties: { private: { praCrm: "manual", by: `${me.first || ""} ${me.last || ""}`.trim() } },
      };
      if (invites.length) body.attendees = invites.map(email => ({ email }));
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?sendUpdates=${invites.length ? "all" : "none"}`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json();
      if (!r.ok) return sendJson(res, 502, { error: d.error?.message || "Could not create the event" });
      return sendJson(res, 200, { ok: true, eventId: d.id, calendarId: calId });
    } catch (err) { return sendJson(res, 502, { error: err.message }); }
  }
  if (p === "/api/scheduling/admin/manual-event/delete" && req.method === "POST") {
    const { calendarUserId, eventId } = await readJsonBody(req);
    const host = calendarTarget(calendarUserId, me);
    if (!host || !eventId) return sendJson(res, 404, { error: "No such event" });
    const calId = host.calendarEmail || host.email;
    try {
      const accessToken = await getCalendarAccessToken();
      const g = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const ev = await g.json();
      if (!g.ok) return sendJson(res, 404, { error: "Event not found" });
      if (ev.extendedProperties?.private?.praCrm !== "manual") return sendJson(res, 403, { error: "Only events made in the CRM can be deleted here" });
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(eventId)}?sendUpdates=none`, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } });
      if (!r.ok && r.status !== 404 && r.status !== 410) return sendJson(res, 502, { error: "Could not delete the event" });
      return sendJson(res, 200, { ok: true });
    } catch (err) { return sendJson(res, 502, { error: err.message }); }
  }
  // A team member's calendar (default: the logged-in person).
  function staffCalendarUser(userId, me) {
    if (!userId || userId === me.id) return me;
    return readJson(USERS_FILE, []).find(u => u.id === userId) || null;
  }
  // The logged-in person's OWN Google Calendar (their Team Users calendar
  // email, else login email) for Logs' day/week/month picker. Full events
  // when the connected PRA token can read that calendar; just busy blocks
  // (freeBusy) when it can only see free/busy.
  if (p === "/api/scheduling/admin/my-calendar" && req.method === "GET") {
    if (!calendarConfigured()) return sendJson(res, 400, { error: "Google Calendar isn't connected yet" });
    const timeMin = url.searchParams.get("start"), timeMax = url.searchParams.get("end");
    if (!timeMin || !timeMax || isNaN(Date.parse(timeMin)) || isNaN(Date.parse(timeMax))) return sendJson(res, 400, { error: "start and end are required" });
    // ?userId= shows a teammate's calendar instead (Logs' calendar picker);
    // ?calendar=<email> one of the extra staff calendars (people who aren't
    // CRM users, e.g. Alfred).
    const extraCal = url.searchParams.get("calendar");
    const who = extraCal ? extraCalendarPerson(extraCal) : staffCalendarUser(url.searchParams.get("userId"), me);
    if (!who) return sendJson(res, 404, { error: "No such team member" });
    const calendarId = who.calendarEmail || who.email;
    try {
      const accessToken = await getCalendarAccessToken();
      const q = new URLSearchParams({ timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "500" });
      // ?q= = the calendar's search bar: Google's own free-text match on the
      // title, description, location and guests (names, emails, phones).
      const qText = String(url.searchParams.get("q") || "").trim().slice(0, 100);
      if (qText) q.set("q", qText);
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${q}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const d = await r.json();
      if (r.ok) {
        const events = (d.items || []).filter(e => e.status !== "cancelled" && !(e.attendees || []).some(a => a.self && a.responseStatus === "declined")).map(e => ({
          id: e.id, title: e.summary || "(busy)", allDay: !!e.start?.date,
          start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date,
          description: String(e.description || "").slice(0, 2000), location: e.location || "",
          color: e.colorId ? (GCAL_EVENT_COLORS[e.colorId] || "") : "",
          crmManual: e.extendedProperties?.private?.praCrm === "manual",
        }));
        attachBookingsToEvents(events, who.id, calendarId);
        addCanceledBookings(events, who.id, calendarId, timeMin, timeMax, qText);
        return sendJson(res, 200, { calendarId, mode: "events", events });
      }
      if (qText) return sendJson(res, 200, { calendarId, mode: "busy", events: [] });
      const busy = await fetchFreeBusy(new Date(timeMin).toISOString(), new Date(timeMax).toISOString(), calendarId);
      const busyEvents = busy.map((b, i) => ({ id: "busy" + i, title: "Busy", allDay: false, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() }));
      addCanceledBookings(busyEvents, who.id, calendarId, timeMin, timeMax);
      return sendJson(res, 200, { calendarId, mode: "busy", events: busyEvents });
    } catch (e) {
      return sendJson(res, 502, { error: e.message, calendarId });
    }
  }

  // Staff books a consult for a lead at a time they picked on their own
  // calendar. Same booking as the public page makes (lead confirmation,
  // reminders, booking_created flows/automations, thread entry), except: the
  // time is booked as picked (staff can see their own calendar), and the
  // Google event goes on the booking staff member's calendar.
  // The Schedule popup's "Their timezone" default for a lead.
  if (p === "/api/scheduling/admin/contact-timezone" && req.method === "GET") {
    const q = new URL(req.url, "http://x").searchParams;
    const contact = q.get("contactId") ? getContactById(q.get("contactId")) : null;
    const booking = q.get("bookingId") ? readJson(BOOKINGS_FILE, []).find(b => b.id === q.get("bookingId")) : null;
    const et = getEventTypes().find(e => e.id === (q.get("eventTypeId") || booking?.eventTypeId));
    const calTz = et ? eventTypeAvailability(et, resolveCalendarForEventType(et) || {}).timezone : "America/Anchorage";
    if (booking?.timezone && (booking.source !== "staff" || booking.timezoneChosen)) return sendJson(res, 200, { timezone: booking.timezone, source: "this booking", calendarTimezone: calTz });
    return sendJson(res, 200, { ...guessContactTimezone(contact || (booking?.contactId ? getContactById(booking.contactId) : null), calTz), calendarTimezone: calTz });
  }

  if (p === "/api/scheduling/admin/bookings" && req.method === "POST") {
    const { contactId, eventTypeId, startAt, durationMinutes, notes, calendarUserId, inviteEmails, timezone: pickedTz } = await readJsonBody(req);
    const host = staffCalendarUser(calendarUserId, me);
    if (!host) return sendJson(res, 404, { error: "No such team member" });
    const invites = cleanInviteEmails(inviteEmails);
    if (invites === null) return sendJson(res, 400, { error: "Check the invite emails" });
    const et = getEventTypes().find(e => e.id === eventTypeId);
    if (!et) return sendJson(res, 404, { error: "Calendar not found" });
    const contact = contactId ? getContactById(contactId) : null;
    if (!contact) return sendJson(res, 404, { error: "Contact not found" });
    const start = new Date(startAt);
    if (isNaN(start.getTime())) return sendJson(res, 400, { error: "startAt is required" });
    const minutes = Number(durationMinutes) > 0 ? Number(durationMinutes) : (et.durationMinutes || 30);
    const end = new Date(start.getTime() + minutes * 60000);
    const baseCalendar = resolveCalendarForEventType(et) || {};
    const calendar = { ...baseCalendar, email: host.calendarEmail || host.email };
    const calTz = eventTypeAvailability(et, baseCalendar).timezone;
    const chosenTz = validTimezone(pickedTz);
    const tz = chosenTz || guessContactTimezone(contact, calTz).timezone;
    const name = `${contact.first || ""} ${contact.last || ""}`.trim() || contact.email || contact.phone || "Contact";
    const bookingId = randomUUID();
    const booking = {
      id: bookingId, eventTypeId: et.id, contactId: contact.id,
      name, email: String(contact.email || "").trim().toLowerCase(), phone: contact.phone || "", notes: notes || "",
      answers: {}, formAnswers: {}, formAnswerLabels: {},
      startAt: start.toISOString(), endAt: end.toISOString(),
      timezone: tz, status: "confirmed", calendarEventId: null, calendarId: calendar.email, calendarError: null,
      eventTypeSlug: et.slug, calendarTimezone: calTz, ...(chosenTz ? { timezoneChosen: true } : {}),
      cancelToken: randomBytes(24).toString("hex"), remindersSent: [],
      bookedBy: me.id, source: "staff", inviteEmails: invites.filter(e => e !== String(contact.email || "").trim().toLowerCase()),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), cancelledAt: null,
    };
    const linked = linkedFormAnswers(et, contact.id);
    if (linked) { booking.formAnswers = linked.formAnswers; booking.formAnswerLabels = linked.formAnswerLabels; }
    const bookings = readJson(BOOKINGS_FILE, []);
    bookings.push(booking);
    writeJson(BOOKINGS_FILE, bookings);
    const when = formatWhenInZone(start, tz);
    const calWhen = formatWhenWithZoneName(start, calTz);
    const by = `${me.first || ""} ${me.last || ""}`.trim() || me.email;
    const logWhen = tz === calTz ? when : `${calWhen} (their time: ${formatWhenWithZoneName(start, tz)})`;
    logMessage({
      channel: "booking", direction: "outbound", contactId: contact.id,
      sourceType: "booking", sourceId: booking.id,
      subject: `Booked: ${et.name}`, body: `${logWhen} -- scheduled by ${by}${notes ? `\n\n${notes}` : ""}`,
      bodyPreview: `${logWhen} -- scheduled by ${by}`.slice(0, 200),
      status: "sent",
    });
    fireTrigger("booking_created", { contactId: contact.id, eventTypeId: et.id, bookingId: booking.id });
    fireWorkflowTrigger("booking_created", { contactId: contact.id, eventTypeId: et.id, bookingId: booking.id });
    fireFlowTrigger("booking_created", {
      contactId: contact.id, eventTypeId: et.id, bookingId: booking.id,
      payload: { "Event Type": et.name, "When": when, "Name": name, "Email": booking.email, "Phone": booking.phone, "Notes": notes || "", "Timezone": tz, "Calendar Time": calWhen, "Scheduled By": by },
    });
    bookingGoalReached(contact.id, et.statusId);
    sendBookingConfirmation(booking, et, contact).catch(() => {});
    syncBookingToCalendarInBackground(booking, et, calendar);
    return sendJson(res, 200, { ok: true, booking: { id: booking.id, startAt: booking.startAt, endAt: booking.endAt } });
  }

  // Reschedule a booking from Logs: same booking, new time. The old Google
  // event is removed and a new one made on the chosen staff calendar,
  // reminders reset for the new time, the lead gets an updated confirmation,
  // and the thread notes the move.
  const reschedMatch = p.match(/^\/api\/scheduling\/admin\/bookings\/([^/]+)\/reschedule$/);
  if (reschedMatch && req.method === "POST") {
    const { startAt, durationMinutes, calendarUserId, timezone: pickedTz } = await readJsonBody(req);
    const chosenTz = validTimezone(pickedTz);
    const current = readJson(BOOKINGS_FILE, []).find(b => b.id === reschedMatch[1]);
    if (!current) return sendJson(res, 404, { error: "Booking not found" });
    if (current.status !== "confirmed") return sendJson(res, 400, { error: "This booking was canceled" });
    const et = getEventTypes().find(e => e.id === current.eventTypeId);
    if (!et) return sendJson(res, 404, { error: "Calendar not found" });
    const start = new Date(startAt);
    if (isNaN(start.getTime())) return sendJson(res, 400, { error: "startAt is required" });
    const host = staffCalendarUser(calendarUserId, me);
    if (!host) return sendJson(res, 404, { error: "No such team member" });
    const minutes = Number(durationMinutes) > 0 ? Number(durationMinutes) : Math.max(5, Math.round((Date.parse(current.endAt) - Date.parse(current.startAt)) / 60000)) || et.durationMinutes || 30;
    const end = new Date(start.getTime() + minutes * 60000);
    const baseCalendar = resolveCalendarForEventType(et) || {};
    const calendar = { ...baseCalendar, email: host.calendarEmail || host.email };
    const oldEvent = { id: current.calendarEventId, cal: current.calendarId, gid: current.guestEventId, gcal: current.guestCalendarId };
    const by = `${me.first || ""} ${me.last || ""}`.trim() || me.email;
    const [updated] = updateJsonArrayRecordsByIds(BOOKINGS_FILE, [current.id], (b) => {
      b.previousStartAt = b.startAt;
      b.startAt = start.toISOString(); b.endAt = end.toISOString();
      b.calendarEventId = null; b.calendarId = calendar.email; b.calendarError = null;
      b.guestEventId = null; b.guestCalendarId = null; b.guestCalendarError = null;
      b.remindersSent = [];
      if (chosenTz) { b.timezone = chosenTz; b.timezoneChosen = true; }
      b.rescheduledAt = new Date().toISOString(); b.rescheduledBy = me.id;
      b.updatedAt = new Date().toISOString();
      return b;
    });
    if (!updated) return sendJson(res, 500, { error: "Could not save the new time" });
    if (oldEvent.id) deleteCalendarEvent(oldEvent.id, oldEvent.cal).catch(() => {});
    if (oldEvent.gid) deleteCalendarEvent(oldEvent.gid, oldEvent.gcal).catch(() => {});
    const tz = updated.timezone || eventTypeAvailability(et, baseCalendar).timezone;
    const when = formatWhenInZone(start, tz), was = formatWhenInZone(new Date(current.startAt), tz);
    logMessage({
      channel: "booking", direction: "outbound", contactId: current.contactId,
      sourceType: "booking", sourceId: current.id,
      subject: `Rescheduled: ${et.name}`, body: `${when} (was ${was}) -- rescheduled by ${by}`,
      bodyPreview: `${when} (was ${was})`.slice(0, 200), status: "sent",
    });
    const contact = current.contactId ? getContactById(current.contactId) : null;
    if (contact) sendBookingConfirmation(updated, et, contact).catch(() => {});
    syncBookingToCalendarInBackground(updated, et, calendar);
    return sendJson(res, 200, { ok: true, booking: { id: updated.id, startAt: updated.startAt, endAt: updated.endAt } });
  }

  if (p === "/api/scheduling/admin/bookings" && req.method === "GET") {
    // Optional contactId filter -- the chat panel's own booking badge needs
    // just one contact's bookings, not the whole business's, on every open.
    const filterContactId = url.searchParams.get("contactId");
    let bookings = readJson(BOOKINGS_FILE, []).sort((a, b) => new Date(a.startAt) - new Date(b.startAt));
    if (filterContactId) bookings = bookings.filter(b => b.contactId === filterContactId);
    const eventTypes = getEventTypes();
    // host = first name of whoever's calendar the call is on ("Lee", "Alexis"),
    // so the chat header can say that instead of the calendar's long name.
    const users = readJson(USERS_FILE, []);
    const hostOf = (b) => {
      const et = eventTypes.find(e => e.id === b.eventTypeId);
      // Public bookings store calendarId "primary" -- use the calendar's own email then.
      const raw = String(b.calendarId || "");
      const email = (raw.includes("@") ? raw : String((et ? resolveCalendarForEventType(et)?.email : "") || "")).toLowerCase();
      const u = email && users.find(x => String(x.calendarEmail || x.email || "").toLowerCase() === email || String(x.email || "").toLowerCase() === email);
      if (u && (u.first || "").trim()) return u.first.trim();
      const named = String(et?.name || "").match(/\((\w+) Calendar\)/i); // "3 GYM BOOKING (Lee Calendar)"
      return named ? named[1] : null;
    };
    // Application panel (2026-12-15): bookings saved with answers only by question id / in notes
    // (formAnswers {}) showed "No application" -- fill them the same way flows read them.
    const withApp = (b) => (b.formAnswers && Object.keys(b.formAnswers).length) ? b : { ...b, ...(applicationFromBooking(b, eventTypes.find(e => e.id === b.eventTypeId)) || {}) };
    const withEventType = bookings.map(withApp).map(b => ({ ...b, host: hostOf(b), eventType: eventTypes.find(e => e.id === b.eventTypeId) ? { name: eventTypes.find(e => e.id === b.eventTypeId).name, slug: eventTypes.find(e => e.id === b.eventTypeId).slug } : null }));
    // Chat header: the contact's own zone, only when it's really known (not the calendar's fallback).
    if (filterContactId && withEventType.length) {
      const guess = guessContactTimezone(getContactByIdFast(filterContactId) || { id: filterContactId }, null);
      for (const b of withEventType) {
        const own = (b.source !== "staff" || b.timezoneChosen) ? validTimezone(b.timezone) : null;
        b.contactTimezone = own || (guess.source === "calendar" ? null : guess.timezone);
      }
    }
    return sendJson(res, 200, { bookings: withEventType, ...(filterContactId ? { savedApplication: savedApplication(getContactById(filterContactId)) } : {}) });
  }
  const adminCancelMatch = p.match(/^\/api\/scheduling\/admin\/bookings\/([^/]+)\/cancel$/);
  if (adminCancelMatch && req.method === "POST") {
    const bookings = readJson(BOOKINGS_FILE, []);
    const booking = bookings.find(b => b.id === adminCancelMatch[1]);
    if (!booking) return sendJson(res, 404, { error: "Not found" });
    await cancelBookingById(booking.id, { by: "staff", byLabel: "staff (CRM)" });
    return sendJson(res, 200, { ok: true });
  }
  // Manual retry for a booking whose Google Calendar write failed (see
  // syncBookingToCalendar) -- the Bookings tab shows this button only for a
  // confirmed booking with no calendarEventId.
  const adminSyncMatch = p.match(/^\/api\/scheduling\/admin\/bookings\/([^/]+)\/sync-calendar$/);
  if (adminSyncMatch && req.method === "POST") {
    const bookings = readJson(BOOKINGS_FILE, []);
    const booking = bookings.find(b => b.id === adminSyncMatch[1]);
    if (!booking) return sendJson(res, 404, { error: "Not found" });
    if (booking.status !== "confirmed") return sendJson(res, 400, { error: "Only a confirmed booking can be added to the calendar" });
    if (booking.calendarEventId) return sendJson(res, 200, { ok: true, calendarEventId: booking.calendarEventId });
    const et = getEventTypes().find(e => e.id === booking.eventTypeId);
    if (!et) return sendJson(res, 404, { error: "Event type no longer exists" });
    if (!booking.eventTypeSlug) booking.eventTypeSlug = et.slug;
    await syncBookingToCalendar(booking, et, resolveCalendarForEventType(et));
    booking.updatedAt = new Date().toISOString();
    writeJson(BOOKINGS_FILE, bookings);
    if (!booking.calendarEventId) return sendJson(res, 502, { error: booking.calendarError || "Calendar sync failed" });
    return sendJson(res, 200, { ok: true, calendarEventId: booking.calendarEventId });
  }

  return false;
}
