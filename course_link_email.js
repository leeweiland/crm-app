// "Get my link" (Lee, 2026-12-19: no buried emails). A buyer who asks for their
// link gets the course email that's already in the product's own automation --
// the first email there with their access link in it -- so the copy is whatever
// Lee has in the automation builder, and the send counts on that step.
import { readJson } from "./auth_backend.js";
import { sendEmail } from "./email_backend.js";

export function findCourseEmail(flows, automations, sku, accessToken) {
  for (const flow of flows) {
    if (!flow.active || flow.trigger?.type !== "product_purchased" || flow.trigger.config?.productSku !== sku) continue;
    for (const st of Object.values(flow.steps || {})) {
      if (st.type !== "enroll_automation" || st.skipped) continue;
      const automation = automations.find(a => a.id === st.config?.automationId && a.active);
      const seen = new Set();
      let step = automation?.steps?.[automation.startStepId];
      while (step && !seen.has(step.id)) {
        seen.add(step.id);
        if (step.type === "send_email" && JSON.stringify(step.config?.blocks || []).toUpperCase().includes(accessToken.toUpperCase())) return { automation, step };
        step = automation.steps[step.nextStepId];
      }
    }
  }
  return null;
}

export async function resendCourseEmail({ sku, accessToken, to, contactId }) {
  const found = findCourseEmail(readJson("crm_flows.json", []), readJson("crm_automations.json", []), sku, accessToken);
  if (!found) throw new Error(`no active automation email with ${accessToken} for ${sku}`);
  const { automation, step } = found, c = step.config;
  const from = c.fromUserId ? readJson("crm_users.json", []).find(u => u.id === c.fromUserId && !u.archived && u.email) : null;
  return sendEmail({
    to, subject: c.subject || "", previewText: c.previewText, blocks: c.blocks, theme: c.theme, footerTemplateId: c.footerTemplateId,
    ...(from ? { from: `${`${from.first || ""} ${from.last || ""}`.trim() || from.email} <${from.email}>` } : {}),
    contactId, sourceType: "automation_step", sourceId: `${automation.id}:${step.id}`,
    transactional: true, // they just asked for it, so an old unsubscribe doesn't block it
  });
}
