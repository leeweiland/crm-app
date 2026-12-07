// ── CRM Zoom (Lee, 2026-12-06) ─────────────────────────────────────────
// Our own video-call rooms for sales calls, so a lead gets a familiar-looking
// link (https://flipside.pacificrimathletics.com/<10-digit code>) instead of a
// Zoom link. Video runs on the same Daily.co account the student app's
// in-app calls use (DAILY_API_KEY); this module only mints rooms/tokens.
//
// One room CODE per contact + staff member, kept forever, so a link sent
// yesterday still works today. The Daily room behind it is short-lived and
// swapped for a fresh one when it's close to expiring (never mid-call).
//
// Host vs guest: the CRM "CRM Zoom" button opens the host link, which
// carries a 12-hour host token (?host=...) -- the zoome subdomain never sees
// the CRM's login cookie. The host joins with an is_owner Daily token and
// their page starts the cloud recording once a second person is in.
//
// After the call: every finished Daily recording is downloaded, uploaded to
// the same Drive folder as the phone-call recordings (Settings > Twilio >
// recordings folder = the sales call folder), transcribed, summarized
// (calls_backend.js's summarizeCallTranscript), and attached to a "call" row
// on the contact's thread (sourceType crm_call, callKind "zoome") -- the
// same row shape as a recorded CRM phone call, so the Inbox thread, staff
// activity and the recording player all treat it the same. The summary is
// also written next to the video in Drive as a Google Doc.
import { randomUUID, randomInt, randomBytes } from "crypto";
import { createWriteStream, createReadStream, statSync, unlinkSync, readFileSync } from "fs";
import { request as httpsRequest } from "https";
import { tmpdir } from "os";
import { join } from "path";
import { pipeline } from "stream/promises";
import { Readable } from "stream";
import { execFile } from "child_process";
import ffmpegPath from "ffmpeg-static";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, USERS_FILE } from "./auth_backend.js";
import { getTwilioSettings } from "./integrations_backend.js";
import { getContact } from "./email_backend.js";
import { logMessage, updateMessageById } from "./message_log.js";
import { getGoogleAccessToken, summarizeCallTranscript } from "./calls_backend.js";

const ROOMS_FILE = "crm_zoome_rooms.json";
export const ZOOME_HOST = "flipside.pacificrimathletics.com";
const DAILY_API_BASE = "https://api.daily.co/v1";
const ROOM_LIFE_S = 8 * 3600;          // a Daily room lives 8h...
const ROOM_ROLL_BEFORE_S = 4 * 3600;   // ...and is replaced once under 4h are left (only between calls)
const HOST_TOKEN_MS = 12 * 3600 * 1000;
const SESSION_MAX_MS = 4 * 3600 * 1000;

export function zoomeUrl(code) { return `https://${ZOOME_HOST}/${code}`; }

async function daily(path, method = "GET", body) {
  if (!process.env.DAILY_API_KEY) throw new Error("CRM Zoom isn't set up (no DAILY_API_KEY)");
  const r = await fetch(DAILY_API_BASE + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.DAILY_API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Daily ${method} ${path}: ${r.status} ${JSON.stringify(d).slice(0, 300)}`);
  return d;
}

const readRooms = () => readJson(ROOMS_FILE, []);
function updateRoom(code, fn) {
  const rooms = readRooms();
  const room = rooms.find(r => r.code === code);
  if (!room) return null;
  fn(room);
  writeJson(ROOMS_FILE, rooms);
  return room;
}
const staffName = (u) => u ? `${u.first || ""} ${u.last || ""}`.trim() : "";
const contactName = (c) => c ? (`${c.first || c.firstName || ""} ${c.last || c.lastName || ""}`.trim() || c.email || c.phone || "") : "";
const contactFirst = (c) => c ? String(c.first || c.firstName || "").trim() : "";

function newCode(rooms) {
  for (;;) {
    const code = String(randomInt(1, 10)) + String(randomInt(0, 1e9)).padStart(9, "0");
    if (!rooms.some(r => r.code === code)) return code;
  }
}

// The room for this contact + staff member (created once, then reused).
export function ensureRoom(contactId, hostUserId) {
  const rooms = readRooms();
  let room = rooms.find(r => r.contactId === contactId && r.hostUserId === hostUserId);
  if (!room) {
    room = { code: newCode(rooms), contactId, hostUserId, createdAt: new Date().toISOString(), dailyRoomNames: [], sessions: [], archivedRecordingIds: [], hostTokens: {} };
    rooms.push(room);
    writeJson(ROOMS_FILE, rooms);
  }
  return room;
}
function issueHostToken(code) {
  const tok = randomBytes(18).toString("base64url");
  updateRoom(code, (room) => {
    const now = Date.now();
    room.hostTokens = Object.fromEntries(Object.entries(room.hostTokens || {}).filter(([, exp]) => exp > now));
    room.hostTokens[tok] = now + HOST_TOKEN_MS;
  });
  return tok;
}
function isHost(req, room, hostToken) {
  const me = getSessionUser(req);
  if (me && me.id === room.hostUserId) return me;
  if (hostToken && (room.hostTokens || {})[hostToken] > Date.now()) return readJson(USERS_FILE, []).find(u => u.id === room.hostUserId) || null;
  return null;
}
const openSession = (room) => (room.sessions || []).find(s => !s.endedAt);

// A live Daily room for this code: the current one, or a fresh one when it
// has under ROOM_ROLL_BEFORE_S left and nobody's mid-call in it.
async function liveDailyRoom(code) {
  const room = readRooms().find(r => r.code === code);
  const now = Math.floor(Date.now() / 1000);
  if (room.dailyRoomName && room.dailyExp - now > ROOM_ROLL_BEFORE_S) return room;
  if (room.dailyRoomName && openSession(room) && room.dailyExp - now > 300) return room;
  const name = `zoome-${code}-${Date.now().toString(36)}`;
  const exp = now + ROOM_LIFE_S;
  const d = await daily("/rooms", "POST", {
    name, privacy: "private",
    properties: { exp, eject_at_room_exp: true, enable_chat: true, enable_screenshare: true, enable_recording: "cloud", enable_prejoin_ui: false },
  });
  return updateRoom(code, (r) => {
    r.dailyRoomName = name; r.dailyRoomUrl = d.url; r.dailyExp = exp;
    r.dailyRoomNames = [...new Set([...(r.dailyRoomNames || []), name])];
  });
}

// ── Call ended -> CRM thread row ────────────────────────────────────────
function logZoomeSession(room, session) {
  const users = readJson(USERS_FILE, []);
  const host = users.find(u => u.id === room.hostUserId);
  const secs = Math.max(0, Math.round((new Date(session.endedAt) - new Date(session.startedAt)) / 1000));
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const contact = getContact(room.contactId);
  const row = logMessage({
    channel: "call", direction: "outbound", contactId: room.contactId, sourceType: "crm_call", sourceId: room.hostUserId,
    to: contact?.email || contact?.phone || null, from: staffName(host) || null,
    subject: `FlipSide${host ? ` -- ${host.first}` : ""}`,
    body: "Recording is processing...",
    bodyPreview: `FlipSide · ${clock}`,
    status: "sent",
    extra: { callKind: "zoome", callStatus: "completed", callDuration: secs, callRecorded: true, zoomeCode: room.code },
  });
  return row.id;
}
function endSession(code, endedAt) {
  let logged = null;
  updateRoom(code, (room) => {
    const s = openSession(room);
    if (!s) return;
    s.endedAt = endedAt || new Date().toISOString();
    if (!s.messageId) { try { s.messageId = logZoomeSession(room, s); logged = s.messageId; } catch (e) { console.error("[zoome] log failed:", e.message); } }
  });
  if (logged) setTimeout(() => sweepRecordings(code).catch(e => console.error("[zoome] sweep:", e.message)), 60 * 1000);
  return logged;
}

// ── Recordings -> Drive (sales call folder) + summary ──────────────────
function driveResumableUpload(filePath, name, mimeType, folderId, token) {
  return new Promise(async (resolve, reject) => {
    try {
      const size = statSync(filePath).size;
      const init = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,webViewLink", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mimeType, "X-Upload-Content-Length": String(size) },
        body: JSON.stringify({ name, parents: [folderId] }),
      });
      const loc = init.headers.get("location");
      if (!init.ok || !loc) throw new Error(`Drive upload init ${init.status}: ${(await init.text()).slice(0, 200)}`);
      const req = httpsRequest(loc, { method: "PUT", headers: { "Content-Type": mimeType, "Content-Length": size } }, (res) => {
        let raw = ""; res.on("data", c => raw += c);
        res.on("end", () => { try { const d = JSON.parse(raw); if (res.statusCode >= 300) return reject(new Error(`Drive upload ${res.statusCode}: ${raw.slice(0, 200)}`)); resolve({ id: d.id, link: d.webViewLink }); } catch (e) { reject(e); } });
      });
      req.on("error", reject);
      createReadStream(filePath).pipe(req);
    } catch (e) { reject(e); }
  });
}
async function driveSummaryDoc(name, text, folderId, token) {
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({ name, parents: [folderId], mimeType: "application/vnd.google-apps.document" })], { type: "application/json" }));
  form.append("file", new Blob([text], { type: "text/plain" }));
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Drive summary doc failed: " + JSON.stringify(d).slice(0, 200));
  return d;
}
const ffmpeg = (args) => new Promise((ok, bad) => execFile(ffmpegPath, args, { timeout: 15 * 60 * 1000 }, (err) => err ? bad(err) : ok()));
function akStamp(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Anchorage", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}.${p.minute}${p.dayPeriod}`;
}

const sweeping = new Set();
async function sweepRecordings(code) {
  if (sweeping.has(code)) return;
  sweeping.add(code);
  try {
    const room = readRooms().find(r => r.code === code);
    if (!room) return;
    for (const roomName of room.dailyRoomNames || []) {
      const list = (await daily(`/recordings?room_name=${encodeURIComponent(roomName)}`)).data || [];
      for (const rec of list) {
        if (rec.status !== "finished") continue;
        if ((readRooms().find(r => r.code === code)?.archivedRecordingIds || []).includes(rec.id)) continue;
        await archiveRecording(code, rec);
      }
    }
  } finally { sweeping.delete(code); }
}
async function archiveRecording(code, rec) {
  const room = readRooms().find(r => r.code === code);
  const recStartMs = (rec.start_ts || 0) * 1000;
  const durationS = Math.round(rec.duration || 0);
  // The session this recording belongs to (closest start), else log one now.
  let session = (room.sessions || []).filter(s => s.endedAt).sort((a, b) => Math.abs(new Date(a.startedAt) - recStartMs) - Math.abs(new Date(b.startedAt) - recStartMs))[0];
  if (!session || Math.abs(new Date(session.startedAt) - recStartMs) > 6 * 3600 * 1000) {
    const s = { startedAt: new Date(recStartMs || Date.now()).toISOString(), endedAt: new Date((recStartMs || Date.now()) + durationS * 1000).toISOString(), fromRecording: true };
    s.messageId = logZoomeSession(room, s);
    updateRoom(code, r => { r.sessions = [...(r.sessions || []), s]; });
    session = s;
  }
  const messageId = session.messageId;
  const contact = getContact(room.contactId);
  const users = readJson(USERS_FILE, []);
  const host = users.find(u => u.id === room.hostUserId);
  const folderId = getTwilioSettings().recordingsFolderId;
  // "<Contact First Last>, <Host First Last> Enrollment Call" (Lee, 2026-12-07), same as phone recordings.
  const base = `${contactName(contact) || "Lead"}${host ? `, ${`${host.first || ""} ${host.last || ""}`.trim()}` : ""} Enrollment Call`.replace(/[\\/:*?"<>|]/g, "-");
  const tmpVideo = join(tmpdir(), `zoome-${rec.id}.mp4`), tmpAudio = join(tmpdir(), `zoome-${rec.id}.mp3`);
  try {
    if (!folderId) { if (messageId) updateMessageById(messageId, { body: "Recording finished but no Drive folder is set (Settings > Twilio)." }); return; }
    const link = (await daily(`/recordings/${rec.id}/access-link`)).download_link;
    const dl = await fetch(link);
    if (!dl.ok || !dl.body) throw new Error(`Daily download ${dl.status}`);
    await pipeline(Readable.fromWeb(dl.body), createWriteStream(tmpVideo));
    const token = await getGoogleAccessToken();
    const up = await driveResumableUpload(tmpVideo, base + ".mp4", "video/mp4", folderId, token);
    updateRoom(code, r => { r.archivedRecordingIds = [...new Set([...(r.archivedRecordingIds || []), rec.id])]; });
    if (messageId) updateMessageById(messageId, { body: `Recording: ${up.link}`, recordingDriveId: up.id, recordingMime: "video/mp4", recordingDuration: durationS || null });
    console.log(`[zoome] archived ${rec.id} (${code}) -> Drive ${up.id}`);
    daily(`/recordings/${rec.id}`, "DELETE").catch(() => {});

    // Transcript -> summary (row + Doc next to the video)
    let summary = "";
    try {
      await ffmpeg(["-y", "-i", tmpVideo, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", tmpAudio]);
      if (statSync(tmpAudio).size <= 24 * 1024 * 1024) {
        const { transcribeAudioBuffer } = await import("./transcribe.js");
        const text = await transcribeAudioBuffer(readFileSync(tmpAudio), "audio/mpeg");
        summary = await summarizeCallTranscript(text, "video");
      } else console.error(`[zoome] ${rec.id}: audio over 24MB, no summary`);
    } catch (e) { console.error("[zoome] summary failed:", e.message); }
    if (messageId) updateMessageById(messageId, summary ? { callSummary: summary, callAnsweredBy: "person" } : { callAnsweredBy: "person" });
    if (summary) {
      try {
        await fetch(`https://www.googleapis.com/drive/v3/files/${up.id}?supportsAllDrives=true`, { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ description: summary }) });
        await driveSummaryDoc(base + " - Summary", `${base}\nVideo: ${up.link}\n\n${summary}\n`, folderId, token);
      } catch (e) { console.error("[zoome] summary doc failed:", e.message); }
    }
  } catch (e) {
    console.error("[zoome] archive failed:", rec.id, e.message);
    if (messageId) updateMessageById(messageId, { body: `Recording finished but the Drive upload failed: ${e.message}` });
  } finally {
    for (const f of [tmpVideo, tmpAudio]) { try { unlinkSync(f); } catch {} }
  }
}

// Every 3 min: close calls whose host page vanished (tab closed, phone
// died) once the Daily room is empty, and pick up finished recordings for
// anything that had a call in the last 3 days.
async function tick() {
  if (!process.env.DAILY_API_KEY) return;
  const now = Date.now();
  for (const room of readRooms()) {
    const s = openSession(room);
    if (s && room.dailyRoomName) {
      try {
        const pres = await daily(`/rooms/${encodeURIComponent(room.dailyRoomName)}/presence`);
        const empty = !(pres.total_count > 0);
        if (empty && now - (s.lastSeenAt || new Date(s.startedAt).getTime()) > 2 * 60 * 1000) endSession(room.code, new Date(s.lastSeenAt || now).toISOString());
        else if (!empty) updateRoom(room.code, r => { const o = openSession(r); if (o) o.lastSeenAt = now; });
        if (now - new Date(s.startedAt).getTime() > SESSION_MAX_MS) endSession(room.code);
      } catch (e) { console.error("[zoome] presence:", e.message); }
    }
    const recent = (room.sessions || []).some(x => x.endedAt && now - new Date(x.endedAt).getTime() < 3 * 86400 * 1000);
    if (recent) await sweepRecordings(room.code).catch(e => console.error("[zoome] sweep:", e.message));
  }
}
export function startZoomeTicks() {
  setTimeout(() => tick().catch(() => {}), 90 * 1000);
  setInterval(() => tick().catch(e => console.error("[zoome] tick:", e.message)), 3 * 60 * 1000);
}

// ── Routes ───────────────────────────────────────────────────────────────
// Settings > FlipSide (Lee, 2026-12-06): the texts/emails "Send FlipSide"
// sends (FlipSide link, or the staff member's own Zoom link), and which
// email footer goes on them. Emails always go out from the sending staff
// member's own address (their Gmail if connected, else SES as them).
const FLIPSIDE_SETTINGS_FILE = "crm_flipside_settings.json";
const FLIPSIDE_DEFAULTS = {
  flipsideSms: "Hey, this is {me} from Pacific Rim Athletics, here's the link for our meeting today: {link}\n\nIt opens right in your browser, no app needed. See you soon!",
  flipsideEmailSubject: "Link for our meeting today",
  flipsideEmailBody: "Hey {first}, this is {me} from Pacific Rim Athletics, here's the link for our meeting today: {link}\n\nIt opens right in your browser, no app needed. See you soon!",
  zoomSms: "Hey, this is {me} from Pacific Rim Athletics, here's the Zoom link for our meeting today: {link}\n\nSee you soon!",
  zoomEmailSubject: "Zoom link for our meeting today",
  zoomEmailBody: "Hey {first}, this is {me} from Pacific Rim Athletics, here's the Zoom link for our meeting today: {link}\n\nSee you soon!",
  footerTemplateId: "", // "" = the sending staff member's own footer
};
export function getFlipsideSettings() { return { ...FLIPSIDE_DEFAULTS, ...readJson(FLIPSIDE_SETTINGS_FILE, {}) }; }

export async function handleZoomeRequest(req, res, url) {
  const p = url.pathname;

  if (p === "/api/flipside/settings" && (req.method === "GET" || req.method === "PUT")) {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    if (req.method === "GET") return sendJson(res, 200, { settings: getFlipsideSettings(), defaults: FLIPSIDE_DEFAULTS, canEdit: me.role === "admin", host: ZOOME_HOST });
    if (me.role !== "admin") return sendJson(res, 403, { error: "Admins only" });
    const body = await readJsonBody(req);
    const next = getFlipsideSettings();
    for (const k of Object.keys(FLIPSIDE_DEFAULTS)) if (typeof body[k] === "string") next[k] = body[k].slice(0, 4000);
    writeJson(FLIPSIDE_SETTINGS_FILE, next);
    return sendJson(res, 200, { settings: next });
  }

  // CRM: the room for this contact (host link + guest link)
  if (p === "/api/zoome/room" && req.method === "POST") {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    const { contactId } = await readJsonBody(req);
    if (!contactId || !getContact(contactId)) return sendJson(res, 404, { error: "No such contact" });
    const room = ensureRoom(contactId, me.id);
    const tok = issueHostToken(room.code);
    return sendJson(res, 200, { code: room.code, url: zoomeUrl(room.code), hostUrl: `${zoomeUrl(room.code)}?host=${tok}` });
  }

  const m = p.match(/^\/api\/zoome\/meeting\/(\d{10})(\/join|\/event)?$/);
  if (!m) return false;
  const code = m[1];
  const room = readRooms().find(r => r.code === code);
  if (!room) return sendJson(res, 404, { error: "This meeting link isn't valid." });
  const users = readJson(USERS_FILE, []);
  const hostUser = users.find(u => u.id === room.hostUserId);

  // Public: what the join screen shows
  if (!m[2] && req.method === "GET") {
    const host = isHost(req, room, url.searchParams.get("host"));
    const contact = getContact(room.contactId);
    return sendJson(res, 200, {
      code, isHost: !!host, hostName: hostUser ? hostUser.first : "Pacific Rim Athletics",
      defaultName: host ? staffName(host) : contactFirst(contact), live: !!openSession(room),
    });
  }

  // Public: Daily room + token for this person
  if (m[2] === "/join" && req.method === "POST") {
    const body = await readJsonBody(req);
    const host = isHost(req, room, body.host);
    const name = String(body.name || "").trim().slice(0, 60) || (host ? staffName(host) : "Guest");
    try {
      const live = await liveDailyRoom(code);
      const exp = Math.min(live.dailyExp, Math.floor(Date.now() / 1000) + 6 * 3600);
      const t = await daily("/meeting-tokens", "POST", { properties: { room_name: live.dailyRoomName, user_name: name, user_id: host ? `host-${host.id}` : `guest-${randomUUID().slice(0, 8)}`, is_owner: !!host, exp } });
      return sendJson(res, 200, { roomUrl: live.dailyRoomUrl, token: t.token, isHost: !!host });
    } catch (e) {
      console.error("[zoome] join failed:", e.message);
      return sendJson(res, 502, { error: "Couldn't open the meeting. Try again in a moment." });
    }
  }

  // Host page: a second person joined (started) / the host left (ended)
  if (m[2] === "/event" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!isHost(req, room, body.host)) return sendJson(res, 403, { error: "Host only" });
    if (body.type === "started") {
      updateRoom(code, r => { if (!openSession(r)) r.sessions = [...(r.sessions || []), { id: randomUUID(), startedAt: new Date().toISOString(), lastSeenAt: Date.now() }]; });
    } else if (body.type === "ended") {
      endSession(code);
    } else if (body.type === "alive") {
      updateRoom(code, r => { const o = openSession(r); if (o) o.lastSeenAt = Date.now(); });
    }
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}
