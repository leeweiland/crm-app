// Blacklisting freezes a contact's place in every email automation and SMS
// sequence instead of letting the steps run on unsent (Lee, 2026-12-27).
// Frozen enrollments have status "blacklisted" and remember how much of their
// wait was left; automations_backend / workflows_backend pick them back up on
// that same step when the status changes to anything else (blacklist_restore.js).
// Leaf module (no backend imports) so compliance_backend can use it.
import { readJson, writeJson } from "./auth_backend.js";
import { listEnrollments, saveEnrollments } from "./automation_enrollments_db.js";

export const PAUSED = "blacklisted";
const WF_ENROLLMENTS = "crm_workflow_enrollments.json"; // same file as workflows_backend's WF_ENROLLMENTS_FILE

export function freeze(e, dueAt) {
  e.status = PAUSED;
  e.blacklistPausedAt = new Date().toISOString();
  e.blacklistRemainingMs = dueAt ? Math.max(0, new Date(dueAt).getTime() - Date.now()) : null;
  return e;
}
// Back to active. Returns when its step is due again: now + what was left of
// the wait, or null when it had no due time (a drip queue, or a step not begun).
export function unfreeze(e) {
  const left = e.blacklistRemainingMs;
  e.status = "active";
  e.blacklistResumedAt = new Date().toISOString();
  delete e.blacklistPausedAt;
  delete e.blacklistRemainingMs;
  return left == null ? null : new Date(Date.now() + left).toISOString();
}

export function pauseForBlacklist(contactId) {
  const autos = listEnrollments({ contactId, status: "active" }).filter(e => !e.linkRequestedBy);
  for (const e of autos) { freeze(e, e.waitUntil); e.waitUntil = null; e.updatedAt = e.blacklistPausedAt; }
  saveEnrollments(autos);
  const all = readJson(WF_ENROLLMENTS, []);
  const wfs = all.filter(e => e.contactId === contactId && e.status === "active");
  for (const e of wfs) { freeze(e, e.nextStepDueAt); e.nextStepDueAt = null; }
  if (wfs.length) writeJson(WF_ENROLLMENTS, all);
}
