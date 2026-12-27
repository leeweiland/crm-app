// Coach Michael's open cases, readable from any thread with no other imports
// (ai_coverage_backend.js asks here before Kai answers somebody).
import { readJson } from "./auth_backend.js";
export const REFUND_CASES_FILE = "crm_refund_cases.json";
export const isOpenCase = c => c.status !== "closed";
export function refundAgentOwns(contactId) {
  try { return readJson(REFUND_CASES_FILE, []).some(c => c.contactId === contactId && isOpenCase(c)); } catch { return false; }
}
