// Coach Michael's open cases, readable from any thread with no other imports
// (ai_coverage_backend.js asks here before Kai answers somebody).
import { readJson } from "./auth_backend.js";
export const REFUND_CASES_FILE = "crm_refund_cases.json";
export const isOpenCase = c => c.status !== "closed";
// Where a case's chat belongs while the "writes about a refund" switch is off
// (Lee, 2026-12-29): "hide" = Michael has it, "show" = he needs a person or it
// wasn't a refund after all, "release" = put back only what a case had hidden.
export function refundChatPlacement(agent, c, contact, needsPerson) {
  if (c.test || c.kind === "blacklist" || !contact || contact.status === "BLACKLIST") return null;
  if (needsPerson && isOpenCase(c)) return "show";
  if (!agent?.active || agent.refundConfig?.notify?.messages !== false || contact.status === "ENROLLED") return "release";
  if (!isOpenCase(c)) return c.outcome === "not_mine" ? "release" : null; // done: stays put until they write again
  return "hide";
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
