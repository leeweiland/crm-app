import { applyMergeTags } from "./block_editor_shared.js";
import { markLowTicketRows, boughtLowTicket, lowTicketText } from "./low_ticket.js";
import { markSignetRows, signetMarkFor } from "./signet_marks.js";
import { bookingClickInfo } from "./contact_clicks.js";
import { noteConversation, getReplyPause, clearReplyPause } from "./reply_pause.js";
import { searchMessageText } from "./message_search.js";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, topKJsonArray, updateJsonArrayRecordsByIds, updateJsonArrayRecordByField, appendJsonRecordFast, USERS_FILE, isAdmin } from "./auth_backend.js";
import { searchYouTube, contentFilterFromUrl, searchDriveVideos, searchWebsite, isPrivateDriveName, DRIVE_SKIP_FOLDERS } from "./content_library.js";

// lee@pacificrimathletics.com Drive (GOOGLE_REFRESH_TOKEN_LW, full drive
// scope) for the Videos tab's Drive search + share links. Cached to expiry.
let lwDriveToken = null;
const driveMediaOk = new Map(); // fileId -> { at, allowed, mime } for /api/inbox/content/drive-media
async function getLwDriveToken() {
  if (lwDriveToken && lwDriveToken.expiresAt > Date.now()) return lwDriveToken.token;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: process.env.GOOGLE_REFRESH_TOKEN_LW, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Google token refresh failed");
  lwDriveToken = { token: d.access_token, expiresAt: Date.now() + ((d.expires_in || 3600) - 300) * 1000 };
  return d.access_token;
}
import { transcribeRequestAudio, readRequestAudio, transcribeAudioBuffer } from "./transcribe.js";
import ffmpegPath from "ffmpeg-static";
import { execFile } from "child_process";
import { writeFileSync as fsWrite, readFileSync as fsRead, unlinkSync as fsUnlink, existsSync as fsExists, mkdirSync as fsMkdir } from "fs";
import { join as pathJoin } from "path";
import { tmpdir } from "os";
import { DATA_DIR } from "./auth_backend.js";
import { findContactMatch } from "./segments_shared.js";
import { getAllContacts, createContact, updateContactByField, getContactsMapByIds, findContactMatchDb, filterContacts } from "./contacts_db.js";
import { MESSAGE_LOG_FILE, logMessage, contactIdsForMessageIds } from "./message_log.js";
import * as mdb from "./messages_db.js";
import { MESSAGES_PG } from "./messages_db.js";
import { sendEmail, reconstructEmailBody } from "./email_backend.js";
import { sendSms } from "./sms_backend.js";
import { fitSms } from "./sms_fit.js";
import { CONVERSATION_META_FILE, getConvoMeta, getConvoMetaMap, setConvoMeta } from "./conversation_meta.js";
import {
  getContactMessages, getSourceMessages, appendContactMessage, updateContactMessagesByIds, deleteContactMessageFile,
  markContactMessagesDone, upsertConversationSummary, recomputeConversationSummary, removeConversationSummary,
  CONVERSATION_INDEX_FILE,
} from "./message_index.js";
import { queryConversationsSqlite, queryEveryContactSqlite, syncContactFields, getContactByIdFast } from "./sqlite_inbox.js";
import { reconcileRecentGmailForContact, sendViaGmail } from "./gmail_backend.js";
import { syncAcEngagementForContact, syncAcEngagementForRecentContacts, getAcCampaignHtml } from "./ac_sync.js";
import { sentCategoryForSourceType } from "./ai_agents_backend.js";
import { getEmailTheme, getEmailSendPreference, getGifApiKey, getPublicBaseUrl } from "./integrations_backend.js";
import { BOOKINGS_FILE } from "./scheduling_backend.js";
import { sseClients, broadcastInboxUpdate } from "./inbox_events.js";

// The $ in the chat header, and this buyer's own private access pages for the
// Links tab (plain address -> private one, the same swap emails get when sent).
const ACCESS_PAGES = ["handstand-challenge", "online-foundation", "gym-master-session"].map(p => `https://www.pacificrimathletics.com/${p}-access`);
const buyerInfo = (contact) => ({ lowTicket: boughtLowTicket(contact), signet: contact ? signetMarkFor(contact.id) : null, accessLinks: contact ? Object.fromEntries(ACCESS_PAGES.map(u => [u, applyMergeTags(u, contact)])) : {} });

function digitsOnly(phone) { return String(phone || "").replace(/\D/g, ""); }
function escapeHtmlBasic(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

// A contact's compose bar can queue an email/SMS (or a reply) to go out
// later instead of right now -- same record shape as a real send, plus
// scheduledAt/status, so sendDueScheduledMessages() below can fire it
// through the exact same path a live Send would use.
export const SCHEDULED_MESSAGES_FILE = "crm_scheduled_messages.json";
const GIF_USAGE_FILE = "crm_gif_usage.json";

// Same "mark the whole thread handled" effect as the /done endpoint below,
// pulled out so the scheduled-send job can apply it server-side after a
// scheduled message actually goes out, with no human there to click
// anything -- mirrors sendComposeMessage's own follow-up call to /done
// after a live send.
function markConversationDone(contactId) {
  const idsToFlip = getContactMessages(contactId).filter(m => m.direction === "inbound" && !m.inboxDone).map(m => m.id);
  if (idsToFlip.length) markContactMessagesDone(contactId);
  recomputeConversationSummary(contactId);
  const meta = setConvoMeta(contactId, { done: true });
  broadcastInboxUpdate({ type: "done", contactId, done: true });
  return meta;
}

// Shared by the live "/api/inbox/send" handler and the scheduler's due-
// scheduled-message job (sendDueScheduledMessages) -- identical Gmail/SES/
// SMS send path either way, so a scheduled message behaves exactly like
// typing it and hitting Send right now, just later.
// Automations + sequences with "Pause when they reply" on (chat header pill), cached 30s.
let _rpItems = null, _rpItemsAt = 0;
function replyPauseItems() {
  if (_rpItems && Date.now() - _rpItemsAt < 30000) return _rpItems;
  try {
    _rpItems = [...readJson("crm_automations.json", []), ...readJson("crm_workflows.json", [])].filter(i => i?.active !== false && i?.replyPause?.enabled).map(i => ({ replyPause: i.replyPause }));
  } catch { _rpItems = []; }
  _rpItemsAt = Date.now();
  return _rpItems;
}
const isVideoUrl = (u) => /\.(mp4|mov|webm|m4v)(\?|$)/i.test(String(u || ""));
const isAudioUrl = (u) => /\.(mp3|m4a|ogg|wav)(\?|$)/i.test(String(u || ""));
async function sendInboxMessage({ contact, channel, subject, body, bodyHtml, sender, quotedHtml, quotedMeta, mediaUrl, mediaUrls }) {
  // Several pictures/videos at once (chat panel multi-attach, 2026-12-24).
  const media = (Array.isArray(mediaUrls) && mediaUrls.length ? mediaUrls : mediaUrl ? [mediaUrl] : []).filter(u => typeof u === "string" && u).slice(0, 20);
  const absUrl = (u) => u.startsWith("/") ? getPublicBaseUrl() + u : u;
  if (channel === "email" && media.length > 1 || channel === "email" && media.some(isVideoUrl)) {
    if (!contact.email) return { ok: false, status: 400, reason: "This contact has no email address" };
    const mediaHtml = media.map(u => isVideoUrl(u)
      ? `<p><a href="${absUrl(u)}" style="display:inline-block;padding:10px 16px;border-radius:20px;background:#009bff;color:#fff;text-decoration:none;font-weight:bold">&#9654; Watch the video</a></p>`
      : isAudioUrl(u)
        ? `<p><a href="${absUrl(u)}" style="display:inline-block;padding:10px 16px;border-radius:20px;background:#009bff;color:#fff;text-decoration:none;font-weight:bold">&#9654; Listen to the voice note</a></p>`
        : `<div style="margin:8px 0"><img src="${absUrl(u)}" alt="" style="max-width:420px;width:100%;height:auto;border-radius:6px"/></div>`).join("");
    bodyHtml = (bodyHtml && String(bodyHtml).trim() ? String(bodyHtml) : String(body || "").replace(/\n/g, "<br/>")) + mediaHtml;
    mediaUrl = undefined;
  } else if (channel === "email") mediaUrl = media[0];
  if (channel === "email") {
    if (!contact.email) return { ok: false, status: 400, reason: "This contact has no email address" };
    // Same <img> embed ai_active_backend.js's own [[GIF: url]] marker path
    // already uses for an agent's email sends -- a GIF picked from the
    // compose bar's picker (on the email tab) rides along the same way,
    // instead of the old "insert the raw URL as text" fallback, which just
    // rendered as a bare link.
    const gifSrc = mediaUrl && mediaUrl.startsWith("/") ? getPublicBaseUrl() + mediaUrl : mediaUrl;
    // A voice note can't play inside an email -- it goes as a link to the recording.
    const gifHtml = !mediaUrl ? "" : /\.(mp3|m4a|ogg|wav)$/i.test(mediaUrl)
      ? `<p><a href="${gifSrc}" style="display:inline-block;padding:10px 16px;border-radius:20px;background:#009bff;color:#fff;text-decoration:none;font-weight:bold">&#9654; Listen to the voice note</a></p>`
      : `<div><img src="${gifSrc}" alt="" style="max-width:320px"/></div>`;
    // bodyHtml = the full-screen email builder's formatted body (bold, links,
    // buttons, pictures); every other send is plain text with line breaks.
    const html = (bodyHtml && String(bodyHtml).trim() ? String(bodyHtml) : body.replace(/\n/g, "<br/>")) + gifHtml;
    const blocks = [{ id: "b1", type: "text", html }];
    const theme = getEmailTheme();
    const trailingHtml = quotedHtml
      ? `<div style="border-left:3px solid #ccc;margin:28px 0 0 0;padding-left:12px;color:#666;font-size:13px">${quotedMeta ? `${escapeHtmlBasic(quotedMeta)}<br/>` : ""}${quotedHtml}</div>`
      : undefined;
    const result = (getEmailSendPreference() !== "ses" && sender.gmailRefreshToken && sender.gmailScope?.includes("gmail.send"))
      ? await sendViaGmail({ user: sender, to: contact.email, subject: subject || "(no subject)", blocks, theme, contactId: contact.id, sourceType: "inbox", sourceId: sender.id, footerTemplateId: sender.footerTemplateId || null, trailingHtml })
      : await sendEmail({
          to: contact.email, subject: subject || "(no subject)",
          blocks, theme, footerTemplateId: sender.footerTemplateId || null,
          contactId: contact.id, sourceType: "inbox", sourceId: sender.id,
          from: `${sender.first} ${sender.last} <${sender.email}>`,
          trailingHtml,
        });
    return result.ok ? { ok: true } : { ok: false, status: 502, reason: result.reason || "Send failed" };
  }
  if (channel === "sms") {
    if (!contact.phone) return { ok: false, status: 400, reason: "This contact has no phone number" };
    // A picture message (MMS) takes 1,600 chars with emoji, so it goes as typed.
    // A plain text gets look-alike characters made plain and, if it is still
    // over 10 segments, goes as several texts in order (sms_fit.js).
    // Pictures (and a voice note) ride in the MMS itself, up to 10; videos
    // are too big for carriers, so each goes as a link they tap to watch.
    const mms = media.filter(u => !isVideoUrl(u)).slice(0, 10);
    const videoLinks = media.filter(isVideoUrl).map(absUrl);
    if (videoLinks.length) body = [String(body || "").trim(), ...videoLinks].filter(Boolean).join("\n\n");
    const parts = mms.length ? [body] : fitSms(body);
    for (let i = 0; i < parts.length; i++) {
      if (i) await new Promise(r => setTimeout(r, 1500)); // keep them arriving in order
      const result = await sendSms({ to: contact.phone, body: parts[i], contactId: contact.id, sourceType: "inbox", sourceId: sender.id, mediaUrl: i ? undefined : mms[0], mediaUrls: i ? undefined : mms, shownMedia: i || !media.length ? undefined : media });
      if (!result.ok) return { ok: false, status: 502, reason: result.reason || "Send failed" };
    }
    return { ok: true };
  }
  return { ok: false, status: 400, reason: "channel must be 'email' or 'sms'" };
}

// Polled every scheduler tick (scheduler.js) -- sends any scheduled 1:1
// email/SMS/reply whose scheduledAt has passed.
export async function sendDueScheduledMessages() {
  const all = readJson(SCHEDULED_MESSAGES_FILE, []);
  const due = all.filter(m => m.status === "scheduled" && new Date(m.scheduledAt).getTime() <= Date.now());
  if (!due.length) return;
  const contactsById = getContactsMapByIds(due.map(m => m.contactId));
  const teamUsers = readJson(USERS_FILE, []);
  for (const m of due) {
    const contact = contactsById.get(m.contactId);
    let status = "failed", failReason = null;
    if (!contact) {
      failReason = "Contact no longer exists";
    } else {
      const sender = (m.fromUserId && teamUsers.find(u => u.id === m.fromUserId && !u.archived)) || teamUsers.find(u => u.id === m.createdBy && !u.archived) || null;
      if (!sender) {
        failReason = "Original sender's account no longer exists";
      } else {
        const result = await sendInboxMessage({ contact, channel: m.channel, subject: m.subject, body: m.body, sender, quotedHtml: m.quotedHtml, quotedMeta: m.quotedMeta, mediaUrl: m.mediaUrl || undefined, mediaUrls: Array.isArray(m.mediaUrls) ? m.mediaUrls : undefined });
        if (result.ok) noteConversation(contact.id, "staff_reply");
        if (result.ok) { status = "sent"; markConversationDone(contact.id); }
        else failReason = result.reason;
      }
    }
    updateJsonArrayRecordByField(SCHEDULED_MESSAGES_FILE, "id", m.id, (rec) => {
      rec.status = status; rec.sentAt = status === "sent" ? new Date().toISOString() : null; rec.failReason = failReason;
      return rec;
    });
    if (status === "failed") console.error(`[inbox] scheduled message ${m.id} failed:`, failReason);
  }
}

// A task/reminder's due time arriving used to be silent -- nothing checked
// dueAt at all, so staff only ever saw one by opening that contact's Tasks
// tab and looking. This logs it into the contact's own conversation the
// moment it comes due (channel "task_due", direction "inbound" -- a real
// notification, per the same NOTIFY_CHANNELS/SIDEBAR_CHANNELS mechanism
// email/sms/form/booking already use, not a silent "activity" log like a
// status change or a scheduled meeting), which bumps unreadCount and fires
// the sidebar's live SSE update. "task_due" rather than "task" specifically
// so this notification is never confused with the raw task record itself
// (itemType "task"/"reminder" below) -- they're different kinds of item and
// can both legitimately exist for the same task. notifiedAt stamped right
// after so a task left sitting past its due time doesn't re-notify on every
// 30s tick.
export async function checkDueTasks() {
  const tasks = readJson(TASKS_FILE, []);
  const due = tasks.filter(t => !t.done && !t.notifiedAt && t.contactId && t.dueAt && new Date(t.dueAt).getTime() <= Date.now());
  for (const t of due) {
    logMessage({
      channel: "task_due", direction: "inbound", contactId: t.contactId,
      sourceType: "task", sourceId: t.id,
      subject: t.type === "reminder" ? "Reminder due" : "Task due",
      body: t.title, bodyPreview: String(t.title || "").slice(0, 140),
      status: "received",
    });
    updateJsonArrayRecordByField(TASKS_FILE, "id", t.id, (rec) => { rec.notifiedAt = new Date().toISOString(); return rec; });
  }
}

// Mirrors sqlite_inbox.js's own upcomingBookedContactIds -- this file's
// conversation-list handler only reaches this JSON-fold path when SQLite
// is unavailable or explicitly disabled (?_sqlite=0), but it should still
// report the same booking indicator when it does.
function upcomingBookedContactIds() {
  const now = Date.now();
  return new Set(
    readJson(BOOKINGS_FILE, [])
      .filter(b => b.status === "confirmed" && b.contactId && new Date(b.startAt).getTime() > now)
      .map(b => b.contactId)
  );
}

// Live cross-tab/cross-user sync for the Inbox sidebar -- one teammate
// marking a conversation done (or replying, which routes through the same
// /done handler below) used to only update THEIR OWN browser; everyone
// else's sidebar stayed stale until they happened to refresh. Server-Sent
// Events instead of a poll: every open Inbox tab holds one persistent GET
// connection here, and the /done handler pushes a tiny event to all of
// them the instant it actually happens. sseClients/broadcastInboxUpdate now
// live in inbox_events.js so message_log.js can push its own "new_message"
// broadcast too -- see that file's header comment for why it moved.

export const CALLS_FILE = "crm_calls.json";
export const TASKS_FILE = "crm_tasks.json";
export const NOTES_FILE = "crm_notes.json";
export { CONVERSATION_META_FILE };

// contactsById: a Map from getContactsMapByIds (never all contacts).
function withContact(item, contactsById) {
  return { ...item, contact: item.contactId ? contactsById.get(item.contactId) || null : null };
}

// A message's displayable body: AC and campaign/automation sends store a
// reference instead of the HTML (see the thread route below).
async function resolveEmailBody(m) {
  let body = m.body;
  if (!body && m.acCampaignId && (m.sourceType === "ac_campaign" || m.sourceType === "ac_import")) {
    body = await getAcCampaignHtml(m.acCampaignId);
  } else if (!body && m.channel === "email") {
    body = reconstructEmailBody(m) || body;
  }
  return body;
}

// Close-style unified Inbox -- no telephony/call-recording integration in
// scope, so Calls is a manually-logged record (like Close's own "log a
// call" fallback for calls that didn't happen through their dialer)
// rather than a live call feed.
export async function handleInboxRequest(req, res, url) {
  const p = url.pathname;
  const owned = p === "/api/inbox" || p === "/api/inbox/activity" || p === "/api/inbox/confirm-potential" || p === "/api/inbox/mark-done" || p === "/api/inbox/send" || p === "/api/inbox/schedule" || p === "/api/inbox/scheduled" || p === "/api/inbox/conversations" || p === "/api/inbox/ac-sync-recent" || p === "/api/inbox/events" || p === "/api/inbox/gifs" || p === "/api/inbox/content" || p === "/api/inbox/content/drive-link" || p.startsWith("/api/inbox/content/drive-media/") || p === "/api/inbox/transcribe" || p === "/api/inbox/voice-note" || p === "/api/inbox/message-search" || p.startsWith("/api/calls") || p.startsWith("/api/tasks") || p.startsWith("/api/notes") || p.startsWith("/api/inbox/contact/") || p.startsWith("/api/inbox/conversations/") || p.startsWith("/api/inbox/scheduled/");
  if (!owned) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  // Opened once per Inbox tab (inbox.html's own EventSource) and just held
  // open -- no request body, no JSON response, this IS the response.
  if (p === "/api/inbox/events" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(": connected\n\n");
    sseClients.add(res);
    // Without a periodic write, some proxies/load balancers (and Railway's
    // own edge) silently time out and close an idle connection -- this
    // just keeps bytes flowing so the browser's EventSource never sees a
    // dropped connection and has to reconnect.
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* client gone -- close handler below cleans up */ } }, 30000);
    req.on("close", () => { clearInterval(ping); sseClients.delete(res); });
    return true;
  }

  // GIF search for the compose bar's GIF picker -- same Giphy proxy shape
  // chat-app's own /api/chat/gifs already uses (see settings.html's GIF
  // Search section for the admin-managed key this reads).
  // Search inside messages: who said "rice and beans", or who I sent it to.
  if (p === "/api/inbox/message-search" && req.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const limit = Math.min(60, Math.max(1, parseInt(url.searchParams.get("limit"), 10) || 40));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset"), 10) || 0);
    try {
      const out = await searchMessageText(q, { limit, offset });
      const contacts = getContactsMapByIds(out.results.map(r => r.contactId).filter(Boolean));
      const users = readJson(USERS_FILE, []);
      const byEmail = new Map(users.flatMap(u => [u.email, u.gmailEmail].filter(Boolean).map(a => [a.toLowerCase(), u])));
      for (const r of out.results) {
        const c = r.contactId ? contacts.get(r.contactId) : null;
        r.name = c ? `${c.first || ""} ${c.last || ""}`.trim() || c.email || c.phone : (r.direction === "inbound" ? r.from : r.to) || "Unknown";
        if (c) r.contact = { id: c.id, first: c.first, last: c.last, email: c.email, phone: c.phone, status: c.status, programType: c.programType };
        if (r.direction === "outbound") {
          const addr = String(r.from || "").match(/<([^>]+)>/)?.[1] || r.from || "";
          const u = byEmail.get(addr.toLowerCase());
          r.sentBy = u ? (u.first || u.email) : null;
        }
        delete r.from; delete r.to;
      }
      return sendJson(res, 200, out);
    } catch (e) {
      console.error("[inbox] message search failed:", e.message);
      return sendJson(res, 500, { error: "Search failed" });
    }
  }

  if (p === "/api/inbox/gifs" && req.method === "GET") {
    const key = getGifApiKey();
    if (!key) return sendJson(res, 200, { gifs: [], needsConfig: true });
    const q = url.searchParams.get("q") || "";
    const endpoint = q
      ? `https://api.giphy.com/v1/gifs/search?api_key=${key}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13`
      : `https://api.giphy.com/v1/gifs/trending?api_key=${key}&limit=24&rating=pg-13`;
    try {
      const r = await fetch(endpoint);
      const d = await r.json();
      const gifs = (d.data || []).map(g => ({
        id: g.id,
        preview: g.images?.fixed_width?.url || g.images?.original?.url,
        full: g.images?.original?.url,
      })).filter(g => g.preview && g.full);
      // No search yet: the GIFs this team already sent come first.
      let sent = [];
      if (!q) {
        const usage = readJson(GIF_USAGE_FILE, {});
        sent = Object.entries(usage).sort((a, b) => (b[1].n - a[1].n) || String(b[1].last).localeCompare(String(a[1].last))).slice(0, 24)
          .map(([u]) => ({ preview: u.replace(/\/giphy\.gif$/, "/200w.gif"), full: u }));
      }
      return sendJson(res, 200, { gifs, sent });
    } catch (e) {
      return sendJson(res, 200, { gifs: [], error: e.message });
    }
  }

  // Reply box mic (Lee, 2026-11-26): the person's OWN recording + its
  // transcript. The recording is only converted to MP3 (plays on every
  // phone, and is what texts can carry as a picture-message attachment) and
  // saved as a public /uploads file with its waveform beside it; the panel
  // then sends the transcript with that file attached.
  if (p === "/api/inbox/voice-note" && req.method === "POST") {
    try {
      let meta = {};
      try { meta = JSON.parse(decodeURIComponent(String(req.headers["x-voice-meta"] || "")) || "{}"); } catch {}
      const ct = String(req.headers["content-type"] || "audio/webm").split(";")[0].trim();
      const raw = await readRequestAudio(req);
      if (!raw.length) return sendJson(res, 400, { error: "No audio was received" });
      let text = "";
      try { text = await transcribeAudioBuffer(raw, ct); } catch (e) { console.error("[voice note transcribe]", e.message); }
      const id = randomUUID();
      const tin = pathJoin(tmpdir(), `vn-${id}.${/mp4|m4a|aac/.test(ct) ? "m4a" : /ogg/.test(ct) ? "ogg" : "webm"}`);
      const dir = pathJoin(DATA_DIR, "uploads");
      if (!fsExists(dir)) fsMkdir(dir, { recursive: true });
      const out = pathJoin(dir, `${id}.mp3`);
      try {
        fsWrite(tin, raw);
        await new Promise((ok, bad) => execFile(ffmpegPath, ["-y", "-i", tin, "-vn", "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "48k", out], { timeout: 120000 }, (err) => err ? bad(err) : ok()));
      } finally { try { fsUnlink(tin); } catch {} }
      const peaks = Array.isArray(meta.peaks) ? meta.peaks.slice(0, 64).map(x => Math.round(Math.max(0, Math.min(1, Number(x) || 0)) * 100) / 100) : [];
      fsWrite(pathJoin(dir, `${id}.json`), JSON.stringify({ peaks, duration: Math.round(Number(meta.duration) || 0) }));
      return sendJson(res, 200, { text, url: `/uploads/${id}.mp3` });
    } catch (e) {
      console.error("[voice note]", e.message);
      return sendJson(res, 500, { error: "Could not process the voice note" });
    }
  }

  // Reply box mic: voice note -> text (the panel then sends it).
  if (p === "/api/inbox/transcribe" && req.method === "POST") {
    try { return sendJson(res, 200, { text: await transcribeRequestAudio(req) }); }
    catch (e) { console.error("[transcribe]", e.message); return sendJson(res, 500, { error: e.message }); }
  }

  // Reply box keyboard's Videos tab: YouTube long-forms + Shorts from all 3
  // channels (newest first, or a title search) and, when searching, our
  // Google Drive videos. See content_library.js.
  if (p === "/api/inbox/content" && req.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const f = contentFilterFromUrl(url);
    // Paged so the picker scrolls forever: the client sends back the
    // `more` it got (ytOffset / driveToken / webOffset); a source that's
    // run out comes back null and isn't asked for again.
    const page = (k) => url.searchParams.has(k) ? url.searchParams.get(k) : null;
    const first = !["ytOffset", "driveToken", "webOffset"].some(k => url.searchParams.has(k));
    const want = {
      yt: f.src !== "drive" && f.src !== "website" && (first || page("ytOffset") !== null),
      drive: f.src !== "youtube" && f.src !== "website" && (q || f.src === "drive") && (first || page("driveToken") !== null),
      web: (f.src === "website" || (f.src === "all" && q)) && (first || page("webOffset") !== null),
    };
    const ytOffset = Number(page("ytOffset")) || 0, webOffset = Number(page("webOffset")) || 0;
    const [youtube, drive, website] = await Promise.all([
      want.yt ? searchYouTube(q, 40, { ...f, offset: ytOffset }).catch(e => { console.error("[content yt]", e.message); return []; }) : [],
      want.drive ? getLwDriveToken().then(t => searchDriveVideos(q, t, [], page("driveToken") || "")).catch(e => { console.error("[content drive]", e.message); return []; }) : [],
      want.web ? searchWebsite(q, 40, webOffset).catch(e => { console.error("[content web]", e.message); return []; }) : [],
    ]);
    const more = {
      ytOffset: want.yt && youtube.hasMore ? ytOffset + youtube.length : null,
      driveToken: want.drive && drive.nextPageToken ? drive.nextPageToken : null,
      webOffset: want.web && website.hasMore ? webOffset + website.length : null,
    };
    return sendJson(res, 200, { youtube, drive, website, more: Object.values(more).some(v => v !== null) ? more : null });
  }
  // Moving preview on a Drive tile in the Videos tab (mk-preview.js):
  // streams the file (Range requests pass through) after the same checks the
  // share link uses -- a video, not a call recording or a student upload.
  // Checked files are remembered for an hour so seeks don't re-ask Drive.
  const dmM = p.match(/^\/api\/inbox\/content\/drive-media\/([\w-]{10,})$/);
  if (dmM && req.method === "GET") {
    const fileId = dmM[1];
    try {
      const token = await getLwDriveToken();
      const auth = { Authorization: "Bearer " + token };
      let ok = driveMediaOk.get(fileId);
      if (!ok || ok.at < Date.now() - 3600e3) {
        const fr = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true&fields=name,mimeType,parents`, { headers: auth, signal: AbortSignal.timeout(15000) });
        const fm = await fr.json().catch(() => ({}));
        const allowed = fr.ok && String(fm.mimeType || "").startsWith("video/") && !isPrivateDriveName(fm.name) && !(fm.parents || []).some(pid => DRIVE_SKIP_FOLDERS.includes(pid));
        ok = { at: Date.now(), allowed, mime: fm.mimeType || "video/mp4" };
        driveMediaOk.set(fileId, ok);
        if (driveMediaOk.size > 2000) driveMediaOk.delete(driveMediaOk.keys().next().value);
      }
      if (!ok.allowed) return sendJson(res, 403, { error: "Not available" });
      const headers = { ...auth };
      if (req.headers.range) headers.Range = req.headers.range;
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { headers });
      if (!r.ok && r.status !== 206) return sendJson(res, 502, { error: `Drive returned ${r.status}` });
      const out = { "Content-Type": ok.mime, "Cache-Control": "private, max-age=3600", "Accept-Ranges": "bytes" };
      for (const h of ["content-length", "content-range"]) { const v = r.headers.get(h); if (v) out[h] = v; }
      res.writeHead(r.status, out);
      req.on("close", () => { try { r.body.cancel(); } catch {} });
      const reader = r.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done || res.destroyed) break; if (!res.write(value)) await new Promise(k => res.once("drain", k)); }
      res.end();
    } catch (e) {
      if (!res.headersSent) return sendJson(res, 502, { error: e.message });
      res.end();
    }
    return true;
  }
  // Picking a Drive video: turn on "anyone with the link can view" for that
  // one file and hand back its link for the text/email. Re-checks it's a
  // video that the search would show (never a call recording or a student
  // upload).
  if (p === "/api/inbox/content/drive-link" && req.method === "POST") {
    const { fileId } = await readJsonBody(req).catch(() => ({}));
    if (!fileId || !/^[\w-]{10,}$/.test(fileId)) return sendJson(res, 400, { error: "Missing file" });
    try {
      const token = await getLwDriveToken();
      const auth = { Authorization: "Bearer " + token };
      const fr = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true&fields=id,name,mimeType,parents,webViewLink`, { headers: auth, signal: AbortSignal.timeout(15000) });
      const f = await fr.json();
      if (!fr.ok) return sendJson(res, 400, { error: f.error?.message || "File not found" });
      if (!String(f.mimeType || "").startsWith("video/") || isPrivateDriveName(f.name) || (f.parents || []).some(pid => DRIVE_SKIP_FOLDERS.includes(pid))) return sendJson(res, 403, { error: "That file can't be shared from here" });
      const pr = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions?supportsAllDrives=true`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ type: "anyone", role: "reader" }), signal: AbortSignal.timeout(15000) });
      if (!pr.ok) { const e = await pr.json().catch(() => ({})); return sendJson(res, 400, { error: e.error?.message || "Could not share that file" }); }
      console.log("[content drive] shared by link:", f.name, "by", me.email);
      return sendJson(res, 200, { url: `https://drive.google.com/file/d/${fileId}/view` });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // A user's own sent/received SMS+email -- messages they personally sent
  // (to anyone, owned or not), replies on those conversations, and AI
  // sends standing in for them on leads they own while marked Away.
  // Newest first, the main way to review what actually went out under
  // their name. Bounded deliberately: owned-contact counts can run into
  // the hundreds+ for a busy closer, and getContactMessages is a
  // per-contact file read -- scanning everyone's entire book on every
  // request would be a real "slow synchronous loop blocks the whole
  // server" risk (confirmed elsewhere today with the AC engagement poll).
  // Only the OWNED_CONTACT_SCAN_CAP most-recently-touched owned contacts
  // are scanned for the AI-coverage half of this; that's enough to surface
  // genuinely recent activity without an unbounded cost as someone's book
  // grows.
  if (p === "/api/inbox/activity" && req.method === "GET") {
    // "me" (also the default with no param at all) resolves from the
    // session server-side instead of trusting a client-supplied id for the
    // common case -- avoids any dependency on the client's own copy of its
    // logged-in user object being populated yet by the time this fires.
    const requestedUserId = url.searchParams.get("userId");
    const userId = !requestedUserId || requestedUserId === "me" ? me.id : requestedUserId;
    if (userId !== me.id && !isAdmin(me)) return sendJson(res, 403, { error: "Can only view your own activity" });
    const OWNED_CONTACT_SCAN_CAP = 300;
    const ITEM_LIMIT = 150;
    // Paged so the client never has to pull (and render) all 150 rows --
    // each email row now carries its full body for the inline-expand view,
    // so the old "just send everything, it's only 150 rows" assumption no
    // longer holds; a phone on a slow connection shouldn't pay for bodies
    // of messages the user never scrolls to.
    const PAGE_SIZE = 30;
    const offset = Math.max(0, parseInt(url.searchParams.get("offset"), 10) || 0);
    const ownedContacts = filterContacts((c) => c.ownerId === userId, { sql: "owner_id = $1", params: [userId] })
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
      .slice(0, OWNED_CONTACT_SCAN_CAP);
    // Confirmed live: scoping purely by contact ownership silently dropped
    // someone's real, personal Inbox sends whenever the lead they messaged
    // was unowned/unassigned (a brand-new teammate's very first sends were
    // all to unassigned leads -- none of them showed up here at all). The
    // msg_by_source index (message_index.js) already tracks every "inbox"
    // send by sourceId=the sender's own user id regardless of who owns the
    // contact, so it fills that gap cheaply -- one small per-user file,
    // not a scan of every contact in the system.
    const personalContactIds = new Set(getSourceMessages("inbox", userId).map((m) => m.contactId).filter(Boolean));
    const ownedIds = new Set(ownedContacts.map((c) => c.id));
    const extraIds = [...personalContactIds].filter((id) => !ownedIds.has(id));
    const extraById = getContactsMapByIds(extraIds);
    const extraContacts = extraIds.map((id) => extraById.get(id)).filter(Boolean);
    const contacts = ownedContacts.concat(extraContacts);
    const items = [];
    for (const c of contacts) {
      // Confirmed live: without this filter, an org-wide SMS Sequence/email
      // Automation/Campaign blast (or bulk-migrated Close/AC/Hyros history)
      // that merely reached a lead this person happens to own was showing
      // up as if it were their own activity -- a generic sequence text
      // signed "-Coach Lee" appeared identically under two different
      // coaches' Activity feeds just because they owned some recipients.
      // Inbound is always kept (it's the contact's own reply, never
      // automated-on-someone's-behalf). Outbound counts as "theirs" only if
      // THIS person personally sent it (sourceId match, not just "some
      // human sent something to a contact they own" -- a teammate covering
      // one reply manually on someone else's lead shouldn't count as the
      // owner's own activity), or if AI sent it standing in for them while
      // Away on their own book specifically.
      const messages = getContactMessages(c.id)
        .filter((m) => ["email", "sms"].includes(m.channel))
        .filter((m) => {
          if (m.direction === "inbound") return true;
          const cat = sentCategoryForSourceType(m.sourceType);
          if (cat === "human") return m.sourceId === userId;
          if (cat === "ai_agent") return c.ownerId === userId;
          return false;
        });
      for (const m of messages.slice(-20)) { // most recent 20 per contact is plenty; avoids one very chatty thread crowding out everyone else's most recent activity
        items.push({
          contactId: c.id, contactName: `${c.first || ""} ${c.last || ""}`.trim() || "(no name)",
          channel: m.channel, direction: m.direction, sourceType: m.sourceType || null,
          subject: m.subject || null,
          preview: (m.subject ? `${m.subject} — ` : "") + (m.bodyPreview || m.body || "").replace(/<[^>]+>/g, " ").slice(0, 140),
          // Full body only for email -- SMS bodies are already short enough
          // that bodyPreview/preview above already show the whole thing, no
          // separate expanded view needed for that channel.
          body: m.channel === "email" ? (m.body || "") : null,
          createdAt: m.createdAt,
        });
      }
    }
    items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const capped = items.slice(0, ITEM_LIMIT);
    const page = capped.slice(offset, offset + PAGE_SIZE);
    return sendJson(res, 200, { items: page, hasMore: offset + PAGE_SIZE < capped.length, total: capped.length, scannedContacts: contacts.length });
  }

  // Same cross-source aggregation as the main Inbox above, scoped to one
  // contact -- the activity timeline on their detail page. Every source
  // (email/sms sends, inbound messages, manually-logged calls, tasks) is
  // already just one flat record per event, so "everything about this
  // contact" is a filter, not a new query shape.
  // One email's full body, for a ?lite=1 thread's bubble when it's tapped open.
  const emailBodyMatch = p.match(/^\/api\/inbox\/contact\/([^/]+)\/email-body$/);
  if (emailBodyMatch && req.method === "GET") {
    const mid = url.searchParams.get("mid") || "";
    const m = mid && getContactMessages(emailBodyMatch[1]).find(x => x.id === mid && x.channel === "email");
    if (!m) return sendJson(res, 404, { error: "Email not found" });
    return sendJson(res, 200, { body: (await resolveEmailBody(m)) || "" });
  }

  // Pause When They Reply (reply_pause.js): the chat panel's "Automations
  // paused until ..." line and its Resume button.
  const replyPauseMatch = p.match(/^\/api\/inbox\/contact\/([^/]+)\/reply-pause$/);
  if (replyPauseMatch && req.method === "GET") return sendJson(res, 200, { pause: getReplyPause(replyPauseMatch[1], replyPauseItems()) });
  if (replyPauseMatch && req.method === "DELETE") { clearReplyPause(replyPauseMatch[1]); return sendJson(res, 200, { ok: true }); }

  const contactActivityMatch = p.match(/^\/api\/inbox\/contact\/([^/]+)$/);
  if (contactActivityMatch && req.method === "GET") {
    const contactId = contactActivityMatch[1];
    // Some outbound emails logged against a contact (e.g. flow-step "notify
    // the team" steps like the "2 ONLINE BOOKING" flow) are actually sent TO
    // STAFF (lee@/alexis@) about that contact's booking, not to the contact
    // themselves -- tagged with contactId purely for traceability/reporting.
    // Confirmed live (2026-09-14): these were showing up inside the
    // contact's OWN conversation thread as if sent to them, and inflating
    // their "X emails sent/opened/clicked" stats with staff opening their
    // own internal alert. Filtered out below by comparing the email's `to`
    // against the contact's own known addresses -- only applied when we
    // actually have an email on file to compare against, so a contact with
    // no email yet doesn't have every email wrongly filtered out.
    // getContactByIdFast (sqlite_inbox.js) instead of a full
    // readJson(CONTACTS_FILE, []).find() linear scan over ~190MB just to
    // grab this one contact's email for the internal-staff-email filter
    // below -- confirmed live as the dominant cost of opening the Inbox
    // chat panel, same class of fix already applied to contacts_backend.js's
    // own GET /api/contacts/:id.
    const contactForFilter = getContactByIdFast(contactId);
    const ownEmails = contactForFilter ? new Set([contactForFilter.email, ...(contactForFilter.altEmails || [])].filter(Boolean).map(e => e.toLowerCase())) : null;
    function isInternalStaffEmail(m) {
      if (m.channel !== "email" || m.direction !== "outbound" || !m.to || !ownEmails || !ownEmails.size) return false;
      // Bare address: a reply sent from Gmail stores the whole To header
      // ("Ian Macpherson <ian@x.com>"), which never equals the bare email
      // and hid every Gmail-sent reply (2026-12-06, 1,065 across 208 contacts).
      const toRaw = String(m.to);
      const toAddr = (toRaw.match(/<([^>]+)>/)?.[1] || toRaw).trim().toLowerCase();
      return !ownEmails.has(toAddr);
    }
    // AC-sourced messages carry a reference (acCampaignId), not the body
    // itself -- see ac_sync.js's own header comment for why (the same
    // campaign's HTML duplicated onto every recipient's own record filled
    // a 46GB volume solid). Resolved here, at the one place it's actually
    // displayed, from the small shared store instead -- cheap after the
    // first view of any given campaign (getAcCampaignHtml caches it).
    // Campaign/automation/workflow sends carry the same kind of reference
    // instead of a full duplicated body -- see email_backend.js's own
    // header comment on reconstructEmailBody for why (the exact same
    // per-recipient-duplication problem AC's import had, just from this
    // app's own send path instead). Resolved here, same as the AC case,
    // synchronously (no network call -- the shared template's already on
    // disk locally, unlike AC's which has to be fetched).
    // ?lite=1 (the chat panel, 2026-12-06): outbound email bodies are left
    // out and fetched one at a time from .../email-body when a bubble is
    // tapped open. Stanley Collins's thread was 3.8MB, 3.5MB of it 134
    // marketing-email HTML bodies, and on Alexis's phone over cell data
    // mid-call it sat on "Loading..." for 25 minutes. Inbound bodies stay
    // (reply text under the card, Reply quoting) and so do Calendly
    // "New Event:" ones (the Application tab reads their answers).
    const lite = url.searchParams.get("lite") === "1";
    const messages = await Promise.all(getContactMessages(contactId).filter(m => !isInternalStaffEmail(m)).map(async m => {
      if (lite && m.channel === "email" && m.direction === "outbound" && m.sourceType !== "inbox" && !/^New Event:/i.test(m.subject || "")) { // 1:1 sends keep theirs: shown as a bubble under the card
        return { ...m, body: undefined, bodyDeferred: true, itemType: m.channel, at: m.createdAt, done: !!m.inboxDone };
      }
      const body = await resolveEmailBody(m);
      return { ...m, body, itemType: m.channel, at: m.createdAt, done: !!m.inboxDone };
    }));
    const calls = readJson(CALLS_FILE, []).filter(c => c.contactId === contactId).map(c => ({ ...c, itemType: "call", at: c.createdAt, done: !!c.inboxDone }));
    const tasks = readJson(TASKS_FILE, []).filter(t => t.contactId === contactId).map(t => ({ ...t, itemType: t.type, at: t.dueAt || t.createdAt }));
    const notes = readJson(NOTES_FILE, []).filter(n => n.contactId === contactId).map(n => ({ ...n, itemType: "note", at: n.createdAt }));
    const items = [...messages, ...calls, ...tasks, ...notes].sort((a, b) => new Date(b.at) - new Date(a.at));
    const contact = getContactsMapByIds([contactId]).get(contactId);
    // The booking's own card shows what the booking email shows: the ad and
    // clicks behind it, and any low-ticket purchase.
    if (lite && contact) {
      const booked = items.filter(i => i.itemType === "booking" && /^(Booked|Rescheduled):/.test(i.subject || ""));
      if (booked.length) {
        const infos = bookingClickInfo(contact, booked.map(b => b.createdAt));
        const lowTicket = lowTicketText(contact);
        booked.forEach((b, n) => { b.clickInfo = { ...infos[n], lowTicket }; });
      }
    }
    return sendJson(res, 200, { items, replyPause: getReplyPause(contactId, replyPauseItems()), ...buyerInfo(contact) });
  }

  // ── Chat-style conversation list -- one row per contact (or per raw
  // from/to for a not-yet-confirmed Potential Contact) with any email/sms
  // activity, most-recently-active first. Powers the Inbox's left sidebar.
  //
  // Filtering/sorting/search all happen HERE, before pagination, rather
  // than being applied client-side to whatever page happens to be loaded
  // -- with a large conversation list, a client-side filter over just the
  // first page would silently miss matches further down, and "search"
  // needs to cover the whole list regardless of scroll position. Only the
  // final page slice is ever serialized/sent, which is what actually
  // fixes the "too slow to load" problem: the JSON payload and the DOM
  // render are both bounded by `limit`, not by total conversation count.
  if (p === "/api/inbox/conversations" && req.method === "GET") {
    const channel = url.searchParams.get("channel"); // 'email' | 'sms' | null (both, plus form/booking activity)
    const statusFilter = url.searchParams.get("status") || "";
    const typeFilter = url.searchParams.get("type") || "";
    const ownerFilter = url.searchParams.get("owner") || ""; // a user id, "unassigned", or "" (no filter)
    const bucket = url.searchParams.get("filter") || "all"; // all|done|unresponded|archived|favorites|everyContact
    const sortDir = ["newest", "oldest"].includes(url.searchParams.get("sort")) ? url.searchParams.get("sort") : "recent"; // recent = last activity; newest/oldest = date added
    const search = (url.searchParams.get("search") || "").trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit"), 10) || 40));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset"), 10) || 0);

    // SQLite is the default path now that message_index.js/conversation_meta.js/
    // contacts_backend.js keep it live-synced on every write (see sqlite_inbox.js's
    // header comment for the exact trigger points). Falls through to the full
    // JSON fold below only when the .db file doesn't exist -- local dev without
    // it built, or (deliberately, ?_sqlite=0) forcing the JSON path to compare
    // against or to recover from a bad sync without waiting on a redeploy.
    if (url.searchParams.get("_sqlite") !== "0") {
      const t0 = Date.now();
      // Every Contact is its own query path (contacts_idx LEFT JOIN
      // conversations -- see its own comment) rather than one more `bucket`
      // branch inside queryConversationsSqlite, which is driven by the
      // conversations table alone and has no way to surface a contact with
      // zero messages at all.
      const result = bucket === "everyContact"
        ? queryEveryContactSqlite({ statusFilter, typeFilter, ownerFilter, sortDir, search, limit, offset, currentUserId: me.id })
        : queryConversationsSqlite({ channel, statusFilter, typeFilter, ownerFilter, bucket, sortDir, search, limit, offset, currentUserId: me.id });
      if (result) return sendJson(res, 200, { ...result, conversations: markSignetRows(markLowTicketRows(result.conversations || [])), _queryMs: Date.now() - t0, _engine: "sqlite" });
    }
    if (bucket === "everyContact") return sendJson(res, 200, { conversations: [], total: 0, hasMore: false }); // sqlite unavailable -- no JSON-fold fallback for this bucket (would mean folding all ~176k contacts in JS on every request)
    const _t0 = Date.now();
    // Reads the persisted per-contact summary index (kept incrementally up
    // to date by message_index.js on every send/receive) instead of folding
    // the whole message log on every request -- that fold was memory-safe
    // (bounded by distinct contacts, not total message count) but still
    // required a full pass over a 12GB+ file, confirmed live to still take
    // 100+ seconds. This file is one small row per contact -- tens of MB,
    // not gigabytes -- so reading it is the same order of cost as the
    // contacts.json read this endpoint already does.
    const allRows = readJson(CONVERSATION_INDEX_FILE, []);
    const rowsForChannel = channel
      ? allRows.filter(g => g.lastByChannel?.[channel]).map(g => ({ ...g, last: g.lastByChannel[channel] }))
      : allRows;

    const contactById = getContactsMapByIds(allRows.map(g => g.contactId));
    const metaByContactId = getConvoMetaMap();
    const bookedContactIds = upcomingBookedContactIds();
    const conversations = rowsForChannel.map(g => {
      const last = g.last;
      const contact = g.contactId ? contactById.get(g.contactId) || null : null;
      const meta = g.contactId ? metaByContactId.get(g.contactId) || null : null;
      const hasUpcomingBooking = !!g.contactId && bookedContactIds.has(g.contactId);
      // Read-receipt-style status for the last MINE message in this thread
      // (independent of `last`, which could be their most recent inbound
      // reply) -- single check (sent/queued), double grey (delivered), or
      // double blue once we know it was opened (email) -- SMS has no
      // carrier-level "read" signal, so it never goes past delivered.
      const lastMine = g.lastMine;
      const lastOpened = !!lastMine?.opened;
      // A contact stuck on an automated drip sequence keeps getting fresh
      // OUTBOUND timestamps forever even if they never reply -- sorting by
      // raw last-activity buries a genuine reply from yesterday under five
      // leads who last engaged a year ago but are still mid-sequence.
      // lastInboundAt is what "Newest first" actually sorts by; lastAt
      // stays the true last-touch for the preview text/ticks.
      const hidden = !!meta?.hidden;
      // A hidden conversation (blacklisted, via applyStatusOptOut) is a
      // permanent quarantine, not something waiting on a reply -- its
      // inbound messages never count toward the unread badge or the
      // Unresponded filter, in the Hidden tab or anywhere else.
      const unreadCount = hidden ? 0 : g.unreadCount;
      // Mirrors sqlite_inbox.js's queryConversationsSqlite hasUnseen exactly
      // -- see its comment for why this has to be a separate flag from
      // unreadCount/done, and per-user (THIS session's user, not whichever
      // teammate happened to look at it last).
      const lastSeenAtMs = meta?.lastSeenBy?.[me.id] ? new Date(meta.lastSeenBy[me.id]).getTime() : null;
      const lastInboundAtMs = g.lastInboundAt ? new Date(g.lastInboundAt).getTime() : null;
      const hasUnseen = !hidden && !!lastInboundAtMs && (lastSeenAtMs == null || lastInboundAtMs > lastSeenAtMs);
      return {
        key: g.key, contactId: g.contactId, contact, hasUpcomingBooking,
        displayName: contact ? `${contact.first} ${contact.last}`.trim() : (last.direction === "inbound" ? last.from : last.to) || "Unknown",
        lastChannel: last.channel, lastDirection: last.direction,
        // Body snippet, not the subject line -- "Re: yo" (a real subject
        // this business's drip templates use) told a coach nothing about
        // what the lead actually said without opening the thread.
        lastPreview: last.bodyPreview || last.subject || "",
        lastAt: last.createdAt, lastInboundAt: g.lastInboundAt || null, lastMessageId: last.id, unreadCount, hasUnseen,
        pinned: !!meta?.pinned, starred: !!meta?.starred, archived: !!meta?.archived, hidden,
        // "Done" only counts once you've actually seen everything -- new
        // inbound activity after being marked done drops unreadCount back
        // above 0, which is enough on its own to fall out of the DONE
        // filter (unresponded && done are mutually exclusive by construction).
        done: !!meta?.done && unreadCount === 0,
        lastStatus: lastMine?.status || null, lastOpened,
      };
    });

    let rows = conversations;
    if (search) rows = rows.filter(c => c.displayName.toLowerCase().includes(search));
    // Archived conversations (manually archived) stay out of every other
    // view -- there's nothing left to action on them -- and only show up
    // when Archived is explicitly selected. Hidden (blacklisted contacts,
    // set via applyStatusOptOut -- permanent, no reverse trigger) is its
    // own dedicated bucket, kept separate from generic "archived" so a
    // plain manually-archived conversation and a blacklisted one don't
    // blend into the same tab.
    if (bucket === "hidden") rows = rows.filter(c => c.hidden);
    else if (bucket === "archived") rows = rows.filter(c => c.archived && !c.hidden);
    else {
      rows = rows.filter(c => !c.archived && !c.hidden);
      if (bucket === "done") rows = rows.filter(c => c.done);
      else if (bucket === "unresponded") rows = rows.filter(c => c.unreadCount > 0);
      else if (bucket === "favorites") rows = rows.filter(c => c.starred);
    }
    if (statusFilter) rows = rows.filter(c => c.contact?.status === statusFilter);
    if (typeFilter) rows = rows.filter(c => c.contact?.programType === typeFilter);
    if (ownerFilter === "unassigned") rows = rows.filter(c => !c.contact?.ownerId);
    else if (ownerFilter) rows = rows.filter(c => c.contact?.ownerId === ownerFilter);

    const addedMs = c => { const v = c.contact?.firstSeenAt || c.contact?.createdAt; return v ? new Date(v).getTime() : null; };
    rows.sort((a, b) => {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      if (sortDir === "newest" || sortDir === "oldest") {
        const x = addedMs(a), y = addedMs(b);
        if (x == null || y == null) return (x == null) - (y == null);
        return sortDir === "oldest" ? x - y : y - x;
      }
      // Never-replied threads (lastInboundAt: null) sort after every thread
      // that has a real reply, oldest of the never-replied group last.
      if (!a.lastInboundAt || !b.lastInboundAt) {
        if (!a.lastInboundAt && !b.lastInboundAt) return sortDir === "oldest" ? new Date(a.lastAt) - new Date(b.lastAt) : new Date(b.lastAt) - new Date(a.lastAt);
        return (a.lastInboundAt ? -1 : 1) * (sortDir === "oldest" ? -1 : 1);
      }
      return sortDir === "oldest" ? new Date(a.lastInboundAt) - new Date(b.lastInboundAt) : new Date(b.lastInboundAt) - new Date(a.lastInboundAt);
    });

    const page = rows.slice(offset, offset + limit);
    return sendJson(res, 200, { conversations: markSignetRows(markLowTicketRows(page)), total: rows.length, hasMore: offset + limit < rows.length, _queryMs: Date.now() - _t0, _engine: "json" });
  }

  // Pin/star a conversation -- purely presentational state, kept
  // independent of the contact record itself.
  const pinMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)\/pin$/);
  if (pinMatch && req.method === "POST") {
    const { pinned } = await readJsonBody(req);
    return sendJson(res, 200, { ok: true, meta: setConvoMeta(pinMatch[1], { pinned: !!pinned }) });
  }
  const starMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)\/star$/);
  if (starMatch && req.method === "POST") {
    const { starred } = await readJsonBody(req);
    return sendJson(res, 200, { ok: true, meta: setConvoMeta(starMatch[1], { starred: !!starred }) });
  }
  // Archive -- manual toggle from the context menu, and also set
  // automatically (see conversation_meta.js's setConvoMeta callers in
  // compliance_backend.js/email_backend.js/contacts_backend.js) whenever a
  // contact opts out or gets blacklisted, since a suppressed contact has
  // nothing left to action in the Inbox.
  const archiveMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)\/archive$/);
  if (archiveMatch && req.method === "POST") {
    const { archived } = await readJsonBody(req);
    return sendJson(res, 200, { ok: true, meta: setConvoMeta(archiveMatch[1], { archived: !!archived }) });
  }
  // Mark an entire thread done -- clears every unread inbound message for
  // this contact (same effect as the old per-message mark-done, just
  // scoped by contactId instead of an explicit id list) and remembers the
  // "done" state itself so the DONE filter has something to match even
  // once unreadCount naturally hits 0 some other way.
  const doneMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)\/done$/);
  if (doneMatch && req.method === "POST") {
    const contactId = doneMatch[1];
    const { done } = await readJsonBody(req);
    const value = done !== false;
    if (value) {
      // markContactMessagesDone patches the per-contact file, the one
      // place anything actually reads inboxDone status from (the main log
      // is write-once-append-only -- see updateMessageStatusByProviderId's
      // comment). This used to ALSO call updateJsonArrayRecordsByIds
      // against the main log on the mistaken belief that it's a cheap
      // targeted patch -- it streams its READ of the file but still
      // rewrites the whole thing every call, which at 12GB+ meant marking
      // a conversation done paid for a full read+write of the entire log,
      // for a completely redundant update nothing was ever going to read
      // back. Confirmed live (2026-09-05) as part of the same freeze
      // pattern /api/inbox/mark-done had.
      const idsToFlip = getContactMessages(contactId).filter(m => m.direction === "inbound" && !m.inboxDone).map(m => m.id);
      if (idsToFlip.length) markContactMessagesDone(contactId);
      recomputeConversationSummary(contactId);
    }
    const meta = setConvoMeta(contactId, { done: value });
    // Same event whether this came from the actual "Mark Done" button or
    // from a reply (sendComposeMessage calls this same endpoint right
    // after sending -- see its own comment) -- every other open Inbox tab
    // (including the acting user's own other tabs) applies the identical
    // "done means unreadCount is now 0" logic inbox.html's own click
    // handler already does locally, instead of each of them polling or
    // waiting on a stale refetch to catch up.
    broadcastInboxUpdate({ type: "done", contactId, done: value });
    return sendJson(res, 200, { ok: true, meta });
  }

  // Fired whenever the sidebar opens a conversation -- distinct from
  // /done above, which also sets the persistent "done" meta bucket (a
  // deliberate user action, not implied by just viewing a thread). This
  // re-derives unread_count from the contact's actual message file, so a
  // badge that's stuck out of sync with reality (stale data, or a phantom
  // row with no real messages behind it -- recomputeConversationSummary
  // deletes those outright) gets corrected the moment someone looks at it,
  // even when there's nothing for /mark-done to flip. It also stamps
  // lastSeenBy[me.id], which clears just THIS user's per-row unseen glow
  // (hasUnseen, see sqlite_inbox.js) WITHOUT touching done/unread_count --
  // opening a thread means you've SEEN it, not that you've responded to
  // it, and those two states must stay independent (see inbox.html's
  // selectConversation comment for why this used to be one flag, wrongly).
  // Per-user, not a single shared timestamp -- a teammate opening this same
  // conversation must not clear the glow for anyone else who hasn't looked
  // at it themselves yet.
  const openedMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)\/opened$/);
  if (openedMatch && req.method === "POST") {
    recomputeConversationSummary(openedMatch[1]);
    const existingMeta = getConvoMeta(openedMatch[1]);
    setConvoMeta(openedMatch[1], { lastSeenBy: { ...(existingMeta?.lastSeenBy || {}), [me.id]: new Date().toISOString() } });
    // Fire-and-forget: catches anything the 30s Gmail poller's history
    // diff missed for THIS contact specifically (a paused poller, a
    // capped backlog -- see gmail_backend.js's MAX_MESSAGES_PER_TICK)
    // without adding a real Gmail API round trip to every conversation
    // open, and without sweeping all ~176k contacts to find the gap.
    // No-ops instantly if nobody's connected Gmail.
    reconcileRecentGmailForContact(openedMatch[1]).catch(e => console.error("[gmail] on-open reconcile failed:", e.message));
    // Same fire-and-forget, on-open reasoning, for ActiveCampaign engagement
    // -- see ac_sync.js's own header comment for why AC is the only real
    // source of opens/clicks right now.
    syncAcEngagementForContact(openedMatch[1]).catch(e => console.error("[ac_sync] on-open sync failed:", e.message));
    return sendJson(res, 200, { ok: true });
  }

  // Manual catch-up for AC sends nobody's reopened the conversation for
  // yet (e.g. a campaign that went out minutes ago). Deliberately scoped
  // to contacts with real recent activity in THIS crm already (bounded,
  // already-indexed), NOT every AC-linked contact -- that's 160,623 of
  // them, checked live, which would mean one real AC API call each,
  // sequentially -- an hours-long sweep for what's supposed to be a
  // same-day catch-up. See ac_sync.js's own comment.
  if (p === "/api/inbox/ac-sync-recent" && (req.method === "POST" || req.method === "GET")) {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
    const hours = Number(url.searchParams.get("hours")) || 24;
    try {
      const result = await syncAcEngagementForRecentContacts(Date.now() - hours * 3600 * 1000);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // Permanently delete an entire conversation -- every message to/from this
  // contact (or, for a not-yet-confirmed Potential Contact, every message
  // matching that raw address), plus its pin/star/done state. Irreversible,
  // so the frontend gates this behind its own explicit confirm dialog.
  const deleteConvoMatch = p.match(/^\/api\/inbox\/conversations\/([^/]+)$/);
  if (deleteConvoMatch && req.method === "DELETE") {
    const key = decodeURIComponent(deleteConvoMatch[1]);
    const unmatched = key.match(/^unmatched:(email|sms):(.*)$/);
    if (unmatched) {
      // Potential Contacts have no contactId, so there's no per-contact
      // file to shortcut through -- this still has to scan the main log.
      // Rare in practice (unconfirmed senders don't accumulate at bulk-
      // import volume), unlike the contactId path below.
      const [, channel, address] = unmatched;
      if (MESSAGES_PG) mdb.deleteUnmatchedConversation(channel, address);
      else {
        const log = readJson(MESSAGE_LOG_FILE, []);
        const remaining = log.filter(m => !(!m.contactId && m.channel === channel && (m.direction === "inbound" ? m.from : m.to) === address));
        if (remaining.length !== log.length) writeJson(MESSAGE_LOG_FILE, remaining);
      }
    } else {
      if (MESSAGES_PG) deleteContactMessageFile(key); // one DELETE of this contact's messages
      else {
        const messages = getContactMessages(key);
        if (messages.length) {
          const ids = messages.map(m => m.id);
          updateJsonArrayRecordsByIds(MESSAGE_LOG_FILE, ids, () => null);
          deleteContactMessageFile(key);
        }
      }
      const meta = readJson(CONVERSATION_META_FILE, []).filter(m => m.contactId !== key);
      writeJson(CONVERSATION_META_FILE, meta);
    }
    removeConversationSummary(key);
    return sendJson(res, 200, { ok: true });
  }

  // Ad-hoc 1:1 send from the Inbox chat panel -- unlike campaigns/
  // automations/booking confirmations, this always goes out as the
  // logged-in staff member's own address (see email_backend.js's `from`
  // override), not the single shared campaign sender.
  if (p === "/api/inbox/send" && req.method === "POST") {
    const { contactId, channel, subject, body, bodyHtml, fromUserId, quotedHtml, quotedMeta, mediaUrl, mediaUrls, footerTemplateId } = await readJsonBody(req);
    // getContactByIdFast, not a full readJson(CONTACTS_FILE, []).find() linear
    // scan over ~190MB just to grab this one contact -- same fix already
    // applied to this file's own internal-staff-email filter above, and to
    // contacts_backend.js's GET /api/contacts/:id; this endpoint was missed.
    // Confirmed as part of the Inbox chat panel's own send-lag complaint.
    const contact = getContactByIdFast(contactId);
    if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
    // mediaUrl (the chat panel's GIF picker) makes an otherwise-empty body
    // real and sendable -- a real MMS/picture message legitimately has no
    // text either. Every other send still needs real text.
    if (!mediaUrl && (!body || !body.trim())) return sendJson(res, 400, { error: "Message is required" });
    // Count Giphy GIFs sent, for the GIF tab's "Sent before" row.
    if (mediaUrl && /^https:\/\/media\d*\.giphy\.com\//.test(mediaUrl)) {
      try { const usage = readJson(GIF_USAGE_FILE, {}); const k = mediaUrl.split("?")[0]; usage[k] = { n: (usage[k]?.n || 0) + 1, last: new Date().toISOString() }; writeJson(GIF_USAGE_FILE, usage); } catch {}
    }
    // Sending "as" a teammate (compose panel's From dropdown, email only) --
    // admin only (enforced here too, not just by hiding the dropdown
    // client-side), and only trusts fromUserId enough to look up a REAL
    // other user record, never takes name/email straight from the request
    // body. SMS has no such dropdown, so fromUserId is always undefined
    // there and sender falls through to `me`, same as before this was
    // pulled out into sendInboxMessage.
    let sender = me;
    if (fromUserId && fromUserId !== me.id && isAdmin(me)) {
      const teamUsers = readJson(USERS_FILE, []);
      const other = teamUsers.find(u => u.id === fromUserId && !u.archived);
      if (other) sender = other;
    }
    // footerTemplateId: a footer picked for this send (Settings > FlipSide);
    // still the sender's own address, only the footer changes.
    if (footerTemplateId && typeof footerTemplateId === "string") sender = { ...sender, footerTemplateId };
    const result = await sendInboxMessage({ contact, channel, subject, body, bodyHtml: channel === "email" ? bodyHtml : undefined, sender, quotedHtml, quotedMeta, mediaUrl });
    if (result.ok) noteConversation(contact.id, "staff_reply");
    if (!result.ok) return sendJson(res, result.status, { error: result.reason });
    return sendJson(res, 200, { ok: true });
  }

  // Same body as /send, plus scheduledAt -- queues the message instead of
  // sending it now. Validated up front (contact/email-or-phone/channel)
  // the same way a live send is, so a bad schedule fails immediately
  // rather than silently sitting in the queue until the scheduler tries
  // and fails it hours or days later.
  if (p === "/api/inbox/schedule" && req.method === "POST") {
    const { contactId, channel, subject, body, fromUserId, quotedHtml, quotedMeta, scheduledAt, mediaUrl, mediaUrls } = await readJsonBody(req);
    if (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now()) return sendJson(res, 400, { error: "Pick a date and time in the future" });
    if (channel !== "email" && channel !== "sms") return sendJson(res, 400, { error: "channel must be 'email' or 'sms'" });
    // getContactByIdFast, not a full readJson(CONTACTS_FILE, []).find()
    // linear scan over ~190MB -- same fix already applied to /api/inbox/send
    // right above; this endpoint was missed.
    const contact = getContactByIdFast(contactId);
    if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
    if (!mediaUrl && !(Array.isArray(mediaUrls) && mediaUrls.length) && (!body || !body.trim())) return sendJson(res, 400, { error: "Message is required" });
    if (channel === "email" && !contact.email) return sendJson(res, 400, { error: "This contact has no email address" });
    if (channel === "sms" && !contact.phone) return sendJson(res, 400, { error: "This contact has no phone number" });
    if (fromUserId && fromUserId !== me.id && !isAdmin(me)) return sendJson(res, 403, { error: "Only admins can send as another teammate" });
    const record = {
      id: randomUUID(), contactId, channel, subject: subject || null, body,
      fromUserId: fromUserId || null, quotedHtml: quotedHtml || null, quotedMeta: quotedMeta || null, mediaUrl: mediaUrl || null, mediaUrls: Array.isArray(mediaUrls) && mediaUrls.length ? mediaUrls.slice(0, 20) : null,
      scheduledAt, status: "scheduled", sentAt: null, failReason: null,
      createdBy: me.id, createdAt: new Date().toISOString(),
    };
    appendJsonRecordFast(SCHEDULED_MESSAGES_FILE, record);
    return sendJson(res, 200, { ok: true, id: record.id, scheduledAt });
  }

  if (p === "/api/inbox/scheduled" && req.method === "GET") {
    const contactId = url.searchParams.get("contactId");
    if (!contactId) return sendJson(res, 400, { error: "contactId is required" });
    const items = readJson(SCHEDULED_MESSAGES_FILE, [])
      .filter(m => m.contactId === contactId && m.status === "scheduled")
      .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
    return sendJson(res, 200, { items });
  }

  const cancelScheduledMatch = p.match(/^\/api\/inbox\/scheduled\/([^/]+)\/cancel$/);
  if (cancelScheduledMatch && req.method === "POST") {
    const updated = updateJsonArrayRecordByField(SCHEDULED_MESSAGES_FILE, "id", cancelScheduledMatch[1], (m) => {
      if (m.status === "scheduled") m.status = "cancelled";
      return m;
    });
    if (!updated) return sendJson(res, 404, { error: "Not found" });
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/inbox" && req.method === "GET") {
    const tab = url.searchParams.get("tab") || "primary";
    // view: 'new' (default, not yet handled) | 'past' (marked done) | 'all'
    const view = url.searchParams.get("view") || "new";
    const calls = readJson(CALLS_FILE, []).map(c => ({ ...c, itemType: "call", at: c.createdAt, done: !!c.inboxDone }));
    const tasks = readJson(TASKS_FILE, []).map(t => ({ ...t, itemType: t.type, at: t.dueAt || t.createdAt }));

    // Bounded to the most recent INBOX_MESSAGE_LIMIT inbound messages
    // matching this tab/view instead of materializing every inbound
    // message ever received. Confirmed live: even after switching to a
    // bounded-memory SCAN (readJsonArrayFiltered), "direction === inbound"
    // alone still matched millions of records post-import and crashed the
    // server with a real OOM building that result array -- a bounded scan
    // isn't enough when the match set itself is unbounded; the RESULT also
    // has to be capped. topKJsonArray keeps only the K best (here: most
    // recent) matches in O(k) memory regardless of match count. The
    // channel/done filters are folded into the predicate here (rather than
    // applied after, like the old code did) so the top-K cut happens on
    // the CORRECT final candidate set -- otherwise capping at 1000 overall
    // inbound messages and THEN filtering by tab/view could throw away
    // matches that would have made the cut.
    const needsMessages = tab !== "calls" && tab !== "tasks" && tab !== "reminders";
    const channelFilter = tab === "emails" ? "email" : tab === "messages" ? "sms" : null;
    const doneFilter = view === "new" ? false : view === "past" ? true : null;
    const INBOX_MESSAGE_LIMIT = 1000;
    const inbound = needsMessages && MESSAGES_PG
      ? mdb.recentInboundMessages({ channel: channelFilter, done: doneFilter, limit: INBOX_MESSAGE_LIMIT })
          .map(m => ({ ...m, itemType: m.channel, at: m.createdAt, done: !!m.inboxDone }))
      : needsMessages
      ? topKJsonArray(
          MESSAGE_LOG_FILE,
          m => m.direction === "inbound" && (!channelFilter || m.channel === channelFilter) && (doneFilter === null || !!m.inboxDone === doneFilter),
          INBOX_MESSAGE_LIMIT,
          (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
        ).map(m => ({ ...m, itemType: m.channel, at: m.createdAt, done: !!m.inboxDone }))
      : [];

    let items;
    if (tab === "emails" || tab === "messages") items = inbound;
    else if (tab === "calls") items = calls;
    else if (tab === "tasks") items = tasks.filter(t => t.type === "task");
    else if (tab === "reminders") items = tasks.filter(t => t.type === "reminder");
    else items = [...inbound, ...calls, ...tasks]; // primary

    // Still needed even though `inbound` is pre-filtered by doneFilter --
    // calls/tasks were never pre-filtered, so this is a no-op for messages
    // and the real filter for everything else.
    if (view === "new") items = items.filter(i => !i.done);
    else if (view === "past") items = items.filter(i => i.done);

    const contactsById = getContactsMapByIds(items.map(i => i.contactId));
    items = items.map(i => withContact(i, contactsById)).sort((a, b) => new Date(b.at) - new Date(a.at));
    return sendJson(res, 200, { items });
  }

  // Bulk (or single, with a 1-item array) mark-done -- items come from the
  // inbox's mixed message/call/task stream, so this matches by id across
  // all three stores rather than requiring the caller to know which file
  // each id lives in.
  if (p === "/api/inbox/mark-done" && req.method === "POST") {
    const { ids, done } = await readJsonBody(req);
    if (!Array.isArray(ids) || !ids.length) return sendJson(res, 400, { error: "ids is required" });
    const idSet = new Set(ids);
    const value = done !== false;

    // contactId per id comes from the small id->contactId index (populated
    // by every logMessage() call), NOT from patching the main log --
    // updateJsonArrayRecordsByIds streams its READ of the target file, but
    // still rewrites the WHOLE thing every call (read the lot, write the
    // lot, rename). crm_message_log.json has grown past 12GB, and this ran
    // on every single mark-done -- i.e. every time anyone opened a
    // conversation with an unread message. Confirmed live (2026-09-05) as
    // a second, separate cause of the Inbox freezing hard on ordinary
    // clicking, after compliance_backend.js's own full-log read (a
    // different bug, same underlying mistake) was already fixed. The main
    // log itself is intentionally write-once-append-only now -- see
    // updateMessageStatusByProviderId's own comment -- so it was never
    // meant to be the one getting patched here in the first place.
    const touchedContacts = new Set(contactIdsForMessageIds(ids));
    for (const contactId of touchedContacts) {
      updateContactMessagesByIds(contactId, idSet, m => { m.inboxDone = value; });
      recomputeConversationSummary(contactId);
    }

    const calls = readJson(CALLS_FILE, []);
    let changed = false;
    calls.forEach(c => { if (idSet.has(c.id)) { c.inboxDone = value; changed = true; } });
    if (changed) writeJson(CALLS_FILE, calls);

    const tasks = readJson(TASKS_FILE, []);
    changed = false;
    tasks.forEach(t => { if (idSet.has(t.id)) { t.done = value; changed = true; } });
    if (changed) writeJson(TASKS_FILE, tasks);

    return sendJson(res, 200, { ok: true });
  }

  // Turns a Potential Contact (an unmatched message -- inbound OR outbound,
  // e.g. a self-test send with no contact behind it yet) into a real
  // contact, then backfills every prior unmatched message to/from that
  // same address so they immediately disappear from Potential Contacts and
  // show up correctly in the rest of the Inbox.
  if (p === "/api/inbox/confirm-potential" && req.method === "POST") {
    const { messageId, first, last } = await readJsonBody(req);
    if (!first) return sendJson(res, 400, { error: "first name is required" });
    const log = MESSAGES_PG ? null : readJson(MESSAGE_LOG_FILE, []);
    const row = MESSAGES_PG ? mdb.getMessageById(messageId) : log.find(m => m.id === messageId);
    if (!row) return sendJson(res, 404, { error: "Message not found" });
    // Which field is actually THEIR address depends on the row's own
    // direction -- from=them on an inbound message, but to=them on an
    // outbound one (the bug this replaced always read `.from`, which is
    // US on anything outbound, silently creating a contact with the wrong
    // address and -- since it never matched anything below -- leaving the
    // row "unmatched" forever, so confirming again looked like it "did
    // nothing" and just kept creating duplicate contacts).
    const theirAddress = row.direction === "inbound" ? row.from : row.to;
    const phone = row.channel === "sms" ? theirAddress : null;
    const email = row.channel === "email" ? theirAddress : null;

    // Same person can show up as TWO separate Potential Contacts rows (one
    // per channel -- an unmatched SMS row and an unmatched email row),
    // confirmed minutes apart. Without this check each confirm created its
    // own new contact instead of recognizing the other channel's contact
    // already exists, silently producing duplicates every time.
    let contact = findContactMatchDb(email, phone);
    let isNewContact = false;
    if (contact) {
      if (!contact.email && email) contact.email = email.toLowerCase();
      if (!contact.phone && phone) contact.phone = phone;
      contact.updatedAt = new Date().toISOString();
    } else {
      contact = {
        id: randomUUID(), type: "lead", accountName: "",
        first, last: last || "", email: (email || "").toLowerCase(), phone: phone || "",
        status: "", tags: [], listIds: [], customFields: {},
        source: "inbound_confirmed", ownerId: null, emailOptOut: false, smsOptOut: false,
        externalIds: { acContactId: null, closeLeadId: null },
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      isNewContact = true;
    }
    if (isNewContact) createContact(contact);
    else updateContactByField("id", contact.id, c => Object.assign(c, contact));
    // Without this, the real name/email/phone just entered here doesn't
    // reach the Inbox sidebar's SQLite snapshot until something else
    // happens to touch this contact -- same gap forms_backend.js/
    // scheduling_backend.js had.
    try { syncContactFields(contact.id, contact); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }

    let logChanged = false;
    const migrated = [];
    if (MESSAGES_PG) {
      // Every unmatched message to/from this address now belongs to the contact.
      const found = [...(phone ? mdb.getUnmatchedByDigits(digitsOnly(phone)) : []), ...(email ? mdb.getUnmatchedByEmail(email) : [])];
      const byId = new Map(found.map(m => [m.id, m]));
      mdb.assignMessagesToContact([...byId.keys()], contact.id);
      for (const m of byId.values()) migrated.push({ ...m, contactId: contact.id });
    } else if (phone) {
      const digits = digitsOnly(phone);
      log.forEach(m => { if (!m.contactId && digitsOnly(m.direction === "inbound" ? m.from : m.to) === digits) { m.contactId = contact.id; logChanged = true; migrated.push(m); } });
    }
    if (!MESSAGES_PG && email) {
      const lower = email.toLowerCase();
      log.forEach(m => { if (!m.contactId && (m.direction === "inbound" ? m.from : m.to)?.toLowerCase() === lower) { m.contactId = contact.id; logChanged = true; migrated.push(m); } });
    }
    if (logChanged) writeJson(MESSAGE_LOG_FILE, log);
    // These messages just went from "no contact" (no per-contact file, only
    // ever findable via a full log scan) to belonging to a real contact --
    // feed them into that contact's index now so the Inbox/contact-detail
    // views find them immediately instead of only after a full reindex.
    if (!MESSAGES_PG) migrated.forEach(m => appendContactMessage(m));
    if (migrated.length) recomputeConversationSummary(contact.id);
    migrated.forEach(m => removeConversationSummary(`unmatched:${m.channel}:${m.direction === "inbound" ? m.from : m.to}`));
    return sendJson(res, 200, { ok: true, contact });
  }

  if (p === "/api/calls" && req.method === "GET") {
    const rawCalls = readJson(CALLS_FILE, []);
    const contactsById = getContactsMapByIds(rawCalls.map(c => c.contactId));
    const calls = rawCalls.map(c => withContact(c, contactsById)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return sendJson(res, 200, { calls });
  }
  if (p === "/api/calls" && req.method === "POST") {
    const { contactId, direction, notes, duration } = await readJsonBody(req);
    const calls = readJson(CALLS_FILE, []);
    const call = { id: randomUUID(), contactId: contactId || null, direction: direction === "inbound" ? "inbound" : "outbound", notes: notes || "", duration: duration || 0, createdAt: new Date().toISOString(), createdBy: me.id };
    calls.push(call);
    writeJson(CALLS_FILE, calls);
    return sendJson(res, 200, { ok: true, call });
  }
  const callMatch = p.match(/^\/api\/calls\/([^/]+)$/);
  if (callMatch && req.method === "DELETE") {
    writeJson(CALLS_FILE, readJson(CALLS_FILE, []).filter(c => c.id !== callMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/tasks" && req.method === "GET") {
    const rawTasks = readJson(TASKS_FILE, []);
    const contactsById = getContactsMapByIds(rawTasks.map(t => t.contactId));
    const tasks = rawTasks.map(t => withContact(t, contactsById)).sort((a, b) => new Date(a.dueAt || a.createdAt) - new Date(b.dueAt || b.createdAt));
    return sendJson(res, 200, { tasks });
  }
  if (p === "/api/tasks" && req.method === "POST") {
    const { contactId, type, title, dueAt } = await readJsonBody(req);
    if (!title) return sendJson(res, 400, { error: "title is required" });
    const tasks = readJson(TASKS_FILE, []);
    const task = { id: randomUUID(), contactId: contactId || null, type: type === "reminder" ? "reminder" : "task", title, dueAt: dueAt || null, done: false, createdAt: new Date().toISOString(), createdBy: me.id };
    tasks.push(task);
    writeJson(TASKS_FILE, tasks);
    return sendJson(res, 200, { ok: true, task });
  }
  const taskMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch) {
    const tasks = readJson(TASKS_FILE, []);
    const task = tasks.find(t => t.id === taskMatch[1]);
    if (req.method === "PATCH") {
      if (!task) return sendJson(res, 404, { error: "Not found" });
      const body = await readJsonBody(req);
      if ("done" in body) task.done = !!body.done;
      if ("title" in body) task.title = body.title;
      if ("dueAt" in body) task.dueAt = body.dueAt;
      writeJson(TASKS_FILE, tasks);
      return sendJson(res, 200, { ok: true, task });
    }
    if (req.method === "DELETE") {
      writeJson(TASKS_FILE, tasks.filter(t => t.id !== taskMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  // Freeform contact notes -- same list/add/edit/delete shape as Tasks,
  // just no dueAt/done (a note isn't something you complete).
  if (p === "/api/notes" && req.method === "POST") {
    const { contactId, text } = await readJsonBody(req);
    if (!text) return sendJson(res, 400, { error: "text is required" });
    const notes = readJson(NOTES_FILE, []);
    const note = { id: randomUUID(), contactId: contactId || null, text, createdAt: new Date().toISOString(), createdBy: me.id };
    notes.push(note);
    writeJson(NOTES_FILE, notes);
    return sendJson(res, 200, { ok: true, note });
  }
  const noteMatch = p.match(/^\/api\/notes\/([^/]+)$/);
  if (noteMatch) {
    const notes = readJson(NOTES_FILE, []);
    const note = notes.find(n => n.id === noteMatch[1]);
    if (req.method === "PATCH") {
      if (!note) return sendJson(res, 404, { error: "Not found" });
      const { text } = await readJsonBody(req);
      if (text) note.text = text;
      writeJson(NOTES_FILE, notes);
      return sendJson(res, 200, { ok: true, note });
    }
    if (req.method === "DELETE") {
      writeJson(NOTES_FILE, notes.filter(n => n.id !== noteMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  return false;
}
