import { statusMatches, statusRefsToIds } from "./refs.js";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { resolveBulkContactIds, segmentMembers, SEGMENTS_FILE } from "./segments_shared.js";
import { getAllContacts, getContactById, getContactsMapByIds } from "./contacts_db.js";
import { applyMergeTags } from "./block_editor_shared.js";
import { sendSms } from "./sms_backend.js";
import { BOOKINGS_FILE, EVENT_TYPES_FILE, applyBookingTokens, getBookingTokenValues } from "./scheduling_backend.js";
import { dripClock, dripAllowedSoFar } from "./automations_backend.js";
import { latestOutboundSms, sourceStatusCounts } from "./messages_db.js";
import { replyPauseUntil, cleanReplyPause } from "./reply_pause.js";
import { getComplianceSettings } from "./integrations_backend.js";
import { PAUSED, freeze, unfreeze } from "./blacklist_pause.js";

export const WORKFLOWS_FILE = "crm_workflows.json";
// An sms step's failure retries up to this many times, waiting this long
// between attempts, before giving up (marking the enrollment "errored") --
// see advanceDueWorkflowEnrollments's sms branch.
const SMS_STEP_MAX_RETRIES = 3;
const SMS_STEP_RETRY_DELAY_MS = 5 * 60 * 1000;
export const WF_ENROLLMENTS_FILE = "crm_workflow_enrollments.json";

// Which booking a step's %EVENTNAME%/%WHEN%/etc tokens refer to -- see
// automations_backend.js's identical resolveTokenBooking for the reasoning
// (most sequences aren't triggered by the booking itself, so falling back
// to the contact's next upcoming confirmed booking is what actually
// covers "your call is on ..." SMS content).
function resolveTokenBooking(contactId, bookingId) {
  const bookings = readJson(BOOKINGS_FILE, []);
  if (bookingId) return bookings.find(b => b.id === bookingId) || null;
  const now = Date.now();
  return bookings
    .filter(b => b.contactId === contactId && b.status === "confirmed" && new Date(b.startAt).getTime() > now)
    .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0] || null;
}

// Same trigger vocabulary automations_backend.js offers, for the same
// reason (nothing wires page_visit/Facebook events yet) -- workflows also
// support direct manual enrollment via POST /api/workflows/:id/enroll,
// matching how Close lets you drop a lead into a workflow by hand.
const TRIGGER_TYPES = ["list_subscribe", "tag_added", "email_opened", "email_clicked", "page_visit", "form_submitted", "booking_created", "link_requested"];

// Conversion goals actually wired to a real event source in this v1:
// incoming_sms (sms_backend.js's inbound webhook), lead_status_change
// (contacts_backend.js's PATCH handler), and meeting_booked
// (scheduling_backend.js's booking creation). incoming_email and
// incoming_call are selectable in the UI but won't fire yet -- there's no
// inbound-email channel or call-tracking in the app to source them from.
// Wiring one later is just a checkConversionGoal() call at that new event's
// source, same as the others.
export const CONVERSION_GOAL_TYPES = ["incoming_email", "incoming_sms", "incoming_call", "meeting_booked", "lead_status_change", "outcome_met"];

function getContact(id) { return getContactById(id); }

// ── IANA-timezone-aware "which day/time is this step due" math, same
// toLocaleString round-trip trick used elsewhere in this business's other
// apps for DST-correct conversion without a date-library dependency. ────
function weekdayInZone(dateStr, timeZone) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { timeZone, weekday: "short" }).toLowerCase().slice(0, 3);
}
function zonedTimeToUtc(dateStr, timeStr, timeZone) {
  const asIfUtc = new Date(`${dateStr}T${timeStr}:00Z`);
  const inZone = new Date(asIfUtc.toLocaleString("en-US", { timeZone }));
  const diff = asIfUtc.getTime() - inZone.getTime();
  return new Date(asIfUtc.getTime() + diff);
}
// The recipient's own calendar date, not the server's (UTC) one -- an
// instant can be "today" in UTC and still "yesterday" (or "tomorrow") in
// America/Anchorage, which every dateStr below needs to agree with, or a
// step lands on the wrong side of a day boundary right when it matters
// most (near midnight UTC / mid-afternoon Alaska).
function localDateStr(iso, timeZone) {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone });
}
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// Steps carry a real delayValue+delayUnit (seconds/minutes/hours/days/weeks/
// months) instead of only whole days, matching how Close's own sequences
// mix a fast same-minute first reply with day/week-scale follow-ups.
// Sub-day units (seconds/minutes/hours) are treated as an exact-time offset
// -- a lead who signs up at 2pm shouldn't have their 2-hour follow-up
// silently pushed to tomorrow's send window -- everything coarser than a
// day still goes through the existing sending-day/window/blackout-date
// search, since those only make sense at day granularity. dayOffset is read
// as a fallback for steps saved before this field existed.
const SUB_DAY_UNIT_MS = { seconds: 1000, minutes: 60000, hours: 3600000 };
function computeStepDueDate(workflow, enrolledAtISO, step) {
  const rs = workflow.recipientSettings || {};
  const tz = rs.timezone || "America/Anchorage";
  const sendingDays = rs.sendingDays?.length ? rs.sendingDays : ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const blackoutDates = rs.blackoutDates || [];
  const windowStart = rs.sendingWindow?.start || "09:00";
  const windowEnd = rs.sendingWindow?.end || "20:00";
  const unit = step?.delayUnit || "days";
  const amount = step?.delayValue ?? step?.dayOffset ?? 0;

  if (unit in SUB_DAY_UNIT_MS) {
    let target = new Date(new Date(enrolledAtISO).getTime() + amount * SUB_DAY_UNIT_MS[unit]);
    for (let i = 0; i < 14; i++) {
      const dateStr = localDateStr(target.toISOString(), tz);
      const wd = weekdayInZone(dateStr, tz);
      if (sendingDays.includes(wd) && !blackoutDates.includes(dateStr)) return target.toISOString();
      target = new Date(zonedTimeToUtc(addDays(dateStr, 1), windowStart, tz));
    }
    return new Date(Date.now() + 86400000).toISOString();
  }

  const days = unit === "weeks" ? amount * 7 : unit === "months" ? amount * 30 : amount;
  const enrolledDateStr = localDateStr(enrolledAtISO, tz);

  // A same-day (0-day) step: if right now already falls on a valid sending
  // day and inside the window, it goes out essentially immediately --
  // there's no "window" left to wait for, it's already open. Confirmed
  // live: a lead enrolled mid-afternoon (well inside an all-day 00:00-23:59
  // window) still got pushed to the window's *start* the next time it
  // "opened" -- nearly a full day later -- because this unconditionally
  // targeted windowStart regardless of whether now already qualified.
  // Only a genuinely future day (days > 0), or right now falling outside
  // today's window/non-sending day, has no "now" to anchor to -- THOSE
  // still fall through to the window-start search below.
  if (days === 0) {
    const wd = weekdayInZone(enrolledDateStr, tz);
    const enrolledAt = new Date(enrolledAtISO);
    const startInstant = zonedTimeToUtc(enrolledDateStr, windowStart, tz);
    const endInstant = zonedTimeToUtc(enrolledDateStr, windowEnd, tz);
    if (sendingDays.includes(wd) && !blackoutDates.includes(enrolledDateStr) && enrolledAt >= startInstant && enrolledAt <= endInstant) {
      return enrolledAtISO;
    }
  }

  let dateStr = addDays(enrolledDateStr, days || 0);
  for (let i = 0; i < 14; i++) {
    const wd = weekdayInZone(dateStr, tz);
    if (sendingDays.includes(wd) && !blackoutDates.includes(dateStr)) {
      return zonedTimeToUtc(dateStr, windowStart, tz).toISOString();
    }
    dateStr = addDays(dateStr, 1);
  }
  return new Date(Date.now() + 86400000).toISOString(); // 14-day search exhausted -- fall back rather than never scheduling
}

function saveWfEnrollment(enrollment) {
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
  const idx = enrollments.findIndex(e => e.id === enrollment.id);
  if (idx >= 0) enrollments[idx] = enrollment; else enrollments.push(enrollment);
  writeJson(WF_ENROLLMENTS_FILE, enrollments);
}

// context.bookingId (only ever set for a booking_created trigger) rides
// along on the enrollment so a later sms step can still look up which
// specific booking this contact's sequence is about, to resolve
// %WHEN%/%DATE%/%TIME%/etc -- same reasoning as automations_backend.js's
// enrollContact.
export function enrollContactInWorkflow(workflow, contactId, context) {
  // An inactive sequence must never start sending -- the trigger-fired path
  // already filtered on `.active` before calling here, but manual/API
  // enrollment (the "Manually Enroll a Contact" box) didn't, so a toggled-
  // off sequence could still text a contact.
  if (!workflow.active) return;
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
  if (workflow.recipientSettings?.runMode !== "multiple") {
    if (enrollments.some(e => e.workflowId === workflow.id && e.contactId === contactId && (e.status === "active" || e.status === PAUSED))) return;
  }
  const startIndex = firstNonGoalIndex(workflow, 0);
  if (!workflow.steps[startIndex]) return;
  const enrollment = {
    id: randomUUID(), workflowId: workflow.id, contactId, status: "active", currentStepIndex: startIndex, stepEnteredAt: new Date().toISOString(),
    enrolledAt: new Date().toISOString(), nextStepDueAt: null,
    completedAt: null, goalMetAt: null, bookingId: context?.bookingId || null,
  };
  scheduleStep(enrollment, workflow, startIndex, enrollment.enrolledAt);
  enrollments.push(enrollment);
  writeJson(WF_ENROLLMENTS_FILE, enrollments);
}

// A sequence can have several OR'd start triggers (e.g. "any email open"
// OR "any email click" both enrolling the same way) -- mirrors
// automations_backend.js's fireTrigger/triggerMatches exactly.
//
// getWorkflowTriggers/workflow.triggers (array) is the current shape;
// workflow.trigger (singular) is what every workflow stored before this
// was migrated to the array model -- read here as a one-item array rather
// than rewritten on every read, so existing sequences keep firing without
// a one-time data migration script touching production.
export function getWorkflowTriggers(workflow) {
  if (Array.isArray(workflow.triggers)) return workflow.triggers;
  return workflow.trigger ? [workflow.trigger] : [];
}
function triggerMatches(trig, type, { listId, tagId, path, formId, eventTypeId, productSku }) {
  if (trig.type !== type) return false;
  const cfg = trig.config || {};
  if (type === "link_requested") return cfg.productSku === productSku;
  if (type === "list_subscribe" && cfg.listId) return cfg.listId === listId;
  if (type === "tag_added" && cfg.tagId) return cfg.tagId === tagId;
  if (type === "page_visit" && cfg.urlContains) return String(path || "").includes(cfg.urlContains);
  if (type === "form_submitted" && cfg.formId) return cfg.formId === formId;
  if (type === "booking_created" && cfg.eventTypeId) return cfg.eventTypeId === eventTypeId;
  return true;
}
export function fireWorkflowTrigger(type, { contactId, listId, tagId, path, formId, eventTypeId, bookingId, productSku }) {
  if (!TRIGGER_TYPES.includes(type) || !contactId) return;
  const workflows = readJson(WORKFLOWS_FILE, []).filter(w => w.active);
  for (const workflow of workflows) {
    if (getWorkflowTriggers(workflow).some(t => triggerMatches(t, type, { listId, tagId, path, formId, eventTypeId, productSku }))) {
      enrollContactInWorkflow(workflow, contactId, { bookingId });
    }
  }
}

// Called from sms_backend.js's inbound webhook and contacts_backend.js's
// status-change PATCH -- see CONVERSION_GOAL_TYPES comment above for what's
// actually wired vs. selectable-but-dormant.
//
// A "goal" is a step in the sequence like any other (config.trigger says which
// event it listens for). A contact who reaches it normally just passes
// through; a contact still EARLIER in the sequence when the event happens is
// pulled down to the goal step and carries on with whatever follows it --
// skipping everything between (same behavior as automations_backend.js's
// goal step). A contact already past the goal is left alone.
// statusValue: the contact's new status, for lead_status_change -- a goal
// with config.status only fires on that one status (e.g. BOOKED); without
// one it fires on any status change, same as before.
function goalMatches(step, trigger, statusValue) {
  if (step.type !== "goal" || step.config?.trigger !== trigger) return false;
  return trigger !== "lead_status_change" || statusMatches(step.config?.status, statusValue);
}
export function checkConversionGoal(trigger, contactId, statusValue) {
  if (!contactId || !CONVERSION_GOAL_TYPES.includes(trigger)) return;
  const workflows = readJson(WORKFLOWS_FILE, []).filter(w => w.active && (w.steps || []).some(s => goalMatches(s, trigger, statusValue)));
  if (!workflows.length) return;
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
  for (const w of workflows) {
    for (const e of enrollments.filter(x => x.workflowId === w.id && x.contactId === contactId && x.status === "active")) {
      const goalIdx = w.steps.findIndex((s, i) => i > e.currentStepIndex && goalMatches(s, trigger, statusValue));
      if (goalIdx === -1) continue;
      const nextIndex = firstNonGoalIndex(w, goalIdx + 1);
      const now = new Date().toISOString();
      e.goalHits = [...(e.goalHits || []), w.steps[goalIdx].id];
      e.goalMetAt = now;
      e.stepRetryCount = 0;
      e.currentStepIndex = nextIndex;
      e.stepEnteredAt = now;
      if (w.steps[nextIndex]) scheduleStep(e, w, nextIndex, now);
      else { e.status = "goal_met"; e.nextStepDueAt = null; } // goal was the last step
      saveWfEnrollment(e);
    }
  }
}
// First index at/after `from` that isn't a goal step -- a goal is never
// somewhere an enrollment waits or fires from, it's just a marker to jump to.
function firstNonGoalIndex(workflow, from) {
  let i = from;
  while (workflow.steps[i]?.type === "goal") i++;
  return i;
}
// Point an enrollment at step `index`: a Drip step parks it in that drip's
// queue (no due time -- releaseWorkflowDripQueues gives it one when its turn
// comes); anything else gets its normal due date.
function scheduleStep(enrollment, workflow, index, fromIso) {
  const step = workflow.steps[index];
  if (step?.type === "drip") {
    enrollment.nextStepDueAt = null;
    enrollment.dripQueued = step.id;
    enrollment.dripQueuedAt = fromIso;
    return;
  }
  delete enrollment.dripQueued;
  enrollment.nextStepDueAt = computeStepDueDate(workflow, fromIso, step);
}
// Drip step: at most config.perDay per Alaska day, spread across it or all at
// a set time (same pacing as automations_backend.js -- dripAllowedSoFar), in
// arrival order. A released enrollment becomes due now and moves past the drip
// on the same pass, like a finished Wait. Own state file -- this runs on the
// sequence send thread.
const WF_DRIP_STATE_FILE = "crm_wf_drip_state.json";
function releaseWorkflowDripQueues(enrollments, workflows) {
  const dripWorkflows = workflows.filter(w => w.active && (w.steps || []).some(s => s.type === "drip"));
  if (!dripWorkflows.length) return [];
  const now = new Date();
  const { day, secs } = dripClock(now);
  const state = readJson(WF_DRIP_STATE_FILE, {});
  const released = [];
  for (const w of dripWorkflows) {
    for (const step of w.steps.filter(s => s.type === "drip")) {
      const key = `${w.id}:${step.id}`;
      const entry = state[key]?.day === day ? state[key] : { day, released: 0 };
      const allowed = dripAllowedSoFar(step.config, secs) - entry.released;
      if (allowed <= 0) continue;
      const queue = enrollments.filter(e => e.workflowId === w.id && e.status === "active" && e.dripQueued === step.id && !e.nextStepDueAt)
        .sort((a, b) => String(a.dripQueuedAt).localeCompare(String(b.dripQueuedAt)))
        .slice(0, allowed);
      if (!queue.length) continue;
      for (const e of queue) { e.nextStepDueAt = now.toISOString(); delete e.dripQueued; released.push(e); }
      entry.released += queue.length;
      state[key] = entry;
    }
  }
  if (released.length) writeJson(WF_DRIP_STATE_FILE, state);
  return released;
}

// "Contact is in segment" trigger (config: { segmentId, time "HH:MM" Anchorage }).
// Once per Alaska day, at/after that time, everyone the segment currently
// contains (its Limit applies -- e.g. 100 a day) is enrolled. The segment is
// expected to exclude people already in this sequence, so each day picks up
// the NEXT batch instead of the same one. All new enrollments are written in
// one go rather than one full-file rewrite per contact.
const WF_SEGMENT_TRIGGER_STATE_FILE = "crm_wf_segment_trigger_state.json";
function runSegmentTriggers() {
  const workflows = readJson(WORKFLOWS_FILE, []).filter(w => w.active && getWorkflowTriggers(w).some(t => t.type === "segment_member" && t.config?.segmentId));
  if (!workflows.length) return;
  const { day, secs } = dripClock(new Date());
  const state = readJson(WF_SEGMENT_TRIGGER_STATE_FILE, {});
  let stateChanged = false;
  const segments = readJson(SEGMENTS_FILE, []);
  for (const w of workflows) {
    getWorkflowTriggers(w).forEach((t, i) => {
      if (t.type !== "segment_member" || !t.config?.segmentId) return;
      const key = `${w.id}:${i}:${t.config.segmentId}`;
      if (state[key] === day) return;
      const [h, m] = String(t.config.time || "09:00").split(":").map(Number);
      if (secs < (h || 0) * 3600 + (m || 0) * 60) return;
      state[key] = day; stateChanged = true;
      const segment = segments.find(s => s.id === t.config.segmentId);
      if (!segment) return;
      const ids = segmentMembers(segment).map(c => c.id);
      const n = enrollContactsInWorkflowBatch(w, ids);
      console.log(`[workflows] segment trigger: "${segment.name}" -> "${w.name}": ${n} enrolled`);
    });
  }
  if (stateChanged) writeJson(WF_SEGMENT_TRIGGER_STATE_FILE, state);
}
// Same rules as enrollContactInWorkflow, many contacts, one read + one write.
export function enrollContactsInWorkflowBatch(workflow, contactIds) {
  if (!workflow.active || !contactIds.length) return 0;
  const startIndex = firstNonGoalIndex(workflow, 0);
  if (!workflow.steps[startIndex]) return 0;
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
  const active = new Set(enrollments.filter(e => e.workflowId === workflow.id && (e.status === "active" || e.status === PAUSED)).map(e => e.contactId));
  const now = new Date().toISOString();
  let n = 0;
  for (const contactId of contactIds) {
    if (workflow.recipientSettings?.runMode !== "multiple" && active.has(contactId)) continue;
    const e = { id: randomUUID(), workflowId: workflow.id, contactId, status: "active", currentStepIndex: startIndex, stepEnteredAt: now,
      enrolledAt: now, nextStepDueAt: null, completedAt: null, goalMetAt: null, bookingId: null };
    scheduleStep(e, workflow, startIndex, now);
    enrollments.push(e); active.add(contactId); n++;
  }
  if (n) writeJson(WF_ENROLLMENTS_FILE, enrollments);
  return n;
}

// Called by scheduler.js every tick.
export async function advanceDueWorkflowEnrollments() {
  try { runSegmentTriggers(); } catch (e) { console.error("[workflows] segment trigger failed", e.message); }
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
  const workflows = readJson(WORKFLOWS_FILE, []);
  // Released ones are written back onto a FRESH read, patching only their own
  // records -- writing back this tick's whole snapshot would drop anything
  // enrolled by another thread since it was read (confirmed live: 150 of a
  // 1,000-contact bulk enroll vanished that way).
  try {
    const released = releaseWorkflowDripQueues(enrollments, workflows);
    if (released.length) {
      const byId = new Map(released.map(e => [e.id, e]));
      const fresh = readJson(WF_ENROLLMENTS_FILE, []);
      for (const e of fresh) { const r = byId.get(e.id); if (r && e.dripQueued) { e.nextStepDueAt = r.nextStepDueAt; delete e.dripQueued; } }
      writeJson(WF_ENROLLMENTS_FILE, fresh);
    }
  } catch (e) { console.error("[workflows] drip release failed", e.message); }
  const due = enrollments.filter(e => e.status === "active" && e.nextStepDueAt && new Date(e.nextStepDueAt).getTime() <= Date.now());
  for (const enrollment of due) {
    const workflow = workflows.find(w => w.id === enrollment.workflowId);
    if (!workflow) continue;
    if (!workflow.active) continue; // leave nextStepDueAt as-is -- fires as soon as reactivated, not lost
    const step = workflow.steps[enrollment.currentStepIndex];
    if (!step) { enrollment.status = "completed"; enrollment.completedAt = new Date().toISOString(); saveWfEnrollment(enrollment); continue; }
    // Blacklisted (Settings -> Opt Out): stays on this step until the status changes.
    if (getContact(enrollment.contactId)?.status === "BLACKLIST" && getComplianceSettings().blacklistAutoOptOut) {
      freeze(enrollment, enrollment.nextStepDueAt);
      enrollment.nextStepDueAt = null;
      saveWfEnrollment(enrollment);
      continue;
    }

    if (step.type === "sms") {
      // Pause When They Reply (reply_pause.js): hold this text on this same
      // step until the pause ends. Booking reminder sequences never wait.
      const pausedUntil = enrollment.bookingId ? null : replyPauseUntil(enrollment.contactId, workflow);
      if (pausedUntil) {
        enrollment.nextStepDueAt = computeStepDueDate(workflow, pausedUntil, { delayUnit: "days", delayValue: 0 }); // first moment in its sending window
        enrollment.replyPausedAt = new Date().toISOString();
        saveWfEnrollment(enrollment);
        continue;
      }
      const contact = getContact(enrollment.contactId);
      if (contact && step.config.body && contact.phone) {
        let body = step.config.body;
        // Resolve %EVENTNAME%/%WHEN%/%DATE%/%TIME%/etc (see
        // scheduling_backend.js) before the contact merge tags below.
        const booking = resolveTokenBooking(enrollment.contactId, enrollment.bookingId);
        const et = booking ? readJson(EVENT_TYPES_FILE, []).find(e => e.id === booking.eventTypeId) : null;
        if (booking && et) body = applyBookingTokens(body, getBookingTokenValues(booking, et));
        const result = await sendSms({
          to: contact.phone, body: applyMergeTags(body, contact), contactId: contact.id,
          sourceType: "workflow_step", sourceId: `${workflow.id}:${step.id}`,
          // Optional picture (workflow-detail.html's picker, mms-media.js) --
          // one MMS carries it plus up to 1,600 characters for one price.
          // %SHOP_ITEM_IMAGE%: the photo of the first item in their shop cart / order.
          mediaUrl: (step.config.mediaUrl || "").replace(/%SHOP_ITEM_IMAGE%/gi, contact.customFields?.shopItemImage || "/uploads/getit_20.jpg") || undefined,
        });
        // A transient failure here used to be permanent -- marked the whole
        // enrollment "errored" (no automatic retry) and moved straight past
        // this step regardless. opted_out/twilio_not_configured/international
        // are genuine permanent reasons to skip, not failures to retry.
        if (!result.ok && result.reason !== "twilio_not_configured" && result.reason !== "opted_out" && result.reason !== "international_number_blocked") {
          const retryCount = (enrollment.stepRetryCount || 0) + 1;
          if (retryCount <= SMS_STEP_MAX_RETRIES) {
            enrollment.stepRetryCount = retryCount;
            enrollment.nextStepDueAt = new Date(Date.now() + SMS_STEP_RETRY_DELAY_MS).toISOString();
            saveWfEnrollment(enrollment);
            continue; // retry this same step later -- currentStepIndex deliberately untouched
          }
          enrollment.status = "errored"; // retries exhausted -- same as before, falls through to advance past it below
        }
      }
      enrollment.stepRetryCount = 0;
    }

    const nextIndex = firstNonGoalIndex(workflow, enrollment.currentStepIndex + 1);
    const nextStep = workflow.steps[nextIndex];
    enrollment.currentStepIndex = nextIndex;
    enrollment.stepEnteredAt = new Date().toISOString();
    if (enrollment.status === "active") {
      if (nextStep) {
        // Relative to now (when this step just fired), not the original
        // enrollment time -- steps no longer carry their own delay (see
        // workflow-detail.html), so a "wait" step's duration is the only
        // thing spacing sends apart, and it needs to count from when the
        // previous step actually completed. Anchoring to enrolledAt instead
        // would make every step after a long wait (e.g. the 10,000-day
        // placeholder some sequences use) become due in the same instant
        // the wait elapses, firing the rest of the chain in one burst.
        scheduleStep(enrollment, workflow, nextIndex, new Date().toISOString());
      } else {
        enrollment.status = "completed"; enrollment.completedAt = new Date().toISOString(); enrollment.nextStepDueAt = null;
      }
    }
    saveWfEnrollment(enrollment);
  }
}

// Off Blacklist: every sequence they were in continues from the step it was
// paused on (same rules as automations_backend's resumeBlacklistedAutomations).
export function resumeBlacklistedWorkflows(contactId, newStatus) {
  const workflows = readJson(WORKFLOWS_FILE, []);
  const all = readJson(WF_ENROLLMENTS_FILE, []);
  const names = [];
  let changed = false;
  for (const e of all) {
    if (e.contactId !== contactId || (e.status !== PAUSED && e.status !== "active")) continue;
    const w = workflows.find(x => x.id === e.workflowId);
    if (e.status === PAUSED) {
      changed = true;
      const booking = e.bookingId ? resolveTokenBooking(contactId, e.bookingId) : null;
      const over = !w || (e.bookingId && (!booking || booking.status !== "confirmed" || new Date(booking.startAt).getTime() < Date.now())
        && !w.steps.some((s, i) => i > e.currentStepIndex && goalMatches(s, "lead_status_change", newStatus)));
      const due = unfreeze(e);
      if (over) { e.status = "completed"; e.completedAt = new Date().toISOString(); e.nextStepDueAt = null; continue; }
      const step = w.steps[e.currentStepIndex];
      // A drip queue has no due time; a text goes at the first moment in its sending window.
      e.nextStepDueAt = e.dripQueued ? null : step?.type === "sms"
        ? computeStepDueDate(w, due || new Date().toISOString(), { delayUnit: "days", delayValue: 0 }) : (due || new Date().toISOString());
    }
    if (w) names.push(w.name);
  }
  if (changed) writeJson(WF_ENROLLMENTS_FILE, all);
  return names;
}

// "If they reply" branch on an SMS step (Lee, 2026-11-29 -- same idea as the
// email automations' reply branch): step.config.replySteps is a list of texts
// sent, in order, when the contact texts back and the newest text we'd sent
// them is that step's. Once per contact per step; the contact's place in the
// main sequence is untouched (an Incoming SMS goal still does its own jump).
const WF_REPLY_RUNS_FILE = "crm_wf_reply_runs.json";
export async function handleSmsReply(contactId) {
  if (!contactId) return;
  const last = latestOutboundSms(contactId);
  if (last?.source_type !== "workflow_step") return;
  const [workflowId, stepId] = String(last.source_id || "").split(":");
  const workflow = readJson(WORKFLOWS_FILE, []).find(w => w.id === workflowId);
  const step = workflow?.steps?.find(s => s.id === stepId);
  const replies = (step?.type === "sms" ? step.config?.replySteps || [] : []).filter(r => r.type === "sms" && (r.config?.body || r.config?.mediaUrl));
  if (!workflow?.active || !replies.length) return;
  const runs = readJson(WF_REPLY_RUNS_FILE, {});
  const key = `${workflowId}:${stepId}:${contactId}`;
  if (runs[key]) return;
  runs[key] = new Date().toISOString();
  writeJson(WF_REPLY_RUNS_FILE, runs);
  const contact = getContact(contactId);
  if (!contact?.phone) return;
  const booking = resolveTokenBooking(contactId, null);
  const et = booking ? readJson(EVENT_TYPES_FILE, []).find(e => e.id === booking.eventTypeId) : null;
  for (const r of replies) {
    let body = r.config.body || "";
    if (booking && et) body = applyBookingTokens(body, getBookingTokenValues(booking, et));
    const result = await sendSms({
      to: contact.phone, body: applyMergeTags(body, contact), contactId: contact.id,
      sourceType: "workflow_reply", sourceId: `${workflowId}:${r.id}`, mediaUrl: r.config.mediaUrl || undefined,
    });
    if (!result.ok) { console.error(`[workflows] reply text failed (${workflowId}:${r.id}):`, result.reason); break; }
  }
}
function workflowReplySent(workflow) {
  const out = {};
  for (const s of workflow.steps || []) for (const r of s.config?.replySteps || []) {
    try { out[r.id] = sourceStatusCounts("workflow_reply", `${workflow.id}:${r.id}`).filter(x => x.status !== "failed").reduce((a, x) => a + x.n, 0); } catch { out[r.id] = 0; }
  }
  return out;
}

function workflowStats(workflowId) {
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []).filter(e => e.workflowId === workflowId);
  return {
    active: enrollments.filter(e => e.status === "active").length,
    enrolled: enrollments.length,
    completed: enrollments.filter(e => e.status === "completed").length,
    goalMet: enrollments.filter(e => e.status === "goal_met" || (e.goalHits || []).length).length,
    bounced: enrollments.filter(e => e.status === "bounced").length,
    errored: enrollments.filter(e => e.status === "errored").length,
  };
}

// Mirrors automations_backend.js's stepCounts() -- workflow steps have no
// persistent id-graph though, just a delay-sorted array, so an enrollment's
// position is a numeric currentStepIndex instead of a step id.
function workflowStepCounts(workflowId) {
  const enrollments = readJson(WF_ENROLLMENTS_FILE, []).filter(e => e.workflowId === workflowId && e.status === "active");
  const counts = {};
  enrollments.forEach(e => { if (typeof e.currentStepIndex === "number") counts[e.currentStepIndex] = (counts[e.currentStepIndex] || 0) + 1; });
  return counts;
}

export async function handleWorkflowsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/workflows")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/workflows" && req.method === "GET") {
    const workflows = readJson(WORKFLOWS_FILE, []);
    return sendJson(res, 200, { workflows: workflows.map(w => ({ ...w, triggers: getWorkflowTriggers(w), stats: workflowStats(w.id) })) });
  }
  if (p === "/api/workflows" && req.method === "POST") {
    const { name } = await readJsonBody(req);
    const workflows = readJson(WORKFLOWS_FILE, []);
    const workflow = {
      id: randomUUID(), name: name || "Untitled Workflow", active: false,
      triggers: [{ type: "tag_added", config: {} }],
      steps: [], conversionGoals: [],
      recipientSettings: { runMode: "once", sendingDays: ["mon", "tue", "wed", "thu", "fri"], sendingWindow: { start: "09:00", end: "18:00" }, timezone: "America/Anchorage", blackoutDates: [] },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    workflows.push(workflow);
    writeJson(WORKFLOWS_FILE, statusRefsToIds(workflows));
    return sendJson(res, 200, { ok: true, workflow });
  }

  const duplicateMatch = p.match(/^\/api\/workflows\/([^/]+)\/duplicate$/);
  if (duplicateMatch && req.method === "POST") {
    const workflows = readJson(WORKFLOWS_FILE, []);
    const source = workflows.find(w => w.id === duplicateMatch[1]);
    if (!source) return sendJson(res, 404, { error: "Not found" });
    const copy = {
      id: randomUUID(), name: `Copy of ${source.name}`, active: false,
      triggers: JSON.parse(JSON.stringify(getWorkflowTriggers(source))),
      steps: JSON.parse(JSON.stringify(source.steps)),
      conversionGoals: JSON.parse(JSON.stringify(source.conversionGoals)),
      recipientSettings: JSON.parse(JSON.stringify(source.recipientSettings)),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    workflows.push(copy);
    writeJson(WORKFLOWS_FILE, statusRefsToIds(workflows));
    return sendJson(res, 200, { ok: true, workflow: copy });
  }

  const workflowMatch = p.match(/^\/api\/workflows\/([^/]+)$/);
  if (workflowMatch) {
    const workflows = readJson(WORKFLOWS_FILE, []);
    const workflow = workflows.find(w => w.id === workflowMatch[1]);
    if (req.method === "GET") {
      if (!workflow) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { workflow: { ...workflow, triggers: getWorkflowTriggers(workflow) }, stats: workflowStats(workflow.id), stepCounts: workflowStepCounts(workflow.id), replySent: workflowReplySent(workflow) });
    }
    if (req.method === "PATCH") {
      if (!workflow) return sendJson(res, 404, { error: "Not found" });
      const body = await readJsonBody(req);
      // Only the steps this tab changed (see automations_backend.js); stepOrder
      // comes along when steps were added, deleted or moved.
      if (body.stepChanges && typeof body.stepChanges === "object") {
        const cur = new Map((workflow.steps || []).map(s => [s.id, s]));
        const order = Array.isArray(body.stepOrder) ? body.stepOrder : [...cur.keys()];
        body.steps = order.map(id => body.stepChanges[id] || cur.get(id)).filter(Boolean);
      }
      // "trigger" (singular) no longer written -- kept accepted here only so
      // an old cached client mid-edit during this deploy doesn't lose data;
      // remove once confirmed nothing sends it anymore.
      if ("trigger" in body && !("triggers" in body)) { workflow.triggers = [body.trigger]; delete workflow.trigger; }

      // A Wait step's own nextStepDueAt is a snapshot computed once, when an
      // enrollment first arrives at that step, from whatever the delay was
      // at that moment. Left alone, editing "wait 10000 days" down to "wait
      // 1 minute" would silently do nothing for everyone already parked
      // there -- only new arrivals would see the shorter wait, which reads
      // as the edit just not working. Detect a changed Wait step's delay
      // here (matched by id at the same array index, so an unrelated
      // insert/delete elsewhere in the same save doesn't get misread as a
      // delay edit) and re-anchor everyone currently sitting at that step to
      // the time THEY entered it + the new delay (each contact keeps its own
      // timer), the same computation a step normally gets when it first fires.
      if ("steps" in body && Array.isArray(body.steps)) {
        const oldSteps = workflow.steps || [];
        const newSteps = body.steps;
        const effectiveWorkflow = { ...workflow, ...body, steps: newSteps };
        // Enrollments point at a step by POSITION (currentStepIndex), so a
        // deleted or reordered step used to silently shift everyone onto the
        // wrong step (someone in a deleted Drip's line ended up "on" the Wait
        // after it with no due time -- stuck forever). Re-point each active
        // enrollment at the same step id in the new list; anyone whose step
        // was deleted moves to the first surviving step after it and starts
        // that step now (completes if nothing is left).
        if (oldSteps.map(s => s.id).join() !== newSteps.map(s => s.id).join()) {
          const newIdx = new Map(newSteps.map((s, i) => [s.id, i]));
          const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
          const now = new Date().toISOString();
          let touched = false;
          for (const e of enrollments) {
            if (e.workflowId !== workflow.id || (e.status !== "active" && e.status !== PAUSED)) continue;
            const oldStep = oldSteps[e.currentStepIndex];
            if (!oldStep) continue;
            if (newIdx.has(oldStep.id)) {
              const ni = newIdx.get(oldStep.id);
              if (ni !== e.currentStepIndex) { e.currentStepIndex = ni; touched = true; }
              continue;
            }
            let j = e.currentStepIndex + 1;
            while (j < oldSteps.length && !newIdx.has(oldSteps[j].id)) j++;
            touched = true;
            delete e.dripQueued;
            if (j >= oldSteps.length) { e.status = "completed"; e.completedAt = now; e.nextStepDueAt = null; continue; }
            e.currentStepIndex = firstNonGoalIndex(effectiveWorkflow, newIdx.get(oldSteps[j].id));
            e.stepEnteredAt = now;
            if (newSteps[e.currentStepIndex]) scheduleStep(e, effectiveWorkflow, e.currentStepIndex, now);
            else { e.status = "completed"; e.completedAt = now; e.nextStepDueAt = null; }
            if (e.status === PAUSED) { e.blacklistRemainingMs = e.nextStepDueAt ? Math.max(0, new Date(e.nextStepDueAt).getTime() - Date.now()) : null; e.nextStepDueAt = null; }
          }
          if (touched) writeJson(WF_ENROLLMENTS_FILE, enrollments);
        }
        const changedWaitIndexes = [];
        newSteps.forEach((newStep, i) => {
          const oldStep = oldSteps[i];
          if (newStep?.type === "wait" && oldStep?.type === "wait" && oldStep.id === newStep.id &&
              (oldStep.delayValue !== newStep.delayValue || oldStep.delayUnit !== newStep.delayUnit)) {
            changedWaitIndexes.push(i);
          }
        });
        if (changedWaitIndexes.length) {
          const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
          let touched = false;
          for (const enrollment of enrollments) {
            if (enrollment.workflowId === workflow.id && enrollment.status === "active" && changedWaitIndexes.includes(enrollment.currentStepIndex)) {
              // From when THIS contact reached the wait, not from the edit --
              // each contact keeps its own timer. Enrollments from before
              // stepEnteredAt existed: back out their entry time from the old
              // due date and the old duration.
              let entered = enrollment.stepEnteredAt;
              if (!entered && enrollment.nextStepDueAt) {
                const old = oldSteps[enrollment.currentStepIndex];
                const amt = Number(old.delayValue ?? old.dayOffset ?? 0);
                const unit = old.delayUnit || "days";
                const ms = unit in SUB_DAY_UNIT_MS ? amt * SUB_DAY_UNIT_MS[unit] : (unit === "weeks" ? amt * 7 : unit === "months" ? amt * 30 : amt) * 86400000;
                entered = new Date(Math.min(Date.now(), new Date(enrollment.nextStepDueAt).getTime() - ms)).toISOString();
              }
              enrollment.nextStepDueAt = computeStepDueDate(effectiveWorkflow, entered || new Date().toISOString(), newSteps[enrollment.currentStepIndex]);
              touched = true;
            }
          }
          if (touched) writeJson(WF_ENROLLMENTS_FILE, enrollments);
        }
      }

      for (const k of ["name", "triggers", "steps", "conversionGoals", "recipientSettings"]) if (k in body) workflow[k] = body[k];
      if ("replyPause" in body) workflow.replyPause = cleanReplyPause(body.replyPause);
      workflow.updatedAt = new Date().toISOString();
      writeJson(WORKFLOWS_FILE, statusRefsToIds(workflows));
      return sendJson(res, 200, { ok: true, workflow });
    }
    if (req.method === "DELETE") {
      writeJson(WORKFLOWS_FILE, workflows.filter(w => w.id !== workflowMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  const activeMatch = p.match(/^\/api\/workflows\/([^/]+)\/active$/);
  if (activeMatch && req.method === "POST") {
    const { active } = await readJsonBody(req);
    const workflows = readJson(WORKFLOWS_FILE, []);
    const workflow = workflows.find(w => w.id === activeMatch[1]);
    if (!workflow) return sendJson(res, 404, { error: "Not found" });
    workflow.active = !!active;
    writeJson(WORKFLOWS_FILE, statusRefsToIds(workflows));
    return sendJson(res, 200, { ok: true, workflow });
  }

  // Accepts a single contactId (workflow-detail.html's existing one-at-a-
  // time "Manually Enroll" UI) or a bulk contactIds/segmentId/tagId target
  // (Contacts table bulk-select, or a Segments/Tags row's "Add to SMS
  // Sequence" action) -- see resolveBulkContactIds for the resolution
  // order. A segment/tag resolves to its current members at enroll time,
  // not a live membership, same one-time-snapshot semantics as picking
  // contacts by hand.
  const enrollMatch = p.match(/^\/api\/workflows\/([^/]+)\/enroll$/);
  if (enrollMatch && req.method === "POST") {
    const body = await readJsonBody(req);
    const workflow = readJson(WORKFLOWS_FILE, []).find(w => w.id === enrollMatch[1]);
    if (!workflow) return sendJson(res, 404, { error: "Not found" });
    if (!workflow.active) return sendJson(res, 400, { error: "This sequence is inactive -- turn it on before enrolling anyone." });
    const contactIds = resolveBulkContactIds(body);
    if (!contactIds.length) return sendJson(res, 400, { error: "No matching contacts to enroll" });
    const enrolled = enrollContactsInWorkflowBatch(workflow, contactIds);
    return sendJson(res, 200, { ok: true, enrolled });
  }

  const wfEnrollmentsMatch = p.match(/^\/api\/workflows\/([^/]+)\/enrollments$/);
  if (wfEnrollmentsMatch && req.method === "GET") {
    const enrollments = readJson(WF_ENROLLMENTS_FILE, []).filter(e => e.workflowId === wfEnrollmentsMatch[1]);
    const contactsById = getContactsMapByIds(enrollments.map(e => e.contactId));
    return sendJson(res, 200, { enrollments: enrollments.map(e => ({ ...e, contact: contactsById.get(e.contactId) || null })) });
  }

  // Unenroll one contact -- marks the enrollment cancelled rather than
  // deleting the record, so it drops out of every "active" filter (the
  // tick-driven sender included) while keeping history in Enrolled Contacts.
  const wfEnrollmentDeleteMatch = p.match(/^\/api\/workflows\/([^/]+)\/enrollments\/([^/]+)$/);
  if (wfEnrollmentDeleteMatch && req.method === "DELETE") {
    const enrollments = readJson(WF_ENROLLMENTS_FILE, []);
    const enrollment = enrollments.find(e => e.id === wfEnrollmentDeleteMatch[2] && e.workflowId === wfEnrollmentDeleteMatch[1]);
    if (!enrollment) return sendJson(res, 404, { error: "Not found" });
    enrollment.status = "cancelled";
    enrollment.completedAt = new Date().toISOString();
    writeJson(WF_ENROLLMENTS_FILE, enrollments);
    return sendJson(res, 200, { ok: true });
  }

  return false;
}
