// The SigNet mark (a page with an S) left of the low-ticket $ in the Inbox list
// and the chat header: this contact has a SigNet agreement, signed or still
// waiting. Only reads the CRM's own record of agreements; signet_backend.js
// writes it.
import { readJson } from "./auth_backend.js";

export const ENVELOPES_FILE = "crm_signet_envelopes.json";
// Newest agreement that wasn't voided: { signed, name, at } or null.
function latestMarks() {
  const latest = new Map();
  for (const e of readJson(ENVELOPES_FILE, [])) {
    if (!e.contactId || e.status === "voided") continue;
    const had = latest.get(e.contactId);
    if (!had || String(e.sentAt || "") > String(had.sentAt || "")) latest.set(e.contactId, e);
  }
  return latest;
}
const toMark = (e) => (e ? { signed: e.status === "completed", name: e.templateName || "Agreement" } : null);

export function signetMarkFor(contactId) {
  try { return toMark(latestMarks().get(contactId)); }
  catch (e) { console.error("[signet] mark:", e.message); return null; }
}
export function markSignetRows(rows) {
  try {
    const latest = latestMarks();
    return rows.map((r) => (r.contactId && latest.has(r.contactId) ? { ...r, signet: toMark(latest.get(r.contactId)) } : r));
  } catch (e) {
    console.error("[signet] inbox rows:", e.message);
    return rows;
  }
}
