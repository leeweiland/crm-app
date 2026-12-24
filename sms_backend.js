import { noteConversation } from "./reply_pause.js";
import { randomUUID } from "crypto";
import twilio from "twilio";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { getContactById, findContactByPhoneDigits } from "./contacts_db.js";
import { logMessage, updateMessageStatusByProviderId } from "./message_log.js";
import { getBackgroundWorker } from "./background_worker_handle.js";
import { getSmsWorker } from "./sms_worker_handle.js";
import { checkConversionGoal, handleSmsReply } from "./workflows_backend.js";
import { getTwilioSettings, getPublicBaseUrl } from "./integrations_backend.js";
import { recheckStopStatus, checkAutoTriggers } from "./compliance_backend.js";
import { pushInboundSms } from "./crm_push.js";
import { maybeCoverInboundReply } from "./ai_coverage_backend.js";
import { recordSendTiming } from "./send_timing.js";

export const SMS_TEMPLATES_FILE = "crm_sms_templates.json";

function twilioConfigured() {
  const t = getTwilioSettings();
  return !!(t.accountSid && t.authToken && t.fromNumber);
}
function getTwilioClient() {
  const t = getTwilioSettings();
  if (!twilioConfigured()) return null;
  return twilio(t.accountSid, t.authToken);
}

// Contact phone numbers in this CRM are stored in whatever format they
// arrived in (bulk imports, manual entry, form submits) -- confirmed live,
// ~68% of contacts have no "+" prefix at all. Twilio requires E.164
// ("to" must start with "+" and a country code) and rejects anything else
// outright, so an unformatted number failed every time regardless of
// whether the number itself was actually valid/reachable. Assumes NANP
// (+1) for bare 10-digit numbers and 11-digit numbers already starting
// with "1" -- matching the same US-centric assumption findContactByPhone
// below already makes when matching by last-10-digits. A number that's
// already "+"-prefixed is trusted as-is and passed through untouched.
// Confirmed live (2026-09-05): blindly treating every bare 10-digit number
// as NANP silently broke real international leads. This "Online" program
// has real UK/Australian/etc. clients, and their local-format mobile
// numbers (e.g. Australia's 04XXXXXXXX) are ALSO exactly 10 digits --
// gaining a false "+1" turned them into something that still matched the
// international_number_blocked check's own /^\+1\d{10}$/ shape, so instead
// of being cleanly recognized as international they looked like a normal
// (if undeliverable) US number, silently burned real Twilio attempts and
// retries, and ended up permanently stuck "errored" -- the lead never
// getting a real send attempt OR a clean, honest "this is international"
// skip. Every valid NANP area code AND exchange code starts 2-9 (a real
// rule of the numbering plan, never 0 or 1), so a bare 10-digit number
// starting with 0 or 1 cannot actually be NANP -- falls through to the
// generic "+"+digits branch instead, which correctly fails the +1-only
// check below and gets skipped as international instead of misfired at
// Twilio as if it were domestic.
export function normalizePhoneToE164(phone) {
  const raw = String(phone || "").trim();
  // "+"-prefixed numbers keep their country code but lose display formatting
  // ("+1 719-477-3473" -> "+17194773473"); 11,970 contacts were stored that
  // way and every text to them failed the +1\d{10} check as "international".
  if (raw.startsWith("+")) return "+" + raw.slice(1).replace(/\D/g, "");
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10 && /^[2-9]/.test(digits)) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  // A leading 0 is a national trunk prefix, not part of an international
  // number -- "+" + "07956650003" is never a real number (no country to
  // attach it to here, phone_util.js does that at capture time), so leave
  // it as-is for Twilio to reject rather than mangle it into a wrong one.
  if (digits.startsWith("0")) return raw;
  return digits ? "+" + digits : raw;
}

// NANP (the +1 country code) isn't exclusively US/Canada -- several
// Caribbean nations and Bermuda share it, so a real foreign number in one
// of these area codes passes the "+1 plus 10 digits" shape check exactly
// like a real US number, even though this account's Twilio geo-permissions
// still can't reach it. Confirmed live (2026-09-06): a real Trinidad (868)
// lead sat "errored" after retries for this exact reason -- structurally
// indistinguishable from domestic, so it skipped the international check
// entirely and wasted real Twilio attempts the same way the bare-digit
// misclassification bug did before it was fixed. US territories (Puerto
// Rico 787/939, Guam 671, USVI 340, etc.) are deliberately NOT listed here
// -- those are still domestic US destinations this account can reach.
// Exported: calls_backend.js applies this exact same geo restriction to
// Voice (the account's Twilio calling permissions are the same as its SMS
// ones), rather than risking the two lists drifting apart.
export const FOREIGN_NANP_AREA_CODES = new Set([
  "242", "246", "264", "268", "284", "345", "441", "473", "649", "658",
  "664", "721", "758", "767", "784", "809", "829", "849", "868", "869", "876",
]);
function getContact(id) { return getContactById(id); }
function findContactByPhone(phone) { return findContactByPhoneDigits(phone); }

// Shared send primitive, same shape/convention as email_backend.js's
// sendEmail() -- imported directly by workflows_backend.js and (later)
// automations_backend.js's future SMS step, not called over HTTP.
export async function sendSms({ to, body, contactId, sourceType, sourceId, mediaUrl, mediaUrls, shownMedia }) {
  // A picture uploaded to this CRM (paperclip / flow + sequence picture
  // pickers, mms-media.js) is stored as a root-relative /uploads/... path;
  // Twilio has to fetch it, so it needs this app's public origin.
  const abs = (u) => u && u.startsWith("/") ? getPublicBaseUrl() + u : u;
  if (mediaUrl) mediaUrl = abs(mediaUrl);
  // mediaUrls: several pictures in one MMS (the chat panel's multi-attach,
  // Twilio takes up to 10). shownMedia: everything staged, videos included
  // (those go as links in the text), kept on the row so the thread shows them.
  const twilioMedia = (Array.isArray(mediaUrls) && mediaUrls.length ? mediaUrls.map(abs).slice(0, 10) : mediaUrl ? [mediaUrl] : []);
  if (!mediaUrl && twilioMedia.length) mediaUrl = twilioMedia[0];
  const contact = contactId ? getContact(contactId) : null;
  if (contact?.smsOptOut) return { ok: false, reason: "opted_out" };

  const toFormatted = normalizePhoneToE164(to);
  // US/Canada (NANP, +1) only -- international sends fail against this
  // account's Twilio geo-permissions (confirmed live: a correctly-formatted
  // +420 number still failed) and this business only serves US leads, so
  // there's no reason to burn a Twilio call (and log a confusing failure)
  // on a number already known to be out of scope.
  if (!/^\+1\d{10}$/.test(toFormatted) || FOREIGN_NANP_AREA_CODES.has(toFormatted.slice(2, 5))) {
    // No logMessage call at all -- confirmed live (2026-09-06) this
    // business deliberately never sends SMS to international leads (this
    // account's Twilio can't reach them), so a clean, correct, un-retried
    // skip isn't real SMS activity worth tracking as an event -- it's the
    // absence of one. Logging it (even under its own status) still put it
    // on the SMS dashboard as something that "happened", which read as
    // alarming/confusing every time regardless of the label.
    return { ok: false, reason: "international_number_blocked" };
  }

  const client = getTwilioClient();
  const twilioSettings = getTwilioSettings();
  // No automatic el= tagging here (unlike email_backend.js's equivalent) --
  // links in an SMS body are sent exactly as written. The auto-tag used to
  // overwrite any el= a template already had (URL.searchParams.set clobbers
  // an existing value), silently stomping tags added by hand.
  const baseRow = {
    channel: "sms", direction: "outbound", contactId, sourceType, sourceId,
    to: toFormatted, from: twilioSettings.fromNumber || null, body: body || "", bodyPreview: (body || "").slice(0, 140),
    // Was passed to Twilio (below) but never actually saved on the row --
    // a real, successfully-delivered MMS still rendered as a blank bubble
    // in the thread with nothing to show it ever carried an image. Applies
    // equally to this compose panel's GIF picker and the AI agent's own
    // [[GIF: url]] marker (ai_active_backend.js's sendViaChannel).
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(Array.isArray(shownMedia) && shownMedia.length ? { extra: { mediaUrls: shownMedia.map(abs) } } : twilioMedia.length > 1 ? { extra: { mediaUrls: twilioMedia } } : {}),
  };

  if (!client) { logMessage({ ...baseRow, status: "failed", failReason: "twilio_not_configured" }); return { ok: false, reason: "twilio_not_configured" }; }

  const _t0 = Date.now();
  try {
    // Without this, Twilio has no per-message destination for delivery
    // status -- /api/webhooks/twilio/status exists and is fully wired
    // (see below), but was never actually being told about, so every
    // outbound SMS sat at "queued" forever in our own records no matter
    // what actually happened on the wire.
    //
    // Points at the standalone crm-webhook-receiver service (its own
    // durable queue + retry) rather than this app directly when
    // WEBHOOK_RECEIVER_URL is set, so a status callback survives this app
    // being mid-redeploy instead of just 502ing. Falls back to this app's
    // own /api/webhooks/twilio/status (unchanged, still fully functional)
    // when it isn't -- ships inert until the var is actually set.
    const msg = await client.messages.create({
      to: toFormatted, from: twilioSettings.fromNumber, body,
      statusCallback: process.env.WEBHOOK_RECEIVER_URL
        ? `${process.env.WEBHOOK_RECEIVER_URL}/webhooks/twilio/status`
        : `${getPublicBaseUrl()}/api/webhooks/twilio/status`,
      // Optional MMS attachment (e.g. an AI agent's [[GIF: <url>]] marker --
      // see ai_active_backend.js's sendViaChannel). Twilio's SDK wants an
      // array even for a single media item.
      ...(twilioMedia.length ? { mediaUrl: twilioMedia } : {}),
    });
    // Twilio's SDK (unlike AWS's) doesn't auto-retry or expose an attempt
    // count -- duration alone is still the thing that matters for the same
    // question send_timing.js exists for (is this call itself slow, same
    // as the SES side, or is SMS throughput actually fine).
    recordSendTiming({ channel: "sms", ok: true, durationMs: Date.now() - _t0, sourceType, sourceId });
    // Logged once with the final status/sid already known, same reasoning
    // as email_backend.js's sendEmail -- see message_log.js's comment.
    logMessage({ ...baseRow, status: msg.status || "sent", providerMessageId: msg.sid });
    return { ok: true, sid: msg.sid };
  } catch (e) {
    recordSendTiming({ channel: "sms", ok: false, durationMs: Date.now() - _t0, error: e.message, sourceType, sourceId });
    // e.message from Twilio's SDK already includes their error code/text
    // (e.g. "The 'To' number ... is not a valid phone number." or a geo-
    // permissions message for international sends) -- stored now instead
    // of discarded, so a failure is diagnosable from the log alone.
    logMessage({ ...baseRow, status: "failed", failReason: e.message });
    return { ok: false, reason: e.message };
  }
}

// Split out of the webhook handler so background_worker.js can run the
// exact same update from a postMessage instead of the main thread (see
// BACKGROUND_WORKER in server.js) -- same function either way, just which
// thread calls it changes.
export function processTwilioStatusUpdate(messageSid, status) {
  updateMessageStatusByProviderId(messageSid, status);
}

// Split out of the webhook handler for the same reason as
// processTwilioStatusUpdate above, AND so the webhook-receiver service's
// internal relay endpoint (server.js's /internal/webhook-relay) can run
// this exact same logic for an inbound message it already ack'd to Twilio
// on its own. Signature validation stays with whichever process actually
// received the raw HTTP request (it needs the raw headers) -- this is only
// the part that touches contacts/message_log.
export function processTwilioInboundMessage(from, body) {
  const twilioSettings = getTwilioSettings();
  const contact = findContactByPhone(from);
  if (contact) {
    // AI Assist drafts are generated on demand (when a human opens this
    // contact's conversation in the Inbox), not reactively here -- see
    // ai_agents_backend.js's maybeGenerateAiAssistDraft.
    logMessage({ channel: "sms", direction: "inbound", contactId: contact.id, sourceType: "inbound", sourceId: null, to: twilioSettings.fromNumber || null, from, body, bodyPreview: body.slice(0, 140), status: "received" });
    checkConversionGoal("incoming_sms", contact.id);
    noteConversation(contact.id, "inbound_sms"); // holds their automations + sequences (reply_pause.js)
    recheckStopStatus(contact.id);
    handleSmsReply(contact.id).catch(e => console.error("[workflows] reply branch failed", e.message)); // after STOP handling, so an opt-out gets nothing
    checkAutoTriggers(contact.id);
    maybeCoverInboundReply(contact.id); // no-op unless this lead's owner is Away and an agent covers for them
  } else {
    // Message from a number with no matching contact -- still logged
    // (contactId: null) so it's visible in the Inbox, just unattributed.
    logMessage({ channel: "sms", direction: "inbound", contactId: null, sourceType: "inbound", sourceId: null, to: twilioSettings.fromNumber || null, from, body, bodyPreview: body.slice(0, 140), status: "received" });
  }
  // PRA Inbox Android app: push every inbound text to registered devices.
  pushInboundSms({ contact, from, body });
}

function readRawBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => resolve(body));
  });
}

export async function handleSmsRequest(req, res, url) {
  const p = url.pathname;

  // ── Public: Twilio hits these directly, no session cookie possible.
  // Every payload is signature-validated before anything else happens --
  // this endpoint is unauthenticated by design (Twilio calls it), so
  // signature validation is the only thing standing between it and a
  // spoofed inbound message. ─────────────────────────────────────────
  if (p === "/api/webhooks/twilio/inbound" && req.method === "POST") {
    const raw = await readRawBody(req);
    const params = Object.fromEntries(new URLSearchParams(raw));
    const signature = req.headers["x-twilio-signature"];
    const fullUrl = (process.env.PUBLIC_BASE_URL || "") + p;
    const twilioSettings = getTwilioSettings();
    if (twilioConfigured() && !twilio.validateRequest(twilioSettings.authToken, signature, fullUrl, params)) {
      res.writeHead(403); res.end(); return true;
    }
    // Dedicated sms-worker thread, same as the relayed copy of this same
    // event (webhook_relay_backend.js) -- this direct path is normally
    // dormant (Twilio's own number config points at the receiver, not
    // here) but kept isolated too rather than left running inline on
    // whichever thread handles it if that ever changes.
    const worker = getSmsWorker() || getBackgroundWorker();
    if (worker) worker.postMessage({ type: "twilio_inbound", from: params.From, body: params.Body || "" });
    else processTwilioInboundMessage(params.From, params.Body || "");
    res.writeHead(200, { "Content-Type": "text/xml" });
    res.end("<Response></Response>"); // empty TwiML -- no auto-reply
    return true;
  }

  if (p === "/api/webhooks/twilio/status" && req.method === "POST") {
    const raw = await readRawBody(req);
    const params = Object.fromEntries(new URLSearchParams(raw));
    const signature = req.headers["x-twilio-signature"];
    const fullUrl = (process.env.PUBLIC_BASE_URL || "") + p;
    // Signature validation stays on the main thread regardless of
    // BACKGROUND_WORKER -- it's cheap (one HMAC check) and needs the raw
    // request headers, which a worker thread never sees. Only the actual
    // record update (a file read+write) is worth moving off this thread.
    if (twilioConfigured() && !twilio.validateRequest(getTwilioSettings().authToken, signature, fullUrl, params)) {
      res.writeHead(403); res.end(); return true;
    }
    const statusMap = { queued: "queued", sent: "sent", delivered: "delivered", undelivered: "failed", failed: "failed" };
    if (params.MessageSid && statusMap[params.MessageStatus]) {
      // REVERTED same day (2026-10-07) -- the sourceType classification
      // here read the SAME 20MB+ crm_provider_id_index.json on nearly
      // every request, on the main thread -- see
      // webhook_relay_backend.js's own revert comment for the full
      // explanation. Reverted to the plain fallback chain.
      const worker = getSmsWorker() || getBackgroundWorker();
      if (worker) worker.postMessage({ type: "twilio_status", sid: params.MessageSid, status: statusMap[params.MessageStatus] });
      else processTwilioStatusUpdate(params.MessageSid, statusMap[params.MessageStatus]);
    }
    return sendJson(res, 200, { ok: true });
  }

  // ── Everything else requires a logged-in user ───────────────────────
  const owned = p.startsWith("/api/sms-templates") || p.startsWith("/api/sms/");
  if (!owned) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/sms/config-status" && req.method === "GET") {
    return sendJson(res, 200, { configured: twilioConfigured() });
  }

  if (p === "/api/sms/test-send" && req.method === "POST") {
    const { to, body } = await readJsonBody(req);
    if (!to || !body) return sendJson(res, 400, { error: "to and body are required" });
    const result = await sendSms({ to, body, contactId: null, sourceType: "manual", sourceId: null });
    if (!result.ok) return sendJson(res, 400, { error: result.reason === "twilio_not_configured" ? "Twilio isn't configured yet -- add credentials to .env first." : result.reason });
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/sms-templates" && req.method === "GET") {
    return sendJson(res, 200, { templates: readJson(SMS_TEMPLATES_FILE, []) });
  }
  if (p === "/api/sms-templates" && req.method === "POST") {
    const { name, body } = await readJsonBody(req);
    if (!name || !body) return sendJson(res, 400, { error: "name and body are required" });
    const templates = readJson(SMS_TEMPLATES_FILE, []);
    const template = { id: randomUUID(), name, body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdBy: me.id };
    templates.push(template);
    writeJson(SMS_TEMPLATES_FILE, templates);
    return sendJson(res, 200, { ok: true, template });
  }
  const smsTemplateMatch = p.match(/^\/api\/sms-templates\/([^/]+)$/);
  if (smsTemplateMatch) {
    const templates = readJson(SMS_TEMPLATES_FILE, []);
    const template = templates.find(t => t.id === smsTemplateMatch[1]);
    if (req.method === "PATCH") {
      if (!template) return sendJson(res, 404, { error: "Not found" });
      const body = await readJsonBody(req);
      if ("name" in body) template.name = body.name;
      if ("body" in body) template.body = body.body;
      template.updatedAt = new Date().toISOString();
      writeJson(SMS_TEMPLATES_FILE, templates);
      return sendJson(res, 200, { ok: true, template });
    }
    if (req.method === "DELETE") {
      writeJson(SMS_TEMPLATES_FILE, templates.filter(t => t.id !== smsTemplateMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  return false;
}
