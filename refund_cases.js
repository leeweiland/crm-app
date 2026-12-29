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
export function refundAgentOwns(contactId) {
  try { return readJson(REFUND_CASES_FILE, []).some(c => c.contactId === contactId && isOpenCase(c)); } catch { return false; }
}
