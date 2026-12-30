// Coach Michael's open cases, readable from any thread with no other imports
// (ai_coverage_backend.js asks here before Kai answers somebody).
import { readJson } from "./auth_backend.js";
export const REFUND_CASES_FILE = "crm_refund_cases.json";
export const isOpenCase = c => c.status !== "closed";
// An open case's chat sits under the Inbox's Refunds filter, not in the Inbox
// (Lee, 2026-12-29). So does anyone whose status is a refund one (sqlite_inbox.js).
// Students and blacklisted people keep their own place.
export function isRefundChat(contact, list = readJson(REFUND_CASES_FILE, [])) {
  return !!contact && !["ENROLLED", "BLACKLIST"].includes(contact.status) && list.some(c => c.contactId === contact.id && !c.test && c.kind !== "blacklist" && isOpenCase(c));
}
// Once a refund went out he is done with that person (Lee, 2026-12-29): anything
// they write after it is for a person, unless they bought again since.
export function refundDoneAt(contactId, list = readJson(REFUND_CASES_FILE, [])) {
  return Math.max(0, ...list.filter(c => c.contactId === contactId && !c.test).flatMap(c => (c.refunds || []).map(r => new Date(r.at).getTime() || 0)));
}
export const doneRefunding = (contactId, orders, list) => { const at = refundDoneAt(contactId, list); return !!at && !orders.some(o => new Date(o.paidAt).getTime() > at); };
export function refundAgentOwns(contactId) {
  try { return readJson(REFUND_CASES_FILE, []).some(c => c.contactId === contactId && isOpenCase(c)); } catch { return false; }
}
