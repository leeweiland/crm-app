import twilio from "twilio";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin, USERS_FILE } from "./auth_backend.js";
import { getTwilioSettings, getPublicBaseUrl } from "./integrations_backend.js";
import { normalizePhoneToE164 } from "./sms_backend.js";
import { getContact } from "./email_backend.js";
import { logMessage, updateMessageById, getMessageBodyById } from "./message_log.js";

// Two ways to dial a contact's number, both from the Contacts/Inbox phone-icon
// popup (call-popup.js):
//   "Call From Personal Phone"  -- Twilio rings the staff member's own cell
//     first (calls/click-to-call below); once they pick up, Twilio bridges
//     them straight to the contact. Not recorded.
//   "Call From CRM (and record)" -- a browser call (Twilio Voice JS SDK,
//     no ringing phone involved) that bridges to the contact and records the
//     bridge automatically, uploading the finished recording to a Google
//     Drive folder (Settings > Twilio) via calls/voice-token +
//     webhooks/twilio/voice-outbound below.
// Both bridges log a "call" channel message once the contact leg actually
// ends (webhooks/twilio/call-ended, the <Dial>'s own `action` callback) --
// never at dial time, so a call nobody answered doesn't show as a fake
// conversation entry.

// { [dialCallSid]: { messageId, contactId } } -- bridges the two independent
// recording callbacks (call-ended, which creates the log row and knows the
// contact/duration, and call-recording, which arrives separately once Twilio
// finishes processing the audio and only carries the call sid) so the second
// one knows which message row to attach the finished recording link to. Tiny
// and self-cleaning (each entry is deleted the moment its recording lands, or
// left for the /admin/prune-stale-call-pending sweep otherwise) -- never grows
// unbounded the way message logs elsewhere in this app had to be guarded against.
const CALL_PENDING_FILE = "crm_call_recording_pending.json";

function twilioConfigured() {
  const t = getTwilioSettings();
  return !!(t.accountSid && t.authToken && t.fromNumber);
}
function voiceConfigured() {
  const t = getTwilioSettings();
  return !!(t.accountSid && t.authToken && t.apiKeySid && t.apiKeySecret && t.twimlAppSid);
}
const answeredCalls = new Map(); // browser-leg CallSid -> ms the dialed leg was answered
function getTwilioClient() {
  const t = getTwilioSettings();
  return twilio(t.accountSid, t.authToken);
}
// Calls go anywhere (Lee, 2026-11-27: international leads) -- any number
// with a country code. Which countries actually connect is Twilio's Voice
// Geo Permissions list (low-risk numbers on for the countries the leads come
// from; premium/high-risk prefixes stay off there). SMS stays US/Canada-only
// in sms_backend.js. A number saved without its country code ("07956...")
// still can't be dialed -- there's no country to attach it to.
function validDialTarget(rawPhone) {
  const to = normalizePhoneToE164(rawPhone);
  if (/^\+1\d{10}$/.test(to)) return to;
  if (/^\+[2-9]\d{6,14}$/.test(to)) return to;
  return null;
}
function xmlEscape(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function twimlResponse(res, inner) {
  res.writeHead(200, { "Content-Type": "text/xml" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`);
}
// Twilio posts every webhook below as application/x-www-form-urlencoded, not
// JSON -- readJsonBody (auth_backend.js) would just return {} for these.
// A request body can only be read once; every webhook route calls this
// exactly once, never readJsonBody too.
function readFormBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", d => raw += d);
    req.on("end", () => { try { resolve(Object.fromEntries(new URLSearchParams(raw))); } catch { resolve({}); } });
  });
}

// ── Google Drive upload (recordings) ────────────────────────────────────
// Same refresh-token account flows_backend.js's Sheets calls already use
// (GOOGLE_REFRESH_TOKEN_LW carries the full drive scope -- see that file's
// own getSheetsAccessToken, copied rather than imported for the same reason
// it gives: this is a separate deployment, not worth a shared module for one
// token refresh call).
let googleTokenCache = { token: null, exp: 0 };
export async function getGoogleAccessToken() {
  if (googleTokenCache.token && Date.now() < googleTokenCache.exp) return googleTokenCache.token;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN_LW, grant_type: "refresh_token",
    }),
  });
  const d = await r.json();
  if (!d.access_token) throw new Error("Google token refresh failed: " + JSON.stringify(d));
  googleTokenCache = { token: d.access_token, exp: Date.now() + Math.max(60, (d.expires_in || 3600) - 300) * 1000 };
  return d.access_token;
}
async function uploadRecordingToDrive(buffer, filename, folderId) {
  const accessToken = await getGoogleAccessToken();
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({ name: filename, parents: [folderId] })], { type: "application/json" }));
  form.append("file", new Blob([buffer], { type: "audio/mpeg" }));
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink", {
    method: "POST", headers: { Authorization: `Bearer ${accessToken}` }, body: form,
  });
  const d = await r.json();
  if (!r.ok) throw new Error("Drive upload failed: " + JSON.stringify(d));
  return { link: d.webViewLink, id: d.id };
}

// ── Voicemail vs a real person (Lee, 2026-11-27) ───────────────────────
// Twilio reports a call that voicemail picked up as "completed", same as a
// person. Instead of Twilio's answering-machine detection (which holds the
// line a few seconds after a real person says hello), the finished
// recording is transcribed and Claude decides: person, or voicemail
// greeting. Only short calls are checked -- a long call was a conversation.
const VOICEMAIL_CHECK_MAX_SECS = 120;
async function classifyCallTranscript(text) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return /leave (me )?a (message|voicemail)|after the (tone|beep)|not available|voice ?mail|mailbox|record your message|can'?t (come to|take) the phone/i.test(text) ? "voicemail" : "person";
  }
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-sonnet-5", max_tokens: 400,
      system: "You classify transcripts of outbound sales phone calls. Answer with exactly one word: VOICEMAIL if the other end was a voicemail/answering machine/carrier message (greeting, 'leave a message', 'the person you are calling is not available', mailbox full, beep -- even if the caller then left a message), PERSON if a live human answered and spoke, NONE if there's no real speech.",
      messages: [{ role: "user", content: `Transcript:\n${text.slice(0, 4000)}` }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  const d = await r.json().catch(() => ({}));
  // The reply can open with a thinking block; read the text block.
  const word = String((d.content || []).find(c => c.type === "text")?.text || "").toUpperCase();
  return /VOICEMAIL/.test(word) ? "voicemail" : /PERSON/.test(word) ? "person" : "unknown";
}
// Staff-only call summary (Lee, 2026-11-27): a few short lines a teammate
// can read in the chat panel instead of replaying the recording.
export async function summarizeCallTranscript(text, kind = "phone") {
  if (!process.env.ANTHROPIC_API_KEY || !text || text.split(/\s+/).length < 25) return "";
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-sonnet-5", max_tokens: 1200,
      system: (kind === "video" ? "You summarize recorded video calls between" : "You summarize recorded phone calls between") + " a fitness coaching business (Pacific Rim Athletics -- bodyweight strength/mobility coaching, online and in a gym) and a lead or client, for the sales/coaching staff. Write 3-6 short plain-text lines, each starting with '- ': who they are and their goal, pains/objections, what was offered or agreed (price, program, start date), and the next step with any date/time. Facts from the call only, no filler, no headings, no markdown besides the dashes. The transcript is one mixed track, so speakers aren't labeled -- infer who said what.",
      messages: [{ role: "user", content: `Call transcript:\n${text.slice(0, 60000)}` }],
    }),
    signal: AbortSignal.timeout(150000),
  });
  const d = await r.json().catch(() => ({}));
  const out = String((d.content || []).find(c => c.type === "text")?.text || "").trim().slice(0, 2000);
  // An API error (billing, overload...) used to give a silent empty summary for days (Dec 2026).
  if (!out) console.error("[calls_backend] call summary came back empty:", r.status, JSON.stringify(d.error || d.stop_reason || "").slice(0, 300));
  return out;
}

// One transcription per recording, shared by the voicemail check (short
// calls) and the summary (answered calls with real conversation).
async function analyzeCallRecording(messageId, mp3Buffer, recordingSecs) {
  try {
    if (!recordingSecs) return;
    const { transcribeAudioBuffer } = await import("./transcribe.js");
    const text = await transcribeAudioBuffer(mp3Buffer, "audio/mpeg");
    const answeredBy = !text ? "unknown" : recordingSecs <= VOICEMAIL_CHECK_MAX_SECS ? await classifyCallTranscript(text) : "person";
    const patch = { callAnsweredBy: answeredBy };
    if (answeredBy === "person") {
      try { const summary = await summarizeCallTranscript(text); if (summary) patch.callSummary = summary; }
      catch (e) { console.error("[calls_backend] call summary failed:", e.message); }
    }
    if (answeredBy === "voicemail") {
      const msg = getMessageBodyById(messageId);
      const secs = Number(msg?.callDuration) || recordingSecs;
      const staffFirst = (msg?.from || "").split(" ")[0];
      Object.assign(patch, {
        subject: `Voicemail${staffFirst ? ` -- ${staffFirst}` : ""}`,
        bodyPreview: `Voicemail · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`,
      });
    }
    updateMessageById(messageId, patch);
  } catch (e) {
    console.error("[calls_backend] call analysis failed:", e.message);
  }
}

// ── Call-ended / recording completion: shared by both bridge modes ─────
// `mode`/`contactId`/`fromUserId`/`record` travel as query params on the
// action/voiceUrl Twilio was given (never trusted for anything but logging
// and the recording-folder decision -- the actual dial target always came
// from OUR OWN earlier validated `to`, baked into that same TwiML, never
// re-read from Twilio's callback body).
function logCompletedCall({ contactId, fromUserId, to, direction, status, duration, dialCallSid, parentCallSid, recorded }) {
  const users = readJson(USERS_FILE, []);
  const staff = users.find(u => u.id === fromUserId);
  const secs = Math.max(0, Math.round(duration || 0));
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const label = { completed: "Outgoing call", "no-answer": "No answer", busy: "Line busy", failed: "Call failed", canceled: "Call canceled" }[status] || status;
  const row = logMessage({
    channel: "call", direction: direction || "outbound", contactId, sourceType: "crm_call", sourceId: fromUserId || null,
    to, from: staff ? `${staff.first} ${staff.last}`.trim() : null,
    subject: `${label}${staff ? ` -- ${staff.first}` : ""}`,
    body: recorded ? "Recording is processing..." : "",
    bodyPreview: status === "completed" ? `Outgoing call · ${clock}` : label,
    status: status === "completed" ? "sent" : "failed",
    failReason: status === "completed" ? null : label,
    // Phone-style call row in the thread (conversation-panel.js callBubbleHtml):
    // answered vs missed icon + m:ss length. Recording itself is only ever
    // served through /api/calls/recording/:id (logged-in staff only).
    extra: { callStatus: status, callDuration: secs, callRecorded: !!recorded },
  });
  // A <Dial record=...> recording arrives under the PARENT call's sid (the
  // browser/staff leg), not the dialed leg's -- confirmed against Twilio
  // 2026-11-27; keying only by DialCallSid meant no recording ever attached.
  // Both keys are kept so either shape matches.
  if (recorded && (parentCallSid || dialCallSid)) {
    const pending = readJson(CALL_PENDING_FILE, {});
    const entry = { messageId: row.id, contactId, staffName: staff ? `${staff.first || ""} ${staff.last || ""}`.trim() : "", at: Date.now() };
    if (parentCallSid) pending[parentCallSid] = entry;
    if (dialCallSid) pending[dialCallSid] = entry;
    writeJson(CALL_PENDING_FILE, pending);
  }
  return row;
}

export async function handleCallsRequest(req, res, url) {
  const p = url.pathname;

  // ── "Call From Personal Phone" -- ring me, then bridge to the contact ──
  if (p === "/api/calls/click-to-call" && req.method === "POST") {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    if (!twilioConfigured()) return sendJson(res, 400, { error: "Twilio isn't configured yet (Settings > Twilio)." });
    if (!me.personalPhone) return sendJson(res, 400, { error: "No personal phone on file for you -- an admin can add one in Settings > Team Users." });
    const myPhone = validDialTarget(me.personalPhone);
    if (!myPhone) return sendJson(res, 400, { error: "Your personal phone number on file doesn't look like a valid US number." });
    const { contactId, phone } = await readJsonBody(req);
    const to = validDialTarget(phone);
    if (!to) return sendJson(res, 400, { error: "That doesn't look like a valid US phone number." });
    const base = getPublicBaseUrl();
    if (!base) return sendJson(res, 400, { error: "Set a Public Base URL first (Settings > General) -- Twilio needs a real URL to call back." });
    const t = getTwilioSettings();
    const bridgeUrl = `${base}/api/webhooks/twilio/bridge-twiml?to=${encodeURIComponent(to)}&contactId=${encodeURIComponent(contactId || "")}&fromUserId=${encodeURIComponent(me.id)}`;
    try {
      const call = await getTwilioClient().calls.create({ to: myPhone, from: t.fromNumber, url: bridgeUrl });
      return sendJson(res, 200, { ok: true, callSid: call.sid });
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  // Twilio requests this once the STAFF MEMBER answers their ringing personal
  // phone (never before) -- bridges them straight to the contact. No
  // recording (see this file's own top comment on why only the CRM/browser
  // mode records).
  if (p === "/api/webhooks/twilio/bridge-twiml" && req.method === "POST") {
    const to = url.searchParams.get("to"), contactId = url.searchParams.get("contactId"), fromUserId = url.searchParams.get("fromUserId");
    const t = getTwilioSettings();
    const base = getPublicBaseUrl();
    const action = `${base}/api/webhooks/twilio/call-ended?mode=bridge&contactId=${encodeURIComponent(contactId)}&fromUserId=${encodeURIComponent(fromUserId)}`;
    return twimlResponse(res, `<Dial callerId="${xmlEscape(t.fromNumber)}" action="${xmlEscape(action)}"><Number>${xmlEscape(to)}</Number></Dial>`);
  }

  // ── "Call From CRM" -- browser Voice SDK Access Token ──────────────────
  if (p === "/api/calls/voice-token" && req.method === "POST") {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    if (!voiceConfigured()) return sendJson(res, 400, { error: "Voice calling isn't set up yet -- an admin needs to click \"Set Up Voice Calling\" in Settings > Twilio." });
    const t = getTwilioSettings();
    const AccessToken = twilio.jwt.AccessToken;
    const token = new AccessToken(t.accountSid, t.apiKeySid, t.apiKeySecret, { identity: me.id, ttl: 3600 });
    token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: t.twimlAppSid, incomingAllow: false }));
    return sendJson(res, 200, { token: token.toJwt() });
  }

  // Twilio requests this the instant the browser's Device.connect() fires --
  // the client leg is already "answered" (it's an active tab, not a ringing
  // phone), so this dials the contact immediately and records the bridge.
  // `To`/`ContactId`/`FromUserId` are the custom params call-popup.js passed
  // into connect({params}) -- re-validated here exactly like click-to-call's
  // own body, never trusted just because they came back from Twilio.
  if (p === "/api/webhooks/twilio/voice-outbound" && req.method === "POST") {
    const form = await readFormBody(req);
    const to = validDialTarget(form.To);
    const contactId = form.ContactId || "", fromUserId = form.FromUserId || "";
    if (!to) return twimlResponse(res, `<Say>Sorry, that number could not be dialed.</Say>`);
    const t = getTwilioSettings();
    const base = getPublicBaseUrl();
    const action = `${base}/api/webhooks/twilio/call-ended?mode=crm&record=1&contactId=${encodeURIComponent(contactId)}&fromUserId=${encodeURIComponent(fromUserId)}`;
    const recordingStatusCallback = `${base}/api/webhooks/twilio/call-recording`;
    // statusCallback "answered" on the <Number>: the moment the lead (or their
    // voicemail) really picks up. The Voice SDK's own "accept" fires on early
    // media while it's still ringing (Alexis 2026-12-22: the call screen said
    // answered and counted up through 27s of silent ringing).
    const answeredCb = `${base}/api/webhooks/twilio/dial-answered`;
    return twimlResponse(res, `<Dial callerId="${xmlEscape(t.fromNumber)}" answerOnBridge="true" record="record-from-answer" recordingStatusCallback="${xmlEscape(recordingStatusCallback)}" recordingStatusCallbackEvent="completed" action="${xmlEscape(action)}"><Number statusCallbackEvent="answered" statusCallback="${xmlEscape(answeredCb)}" statusCallbackMethod="POST">${xmlEscape(to)}</Number></Dial>`);
  }

  // The dialed leg was answered -- remembered (in memory, an hour) under the
  // browser leg's CallSid, which is what call-popup.js knows and asks about.
  if (p === "/api/webhooks/twilio/dial-answered" && req.method === "POST") {
    const form = await readFormBody(req);
    if (form.ParentCallSid) {
      answeredCalls.set(form.ParentCallSid, Date.now());
      for (const [sid, at] of answeredCalls) if (Date.now() - at > 3600e3) answeredCalls.delete(sid);
    }
    res.writeHead(204); res.end(); return true;
  }
  if (p === "/api/calls/answered" && req.method === "GET") {
    if (!getSessionUser(req)) return sendJson(res, 401, { error: "Not logged in" });
    const at = answeredCalls.get(url.searchParams.get("sid") || "");
    return sendJson(res, 200, { answered: !!at, at: at || null });
  }

  // Fires once the <Dial> to the contact (either mode) finishes, however it
  // ended -- the one place both modes log the actual "call" message.
  if (p === "/api/webhooks/twilio/call-ended" && req.method === "POST") {
    const form = await readFormBody(req);
    const contactId = url.searchParams.get("contactId") || null;
    const fromUserId = url.searchParams.get("fromUserId") || null;
    const recorded = url.searchParams.get("record") === "1" && form.DialCallStatus === "completed";
    logCompletedCall({
      contactId, fromUserId, to: form.To || form.Called || null, direction: "outbound",
      status: form.DialCallStatus || "failed", duration: Number(form.DialCallDuration) || 0,
      dialCallSid: form.DialCallSid, parentCallSid: form.CallSid, recorded,
    });
    return twimlResponse(res, "");
  }

  // Fires separately, once Twilio finishes PROCESSING the audio (after the
  // call itself already ended and was logged above) -- downloads it and
  // uploads it to the configured Drive folder, then attaches the link to
  // the message row call-ended already created (matched by CallSid, which
  // for a <Dial>'s recording is the CHILD call -- the same id call-ended
  // received as DialCallSid).
  if (p === "/api/webhooks/twilio/call-recording" && req.method === "POST") {
    const form = await readFormBody(req);
    res.writeHead(200, { "Content-Type": "text/xml" }); res.end("<Response></Response>"); // ack immediately -- the upload below can take several seconds
    if (form.RecordingStatus !== "completed" || !form.RecordingUrl) return true;
    let entry = readJson(CALL_PENDING_FILE, {})[form.CallSid];
    (async () => {
      try {
        // The recording can land before call-ended has logged the row.
        if (!entry) { await new Promise(ok => setTimeout(ok, 8000)); entry = readJson(CALL_PENDING_FILE, {})[form.CallSid]; }
        const t = getTwilioSettings();
        const auth = Buffer.from(`${t.accountSid}:${t.authToken}`).toString("base64");
        const audio = await fetch(`${form.RecordingUrl}.mp3`, { headers: { Authorization: `Basic ${auth}` } });
        const buffer = Buffer.from(await audio.arrayBuffer());
        // Named "<Contact First Last>, <Staff First Last> Enrollment Call"
        // (Lee, 2026-12-07) -- was call-<iso>-<sid>.mp3.
        const c = entry?.contactId ? getContact(entry.contactId) : null;
        const who = c ? (`${c.first || c.firstName || ""} ${c.last || c.lastName || ""}`.trim() || c.phone || c.email || "") : "";
        const filename = who ? `${who}${entry?.staffName ? `, ${entry.staffName}` : ""} Enrollment Call.mp3`.replace(/[\\/:*?"<>|]/g, "-") : `call-${new Date().toISOString().replace(/[:.]/g, "-")}-${form.CallSid}.mp3`;
        const up = t.recordingsFolderId ? await uploadRecordingToDrive(buffer, filename, t.recordingsFolderId) : null;
        if (entry) {
          updateMessageById(entry.messageId, up
            ? { body: `Recording: ${up.link}`, recordingDriveId: up.id, recordingDuration: Number(form.RecordingDuration) || null }
            : { body: "Recording finished but no Drive folder is set (Settings > Twilio)." });
          const pending = readJson(CALL_PENDING_FILE, {});
          for (const [k, v] of Object.entries(pending)) if (v.messageId === entry.messageId) delete pending[k];
          writeJson(CALL_PENDING_FILE, pending);
          await analyzeCallRecording(entry.messageId, buffer, Number(form.RecordingDuration) || 0);
        }
      } catch (e) {
        console.error("[calls_backend] recording upload failed:", e.message);
        if (entry) updateMessageById(entry.messageId, { body: `Recording finished but the Drive upload failed: ${e.message}` });
      }
    })();
    return true;
  }

  // A call's recording, streamed from Drive through the CRM so only a
  // logged-in CRM user (staff) can ever play it -- the Drive file itself
  // stays private to the account that owns the folder (Alexis can't open
  // Lee's Drive link directly; this works for every staff login).
  const recM = p.match(/^\/api\/calls\/recording\/([\w-]+)$/);
  if (recM && req.method === "GET") {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    const msg = getMessageBodyById(recM[1]);
    if (!msg || msg.channel !== "call") return sendJson(res, 404, { error: "No such call" });
    const fileId = msg.recordingDriveId || (/\/file\/d\/([\w-]+)/.exec(msg.body || "") || [])[1];
    if (!fileId) return sendJson(res, 404, { error: "No recording for this call yet" });
    try {
      const token = await getGoogleAccessToken();
      const headers = { Authorization: `Bearer ${token}` };
      if (req.headers.range) headers.Range = req.headers.range;
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers });
      if (!r.ok && r.status !== 206) return sendJson(res, 502, { error: `Drive returned ${r.status}` });
      const out = { "Content-Type": msg.recordingMime || "audio/mpeg", "Cache-Control": "private, max-age=3600", "Accept-Ranges": "bytes" };
      for (const h of ["content-length", "content-range"]) { const v = r.headers.get(h); if (v) out[h] = v; }
      res.writeHead(r.status, out);
      const reader = r.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(value)) await new Promise(ok => res.once("drain", ok)); }
      res.end();
    } catch (e) {
      if (!res.headersSent) return sendJson(res, 502, { error: e.message });
      res.end();
    }
    return true;
  }

  // "Are the two things call-popup.js needs (voice for the browser, a
  // personal phone for the bridge) ready?" -- read by that popup so it can
  // grey out/hide whichever half isn't configured instead of a call failing
  // silently after the click.
  if (p === "/api/calls/config" && req.method === "GET") {
    const me = getSessionUser(req);
    if (!me) return sendJson(res, 401, { error: "Not logged in" });
    return sendJson(res, 200, { personalPhoneConfigured: !!me.personalPhone, voiceConfigured: voiceConfigured(), myIdentity: me.id });
  }

  return false;
}
