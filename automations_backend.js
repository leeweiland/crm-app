import { statusMatches, statusRefsToIds } from "./refs.js";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, USERS_FILE } from "./auth_backend.js";
import { matchesSegment, resolveBulkContactIds, segmentMembers } from "./segments_shared.js";
import { getAllContacts, getContactById, queueContactTagChange, getContactsMapByIds } from "./contacts_db.js";
// Enrollments live in SQLite now (2026-10-08) -- see automation_enrollments_db.js
// for why the JSON file they used to live in was the single largest cost
// behind every email open taking 20+ seconds to process.
import {
  saveEnrollment as dbSaveEnrollment, saveEnrollments, getEnrollment, hasActiveEnrollment,
  listEnrollments, listDueEnrollments, completeActiveEnrollments, listDripQueue,
  stepCounts as dbStepCounts, countsByAutomation, automationStats as dbAutomationStats,
} from "./automation_enrollments_db.js";
import { sendEmail, reconstructEmailBody } from "./email_backend.js";
import { addToCustomAudience } from "./facebook_backend.js";
import { fireWorkflowTrigger } from "./workflows_backend.js";
import { addToGoogleCustomerList } from "./google_audience_backend.js";
import { maybeSnapshotVersion, listVersions, getVersion } from "./versions_shared.js";
import { getEmailTheme, getComplianceSettings } from "./integrations_backend.js";
import { PAUSED, freeze, unfreeze } from "./blacklist_pause.js";
import { BOOKINGS_FILE, EVENT_TYPES_FILE, applyBookingTokens, getBookingTokenValues } from "./scheduling_backend.js";
import { getMessagesForSource } from "./message_log.js";
import { replyPauseUntil, cleanReplyPause } from "./reply_pause.js";
import { getMessageByProviderId } from "./messages_db.js";
import { bestSendHourFor, releaseAtForHour } from "./send_time_db.js";
import { AC_CAMPAIGN_META_FILE, AC_CAMPAIGN_BODIES_FILE, AC_CAMPAIGN_STATS_FILE, getAcCampaignHtml, acPlainPreview } from "./ac_sync.js";

// Which booking a step's %EVENTNAME%/%WHEN%/etc tokens refer to: the exact
// booking that triggered enrollment when there is one (booking_created
// trigger), otherwise this contact's next upcoming confirmed booking of
// ANY event type -- most automations/sequences here aren't triggered by
// the booking itself (a lead comes in off a list/tag and is *separately*
// on the books for a call), so gating tokens to only the booking_created
// trigger left them unavailable for exactly the "your call is on ..."
// content this business actually sends.
function resolveTokenBooking(contactId, bookingId) {
  const bookings = readJson(BOOKINGS_FILE, []);
  if (bookingId) return bookings.find(b => b.id === bookingId) || null;
  const now = Date.now();
  return bookings
    .filter(b => b.contactId === contactId && b.status === "confirmed" && new Date(b.startAt).getTime() > now)
    .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0] || null;
}

export const AUTOMATIONS_FILE = "crm_automations.json";
export const AUTOMATION_VERSIONS_FILE = "crm_automation_versions.json";
const VERSIONED_FIELDS = ["name", "triggers", "steps", "startStepId", "goal"];
// A send_email step's failure retries up to this many times, waiting this
// long between attempts, before giving up and moving on -- see
// advanceEnrollment's send_email branch.
const SEND_STEP_MAX_RETRIES = 3;
const SEND_STEP_RETRY_DELAY_MS = 5 * 60 * 1000;
function automationSnapshotFields(automation) {
  const out = {};
  for (const k of VERSIONED_FIELDS) out[k] = automation[k];
  return out;
}

// "page_visit" fires from tracking_backend.js's /api/track/pageview (the
// crm_cid cookie set on a tracked email-link click identifies the browser).
// "form_submitted" fires from forms_backend.js once a public form submission
// has been matched/upserted to a contact.
// "booking_created" fires from scheduling_backend.js once a public booking
// has been matched/upserted to a contact -- same shape as form_submitted.
// "add_to_facebook_audience" degrades gracefully -- see facebook_backend.js
// -- same "not configured yet" pattern as SES/Twilio.
// "link_requested": a buyer typed their email on a low-ticket product's "Get my
// link" page (Lee, 2026-12-19: the "... GET MY LINK" automations).
export const TRIGGER_TYPES = ["list_subscribe", "tag_added", "email_opened", "email_clicked", "page_visit", "form_submitted", "booking_created", "segment_member", "link_requested"];
export const STEP_TYPES = ["send_email", "wait", "add_tag", "remove_tag", "add_to_facebook_audience", "add_to_google_audience", "condition", "jump_to_automation", "end_automation", "goal", "drip"];

function getContact(id) { return getContactById(id); }
function waitStepMs(step) {
  const c = step?.config || {};
  return c.unit === "days" ? c.amount * 86400000 : c.unit === "hours" ? c.amount * 3600000 : c.amount * 60000;
}
// Predictive sending for an automation email (2026-10-16). Returns the
// moment to hold this send until, or null to send now. Never holds:
//   - the toggle is off for this step (predictiveSend === false; default on);
//   - it's this contact's FIRST email in this automation (no other
//     send_email step in their history) -- first touches go out immediately;
//   - the wait(s) since their previous email in this automation add up to
//     under a day -- a "wait 1/2/3 hours" follow-up keeps its exact timing.
// Read off the enrollment's own history, so it follows the path this
// contact actually took through any branches. Otherwise: hold until the
// contact's best engagement hour (see send_time_db.js), within 24 hours.
function predictiveHoldUntil(enrollment, automation, step) {
  if (step.config?.predictiveSend === false) return null;
  const hist = enrollment.history || [];
  let waitedMs = 0, hadPriorEmail = false;
  for (let i = hist.length - 2; i >= 0; i--) { // -1 is this step's own entry
    const s = automation.steps[hist[i].stepId];
    if (!s) continue;
    if (s.type === "send_email" && s.id !== step.id) { hadPriorEmail = true; break; }
    if (s.type === "wait") waitedMs += Number(waitStepMs(s)) || 0;
  }
  if (!hadPriorEmail || waitedMs < 86400000) return null;
  const now = Date.now();
  const at = releaseAtForHour(now, bestSendHourFor(enrollment.contactId));
  return at > now + 60000 ? new Date(at).toISOString() : null;
}

// A reply-branch run (see handleEmailReply) is never stored -- it runs once, start to finish.
function saveEnrollment(enrollment) { if (!enrollment.transient) dbSaveEnrollment(enrollment); }
function completeEnrollment(enrollment) {
  enrollment.status = "completed";
  enrollment.updatedAt = new Date().toISOString();
  saveEnrollment(enrollment);
}

// Goal step: a "goal" is a step like any other, wherever it was added. A
// contact who walks into it normally just passes through. But when the goal
// event happens (currently: their status changed to X -- blank status means
// any change) while they're still EARLIER in the flow, they're pulled down to
// that goal step and carry on with whatever follows it (skipping everything
// between). A contact already past the goal, or on a branch that never
// reaches it, is left alone. Called from the same contacts_backend.js /
// flows_backend.js status-change hooks as before.
function goalStepMatches(step, statusValue) {
  const cfg = step.config || {};
  return (cfg.trigger || "lead_status_change") === "lead_status_change" && statusMatches(cfg.status, statusValue);
}
// Nearest matching goal step ahead of fromStepId, following next/yes/no links
// breadth-first.
function findGoalAhead(automation, fromStepId, statusValue) {
  const seen = new Set();
  const queue = [fromStepId];
  while (queue.length) {
    const id = queue.shift();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const s = automation.steps[id];
    if (!s) continue;
    if (s.type === "goal" && goalStepMatches(s, statusValue)) return s;
    if (s.type === "condition") queue.push(s.yesStepId, s.noStepId); else queue.push(s.nextStepId);
  }
  return null;
}
function moveEnrollmentToGoal(enrollment, automation, goalStep) {
  const now = new Date().toISOString();
  enrollment.history.push({ stepId: goalStep.id, at: now, goal: true });
  enrollment.goalHits = [...(enrollment.goalHits || []), goalStep.id];
  enrollment.goalMetAt = now;
  enrollment.waitUntil = null;
  enrollment.stepRetryCount = 0;
  delete enrollment.reenterCurrentStep;
  enrollment.currentStepId = goalStep.nextStepId || null;
  enrollment.updatedAt = now;
  if (!enrollment.currentStepId) { enrollment.status = "goal_met"; saveEnrollment(enrollment); return; } // goal was the last step
  saveEnrollment(enrollment);
  advanceEnrollment(enrollment, automation).catch(e => console.error("[automations] advance after goal failed", e.message));
}
export function checkAutomationGoal(trigger, contactId, statusValue) {
  if (!contactId || trigger !== "lead_status_change") return;
  const automations = readJson(AUTOMATIONS_FILE, []).filter(a => a.active && Object.values(a.steps || {}).some(s => s.type === "goal"));
  if (!automations.length) return;
  const enrollments = listEnrollments({ contactId, status: "active" });
  for (const a of automations) {
    for (const e of enrollments.filter(x => x.automationId === a.id)) {
      const goal = findGoalAhead(a, e.currentStepId, statusValue);
      if (goal) moveEnrollmentToGoal(e, a, goal);
    }
  }
}

// ── Trigger firing — called from contacts_backend.js (list/tag changes)
// and email_backend.js (SES open/click webhook + click-tracking redirect).
// This is the ONE place any future event source (Framer webhook, Twilio
// inbound SMS) needs to call into to enroll contacts. ─────────────────
// An automation can have several OR'd start triggers (e.g. "any email
// open" OR "any email click" OR "visits any page" all doing the same
// thing) -- mirrors ActiveCampaign's multi-trigger automations, where a
// single fired event only needs to satisfy ONE of the automation's
// triggers of the matching type, not all of them.
function triggerMatches(trig, type, { listId, tagId, path, formId, eventTypeId, productSku }) {
  if (trig.type !== type) return false;
  const cfg = trig.config || {};
  if (type === "list_subscribe" && cfg.listId) return cfg.listId === listId;
  if (type === "tag_added" && cfg.tagId) return cfg.tagId === tagId;
  if (type === "page_visit" && cfg.urlContains) return String(path || "").includes(cfg.urlContains);
  if (type === "form_submitted" && cfg.formId) return cfg.formId === formId;
  if (type === "booking_created" && cfg.eventTypeId) return cfg.eventTypeId === eventTypeId;
  if (type === "link_requested") return cfg.productSku === productSku;
  // email_opened / email_clicked: any tracked email counts for v1 -- no
  // per-campaign trigger scoping yet. Also the no-scoping-config fallback
  // for the other types above (any list/tag/form/event type).
  return true;
}
export function fireTrigger(type, { contactId, listId, tagId, path, formId, eventTypeId, bookingId }) {
  if (!TRIGGER_TYPES.includes(type) || !contactId) return;
  const automations = readJson(AUTOMATIONS_FILE, []).filter(a => a.active);
  for (const automation of automations) {
    const triggers = automation.triggers || [];
    if (triggers.some(t => triggerMatches(t, type, { listId, tagId, path, formId, eventTypeId }))) {
      enrollContact(automation, contactId, { bookingId });
    }
  }
}

// "Get my link": starts that product's link automation(s). The first email goes to
// the address they typed, even after an old unsubscribe (they just asked for it).
// Asking again starts over, so a later step they're waiting on never blocks the link.
export function fireLinkRequested({ productSku, contactId, email }) {
  const matching = contactId ? readJson(AUTOMATIONS_FILE, []).filter(a => a.active && (a.triggers || []).some(t => triggerMatches(t, "link_requested", { productSku }))) : [];
  for (const automation of matching) {
    completeActiveEnrollments(automation.id, contactId, new Date().toISOString());
    enrollContact(automation, contactId, { linkRequestedBy: email });
  }
  // The same request starts that product's "Get my link" text sequence too.
  if (contactId) fireWorkflowTrigger("link_requested", { contactId, productSku });
  if (!matching.length) console.error(`[automations] link requested for ${productSku}: no contact or no active "Get my link" automation, nothing sent`);
  return matching.length;
}

// context.bookingId (only ever set for a booking_created trigger) rides
// along on the enrollment itself so a later send_email step -- possibly
// after a wait step, well after the triggering request has returned --
// can still look up which specific booking this contact's journey through
// the automation is about, to resolve %WHEN%/%DATE%/%TIME% etc.
// "If they reply" branch on a send_email step (step.onReplyStepId). An inbound
// email whose In-Reply-To/References names one of our sends (SES wraps its
// MessageId as <id@region.amazonses.com>) runs that step's reply branch for
// the contact -- once per contact per email, straight through, without moving
// them anywhere in the main chain. Its emails go out as replies in the same
// thread. Called from gmail_backend.js for every inbound email from a contact.
export async function handleEmailReply(contactId, { inReplyTo, references, messageIdHeader } = {}) {
  if (!contactId) return;
  const ids = [...new Set((`${references || ""} ${inReplyTo || ""}`.match(/<[^<>\s]+>/g) || []).map(t => t.slice(1, -1).split("@")[0]))].reverse();
  for (const providerId of ids) {
    const sent = getMessageByProviderId(providerId);
    if (!sent || sent.contactId !== contactId || sent.sourceType !== "automation_step") continue;
    const [automationId, stepId] = String(sent.sourceId || "").split(":");
    const automation = readJson(AUTOMATIONS_FILE, []).find(a => a.id === automationId);
    const step = automation?.steps?.[stepId];
    if (!automation?.active || step?.type !== "send_email" || !step.onReplyStepId) return;
    const onceKey = `${automationId}:reply:${stepId}`;
    if (listEnrollments({ automationId: onceKey, contactId }).length) return;
    const now = new Date().toISOString();
    dbSaveEnrollment({ id: randomUUID(), automationId: onceKey, contactId, status: "completed", currentStepId: null, enteredAt: now, updatedAt: now, waitUntil: null, history: [] });
    const run = {
      id: randomUUID(), automationId, contactId, status: "active", currentStepId: step.onReplyStepId,
      enteredAt: now, updatedAt: now, waitUntil: null, history: [], transient: true,
      replyHeaders: messageIdHeader ? [{ Name: "In-Reply-To", Value: messageIdHeader }, { Name: "References", Value: [references, messageIdHeader].filter(Boolean).join(" ") }] : null,
    };
    await advanceEnrollment(run, automation);
    return;
  }
}

export function enrollContact(automation, contactId, context) {
  // An inactive automation must never start (or resume) sending -- the
  // trigger-fired path already filtered on `.active` before calling here,
  // but manual/API enrollment and jump_to_automation didn't, so a toggled-
  // off automation could still email a contact.
  if (!automation.active) return;
  if (hasActiveEnrollment(automation.id, contactId)) return;
  const enrollment = {
    id: randomUUID(), automationId: automation.id, contactId,
    status: "active", currentStepId: automation.startStepId || null,
    enteredAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    waitUntil: null, history: [], bookingId: context?.bookingId || null,
    ...(context?.linkRequestedBy ? { linkRequestedBy: context.linkRequestedBy } : {}),
  };
  dbSaveEnrollment(enrollment);
  if (!enrollment.currentStepId) { completeEnrollment(enrollment); return; }
  advanceEnrollment(enrollment, automation).catch(e => console.error("[automations] advance failed", e.message));
}

// Runs an enrollment forward through steps until it hits a wait step (pauses,
// scheduler.js resumes it later), runs out of steps (completes), or an
// end_automation step targeting itself. A guard caps iterations so a
// mis-wired loop (step A -> step B -> step A) can't hang the request/tick.
async function advanceEnrollment(enrollment, automation) {
  automation = automation || readJson(AUTOMATIONS_FILE, []).find(a => a.id === enrollment.automationId);
  if (!automation || !automation.active) return; // paused mid-flight -- resumes once reactivated
  // Blacklisted (Settings -> Opt Out): stays on this step until the status changes.
  if (!enrollment.transient && !enrollment.linkRequestedBy && getContact(enrollment.contactId)?.status === "BLACKLIST" && getComplianceSettings().blacklistAutoOptOut) {
    freeze(enrollment, null);
    enrollment.waitUntil = null;
    enrollment.updatedAt = enrollment.blacklistPausedAt;
    saveEnrollment(enrollment);
    return;
  }
  let guard = 0;
  while (enrollment.status === "active" && enrollment.currentStepId && guard++ < 200) {
    const step = automation.steps[enrollment.currentStepId];
    if (!step) { completeEnrollment(enrollment); return; }
    enrollment.history.push({ stepId: step.id, at: new Date().toISOString() });

    if (step.type === "wait") {
      const ms = step.config.unit === "days" ? step.config.amount * 86400000
        : step.config.unit === "hours" ? step.config.amount * 3600000
        : step.config.amount * 60000;
      enrollment.waitUntil = new Date(Date.now() + (Number(ms) || 0)).toISOString();
      saveEnrollment(enrollment);
      return; // pauses here -- scheduler.js's advanceDueEnrollments() resumes it
    }

    if (step.type === "drip") {
      // Joins this step's queue (waitUntil null = not due); releaseDripQueues
      // lets config.perDay of them through per day.
      enrollment.waitUntil = null;
      saveEnrollment(enrollment);
      return;
    }

    if (step.type === "send_email") {
      // Pause When They Reply (reply_pause.js): they texted/emailed in, so
      // this email waits on this same step until the pause ends. Booking
      // reminders, "Get my link" sends and "If they reply" branches never wait.
      const pausedUntil = enrollment.transient || enrollment.bookingId || enrollment.linkRequestedBy ? null : replyPauseUntil(enrollment.contactId, automation);
      if (pausedUntil) {
        enrollment.waitUntil = pausedUntil;
        enrollment.replyPausedAt = new Date().toISOString();
        saveEnrollment(enrollment);
        return;
      }
      // Predictive hold: parks the enrollment ON this step with waitUntil set
      // (same mechanism the send-retry below uses). advanceDueEnrollments
      // re-runs a due send_email step rather than skipping it, and
      // predictiveHeldStepId makes that second pass send instead of holding again.
      if (enrollment.predictiveHeldStepId === step.id) delete enrollment.predictiveHeldStepId;
      else {
        const holdUntil = predictiveHoldUntil(enrollment, automation, step);
        if (holdUntil) {
          enrollment.waitUntil = holdUntil;
          enrollment.predictiveHeldStepId = step.id;
          saveEnrollment(enrollment);
          return;
        }
      }
      const contact = getContact(enrollment.contactId);
      if (contact) {
        let subject = step.config.subject || "";
        let previewText = step.config.previewText;
        let blocks = step.config.blocks || [];
        // Resolve %EVENTNAME%/%WHEN%/%DATE%/%TIME%/etc (see
        // scheduling_backend.js) before the normal contact merge tags run
        // inside sendEmail(), same substitution scheduling_backend.js's own
        // confirmation/reminder sends do. No booking found (never booked,
        // or nothing upcoming) just leaves these tokens unresolved as
        // literal text -- same "didn't customize it" fallback behavior as
        // an unset subject/blocks.
        const booking = resolveTokenBooking(enrollment.contactId, enrollment.bookingId);
        const et = booking ? readJson(EVENT_TYPES_FILE, []).find(e => e.id === booking.eventTypeId) : null;
        let perRecipient = false; // their own booking details are in the body
        if (booking && et) {
          const tokens = getBookingTokenValues(booking, et);
          const plain = JSON.stringify([previewText, blocks]);
          subject = applyBookingTokens(subject, tokens);
          if (previewText) previewText = applyBookingTokens(previewText, tokens);
          blocks = blocks.map(b => (b.type === "text" && b.html) ? { ...b, html: applyBookingTokens(b.html, tokens) } : b);
          perRecipient = JSON.stringify([previewText, blocks]) !== plain;
        }
        // "Send from" a teammate (Lee, 2026-12-06): their name + address
        // (replies go to them). Unset = the account's default sender.
        const fromUser = step.config.fromUserId ? readJson(USERS_FILE, []).find(u => u.id === step.config.fromUserId && !u.archived && u.email) : null;
        // "Get my link" (fireLinkRequested): only the first email, the link they asked for.
        const asked = enrollment.linkRequestedBy && !enrollment.history.some(h => h.stepId !== step.id && automation.steps[h.stepId]?.type === "send_email");
        const result = await sendEmail({
          to: asked ? enrollment.linkRequestedBy : contact.email, ...(asked ? { transactional: true } : {}), subject, previewText, blocks, theme: step.config.theme,
          ...(fromUser ? { from: `${`${fromUser.first || ""} ${fromUser.last || ""}`.trim() || fromUser.email} <${fromUser.email}>` } : {}),
          footerTemplateId: step.config.footerTemplateId, contactId: contact.id, perRecipient,
          sourceType: "automation_step", sourceId: `${automation.id}:${step.id}`,
          ...(enrollment.replyHeaders ? { headers: enrollment.replyHeaders } : {}),
        });
        // A transient failure here used to be permanent -- silently logged
        // "failed" and the enrollment moved straight past this step with no
        // retry and nothing visible to notice. Confirmed live: a real lead
        // never got their welcome email this way. opted_out is a genuine,
        // permanent reason to skip -- retrying that would just keep hitting
        // the same opt-out forever, so it counts as "done", not "failed".
        if (!result.ok && result.reason !== "opted_out") {
          const retryCount = (enrollment.stepRetryCount || 0) + 1;
          if (retryCount <= SEND_STEP_MAX_RETRIES) {
            enrollment.stepRetryCount = retryCount;
            enrollment.waitUntil = new Date(Date.now() + SEND_STEP_RETRY_DELAY_MS).toISOString();
            saveEnrollment(enrollment);
            return; // pauses here like a wait step -- advanceDueEnrollments resumes and retries this exact step
          }
          // Retries exhausted -- move on rather than leaving the enrollment
          // stuck here forever (which would also block ever re-enrolling
          // this contact, via enrollContact's own active-enrollment check).
        }
      }
      enrollment.stepRetryCount = 0;
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_tag") {
      // Batched contact write (2026-10-08) -- was saveContact() per step, a
      // full 194MB streaming rewrite of crm_contacts.json each time; see
      // queueContactTagChange's own comment in contacts_db.js.
      const contact = getContact(enrollment.contactId);
      if (contact && step.config.tagId && !(contact.tags || []).includes(step.config.tagId)) queueContactTagChange(enrollment.contactId, { add: step.config.tagId });
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "remove_tag") {
      const contact = getContact(enrollment.contactId);
      if (contact && step.config.tagId) queueContactTagChange(enrollment.contactId, { remove: step.config.tagId });
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_to_facebook_audience") {
      const contact = getContact(enrollment.contactId);
      if (contact && step.config.audienceId) {
        await addToCustomAudience({ email: contact.email, phone: contact.phone, audienceId: step.config.audienceId }).catch(e => console.error("[automations] facebook audience add failed", e.message));
      }
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "add_to_google_audience") {
      const contact = getContact(enrollment.contactId);
      if (contact && step.config.userListId) {
        const r = await addToGoogleCustomerList(step.config.userListId, [{ email: contact.email, phone: contact.phone }]).catch(e => ({ ok: false, reason: e.message }));
        if (!r.ok) console.error("[automations] google customer list add failed", r.reason);
      }
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "condition") {
      const contact = getContact(enrollment.contactId);
      const matched = contact ? matchesSegment(contact, step.config.filter) : false;
      enrollment.currentStepId = (matched ? step.yesStepId : step.noStepId) || null;
    } else if (step.type === "jump_to_automation") {
      const target = readJson(AUTOMATIONS_FILE, []).find(a => a.id === step.config.automationId);
      if (target) enrollContact(target, enrollment.contactId, { bookingId: enrollment.bookingId });
      enrollment.currentStepId = step.nextStepId || null;
    } else if (step.type === "end_automation") {
      completeActiveEnrollments(step.config.automationId, enrollment.contactId, new Date().toISOString());
      enrollment.currentStepId = step.nextStepId || null;
    } else {
      enrollment.currentStepId = step.nextStepId || null;
    }

    if (!enrollment.currentStepId) { completeEnrollment(enrollment); return; }
  }
  saveEnrollment(enrollment);
}

// Off Blacklist: every automation they were in continues from the step it was
// paused on, with whatever was left of its wait; the scheduler sends the rest.
// Reminders for a call that has since passed end instead, unless a goal for
// the new status is still ahead of them. Returns the automations' names.
export function resumeBlacklistedAutomations(contactId, newStatus) {
  const automations = readJson(AUTOMATIONS_FILE, []);
  const names = [];
  const now = new Date().toISOString();
  for (const e of [...listEnrollments({ contactId, status: PAUSED }), ...listEnrollments({ contactId, status: "active" })]) {
    const a = automations.find(x => x.id === e.automationId);
    if (e.status === PAUSED) {
      e.updatedAt = now;
      const booking = e.bookingId ? resolveTokenBooking(contactId, e.bookingId) : null;
      const over = !a || (e.bookingId && (!booking || booking.status !== "confirmed" || new Date(booking.startAt).getTime() < Date.now()) && !findGoalAhead(a, e.currentStepId, newStatus));
      const due = unfreeze(e);
      if (over) { e.status = "completed"; dbSaveEnrollment(e); continue; }
      e.waitUntil = due;
      if (!due && a.steps[e.currentStepId]?.type !== "drip") { e.waitUntil = now; e.reenterCurrentStep = true; }
      dbSaveEnrollment(e);
    }
    if (a) names.push(a.name);
  }
  return names;
}

// ── Drip step ────────────────────────────────────────────────────────────
// Lets at most config.perDay contacts through per Alaska calendar day --
// either spread evenly across the day (default; by noon, half the day's
// allowance has gone out) or, with config.spread === false, the whole day's
// allowance at config.releaseTime ("HH:MM", Anchorage). A big batch enrolled
// at once trickles out instead of hitting SES in one burst. Released contacts are marked due (waitUntil = now) and moved past
// the drip by advanceDueEnrollments, exactly like a finished Wait step.
// Per-step "released today" counts live in a tiny state file; only the one
// thread that runs advanceDueEnrollments ever touches it.
const DRIP_STATE_FILE = "crm_drip_state.json";
const DRIP_TZ = "America/Anchorage";
export function dripClock(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: DRIP_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map(p => [p.type, p.value]));
  const secs = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  return { day: `${parts.year}-${parts.month}-${parts.day}`, secs };
}
// How many of today's allowance may have gone out by this time of day.
export function dripAllowedSoFar(config, secs) {
  const perDay = Math.max(0, Math.floor(Number(config?.perDay) || 0));
  if (config?.spread === false) {
    const [h, m] = String(config.releaseTime || "09:00").split(":").map(Number);
    return secs >= (h || 0) * 3600 + (m || 0) * 60 ? perDay : 0;
  }
  return Math.ceil(perDay * Math.min(1, secs / 86400));
}
function releaseDripQueues() {
  const automations = readJson(AUTOMATIONS_FILE, []).filter(a => a.active && Object.values(a.steps || {}).some(s => s.type === "drip"));
  if (!automations.length) return;
  const now = new Date();
  const { day, secs } = dripClock(now);
  const state = readJson(DRIP_STATE_FILE, {});
  let stateChanged = false;
  for (const a of automations) {
    for (const step of Object.values(a.steps).filter(s => s.type === "drip")) {
      const key = `${a.id}:${step.id}`;
      const entry = state[key]?.day === day ? state[key] : { day, released: 0 };
      const allowed = dripAllowedSoFar(step.config, secs) - entry.released;
      if (allowed <= 0) continue;
      const batch = listDripQueue(a.id, step.id, allowed);
      if (!batch.length) continue;
      const nowIso = now.toISOString();
      for (const e of batch) { e.waitUntil = nowIso; e.updatedAt = nowIso; }
      saveEnrollments(batch);
      entry.released += batch.length;
      state[key] = entry;
      stateChanged = true;
    }
  }
  if (stateChanged) writeJson(DRIP_STATE_FILE, state);
}

// Called by scheduler.js every tick -- resumes any enrollment whose wait
// step has expired.
// "Contact is in a segment" start trigger (config: { segmentId, time "HH:MM"
// Anchorage }), same idea as the SMS sequences' one: once per Alaska day, at
// or after that time, everyone in the segment who has never been in this
// automation is enrolled -- once ever, never re-enrolled after they finish.
// A Drip first step takes them straight into its queue in one batch write.
const SEGMENT_TRIGGER_STATE_FILE = "crm_automation_segment_trigger_state.json";
function runAutomationSegmentTriggers() {
  const autos = readJson(AUTOMATIONS_FILE, []).filter(a => a.active && (a.triggers || []).some(t => t.type === "segment_member" && t.config?.segmentId));
  if (!autos.length) return;
  const { day, secs } = dripClock(new Date());
  const state = readJson(SEGMENT_TRIGGER_STATE_FILE, {});
  let changed = false;
  for (const a of autos) {
    (a.triggers || []).forEach((t, i) => {
      if (t.type !== "segment_member" || !t.config?.segmentId) return;
      const key = `${a.id}:${i}:${t.config.segmentId}`;
      if (state[key] === day) return;
      const [h, m] = String(t.config.time || "09:00").split(":").map(Number);
      if (secs < (h || 0) * 3600 + (m || 0) * 60) return;
      state[key] = day; changed = true;
      const segment = readJson("crm_segments.json", []).find(sg => sg.id === t.config.segmentId);
      if (!segment || !a.startStepId) return;
      const already = new Set(listEnrollments({ automationId: a.id }).map(e => e.contactId));
      const start = a.steps[a.startStepId];
      const now = new Date().toISOString();
      const rows = [];
      for (const ct of segmentMembers(segment)) {
        if (already.has(ct.id)) continue;
        already.add(ct.id);
        rows.push(start?.type === "drip"
          ? { id: randomUUID(), automationId: a.id, contactId: ct.id, status: "active", currentStepId: a.startStepId, enteredAt: now, updatedAt: now, waitUntil: null, history: [{ stepId: a.startStepId, at: now }], bookingId: null }
          : { id: randomUUID(), automationId: a.id, contactId: ct.id, status: "active", currentStepId: a.startStepId, enteredAt: now, updatedAt: now, waitUntil: now, history: [], bookingId: null });
      }
      if (rows.length) saveEnrollments(rows);
      console.log(`[automations] segment trigger: "${segment.name}" -> "${a.name}": ${rows.length} enrolled`);
    });
  }
  if (changed) writeJson(SEGMENT_TRIGGER_STATE_FILE, state);
}

export async function advanceDueEnrollments() {
  try { runAutomationSegmentTriggers(); } catch (e) { console.error("[automations] segment trigger failed", e.message); }
  try { releaseDripQueues(); } catch (e) { console.error("[automations] drip release failed", e.message); }
  const due = listDueEnrollments(new Date().toISOString());
  for (const enrollment of due) {
    const automation = readJson(AUTOMATIONS_FILE, []).find(a => a.id === enrollment.automationId);
    if (!automation) continue;
    if (!automation.active) continue; // leave waitUntil as-is -- fires as soon as reactivated, not lost
    const currentStep = automation.steps[enrollment.currentStepId];
    enrollment.waitUntil = null;
    const reenter = enrollment.reenterCurrentStep;
    delete enrollment.reenterCurrentStep;
    // A genuine "wait" step advances past itself once due -- but a
    // send_email step that set waitUntil for its own retry (see
    // advanceEnrollment's send_email branch) needs to be RE-ATTEMPTED, not
    // skipped, so currentStepId only moves for an actual wait step here.
    // reenterCurrentStep: the enrollment was just repointed here (its old step
    // was deleted), so a Wait step here still has to be waited out, not skipped.
    // A released drip enrollment moves past the drip the same way.
    if ((currentStep?.type === "wait" || currentStep?.type === "drip") && !reenter) enrollment.currentStepId = currentStep.nextStepId || null;
    if (!enrollment.currentStepId) { completeEnrollment(enrollment); continue; }
    await advanceEnrollment(enrollment, automation);
  }
}

function stepCounts(automationId) { return dbStepCounts(automationId); }

// Mirrors workflows_backend.js's workflowStats -- automations don't track
// "bounced" or "errored" enrollment states (those are SMS-delivery-specific,
// only set by workflows_backend.js's own send step), so this only reports
// the statuses that actually occur here: active/completed/goal_met/cancelled.
function automationStats(automationId) { return dbAutomationStats(automationId); }

export async function handleAutomationsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/automations")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  // Template library -- every distinct email an automation step (or an
  // ActiveCampaign automation) can send, one row each, not one row per
  // recipient. Native steps already carry their own subject/blocks in
  // step.config regardless of whether they've ever actually fired, so
  // there's nothing to "backfill" for them -- they're just read straight
  // off the automation record. AC-sourced entries come from ac_sync.js's
  // own metadata store (populated as a side effect of the ongoing
  // reference-fill batch, see AC_CAMPAIGN_META_FILE's own comment) and
  // are flagged isAutomation there (AC's own automation-vs-bulk-campaign
  // distinction) rather than duplicated into a second, competing store.
  //
  // Per-step stats reuse the exact same status-bucket rollup campaigns_
  // backend.js already applies to campaigns, just keyed by this step's
  // own composite sourceId instead of a campaign id -- see email_backend.
  // js's own comment for why automation_step's sourceId is
  // "<automationId>:<stepId>".
  //
  // AC-sourced rows deliberately have stats: null for now -- getting a
  // real per-campaign count means a proper incremental counter (message
  // records don't carry a queryable sourceId for AC sends the way native
  // ones do), and bolting that onto the reference-fill batch that's
  // already mid-run tonight is its own separate piece of work, not
  // something to rush in alongside it.
  if (p === "/api/automations/email-templates" && req.method === "GET") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const native = automations.flatMap(a =>
      Object.values(a.steps || {})
        .filter(s => s.type === "send_email")
        .map(s => {
          const sourceId = `${a.id}:${s.id}`;
          const messages = getMessagesForSource("automation_step", sourceId);
          const stats = { sent: 0, opened: 0, clicked: 0 };
          for (const m of messages) {
            if (["sent", "delivered", "opened", "clicked"].includes(m.status)) stats.sent++;
            if (["opened", "clicked"].includes(m.status)) stats.opened++;
            if (m.status === "clicked") stats.clicked++;
          }
          return {
            id: `native:${sourceId}`, source: "native",
            automationId: a.id, automationName: a.name, stepId: s.id, sourceId,
            subject: s.config?.subject || "(no subject)",
            bodyPreview: (s.config?.blocks || []).find(b => b.type === "text")?.html?.replace(/<[^>]+>/g, " ").trim().slice(0, 140) || "",
            stats,
          };
        })
    );
    const acMeta = readJson(AC_CAMPAIGN_META_FILE, {});
    const acBodies = readJson(AC_CAMPAIGN_BODIES_FILE, {});
    const acStats = readJson(AC_CAMPAIGN_STATS_FILE, {});
    const acAutomation = Object.entries(acMeta)
      .filter(([, meta]) => meta.isAutomation)
      .map(([campaignId, meta]) => ({
        id: `ac:${campaignId}`, source: "activecampaign", campaignId,
        subject: meta.subject || meta.name || "(no subject)",
        // Cheap -- the content's already sitting in the shared store from
        // getAcCampaignHtml's own fetch, this just reads and strips it,
        // no extra AC API call. Empty until the reference-fill batch
        // (still running tonight) reaches this particular campaign.
        bodyPreview: acPlainPreview(acBodies[campaignId], 140),
        // Tallied incrementally by the same reference-fill batch (see
        // ac_sync.js's flushAcStats) -- also empty until that batch
        // reaches this campaign's messages.
        stats: acStats[campaignId] || null,
      }));
    return sendJson(res, 200, { templates: [...native, ...acAutomation] });
  }
  // Full HTML for one template-library row, fetched separately (not
  // inlined into the list above) since it can be tens of KB per row and
  // the list view never needs more than the preview snippet.
  const templateBodyMatch = p.match(/^\/api\/automations\/email-templates\/(native|ac):([^/]+)\/body$/);
  if (templateBodyMatch && req.method === "GET") {
    const [, source, rawId] = templateBodyMatch;
    if (source === "ac") {
      const html = await getAcCampaignHtml(rawId);
      return sendJson(res, 200, { html: html || null });
    }
    // Native: rawId is "<automationId>:<stepId>" (URL-encoded colon
    // preserved since the id itself already contains one).
    const html = reconstructEmailBody({ sourceType: "automation_step", sourceId: rawId, contactId: null, id: null });
    return sendJson(res, 200, { html, note: html ? null : "No preview available yet -- this step hasn't sent a real email to reconstruct from." });
  }

  if (p === "/api/automations" && req.method === "GET") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const counts = countsByAutomation();
    const list = automations.map(a => ({
      ...a,
      enrolledCount: counts.get(a.id)?.active || 0,
      totalEnrolled: counts.get(a.id)?.total || 0,
    }));
    return sendJson(res, 200, { automations: list });
  }
  if (p === "/api/automations" && req.method === "POST") {
    const { name } = await readJsonBody(req);
    const automations = readJson(AUTOMATIONS_FILE, []);
    const automation = {
      id: randomUUID(), name: name || "Untitled Automation", active: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      versions: [],
      triggers: [{ type: "list_subscribe", config: {} }],
      steps: {}, startStepId: null,
    };
    automations.push(automation);
    writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
    return sendJson(res, 200, { ok: true, automation });
  }

  const duplicateMatch = p.match(/^\/api\/automations\/([^/]+)\/duplicate$/);
  if (duplicateMatch && req.method === "POST") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const source = automations.find(a => a.id === duplicateMatch[1]);
    if (!source) return sendJson(res, 404, { error: "Not found" });
    const copy = {
      id: randomUUID(), name: `Copy of ${source.name}`, active: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      versions: [],
      triggers: JSON.parse(JSON.stringify(source.triggers || [])),
      steps: JSON.parse(JSON.stringify(source.steps)),
      startStepId: source.startStepId,
    };
    automations.push(copy);
    writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
    return sendJson(res, 200, { ok: true, automation: copy });
  }

  const automationMatch = p.match(/^\/api\/automations\/([^/]+)$/);
  if (automationMatch) {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const automation = automations.find(a => a.id === automationMatch[1]);
    if (req.method === "GET") {
      if (!automation) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { automation, stepCounts: stepCounts(automation.id), stats: automationStats(automation.id) });
    }
    if (req.method === "PATCH") {
      if (!automation) return sendJson(res, 404, { error: "Not found" });
      const body = await readJsonBody(req);
      // The builder sends only the steps it changed, so a tab left open never
      // puts back an old copy of the others (Lee, 2026-12-28).
      if (body.stepChanges && typeof body.stepChanges === "object") {
        body.steps = { ...(automation.steps || {}), ...body.stepChanges };
        for (const id of Array.isArray(body.droppedStepIds) ? body.droppedStepIds : []) delete body.steps[id];
      }
      // Snapshot the pre-change state before overwriting it -- throttled
      // (see versions_shared.js) so this doesn't create a new version on
      // every debounced autosave, just roughly once per editing session.
      // Shared with campaigns_backend.js's identical versioning, in its own
      // file (crm_automation_versions.json) rather than growing unboundedly
      // inline on the automation record itself.
      maybeSnapshotVersion(AUTOMATION_VERSIONS_FILE, "automationId", automation.id, automationSnapshotFields(automation));

      // A Wait step's own waitUntil is a snapshot computed once, when an
      // enrollment first reaches that step, from whatever amount/unit it had
      // at that moment (see advanceEnrollment's wait branch). Editing the
      // step afterward silently did nothing for anyone already parked there
      // -- only new arrivals would see the new duration, which reads as the
      // edit not working (same gap workflows_backend.js's PATCH handler had
      // for SMS Sequences' Wait steps -- confirmed live there too: changing
      // a 10,000-day placeholder down to 1 minute left already-enrolled
      // contacts waiting on their original due date). Detect a changed Wait
      // step's amount/unit here (matched by step id, which is stable --
      // steps are keyed by id, not array position, so no index-shift risk)
      // and re-anchor everyone currently sitting at that step to the time
      // THEY entered it + the new duration -- each person keeps their own
      // timer (shortening 10,000 days to 1 day releases someone 1 day after
      // they arrived, not everyone together 1 day after the edit). Anyone
      // who has already waited longer than the new duration is due now.
      if ("steps" in body && body.steps && typeof body.steps === "object") {
        const oldSteps = automation.steps || {};
        const newSteps = body.steps;
        const changedWaitStepIds = Object.keys(newSteps).filter(id => {
          const oldStep = oldSteps[id], newStep = newSteps[id];
          return oldStep?.type === "wait" && newStep?.type === "wait" &&
            (oldStep.config?.amount !== newStep.config?.amount || oldStep.config?.unit !== newStep.config?.unit);
        });
        if (changedWaitStepIds.length) {
          const touched = [];
          for (const enrollment of listEnrollments({ automationId: automation.id, status: "active" })) {
            if (enrollment.waitUntil && changedWaitStepIds.includes(enrollment.currentStepId)) {
              const step = newSteps[enrollment.currentStepId];
              const ms = step.config.unit === "days" ? step.config.amount * 86400000
                : step.config.unit === "hours" ? step.config.amount * 3600000
                : step.config.amount * 60000;
              const entered = [...(enrollment.history || [])].reverse().find(h => h.stepId === enrollment.currentStepId)?.at;
              const base = entered && !isNaN(new Date(entered)) ? new Date(entered).getTime() : Date.now();
              enrollment.waitUntil = new Date(base + (Number(ms) || 0)).toISOString();
              touched.push(enrollment);
            }
          }
          if (touched.length) saveEnrollments(touched);
        }

        // Steps the builder reports as deliberately deleted (removedStepIds --
        // sent only by the delete button, never inferred from a save that
        // merely lacks a step: a stale tab's autosave would otherwise look like
        // a mass delete). Anyone parked on one would hit advanceEnrollment's
        // "step no longer exists" branch and be silently completed, skipping
        // the rest of the sequence. Move them to the first step that still
        // exists after the removed one instead (the step that replaced it in
        // the chain); complete them only when nothing follows.
        const removedStepIds = (Array.isArray(body.removedStepIds) ? body.removedStepIds : [])
          .filter(id => id in oldSteps && !(id in newSteps));
        if (removedStepIds.length) {
          const survivorAfter = (id) => {
            let cur = id, guard = 0;
            while (cur && !(cur in newSteps) && guard++ < 500) {
              const s = oldSteps[cur];
              cur = s && s.type !== "condition" ? (s.nextStepId || null) : null;
            }
            return cur || null;
          };
          const nowIso = new Date().toISOString();
          const touched = [];
          for (const enrollment of [...listEnrollments({ automationId: automation.id, status: "active" }), ...listEnrollments({ automationId: automation.id, status: PAUSED })]) {
            if (!removedStepIds.includes(enrollment.currentStepId)) continue;
            if (enrollment.status === PAUSED && survivorAfter(enrollment.currentStepId)) {
              enrollment.currentStepId = survivorAfter(enrollment.currentStepId);
              enrollment.blacklistRemainingMs = null; // starts that step when they come off Blacklist
              touched.push(enrollment);
              continue;
            }
            const target = survivorAfter(enrollment.currentStepId);
            if (target) {
              // reenterCurrentStep: advanceDueEnrollments treats a due
              // enrollment on a Wait step as "finished waiting, move past
              // it" -- this one hasn't started the step it now points at.
              enrollment.currentStepId = target;
              enrollment.waitUntil = nowIso;
              enrollment.reenterCurrentStep = true;
            } else {
              enrollment.status = "completed";
              enrollment.waitUntil = null;
            }
            enrollment.updatedAt = nowIso;
            touched.push(enrollment);
          }
          if (touched.length) saveEnrollments(touched);
        }
      }

      for (const k of VERSIONED_FIELDS) if (k in body) automation[k] = body[k];
      if ("replyPause" in body) automation.replyPause = cleanReplyPause(body.replyPause);
      automation.updatedAt = new Date().toISOString();
      writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
      return sendJson(res, 200, { ok: true, automation });
    }
    if (req.method === "DELETE") {
      writeJson(AUTOMATIONS_FILE, automations.filter(a => a.id !== automationMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  const versionsMatch = p.match(/^\/api\/automations\/([^/]+)\/versions$/);
  if (versionsMatch && req.method === "GET") {
    return sendJson(res, 200, { versions: listVersions(AUTOMATION_VERSIONS_FILE, "automationId", versionsMatch[1]) });
  }
  const restoreMatch = p.match(/^\/api\/automations\/([^/]+)\/versions\/([^/]+)\/restore$/);
  if (restoreMatch && req.method === "POST") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const automation = automations.find(a => a.id === restoreMatch[1]);
    if (!automation) return sendJson(res, 404, { error: "Automation not found" });
    const version = getVersion(AUTOMATION_VERSIONS_FILE, "automationId", automation.id, restoreMatch[2]);
    if (!version) return sendJson(res, 404, { error: "Version not found" });
    maybeSnapshotVersion(AUTOMATION_VERSIONS_FILE, "automationId", automation.id, automationSnapshotFields(automation), { force: true });
    Object.assign(automation, version.snapshot);
    automation.updatedAt = new Date().toISOString();
    writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
    return sendJson(res, 200, { ok: true, automation });
  }

  const activateMatch = p.match(/^\/api\/automations\/([^/]+)\/active$/);
  if (activateMatch && req.method === "POST") {
    const { active } = await readJsonBody(req);
    const automations = readJson(AUTOMATIONS_FILE, []);
    const automation = automations.find(a => a.id === activateMatch[1]);
    if (!automation) return sendJson(res, 404, { error: "Not found" });
    automation.active = !!active;
    writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
    return sendJson(res, 200, { ok: true, automation });
  }

  // Manual bulk enroll -- from the Contacts table's bulk-select, or a
  // Segments/Tags row's "Add to Automation" action. Accepts contactIds/
  // contactId/segmentId/tagId (see resolveBulkContactIds); a segment/tag
  // is resolved to its current member contacts at enroll time, not stored
  // as a live membership, so someone who joins the tag/segment LATER
  // isn't automatically enrolled too -- same one-time-snapshot semantics
  // as picking contacts by hand.
  const bulkEnrollMatch = p.match(/^\/api\/automations\/([^/]+)\/enroll$/);
  if (bulkEnrollMatch && req.method === "POST") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const automation = automations.find(a => a.id === bulkEnrollMatch[1]);
    if (!automation) return sendJson(res, 404, { error: "Not found" });
    if (!automation.active) return sendJson(res, 400, { error: "This automation is inactive -- turn it on before enrolling anyone." });
    const body = await readJsonBody(req);
    const contactIds = resolveBulkContactIds(body);
    if (!contactIds.length) return sendJson(res, 400, { error: "No matching contacts to enroll" });
    contactIds.forEach(id => enrollContact(automation, id));
    return sendJson(res, 200, { ok: true, enrolled: contactIds.length });
  }

  const enrollmentsMatch = p.match(/^\/api\/automations\/([^/]+)\/enrollments$/);
  if (enrollmentsMatch && req.method === "GET") {
    const enrollments = listEnrollments({ automationId: enrollmentsMatch[1] });
    const contactsById = getContactsMapByIds(enrollments.map(e => e.contactId));
    const withContacts = enrollments.map(e => ({ ...e, contact: contactsById.get(e.contactId) || null }));
    return sendJson(res, 200, { enrollments: withContacts });
  }

  // Unenroll one contact -- marks the enrollment cancelled rather than
  // deleting the record, so it drops out of every "active" filter (the
  // tick-driven resumer included) while keeping history.
  const enrollmentDeleteMatch = p.match(/^\/api\/automations\/([^/]+)\/enrollments\/([^/]+)$/);
  if (enrollmentDeleteMatch && req.method === "DELETE") {
    const enrollment = getEnrollment(enrollmentDeleteMatch[2]);
    if (!enrollment || enrollment.automationId !== enrollmentDeleteMatch[1]) return sendJson(res, 404, { error: "Not found" });
    enrollment.status = "cancelled";
    enrollment.updatedAt = new Date().toISOString();
    dbSaveEnrollment(enrollment);
    return sendJson(res, 200, { ok: true });
  }

  // Bulk reset (Settings > Email Theme's "reset all" button) -- re-copies
  // the current org theme into every send_email step. A single step's own
  // "Reset to default" (in its editor) just updates local state and goes
  // out through the normal autosave path instead of a dedicated endpoint.
  if (p === "/api/automations/reset-all-themes" && req.method === "POST") {
    const automations = readJson(AUTOMATIONS_FILE, []);
    const theme = getEmailTheme();
    let count = 0;
    automations.forEach(a => {
      Object.values(a.steps || {}).forEach(step => {
        if (step.type === "send_email") { step.config.theme = { ...theme }; count++; }
      });
      a.updatedAt = new Date().toISOString();
    });
    writeJson(AUTOMATIONS_FILE, statusRefsToIds(automations));
    return sendJson(res, 200, { ok: true, count });
  }

  return false;
}
