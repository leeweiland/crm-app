// Taking someone OFF Blacklist undoes what putting them on it did (Lee,
// 2026-12-27): sheet row removed, opt-outs lifted (compliance_backend's
// liftBlacklist), conversation back in the Inbox, and every sequence and
// automation continued from the step they were on. Settings -> Opt Out shows it.
import { readJson, writeJson } from "./auth_backend.js";
import { getComplianceSettings } from "./integrations_backend.js";
import { removeFromBlacklistSheet } from "./blacklist_sheet.js";
import { resumeBlacklistedAutomations } from "./automations_backend.js";
import { resumeBlacklistedWorkflows, WF_ENROLLMENTS_FILE } from "./workflows_backend.js";
import { listEnrollments } from "./automation_enrollments_db.js";
import { filterContacts } from "./contacts_db.js";
import { logMessage } from "./message_log.js";
import { BLACKLIST_STATUS_LABEL } from "./compliance_backend.js";
import { PAUSED } from "./blacklist_pause.js";

const RESTORES_FILE = "crm_blacklist_restores.json";

// Call after the contact is saved and BEFORE the status-change goal checks, so
// a goal for the new status still finds them in their sequences.
export function afterBlacklistLift(contact, by) {
  let resumed = [];
  try { resumed = resumeBlacklistedAutomations(contact.id, contact.status); } catch (e) { console.error("[blacklist-restore] automations:", e.message); }
  try { resumed = resumed.concat(resumeBlacklistedWorkflows(contact.id, contact.status)); } catch (e) { console.error("[blacklist-restore] sequences:", e.message); }
  const snap = { id: contact.id, first: contact.first, last: contact.last, email: contact.email, phone: contact.phone, altEmails: contact.altEmails };
  const rec = {
    contactId: contact.id, name: `${contact.first || ""} ${contact.last || ""}`.trim() || contact.email || contact.phone || "",
    status: contact.status, at: new Date().toISOString(), by: by || "", resumed, smsOptOut: !!contact.smsOptOut, emailOptOut: !!contact.emailOptOut,
  };
  (async () => {
    const url = getComplianceSettings().blacklistSheetUrl;
    const r = url ? await removeFromBlacklistSheet(url, snap) : null;
    if (r && !r.ok) console.error(`[blacklist-sheet] remove ${snap.id}: ${r.error}`);
    rec.sheet = !r ? "No sheet linked" : !r.ok ? `Could not remove from the sheet: ${r.error}` : r.removed.length ? "Removed from the sheet" : "Was not on the sheet";
    writeJson(RESTORES_FILE, [rec, ...readJson(RESTORES_FILE, [])].slice(0, 50));
    const body = [
      r?.removed?.length ? `${rec.sheet} (${r.removed.map(x => x.filter(Boolean).join(", ")).join(" / ")})` : rec.sheet,
      resumed.length ? `Continuing: ${resumed.join(", ")}` : "No sequences or automations to continue",
      `Texts ${rec.smsOptOut ? "still opted out" : "on"}, emails ${rec.emailOptOut ? "still opted out" : "on"}`,
    ].join(". ") + ".";
    logMessage({ channel: "activity", direction: "inbound", contactId: snap.id, sourceType: "blacklist_sheet", sourceId: null,
      subject: "Taken off Blacklist", body, bodyPreview: body, status: "received" });
  })().catch(e => console.error("[blacklist-restore] unexpected failure:", e.message));
}

export function blacklistOverview() {
  const people = new Set();
  for (const e of listEnrollments({ status: PAUSED })) people.add(e.contactId);
  for (const e of readJson(WF_ENROLLMENTS_FILE, [])) if (e.status === PAUSED) people.add(e.contactId);
  return { blacklisted: filterContacts(c => c.status === BLACKLIST_STATUS_LABEL).length, paused: people.size, restores: readJson(RESTORES_FILE, []).slice(0, 10) };
}
