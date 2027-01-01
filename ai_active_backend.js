import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, USERS_FILE } from "./auth_backend.js";
import { SEGMENTS_FILE, matchesSegment } from "./segments_shared.js";
import { getAllContacts, getContactsMapByIds, filterContacts } from "./contacts_db.js";
import { getContactMessages } from "./message_index.js";
import { getContactByIdFast } from "./sqlite_inbox.js";
import {
  AI_AGENTS_FILE, TERMINAL_STATUSES, CONVERSATION_CHANNELS,
  generateAgentReply, contactMatchesTargeting, isExcludable, findLastHumanOutbound, inboundMessageText, sentCategoryForSourceType, isHumanOutbound,
} from "./ai_agents_backend.js";
import { resolveContactTimezone } from "./contact_timezone.js";
import { applyMergeTags } from "./block_editor_shared.js";

// ── AI Active -- "works the selected lead batch and brings the human in
// when needed", the counterpart to AI Assist ("helps the human work
// conversations"). Reuses the SAME agent record (agent.active is the
// on/off switch, agent.activeConfig holds segment/batch-size/wait-time
// settings) and the SAME generateAgentReply/playbook grounding as AI
// Assist -- the only real difference is that this sends automatically,
// with no per-message human review.
//
// As of the continuous engine (see topUpContinuousBatches below), there's
// no manual Preview/Start step any more -- flipping an agent Active with
// at least one segment picked in Targeting is enough. Exactly one
// "continuous" batch (batch.continuous === true) exists per active agent,
// auto-created and topped up on a timer (not every scheduler tick -- see
// TOPUP_INTERVAL_MS) with whoever currently matches the segment(s) +
// targeting and hasn't ever been enrolled under this batch before. It
// never re-evaluates or drops someone who's already enrolled just because
// they later fall out of the segment's filter, and it never re-enrolls
// someone who already has a state row here (done, opted_out, etc.) even
// if they start matching again later -- that's what "enrolled once" means.
// Safety against silently working the whole database is now the agent's
// own coldOpenPerHour rate cap (a real send-volume ceiling) plus an
// optional activeConfig.batchSize total-enrollment cap (blank/0 = no cap,
// i.e. genuinely-unlimited ongoing coverage of the segment, which is the
// whole point of "continuous").
// Every send still re-checks opt-out/terminal-status live at send time
// (not just at enrollment time), and stops permanently the moment a human
// sends this contact anything themselves.
export const AI_ACTIVE_BATCHES_FILE = "crm_ai_active_batches.json";
export const AI_ACTIVE_STATES_FILE = "crm_ai_active_states.json";

const MAX_FOLLOWUPS = 3; // fallback default when an agent has no cfg.maxFollowUps set

// Applies a segment's filter AND the agent's own lead-type/status targeting
// (the same targeting AI Assist uses to decide which contacts get icons --
// it's not AI-Assist-only, it narrows AI Active's batch too), then the
// exclusions above, then caps to batchSize -- the exact same logic /preview
// shows and /start freezes, so what you approved in preview is what
// actually gets contacted.
// segments is an array now (was a single segment) -- a contact counts if
// it matches ANY of them (OR across segments' own filters), so a batch can
// target the union of several audiences (e.g. an existing applicant
// segment PLUS a "new leads since <date>, ongoing" segment) in one Start
// instead of needing one batch per segment.
function buildCandidateList(segments, batchSize, targeting) {
  const matching = filterContacts((c) => segments.some((s) => matchesSegment(c, s.filter)) && contactMatchesTargeting(c, targeting));
  const excluded = [];
  const candidates = [];
  for (const c of matching) {
    const reason = isExcludable(c);
    if (reason) excluded.push({ id: c.id, name: `${c.first} ${c.last}`.trim(), reason });
    else candidates.push(c);
  }
  const capped = candidates.slice(0, batchSize);
  return { totalMatching: matching.length, excluded, candidates: capped, excludedCount: excluded.length, remainingAfterCap: Math.max(0, candidates.length - capped.length) };
}

// minUnit/maxUnit are independent ("seconds"|"minutes"|"hours"|"days") --
// min and max can be in different units (e.g. "30 seconds to 2 hours").
// Falls back to a shared `unit`, then to "hours", for records saved
// before per-field units existed (those only ever stored minHours/maxHours,
// always meaning hours).
export const WAIT_UNIT_MS = { seconds: 1000, minutes: 60 * 1000, hours: 60 * 60 * 1000, days: 24 * 60 * 60 * 1000 };
// Fixed (not randomized) settle window -- how long to wait after the
// LATEST inbound message before treating it as settled and worth replying
// to. Exists so two texts sent back to back get answered once, together,
// instead of each independently triggering its own reply (confirmed live
// this was happening). 90s default if an agent's never set its own.
const DEFAULT_MESSAGE_BUFFER_MS = 90 * 1000;
function messageBufferMs(cfg) {
  const b = cfg.messageBuffer;
  if (!b || b.value == null || b.value === "") return DEFAULT_MESSAGE_BUFFER_MS;
  return (Number(b.value) || 0) * (WAIT_UNIT_MS[b.unit] || WAIT_UNIT_MS.seconds);
}
// How long an agent stands down for a lead after anyone on the team messages
// them personally (Inbox send, or their own Gmail -- see isHumanOutbound).
// Per Lee (2026-10-16): when a human connects, the agent doesn't reply or
// follow up until this long after the human's LAST message -- 45 days unless
// the agent's Timing settings say otherwise.
const DEFAULT_HUMAN_BUFFER = { value: 45, unit: "days" };
export function humanBufferMs(cfg) {
  const b = cfg?.humanTakeoverBuffer || DEFAULT_HUMAN_BUFFER;
  const v = Number.isFinite(Number(b.value)) && b.value !== "" && b.value !== null ? Number(b.value) : DEFAULT_HUMAN_BUFFER.value;
  return Math.max(0, v) * (WAIT_UNIT_MS[b.unit] || WAIT_UNIT_MS.days);
}
// The moment this lead stops being off-limits because of a human, or null
// if no human has messaged them inside the buffer.
export function humanBufferUntil(journey, cfg, now = Date.now()) {
  const h = findLastHumanOutbound(journey);
  if (!h) return null;
  const until = new Date(h.createdAt).getTime() + humanBufferMs(cfg);
  return until > now ? until : null;
}
export function minDelayMs(waitTimeRange) {
  const range = waitTimeRange || {};
  const minMult = WAIT_UNIT_MS[range.minUnit || range.unit] || WAIT_UNIT_MS.hours;
  return (Number(range.min ?? range.minHours) || 4) * minMult;
}
export function randomDelayMs(waitTimeRange) {
  const range = waitTimeRange || {};
  const maxMult = WAIT_UNIT_MS[range.maxUnit || range.unit] || WAIT_UNIT_MS.hours;
  const loMs = minDelayMs(range);
  const hiMs = Math.max(loMs, (Number(range.max ?? range.maxHours) || 24) * maxMult);
  return loMs + Math.random() * (hiMs - loMs);
}
// Kai's own sends on one channel of an already-sorted journey -- what the
// follow-up cadence below is measured from.
function agentSendsOnChannel(chJourney) {
  return chJourney.filter((m) => m.direction === "outbound" && (sentCategoryForSourceType(m.sourceType) === "ai_agent" || m.sourceType === "ai_active_test"));
}

// sourceType defaults to "ai_active" (this file's own callers) but is
// overridable so behavioral_triggers_backend.js can reuse the exact same
// send path while tagging its messages distinctly (its own frequency-cap
// and revisit logic key off sourceType === "behavioral_trigger").
// A GIF (or any image) an agent's OWN prompt catalog points it at -- see
// the per-agent "GIFS AVAILABLE" prompt section -- signaled the same way
// [[SPLIT]] is, via [[GIF: <url>]] on its own line. Nothing about which
// gif/when is hardcoded here; that's entirely the prompt's own editable
// catalog and usage rule. Extracts the url and returns the text with the
// marker removed.
function extractGifMarker(text) {
  const m = text.match(/\[\[GIF:\s*(\S+?)\s*\]\]/i);
  if (!m) return { text, gifUrl: null };
  return { text: text.replace(m[0], "").trim(), gifUrl: m[1] };
}

const SEND_WINDOW_DAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
// Cold-open only (never a reply/follow-up -- those go out whenever the lead
// actually replies, this is purely about not cold-opening someone at 3am).
// agent.activeConfig.reengagement.sendWindow -- see ai-agent-editor.html's
// Cold-Open Schedule. Disabled (or unset, for an agent saved before this
// existed) always returns true, i.e. today's original "anytime" behavior.
export function isWithinSendWindow(agent, contact, now) {
  const sw = agent?.activeConfig?.reengagement?.sendWindow;
  if (!sw?.enabled) return true;
  const tz = sw.timezoneMode === "contact"
    ? (resolveContactTimezone(contact?.phone)?.tz || sw.adminTimezone || "America/Anchorage")
    : (sw.adminTimezone || "America/Anchorage");
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  } catch {
    // An invalid/unrecognized tz string (shouldn't happen -- both sources
    // above are either a real IANA zone from Intl itself or the hardcoded
    // Anchorage fallback) falls back to always-allowed rather than a
    // cold-open silently never going out at all.
    return true;
  }
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const dayIdx = SEND_WINDOW_DAY_INDEX[get("weekday")];
  const rule = sw.weekly?.[String(dayIdx)];
  if (!rule) return false; // day not enabled at all
  const nowMinutes = Number(get("hour")) * 60 + Number(get("minute"));
  const [startH, startM] = String(rule.start || "00:00").split(":").map(Number);
  const [endH, endM] = String(rule.end || "23:59").split(":").map(Number);
  return nowMinutes >= startH * 60 + startM && nowMinutes < endH * 60 + endM;
}

// Shared by processAiActiveBatches' own "queued" branch and the
// agent-editor's one-off real test-send (POST /api/ai-agents/:id/test-send
// below) -- same cold-open generation either way, so a real test-send
// proves exactly what the real batch engine would actually say/do,
// instead of a second, potentially-drifting copy of this logic.
// A cold-open hits every enabled, available channel for this contact
// (SMS AND email, not one or the other) -- "reach them at every point of
// contact we have" for the very first touch, rather than picking a single
// winner. forceChannel (test-send only) narrows that down to exactly one
// channel to check on demand, without touching the agent's own config.
async function generateColdOpenForChannel(agent, contact, cfg, channel) {
  const reengage = cfg.reengagement || {};
  // Verbatim mode: send exactly what's typed (with %FIRSTNAME%-style merge
  // tags filled in), no model pass at all -- for openers that must be
  // word-for-word compliant/approved rather than Kai's own phrasing.
  if (reengage[channel]?.verbatim) {
    const raw = (reengage[channel]?.prompt || "").trim();
    if (!raw) return { ok: false, reason: "Verbatim is on but no opener text is written yet." };
    const body = applyMergeTags(raw, contact);
    if (channel === "email") {
      const subjectRaw = (reengage.email?.verbatimSubject || "").trim();
      if (!subjectRaw) return { ok: false, reason: "Verbatim is on but no subject line is written yet." };
      return { ok: true, channel, subject: applyMergeTags(subjectRaw, contact), body };
    }
    return { ok: true, channel, subject: null, body };
  }
  const customPrompt = reengage[channel]?.prompt?.trim();
  const defaultPrompt = channel === "email"
    ? "This is a cold re-engagement opener to a lead via email -- write a short, warm, personal-sounding opener referencing something specific from their real info/application if available, and inviting a reply."
    : "This is a cold re-engagement opener to a lead via SMS -- keep it very short and text-native, reference something specific from their real info/application if available, and ask one specific question to get them talking.";
  let promptText = `(${customPrompt || defaultPrompt} Write this fully in the voice/tone already defined above for this agent -- don't fall back to a generic marketing-copywriting structure or tone that isn't consistent with it.)`;
  if (channel === "email") promptText += "\n\n(Format your reply -- unless it's a [[NO_RESPONSE_NEEDED]] / [[ESCALATE]] marker -- as exactly:\nSUBJECT: <subject line>\nBODY:\n<email body>)";
  const result = await generateAgentReply(agent, contact.id, promptText, { autoSend: true, senderName: agent.name });
  if (result.blacklisted) return { ok: false, blacklisted: true, reason: result.reason };
  if (result.skip || result.escalate || !result.text) return { ok: false, reason: result.skip ? "Model judged no-go (skip)." : result.escalate ? "Model escalated instead of drafting a cold-open." : "No text produced." };
  let subject = null, body = result.text;
  if (channel === "email") {
    const m = result.text.match(/^SUBJECT:\s*(.*)\n+BODY:\s*([\s\S]*)$/i);
    if (m) { subject = m[1].trim(); body = m[2].trim(); }
  }
  return { ok: true, channel, subject, body };
}
export async function generateColdOpen(agent, contact, cfg, forceChannel = null) {
  const reengage = cfg.reengagement || {};
  const smsOk = reengage.sms?.enabled && !!contact.phone;
  const emailOk = reengage.email?.enabled && !!contact.email;
  if (!smsOk && !emailOk) return { sendable: false, reason: "Neither Re-engagement SMS nor Email is enabled (or the contact has no phone/email for the enabled channel)." };
  if (forceChannel === "sms" && !smsOk) return { sendable: false, reason: "SMS re-engagement isn't enabled, or this contact has no phone number." };
  if (forceChannel === "email" && !emailOk) return { sendable: false, reason: "Email re-engagement isn't enabled, or this contact has no email address." };
  const channels = forceChannel ? [forceChannel] : [smsOk && "sms", emailOk && "email"].filter(Boolean);
  const openers = [];
  const reasons = [];
  for (const channel of channels) {
    const r = await generateColdOpenForChannel(agent, contact, cfg, channel);
    if (r.blacklisted) return { sendable: false, reason: r.reason };
    if (r.ok) openers.push({ channel: r.channel, subject: r.subject, body: r.body });
    else reasons.push(`${channel}: ${r.reason}`);
  }
  if (!openers.length) return { sendable: false, reason: reasons.join("; ") || "No text produced." };
  return { sendable: true, openers };
}

// cfg.emailSenderId (Batches & Targeting's "Send emails as" field) picks a
// real connected team-user identity for this agent's OWN emails -- reuses
// the exact same sendViaGmail path a human's Inbox reply goes through, so
// the From header/signature is genuinely that person's Gmail, not a
// generic shared address. Falls back to the org default sender (the old
// behavior, unchanged) when unset or when that user hasn't connected
// Gmail -- an agent with no sender picked isn't broken, it just sends the
// way it always has.
// Every email after the very first one in a real conversation should land
// as a REPLY inside that same Gmail thread, not as its own new top-level
// email -- confirmed live: a lead got a wall of separate unthreaded emails
// instead of one growing conversation. Finds the most recent prior email
// that actually passed through THIS mailbox (matched by address, not just
// "any email this contact has ever gotten" -- an old campaign or a
// different sender's email lives in a different mailbox/thread entirely)
// and threads against it. Returns null for a genuine first contact --
// nothing to reply to yet.
function findEmailThreadContext(contact, mailboxEmail) {
  const addr = (mailboxEmail || "").toLowerCase();
  if (!addr) return null;
  const prior = getContactMessages(contact.id)
    .filter((m) => m.channel === "email" && ((m.to || "").toLowerCase().includes(addr) || (m.from || "").toLowerCase().includes(addr)))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  return prior || null;
}
function replySubject(priorSubject) {
  const s = (priorSubject || "PacificRimAthletics.com").trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}
// The model occasionally prefaces a reply with a restated/paraphrased
// version of its OWN instruction, translated into another language for no
// clear reason -- confirmed live: a real email to an English-speaking lead
// went out starting with a literal Chinese line paraphrasing "if no reply,
// ask the same question from a different angle" before the actual (English)
// reply. Strips any leading line that's mostly non-Latin script -- a real
// reply here never legitimately starts that way.
function stripForeignPreamble(text) {
  const lines = String(text || "").split("\n");
  while (lines.length) {
    const line = lines[0].trim();
    if (!line) { lines.shift(); continue; }
    const nonLatin = (line.match(/[^\x00-\x7F]/g) || []).length;
    if (nonLatin > line.length * 0.3) { lines.shift(); continue; }
    break;
  }
  return lines.join("\n").trim();
}
// The model habitually bakes its own sign-off ("See you in training soon!"
// / "Coach <name>") into the reply text itself, on top of the real footer
// template this code already appends every send -- confirmed live: a real
// email went out with "See you in training soon! Coach Kai" TWICE, once
// from the model's own text and once from the footer right after it.
// Strips a trailing sign-off block so the footer template is the only
// place it ever appears.
function stripModelSignoff(text) {
  return String(text || "")
    .replace(/\n+\s*see (you |u )?(in training )?soon!?\s*(\n+\s*coach\s+\w+\s*)?$/i, "")
    .trim();
}
// The model occasionally bakes a channel label into its own output despite
// the prompt's format instructions -- "subject: .../body: ..." (echoing the
// cold-open email format even when not asked for) or a bare "SMS: "/"text: "
// prefix. Confirmed live on BOTH channels (not just SMS, where this used to
// live as a send-time-only fix) -- an email went out starting with a literal
// "sms: " line -- so this now runs for every send regardless of channel.
function stripChannelLabelLeak(text) {
  return String(text || "")
    .replace(/^\s*subject:\s*.*\n+(?:body:\s*)?/i, "")
    .replace(/^\s*(?:sms|text):\s*/i, "")
    // The customer-journey line format itself ("[2026-10-15T19:42] sms TO
    // LEAD — ai_coverage: ...") -- confirmed live: a follow-up text went out
    // starting with a literal "sms TO LEAD — ".
    .replace(/^\s*(?:\[\d{4}-[^\]]*\]\s*)?(?:sms|email)\s+(?:to|from)\s+lead(?:\s*\[[^\]]*\])?\s*[—–-]+\s*(?:(?:ai_coverage|ai_active|ai_active_test|inbox|manual|sms|email)\s*:\s*)?/i, "");
}
// No more multi-bubble replies -- [[SPLIT]] is no longer a prompt
// instruction (removed from the agent's MESSAGE FORMAT rules), but the
// model may still occasionally emit the literal marker out of habit. Strip
// it rather than split on it, so a reply is always sent as one message.
function stripSplitMarker(text) {
  return String(text || "").replaceAll("[[SPLIT]]", " ").replace(/\s{2,}/g, " ").trim();
}
// Email bodies go out one sentence per line with a blank line between, per
// Lee's direction -- enforced here rather than trusted to the prompt, which
// already asked for it and still got single-block emails. Only touches a
// body with no line breaks of its own (the pricing script and anything the
// model already laid out are left exactly as written). Splits after . ? !
// followed by a space, so a URL like pacificrimathletics.com/gym never
// breaks.
// The prompt shows sample replies, and the model sometimes copies one
// INCLUDING its quotation marks -- confirmed live: an email went out as
// "thanks for the update. message me if that ever changes." with the quotes.
// Strips one pair of quotes only when they wrap the entire message and
// nothing inside is quoted (so a message that legitimately quotes the lead
// mid-sentence is left alone).
function stripWrappingQuotes(text) {
  const t = String(text || "").trim();
  const m = t.match(/^["“]([\s\S]*)["”]$/);
  if (!m || /["“”]/.test(m[1])) return t;
  return m[1].trim();
}
function emailSentencePerLine(text) {
  if (/\n/.test(text)) return text;
  // "for 1. your safety and 2. to..." is one sentence, and "Yo! Shane! This
  // is..." opens on one line (Lee, 2027-01-01: Shane's email broke at both).
  return text.replace(/([.?!])\s+(?=\S)/g, (m, end, at) =>
    /(^|\s)\d{1,2}$/.test(text.slice(0, at)) || /^yo(! *[^.?!\n]{1,30})?$/i.test(text.slice(0, at)) ? m : `${end}\n\n`);
}
export async function sendViaChannel(contact, channel, rawText, agentId, subject, sourceType = "ai_active", senderId = null) {
  const text = stripWrappingQuotes(stripSplitMarker(stripChannelLabelLeak(stripModelSignoff(stripForeignPreamble(rawText)))));
  if (channel === "email" && contact.email) {
    const { text: gifStripped, gifUrl } = extractGifMarker(text);
    const cleaned = emailSentencePerLine(gifStripped);
    const gifHtml = gifUrl ? `<div><img src="${gifUrl}" alt="" style="max-width:320px"/></div>` : "";
    // Full footer (photo, name/title, address, unsubscribe) every time --
    // cold-open AND every reply -- per explicit direction, not just the
    // first email in a thread.
    const blocks = [{ id: "b1", type: "text", html: cleaned.replace(/\n/g, "<br/>") + gifHtml }];
    const sender = senderId ? readJson(USERS_FILE, []).find((u) => u.id === senderId && u.gmailRefreshToken) : null;
    if (sender) {
      const { sendViaGmail } = await import("./gmail_backend.js");
      // subject is only ever passed explicitly for the cold-open (see
      // generateColdOpen) -- every other call (a reply/follow-up) passes
      // undefined and relies entirely on threading to land in the right
      // place, so a prior thread's own subject (with Re:) always wins over
      // the generic fallback once one exists.
      const prior = findEmailThreadContext(contact, sender.gmailEmail);
      // References should carry the WHOLE chain (RFC-correct, and more
      // robust for a recipient client's own threading than In-Reply-To
      // alone) -- prior's own References plus prior's own real Message-ID.
      // Passes just prior's OWN chain here -- sendViaGmail already appends
      // inReplyTo (== prior.messageIdHeader) itself, so adding it here too
      // duplicated every id in the header (confirmed live: each Message-ID
      // showed up twice in a row in a real sent References header).
      const references = prior?.references || undefined;
      return sendViaGmail({
        user: sender, to: contact.email,
        subject: prior ? replySubject(prior.subject) : (subject || "PacificRimAthletics.com"),
        blocks, theme: {},
        contactId: contact.id, sourceType, sourceId: agentId, footerTemplateId: sender.footerTemplateId || null,
        threadId: prior?.threadId, inReplyTo: prior?.messageIdHeader, references,
      });
    }
    const { sendEmail } = await import("./email_backend.js");
    return sendEmail({
      to: contact.email, subject: subject || "PacificRimAthletics.com",
      blocks, theme: {}, footerTemplateId: null,
      contactId: contact.id, sourceType, sourceId: agentId,
    });
  }
  if (channel === "sms" && contact.phone) {
    const { sendSms } = await import("./sms_backend.js");
    // Channel-label leak and [[SPLIT]] are already stripped above (shared
    // across both channels) -- always sent as exactly one message now.
    const { text: cleaned, gifUrl } = extractGifMarker(text);
    return sendSms({ to: contact.phone, body: cleaned, contactId: contact.id, sourceType, sourceId: agentId, mediaUrl: gifUrl || undefined });
  }
  return null;
}

function batchStats(batchId, states) {
  const rows = states.filter((s) => s.batchId === batchId);
  return {
    total: rows.length,
    sent: rows.filter((s) => s.lastActionAt).length,
    waitingReply: rows.filter((s) => s.state === "waiting_reply").length,
    hotHandoff: rows.filter((s) => s.state === "hot_handoff").length,
    escalated: rows.filter((s) => s.state === "escalated").length,
    humanTakeover: rows.filter((s) => s.state === "human_takeover").length,
    optedOut: rows.filter((s) => s.state === "opted_out").length,
    done: rows.filter((s) => s.state === "done").length,
  };
}

export async function handleAiActiveRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/ai-active")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/ai-active/preview" && req.method === "POST") {
    // segmentIds (array) is current; segmentId (single) still accepted so
    // an older saved agent config (or a stale client) keeps working.
    const { agentId, segmentId, segmentIds, batchSize } = await readJsonBody(req);
    const ids = Array.isArray(segmentIds) && segmentIds.length ? segmentIds : (segmentId ? [segmentId] : []);
    const agent = readJson(AI_AGENTS_FILE, []).find((a) => a.id === agentId);
    const allSegments = readJson(SEGMENTS_FILE, []);
    const segments = ids.map((id) => allSegments.find((s) => s.id === id)).filter(Boolean);
    if (!segments.length) return sendJson(res, 404, { error: "Segment not found" });
    const size = Math.max(1, Math.min(1000, Number(batchSize) || 25));
    const result = buildCandidateList(segments, size, agent?.targeting);
    return sendJson(res, 200, {
      totalMatchingSegment: result.totalMatching,
      willContact: result.candidates.map((c) => ({ id: c.id, name: `${c.first} ${c.last}`.trim(), email: c.email, phone: c.phone, status: c.status })),
      excludedCount: result.excludedCount,
      excludedSample: result.excluded.slice(0, 10),
      remainingAfterCap: result.remainingAfterCap,
    });
  }

  if (p === "/api/ai-active" && req.method === "GET") {
    const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
    const states = readJson(AI_ACTIVE_STATES_FILE, []);
    return sendJson(res, 200, { batches: batches.map((b) => ({ ...b, stats: batchStats(b.id, states) })) });
  }

  const detailMatch = p.match(/^\/api\/ai-active\/([^/]+)$/);
  if (detailMatch && req.method === "GET") {
    const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
    const batch = batches.find((b) => b.id === detailMatch[1]);
    if (!batch) return sendJson(res, 404, { error: "Batch not found" });
    const states = readJson(AI_ACTIVE_STATES_FILE, []).filter((s) => s.batchId === batch.id);
    const contactsById = getContactsMapByIds(states.map((s) => s.contactId));
    const rows = states.map((s) => {
      const c = contactsById.get(s.contactId);
      return { ...s, contactName: c ? `${c.first} ${c.last}`.trim() : "(deleted contact)", contactEmail: c?.email, contactPhone: c?.phone };
    });
    return sendJson(res, 200, { batch: { ...batch, stats: batchStats(batch.id, states) }, states: rows });
  }

  const pauseMatch = p.match(/^\/api\/ai-active\/([^/]+)\/pause$/);
  if (pauseMatch && req.method === "POST") {
    const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
    const batch = batches.find((b) => b.id === pauseMatch[1]);
    if (!batch) return sendJson(res, 404, { error: "Batch not found" });
    batch.status = "paused";
    batch.pausedAt = new Date().toISOString();
    writeJson(AI_ACTIVE_BATCHES_FILE, batches);
    return sendJson(res, 200, { ok: true });
  }
  const resumeMatch = p.match(/^\/api\/ai-active\/([^/]+)\/resume$/);
  if (resumeMatch && req.method === "POST") {
    const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
    const batch = batches.find((b) => b.id === resumeMatch[1]);
    if (!batch) return sendJson(res, 404, { error: "Batch not found" });
    batch.status = "running";
    batch.pausedAt = null;
    writeJson(AI_ACTIVE_BATCHES_FILE, batches);
    return sendJson(res, 200, { ok: true });
  }
  // Removes the batch record and every one of its own enrollment states --
  // a "queued"/"waiting_reply" row left behind after deleting its parent
  // batch would otherwise still be picked up by the next tick (nothing
  // upstream checks that the batch it belongs to still exists), silently
  // resuming exactly what deleting the batch was meant to stop.
  const deleteMatch = p.match(/^\/api\/ai-active\/([^/]+)$/);
  if (deleteMatch && req.method === "DELETE") {
    const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
    const batch = batches.find((b) => b.id === deleteMatch[1]);
    if (!batch) return sendJson(res, 404, { error: "Batch not found" });
    writeJson(AI_ACTIVE_BATCHES_FILE, batches.filter((b) => b.id !== deleteMatch[1]));
    const states = readJson(AI_ACTIVE_STATES_FILE, []);
    writeJson(AI_ACTIVE_STATES_FILE, states.filter((s) => s.batchId !== deleteMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  return false;
}

// ── Scheduler-driven processing. Called every tick from scheduler.js;
// cheap when there's nothing due (filters small per-batch state files by
// nextActionAt before doing any real work). Contact lookups below are
// indexed single-contact reads (getContactByIdFast), not a full
// readJson(CONTACTS_FILE, []) -- this used to unconditionally load the
// entire ~190MB contacts file the moment any batch was "running" (which can
// span hours per campaign), confirmed live as a direct cause of multi-
// second stalls on unrelated concurrent requests.
// Most recent message of ONE specific channel in an already-sorted (oldest
// first) journey -- SMS and email are tracked as fully independent
// sub-conversations below (see the waiting_reply rewrite's own comment for
// why), so "what's the latest thing on THIS channel" has to be asked
// separately from "what's the latest thing overall".
// The agent's CURRENT Targeting (segments + lead-type/status) is the live,
// standing answer to "is Kai still allowed to talk to this person" -- not
// just a filter on who gets newly enrolled. Checked on every due state
// (cold-open or follow-up) right alongside the opt-out/terminal-status
// exclusion check, so removing a segment (or narrowing programTypes/
// statuses) actually stops mid-conversation contacts who no longer match,
// not just new ones. Confirmed live this was the expected behavior: a
// contact kept getting follow-ups from a segment the admin had already
// removed from Targeting, because until this existed, "already enrolled"
// meant "keeps going regardless of later targeting changes" -- true for
// WHICH BATCH owns a contact (see topUpContinuousBatches' own dedup), but
// not for whether Kai should still be actively messaging them. No segments
// configured at all means nothing currently matches -- an agent with an
// empty Targeting picker isn't really targeting anyone.
export function isStillTargeted(contact, agent, allSegments) {
  const ids = agent.activeConfig?.segmentIds || [];
  if (!ids.length) return false;
  const segments = ids.map((id) => allSegments.find((s) => s.id === id)).filter(Boolean);
  if (!segments.length) return false;
  return segments.some((s) => matchesSegment(contact, s.filter)) && contactMatchesTargeting(contact, agent.targeting);
}
function latestOnChannel(journey, channel) {
  for (let i = journey.length - 1; i >= 0; i--) if (journey[i].channel === channel) return journey[i];
  return null;
}
// A full-array overwrite of a shared JSON file is risky here -- one
// processAiActiveBatches tick can run for a while (many awaited model calls
// across many contacts) between its own initial read and its final write,
// during which a real HTTP request (Fresh Start deleting a batch/state, a
// new test-send creating one) can genuinely change the file on disk.
// Overwriting with a stale in-memory snapshot would silently resurrect a
// row someone just deleted, or erase one someone just added -- confirmed
// live: a Fresh Start's own delete got reverted this way, leaving an
// orphaned "waiting_reply" state with no real batch behind it, which then
// blocked a later real cold-open from ever getting tracked at all. Re-reads
// fresh right before writing and merges: this tick's own tracked updates
// win for rows it touched, everything else defers to whatever's actually
// on disk right now.
function mergeSafeWrite(file, ours) {
  const fresh = readJson(file, []);
  const freshIds = new Set(fresh.map((f) => f.id));
  const oursById = new Map(ours.map((r) => [r.id, r]));
  const merged = fresh.map((f) => oursById.get(f.id) || f);
  // Every prior caller of this only ever updated rows that already existed
  // (fresh.map above covers that) -- topUpContinuousBatches is the first
  // one that also INSERTS brand-new rows (a freshly created batch, a newly
  // enrolled contact's state) in the same tick. Without this, a blind
  // writeJson of its own full in-memory array was the actual race: two
  // overlapping ticks (or this tick racing processAiActiveBatches' own
  // write) each stomped the other's inserts/updates wholesale. Appending
  // anything in `ours` that `fresh` doesn't have yet keeps new rows without
  // reintroducing that blind-overwrite risk for existing ones.
  for (const r of ours) if (!freshIds.has(r.id)) merged.push(r);
  writeJson(file, merged);
}

// ── Coverage follow-ups (2026-10-15). AI Coverage (ai_coverage_backend.js)
// answers a lead's inbound reply the moment it lands, but it was stateless
// by design, so once a lead went quiet after Kai's answer nothing ever
// nudged them again -- confirmed live over 48h: 30 of 45 covered leads
// never replied to Kai's first message and never heard from him again,
// including one who'd already said "yeah" to investing and been sent the
// application link. Rather than a second follow-up engine, coverage now
// enrolls each conversation it starts into ONE per-agent "coverage" batch
// (batch.coverage === true -- no segment, never topped up, never auto-
// completed) as an ordinary waiting_reply state, and processAiActiveBatches
// below works it exactly like an AI Active conversation from then on: the
// same maxFollowUps/followUpWaitTimeRange cadence, the same per-channel
// reply/follow-up loop, the same human-takeover and reactivation rules.
// Once a state exists, coverage's own instant-reply path stands down for
// that lead (see maybeCoverInboundReply) so the two never both answer the
// same message.
function findCoverageBatch(batches, agentId) {
  return batches.find((b) => b.agentId === agentId && b.coverage) || null;
}
export function findCoverageState(agentId, contactId) {
  const batch = findCoverageBatch(readJson(AI_ACTIVE_BATCHES_FILE, []), agentId);
  if (!batch) return null;
  return readJson(AI_ACTIVE_STATES_FILE, []).find((s) => s.batchId === batch.id && s.contactId === contactId) || null;
}
// A lead's reply makes their conversation due NOW, whatever nextActionAt
// says. The engine only ever looks at due states, and after a follow-up
// nextActionAt sits 1-2 days out -- confirmed live: a lead answered a
// follow-up with "how much is your program?" and would have waited five
// hours for the reply. Called from the inbound ingest path (via
// maybeCoverInboundReply, which every inbound SMS/email already goes
// through) for every batch's states, not just coverage's -- AI Active has
// the same gap.
export function wakeStatesForInbound(contactId) {
  const states = readJson(AI_ACTIVE_STATES_FILE, []);
  const now = new Date();
  const woken = [];
  for (const st of states) {
    if (st.contactId !== contactId || st.state !== "waiting_reply") continue;
    if (new Date(st.nextActionAt || 0) <= now) continue;
    st.nextActionAt = now.toISOString();
    st.updatedAt = st.nextActionAt;
    woken.push(st);
  }
  if (woken.length) mergeSafeWrite(AI_ACTIVE_STATES_FILE, woken);
  return woken.length;
}
// Called right after coverage sends its own reply on `channel` to the
// lead's inbound at `inboundAt` -- records that inbound as already answered
// (lastSeenInboundAt) so the engine's next tick doesn't answer it a second
// time, and schedules the first no-reply follow-up on the agent's own
// follow-up cadence.
export function trackCoverageReply(agent, contactId, channel, inboundAt) {
  const nowIso = new Date().toISOString();
  const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
  let batch = findCoverageBatch(batches, agent.id);
  if (!batch) {
    batch = {
      id: randomUUID(), agentId: agent.id, coverage: true,
      segmentIds: [], segmentNames: ["AI Coverage"], batchSize: null,
      contactIds: [], excludedCount: 0,
      status: "running", createdAt: nowIso, startedAt: nowIso,
    };
    mergeSafeWrite(AI_ACTIVE_BATCHES_FILE, [batch]);
  }
  const cfg = agent.activeConfig || {};
  const existing = readJson(AI_ACTIVE_STATES_FILE, []).find((s) => s.batchId === batch.id && s.contactId === contactId);
  const st = existing || { id: randomUUID(), batchId: batch.id, agentId: agent.id, contactId, createdAt: nowIso };
  const seen = (st.lastSeenInboundAt && typeof st.lastSeenInboundAt === "object") ? st.lastSeenInboundAt : {};
  const counts = (st.followUpCount && typeof st.followUpCount === "object") ? st.followUpCount : {};
  // Everything the lead has ever sent, on EITHER channel, is already
  // "seen" as of this moment -- coverage has just answered the latest of
  // it. Confirmed live on the first coverage batch: with only the
  // answered channel's cursor set, the engine found a months-old inbound
  // email on the other channel, treated it as unanswered, generated a
  // reply to it, then (on the 30s-2min re-check that a skipped reply
  // schedules) sent a second round of follow-ups.
  const journey = getContactMessages(contactId).filter((m) => CONVERSATION_CHANNELS.includes(m.channel)).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  for (const ch of ["sms", "email"]) {
    const last = latestOnChannel(journey.filter((m) => m.direction === "inbound"), ch);
    if (last && (!seen[ch] || new Date(last.createdAt) > new Date(seen[ch]))) seen[ch] = last.createdAt;
  }
  st.state = "waiting_reply";
  st.lastSeenInboundAt = { ...seen, [channel]: inboundAt };
  st.followUpCount = { ...counts, [channel]: 0 }; // a fresh reply resets this channel's cadence, same as the engine does
  st.lastActionAt = nowIso;
  st.nextActionAt = new Date(Date.now() + randomDelayMs(cfg.followUpWaitTimeRange || cfg.waitTimeRange)).toISOString();
  st.updatedAt = nowIso;
  mergeSafeWrite(AI_ACTIVE_STATES_FILE, [st]);
  return st;
}

// How often a continuous batch actually re-scans the segment for newly-
// matching contacts. NOT every scheduler tick (30s) -- buildCandidateList
// does a full readJson(CONTACTS_FILE) + per-contact segment match, and an
// unconditional full-contacts load on every tick was already confirmed
// live once as a direct cause of multi-second stalls (see the comment on
// processAiActiveBatches' own contact lookups above). A new lead doesn't
// need to be caught within 30 seconds; a few minutes is completely fine
// for "continuous coverage" and keeps this a periodic scan, not a hot loop.
const TOPUP_INTERVAL_MS = 5 * 60 * 1000;

// Creates (once) and periodically tops up the one continuous batch each
// active, segment-targeted agent owns -- see the file header comment for
// the overall design. Runs as its own read-modify-write pass, separate
// from (and before) the rest of processAiActiveBatches' own read, so that
// function's existing logic just naturally picks up whatever this creates
// or adds without needing any changes of its own.
export async function topUpContinuousBatches() {
  const agents = readJson(AI_AGENTS_FILE, []);
  const activeTargeted = agents.filter((a) => a.active && Array.isArray(a.activeConfig?.segmentIds) && a.activeConfig.segmentIds.length);
  if (!activeTargeted.length) return;

  const batches = readJson(AI_ACTIVE_BATCHES_FILE, []);
  const states = readJson(AI_ACTIVE_STATES_FILE, []);
  const allSegments = readJson(SEGMENTS_FILE, []);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let batchesChanged = false, statesChanged = false;
  const touchedBatches = new Map(); // id -> batch, every row this tick created/modified
  const newStates = []; // brand-new enrollments this tick -- never existing rows

  for (const agent of activeTargeted) {
    const cfg = agent.activeConfig || {};
    const ids = cfg.segmentIds;
    const segments = ids.map((id) => allSegments.find((s) => s.id === id)).filter(Boolean);
    if (!segments.length) continue;

    // Never the agent's coverage batch (see trackCoverageReply) -- that one
    // has no segment and is only ever fed by coverage itself.
    let batch = batches.find((b) => b.agentId === agent.id && b.continuous && !b.coverage);
    if (!batch) {
      batch = {
        id: randomUUID(), agentId: agent.id, continuous: true,
        segmentIds: ids, segmentNames: segments.map((s) => s.name),
        batchSize: Number(cfg.batchSize) || null, // null/0 = no total-enrollment cap
        contactIds: [], excludedCount: 0,
        status: "running", createdAt: nowIso, startedAt: nowIso,
      };
      batches.push(batch);
      batchesChanged = true;
      touchedBatches.set(batch.id, batch);
    }
    if (batch.status === "paused") continue;
    if (batch.lastToppedUpAt && nowMs - new Date(batch.lastToppedUpAt).getTime() < TOPUP_INTERVAL_MS) continue;

    // Segment/cap picks can change any time via autosave -- keep the batch's
    // own record of them current so the "Running batches" list and next
    // scan both reflect what's actually configured now, without needing to
    // delete/recreate the campaign. Anyone already enrolled stays enrolled
    // and keeps being worked regardless of a later segment change.
    const cap = Number(cfg.batchSize) || Infinity;
    if (JSON.stringify(batch.segmentIds) !== JSON.stringify(ids)) { batch.segmentIds = ids; batch.segmentNames = segments.map((s) => s.name); batchesChanged = true; }
    if (batch.batchSize !== (Number(cfg.batchSize) || null)) { batch.batchSize = Number(cfg.batchSize) || null; batchesChanged = true; }

    // Scoped to every batch this AGENT owns, not just this continuous one --
    // an older, pre-continuous-engine batch (or a deleted-and-recreated
    // continuous batch, e.g. via Fresh Start) can already be working some of
    // these same contacts. Confirmed live: scoping this to just batch.id let
    // a still-running legacy batch and a freshly (re)created continuous
    // batch both enroll the same 97 contacts, which would have sent every
    // one of them a duplicate cold-open. "Already enrolled" has to mean
    // "already enrolled by this agent, ever, under any batch."
    const agentBatchIds = new Set(batches.filter((b) => b.agentId === agent.id).map((b) => b.id));
    const enrolledIds = new Set(states.filter((s) => agentBatchIds.has(s.batchId)).map((s) => s.contactId));
    batch.lastToppedUpAt = nowIso;
    batchesChanged = true;
    touchedBatches.set(batch.id, batch);
    if (enrolledIds.size >= cap) continue;

    const result = buildCandidateList(segments, Infinity, agent.targeting);
    batch.excludedCount = result.excludedCount;
    let room = cap - enrolledIds.size;
    for (const c of result.candidates) {
      if (room <= 0) break;
      if (enrolledIds.has(c.id)) continue; // never re-enroll -- see file header comment
      const newState = { id: randomUUID(), batchId: batch.id, agentId: agent.id, contactId: c.id, state: "queued", followUpCount: 0, nextActionAt: nowIso, createdAt: nowIso, updatedAt: nowIso };
      states.push(newState);
      newStates.push(newState);
      batch.contactIds.push(c.id);
      enrolledIds.add(c.id);
      room--;
      statesChanged = true;
    }
  }

  // mergeSafeWrite, not a blind writeJson of the whole in-memory array --
  // this tick only has authority over the rows it actually touched
  // (touchedBatches/newStates), so anything else on disk (another tick's
  // concurrent write, processAiActiveBatches' own state updates) survives
  // the merge instead of getting silently stomped. See mergeSafeWrite's own
  // comment for the incident this was confirmed to cause.
  if (batchesChanged) mergeSafeWrite(AI_ACTIVE_BATCHES_FILE, [...touchedBatches.values()]);
  if (statesChanged) mergeSafeWrite(AI_ACTIVE_STATES_FILE, newStates);
}

export async function processAiActiveBatches() {
  await topUpContinuousBatches();
  const allBatches = readJson(AI_ACTIVE_BATCHES_FILE, []);
  if (!allBatches.length) return;
  const agents = readJson(AI_AGENTS_FILE, []);
  const states = readJson(AI_ACTIVE_STATES_FILE, []);
  const allSegments = readJson(SEGMENTS_FILE, []);
  const now = Date.now();
  let changed = false;

  // A lead who used up their follow-ups without ever replying (state
  // "done") isn't a dead end forever -- if they reply for real later on,
  // Kai should pick the conversation back up instead of leaving a genuine
  // reply permanently unanswered. Confirmed live: a real reply sent well
  // after the last follow-up went completely unanswered because "done"
  // (and a batch that auto-completed once nothing was left active) were
  // never reconsidered by anything below. Skipped for a batch the user
  // explicitly paused -- that's a deliberate "stop touching this", same as
  // everywhere else -- but a batch that merely auto-completed is exactly
  // the case this exists to undo.
  const reactivatedBatchIds = new Set();
  for (const st of states) {
    if (st.state !== "done") continue;
    const batch = allBatches.find((b) => b.id === st.batchId);
    if (!batch || batch.status === "paused") continue;
    const contact = getContactByIdFast(st.contactId);
    if (!contact) continue;
    const journey = getContactMessages(contact.id).filter((m) => CONVERSATION_CHANNELS.includes(m.channel)).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    // lastSeenInboundAt is per-channel (see waiting_reply below) -- a
    // channel this conversation never touched, or a pre-migration state
    // whose lastSeenInboundAt was still the old single-timestamp shape,
    // both just read as "nothing seen on this channel yet", which is the
    // correct, safe default either way.
    const seen = (st.lastSeenInboundAt && typeof st.lastSeenInboundAt === "object") ? st.lastSeenInboundAt : {};
    // The latest INBOUND specifically, not just the latest message overall
    // -- same Gmail-poll-lag reasoning as the waiting_reply loop below: a
    // genuinely new inbound can be ingested after this engine already sent
    // something (chronologically later) while still blind to it, burying
    // the inbound underneath if only "the last message" were checked.
    const reactivateChannel = ["sms", "email"].find((channel) => {
      const lastInbound = latestOnChannel(journey.filter((m) => m.direction === "inbound"), channel);
      return lastInbound && (!seen[channel] || new Date(lastInbound.createdAt).getTime() > new Date(seen[channel]).getTime());
    });
    if (reactivateChannel) {
      st.state = "waiting_reply";
      st.followUpCount = {};
      st.nextActionAt = new Date(now).toISOString();
      st.updatedAt = new Date().toISOString();
      changed = true;
      if (batch.status === "completed") reactivatedBatchIds.add(batch.id);
    }
  }
  if (reactivatedBatchIds.size) {
    const reactivated = [];
    for (const b of allBatches) if (reactivatedBatchIds.has(b.id)) { b.status = "running"; reactivated.push(b); }
    mergeSafeWrite(AI_ACTIVE_BATCHES_FILE, reactivated);
  }

  const batches = allBatches.filter((b) => b.status === "running");
  if (!batches.length) {
    if (changed) mergeSafeWrite(AI_ACTIVE_STATES_FILE, states);
    return;
  }

  const touchedStates = []; // every state actually processed this tick -- what the final merge-safe write below persists
  for (const batch of batches) {
    const agent = agents.find((a) => a.id === batch.agentId);
    if (!agent) continue;
    // The agent's own Active toggle is the master kill-switch for REAL
    // campaigns -- flipping it off stops every real batch it owns from
    // taking any further action, same as pausing each one individually. A
    // test-send-tracked batch (isTestBatch) is a single contact the user
    // explicitly, directly told to send a real message to (behind its own
    // confirm() dialog) -- confirmed live: turning that into "also flip the
    // agent live" just to get a real reply answered during testing isn't
    // what a one-off test should require, so it runs regardless of the
    // agent's own Active state.
    if (!agent.active && !batch.isTestBatch) continue;
    const cfg = agent.activeConfig || {};
    // A test-send-tracked contact (see ai_agents_backend.js's /test-send)
    // gets its own real single-contact batch so real replies actually get
    // real automatic follow-ups -- but its ongoing sends still need to stay
    // out of real Activity/reporting counts, same reasoning as the initial
    // one-off send itself.
    // A coverage batch's sends stay tagged ai_coverage so Activity/reporting
    // keep attributing them to the mode that actually started the
    // conversation (see trackCoverageReply).
    const sourceType = batch.isTestBatch ? "ai_active_test" : batch.coverage ? "ai_coverage" : "ai_active";

    // Cold-open volume cap (cfg.coldOpenPerHour, unset/0 = unlimited, same
    // as before this existed) -- every "queued" state used to fire its
    // first message the instant a batch started (see the batch-create loop
    // below, which stamps nextActionAt: now for the whole frozen list), so
    // a 200-lead batch sent 200 cold opens in the same tick. Counts actual
    // sends via st.coldOpenSentAt (stamped only once, right when a cold
    // open goes out below) in a rolling hour, across every batch this agent
    // owns -- not just this one -- so the cap is a real per-agent ceiling,
    // not one that resets per batch or per tick.
    const coldOpenCap = Number(cfg.coldOpenPerHour) || 0;
    let coldOpenBudget = coldOpenCap > 0
      ? Math.max(0, coldOpenCap - states.filter((s) => s.agentId === agent.id && s.coldOpenSentAt && now - new Date(s.coldOpenSentAt).getTime() < 3600000).length)
      : Infinity;

    const due = states.filter((s) => s.batchId === batch.id && ["queued", "waiting_reply"].includes(s.state) && (!s.nextActionAt || new Date(s.nextActionAt).getTime() <= now));
    touchedStates.push(...due);
    for (const st of due) {
      const contact = getContactByIdFast(st.contactId);
      if (!contact) { st.state = "done"; st.updatedAt = new Date().toISOString(); changed = true; continue; }

      const exclReason = isExcludable(contact);
      if (exclReason) { st.state = contact.status && TERMINAL_STATUSES.has(contact.status) ? "done" : "opted_out"; st.updatedAt = new Date().toISOString(); changed = true; continue; }

      if (batch.coverage) {
        // Coverage has no segment -- its standing "is Kai still allowed to
        // talk to this person" check is the same one maybeCoverInboundReply
        // applies on the way in: the agent still covers this lead's owner
        // (or "unassigned"), and an owned lead's owner is still Away.
        const coverIds = agent.targeting?.coverForUserIds || [];
        if (!coverIds.includes(contact.ownerId || "unassigned")) { st.state = "done"; st.updatedAt = new Date().toISOString(); changed = true; continue; }
        if (contact.ownerId) {
          const owner = readJson(USERS_FILE, []).find((u) => u.id === contact.ownerId);
          if (!owner || !owner.away || !owner.canUseAiActive) { st.state = "human_takeover"; st.updatedAt = new Date().toISOString(); changed = true; continue; }
        }
      } else if (!isStillTargeted(contact, agent, allSegments)) { st.state = "done"; st.updatedAt = new Date().toISOString(); changed = true; continue; }

      // Defense-in-depth against topUpContinuousBatches enrolling the same
      // contact twice in a race (two overlapping ticks each seeing a
      // not-yet-written enrollment) -- see its own write-safety comment.
      // If more than one active state exists for this (agent, contact)
      // pair, only the oldest is real; retire any newer duplicate here,
      // before it ever gets a chance to generate/send, rather than relying
      // on the race never happening. Confirmed live: this exact shape is
      // what let one contact receive duplicate sends minutes apart.
      const siblings = states.filter((s) => s.agentId === agent.id && s.contactId === contact.id && ["queued", "waiting_reply"].includes(s.state));
      if (siblings.length > 1) {
        const oldest = siblings.reduce((a, b) => new Date(a.createdAt) < new Date(b.createdAt) ? a : b);
        if (st.id !== oldest.id) { st.state = "done"; st.updatedAt = new Date().toISOString(); changed = true; continue; }
      }

      const journey = getContactMessages(contact.id).filter((m) => CONVERSATION_CHANNELS.includes(m.channel)).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

      // Human takeover -- a real person (not this engine, not the AI
      // Assist icons, both of which go through the normal compose Send
      // and land here as sourceType "inbox") sent this contact something
      // MORE RECENTLY THAN Kai's own last action here. Only meaningful
      // once Kai has actually made contact (st.lastActionAt is set) --
      // for a still-"queued" lead who's never been messaged by this batch
      // yet, `!st.lastActionAt` used to short-circuit this to true for
      // ANY non-ai_active outbound in the contact's ENTIRE history (a
      // years-old marketing campaign or sequence send, unrelated to
      // anyone actively working this lead now), which falsely marked
      // every fresh cold-open as "human_takeover" before Kai ever sent
      // anything -- confirmed live: a batch of 9 came back 0 sent, 9
      // human_takeover. Old campaign history has no bearing on whether
      // AI Active should send its own first message.
      // Replaced (2026-10-16): a human's message used to end the agent's
      // conversation for good (state "human_takeover"). Now any team message
      // inside the buffer (humanBufferMs, default 45 days) puts the lead on
      // hold instead: no replies, no follow-ups, no cold open, until the
      // buffer runs out after the human's LAST message. Everything the lead
      // said up to now is the human's to answer, so it's marked seen, and
      // the follow-up count starts fresh for when the agent picks back up.
      const heldUntil = humanBufferUntil(journey, cfg, now);
      if (heldUntil) {
        if (typeof st.lastSeenInboundAt !== "object" || !st.lastSeenInboundAt) st.lastSeenInboundAt = {};
        for (const ch of ["sms", "email"]) {
          const lastIn = latestOnChannel(journey.filter((m) => m.direction === "inbound"), ch);
          if (lastIn) st.lastSeenInboundAt[ch] = lastIn.createdAt;
        }
        st.followUpCount = {};
        st.nextActionAt = new Date(heldUntil).toISOString();
        st.updatedAt = new Date().toISOString();
        changed = true;
        continue;
      }

      try {
        if (st.state === "queued") {
          // Over the volume cap for this hour -- leave it queued (still
          // "due" as far as nextActionAt is concerned) rather than spending
          // an AI generation call on it, and pick it back up next tick once
          // the rolling hour has room again.
          if (coldOpenBudget <= 0) continue;
          // Outside the configured Cold-Open Schedule window (see
          // isWithinSendWindow) -- same "leave it queued, skip without
          // spending an AI generation call" shape as the budget check right
          // above. No new nextActionAt scheduling needed: it's still `due`
          // (nextActionAt in the past) so the next tick just re-checks the
          // window again in ~30s, same as it already does for every other
          // still-queued contact.
          if (!isWithinSendWindow(agent, contact, now)) continue;
          const opener = await generateColdOpen(agent, contact, cfg);
          if (opener.sendable) {
            // Hits every enabled/available channel for the first touch (see
            // generateColdOpen) -- send each opener in turn rather than just
            // the first.
            for (const o of opener.openers) {
              await sendViaChannel(contact, o.channel, o.body, agent.id, o.subject, sourceType, cfg.emailSenderId);
            }
            st.state = "waiting_reply";
            st.lastActionAt = new Date().toISOString();
            st.coldOpenSentAt = st.lastActionAt;
            coldOpenBudget--;
            st.nextActionAt = new Date(now + randomDelayMs(cfg.waitTimeRange)).toISOString();
          } else {
            st.state = "done"; // nothing sendable (e.g. neither channel enabled, or model judged no-go)
          }
        } else if (st.state === "waiting_reply") {
          // SMS and email are tracked as fully independent sub-conversations
          // here -- confirmed live, three real bugs from treating them as
          // one shared cursor: (1) a reply could go out on whichever channel
          // happened to have the chronologically-latest message overall,
          // answering an SMS with an email or an email with a text; (2) the
          // no-reply follow-up branch hardcoded "email if the contact has
          // one, else sms", so an active SMS conversation with an email
          // address on file got silently abandoned in favor of emailing
          // instead; (3) once the shared cursor advanced past an inbound on
          // one channel (because a LATER message arrived on the other
          // channel), that first channel's message could never trigger its
          // own reply. Each channel below only ever reacts to and replies on
          // ITS OWN messages.
          if (typeof st.lastSeenInboundAt !== "object" || !st.lastSeenInboundAt) st.lastSeenInboundAt = {};
          if (typeof st.followUpCount !== "object" || !st.followUpCount) st.followUpCount = {};
          const maxFollowUps = Number.isFinite(cfg.maxFollowUps) ? cfg.maxFollowUps : MAX_FOLLOWUPS;
          let anyChannelStillActive = false;
          const nextTimes = [];
          for (const channel of ["sms", "email"]) {
            if (st.state !== "waiting_reply") break; // escalated/hot_handoff from the other channel this same tick
            const chJourney = journey.filter((m) => m.channel === channel);
            if (!chJourney.length) continue; // Kai has never touched this channel with this contact
            // The single most-recent message on this channel isn't reliable
            // for "is there something to reply to" -- Gmail's own inbound
            // poll has real lag, so a genuinely new inbound can get ingested
            // (by real Gmail send time) AFTER a follow-up this engine
            // already sent while it was still blind to that reply. Once
            // that happens, the inbound sorts chronologically BEFORE the
            // follow-up and is permanently buried under it if this only
            // ever looks at "the last message overall". Confirmed live: an
            // inbound reply never got answered at all because two
            // follow-ups this engine sent (using its own later, but
            // earlier-known timestamps) sorted after it. Finding the latest
            // INBOUND specifically sidesteps that regardless of send-order
            // surprises.
            const lastInbound = [...chJourney].reverse().find((m) => m.direction === "inbound");
            const seenAt = st.lastSeenInboundAt[channel];
            const hasNewInbound = lastInbound && (!seenAt || new Date(lastInbound.createdAt).getTime() > new Date(seenAt).getTime());
            if (hasNewInbound && (now - new Date(lastInbound.createdAt).getTime()) < messageBufferMs(cfg)) {
              // Still inside the settle buffer -- catches a second rapid-fire
              // message on THIS channel before generating anything.
              // Deliberately does NOT touch lastSeenInboundAt -- still
              // "pending a reply", not "no reply yet".
              anyChannelStillActive = true;
              nextTimes.push(new Date(lastInbound.createdAt).getTime() + messageBufferMs(cfg));
              continue;
            }
            if (hasNewInbound) {
              st.lastSeenInboundAt[channel] = lastInbound.createdAt;
              const result = await generateAgentReply(agent, contact.id, inboundMessageText(lastInbound), { autoSend: true, senderName: agent.name });
              if (result.blacklisted) { st.state = "done"; continue; } // loop's own state check breaks out next -- no follow-up on the other channel
              if (result.skip) {
                anyChannelStillActive = true;
                nextTimes.push(now + randomDelayMs(cfg.waitTimeRange));
              } else if (result.escalate) {
                st.state = "escalated";
              } else if (result.text) {
                await sendViaChannel(contact, channel, result.text, agent.id, undefined, sourceType, cfg.emailSenderId);
                st.lastActionAt = new Date().toISOString();
                if (result.buyingSignal) { st.state = "hot_handoff"; }
                else {
                  st.followUpCount[channel] = 0; // fresh reply resets this channel's own follow-up cadence
                  anyChannelStillActive = true;
                  nextTimes.push(now + randomDelayMs(cfg.waitTimeRange));
                }
              }
              continue;
            }
            // No reply yet on this channel -- a varied-timing follow-up,
            // capped independently per channel (maxFollowUps/
            // followUpWaitTimeRange, falling back to waitTimeRange/
            // MAX_FOLLOWUPS) so one channel exhausting its follow-ups never
            // stops the other from still following up on its own cadence.
            if ((st.followUpCount[channel] || 0) >= maxFollowUps) continue; // this channel is done; the other may not be
            // Only a channel Kai has actually spoken on gets a no-reply
            // follow-up. chJourney being non-empty isn't that: a lead's
            // history carries campaign/automation blasts on channels Kai
            // never used (confirmed live: SMS-only coverage conversations
            // got a Kai follow-up EMAIL because of old campaign emails).
            // A team member's message counts as "ours" here too: after a
            // human handled the lead and the buffer ran out, the agent
            // follows up on THAT conversation instead of treating the
            // lead's replies to the human as unanswered.
            const kaiSendsHere = chJourney.filter((m) => agentSendsOnChannel([m]).length || (m.direction === "outbound" && isHumanOutbound(m.sourceType)));
            if (!kaiSendsHere.length) continue;
            // The cadence is measured from Kai's own last message on this
            // channel (journey truth, not just nextActionAt) -- any channel
            // can pull nextActionAt earlier (a skipped reply re-checks in
            // 30s-2min), and before this the follow-up branch re-fired on
            // every such revisit. Confirmed live: three leads got two
            // follow-ups two minutes apart. st.nudgeNow is a one-shot
            // bypass set by hand when a backlog is pushed through early.
            const lastKaiAt = new Date(kaiSendsHere.at(-1).createdAt).getTime();
            // ...and spoken on since the lead's latest message. A channel
            // Kai last used before the lead's most recent reply isn't the
            // live conversation -- confirmed live: a lead who replied to
            // Kai's EMAIL got a follow-up TEXT because Kai had cold-texted
            // him weeks earlier.
            const lastInboundAny = [...journey].reverse().find((m) => m.direction === "inbound");
            if (lastInboundAny && new Date(lastInboundAny.createdAt).getTime() > lastKaiAt) continue;
            const minGap = minDelayMs(cfg.followUpWaitTimeRange || cfg.waitTimeRange);
            if (now - lastKaiAt < minGap && !st.nudgeNow) { anyChannelStillActive = true; nextTimes.push(lastKaiAt + minGap); continue; }
            // Follow-ups respect the Cold-Open Schedule window too (a reply
            // to something the lead just sent still goes out any time). A
            // 1-2 day follow-up cadence lands at whatever hour the clock
            // says, so without this a lead who texted at 9pm got nudged at
            // 3am. Outside the window: keep the state active and look again
            // in 30 minutes -- not a skipped follow-up, a delayed one.
            if (!isWithinSendWindow(agent, contact, now)) { anyChannelStillActive = true; nextTimes.push(now + 30 * 60 * 1000); continue; }
            // The instruction defers to the prompt's own FOLLOW-UPS section
            // -- it used to suggest "offer a couple concrete options, e.g.
            // 'is it more like X, or...'", which is exactly the either/or
            // the prompt's first rule forbids, and real follow-ups went out
            // that way (confirmed live).
            const followUpNo = (st.followUpCount[channel] || 0) + 1;
            const result = await generateAgentReply(agent, contact.id, `(The lead hasn't replied to your last ${channel === "sms" ? "text" : "email"} yet. This is follow-up #${followUpNo} of ${maxFollowUps} -- write it per your FOLLOW-UPS rules: short, continues YOUR last message, ONE fully open question with no options or either/or, no "checking in". If your last message contained an application or booking link, ask whether it went through and include the same link again.)`, { autoSend: true, senderName: agent.name, skipGrounding: true });
            if (result.blacklisted) { st.state = "done"; continue; }
            if (!result.skip && !result.escalate && result.text) {
              const sent = await sendViaChannel(contact, channel, result.text, agent.id, undefined, sourceType, cfg.emailSenderId);
              // null = no address on this channel, ok:false = provider
              // refused -- neither is a follow-up that happened.
              if (sent === null || sent?.ok === false) continue;
              st.followUpCount[channel] = (st.followUpCount[channel] || 0) + 1;
              st.lastActionAt = new Date().toISOString();
              anyChannelStillActive = true;
              nextTimes.push(now + randomDelayMs(cfg.followUpWaitTimeRange || cfg.waitTimeRange));
            }
          }
          delete st.nudgeNow; // one-shot, whether or not anything went out
          if (st.state === "waiting_reply") {
            st.state = anyChannelStillActive ? "waiting_reply" : "done";
            if (anyChannelStillActive) st.nextActionAt = new Date(Math.min(...nextTimes)).toISOString();
          }
        }
      } catch (err) {
        console.error(`[ai-active] batch ${batch.id} contact ${contact.id} failed:`, err.message);
      }
      st.updatedAt = new Date().toISOString();
      changed = true;
    }

    // Auto-complete a batch once nothing in it can still act. Never for a
    // continuous batch -- it staying "running" (not "completed") is what
    // lets topUpContinuousBatches keep enrolling newly-matching contacts
    // into it indefinitely; completing it the moment it's briefly empty
    // would silently turn "continuous" back into a one-shot batch.
    const stillActive = batch.continuous || batch.coverage || states.some((s) => s.batchId === batch.id && ["queued", "waiting_reply"].includes(s.state));
    if (!stillActive) {
      const batches2 = readJson(AI_ACTIVE_BATCHES_FILE, []);
      const b2 = batches2.find((b) => b.id === batch.id);
      if (b2 && b2.status === "running") { b2.status = "completed"; writeJson(AI_ACTIVE_BATCHES_FILE, batches2); }
    }
  }
  if (changed) mergeSafeWrite(AI_ACTIVE_STATES_FILE, touchedStates);
}
