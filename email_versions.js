// Which version of an automation email a message actually carried.
//
// Sends keep one shared copy of an email instead of a full body per person.
// That copy used to be saved once, on the first send ever, and never again, so
// after an edit the Inbox kept showing the first version under every newer
// email (Lee, 2026-12-30). Each send now stamps its row with the copy it used
// (row.tpl, email_backend.js). Older rows have no stamp: this finds their
// version from the automation's own edit history, when the thread is viewed.
import { createHash } from "crypto";

// Same content = same key, so a new copy is saved only when the email changes.
export function templateHash({ blocks, theme, footerHtml, previewText }) {
  return createHash("sha1").update(JSON.stringify([previewText || "", blocks || [], theme || null, footerHtml || ""])).digest("hex").slice(0, 16);
}

// Every known version of one automation email step, most likely first.
// A history entry is the state just BEFORE the edit made at savedAt, so the
// version live at `sentAt` is the first entry saved after it, or today's step
// when nothing was edited since. The rest follow, nearest in time first.
export function stepVersions({ automation, versions, stepId, sentAt }) {
  const at = Date.parse(sentAt || "") || Date.now();
  const list = (versions || [])
    .filter(v => v.automationId === automation?.id && v.snapshot?.steps?.[stepId]?.type === "send_email")
    .map(v => ({ until: Date.parse(v.savedAt) || 0, config: v.snapshot.steps[stepId].config || {} }))
    .sort((a, b) => a.until - b.until);
  const live = automation?.steps?.[stepId];
  if (live?.type === "send_email") list.push({ until: Infinity, config: live.config || {} });
  if (!list.length) return [];
  let i = list.findIndex(v => v.until >= at);
  if (i < 0) i = list.length - 1;
  const out = [list[i]];
  for (let d = 1; d < list.length; d++) {
    if (list[i - d]) out.push(list[i - d]);
    if (list[i + d]) out.push(list[i + d]);
  }
  const seen = new Set();
  return out.map(v => v.config).filter(c => {
    const k = JSON.stringify([c.subject, c.previewText, c.blocks, c.theme, c.footerTemplateId]);
    return seen.has(k) ? false : seen.add(k);
  });
}

const norm = s => String(s || "").replace(/\s+/g, " ").trim();

// The version whose subject AND opening lines are the ones logged on the
// message. describe(config) -> { subject, preview } as this person would get
// it. exact:false = nothing matched both, so it is the best guess.
export function pickVersion(candidates, message, describe) {
  if (!candidates.length) return null;
  const subject = norm(message.subject), preview = norm(message.bodyPreview);
  let bySubject = null, byPreview = null;
  for (const c of candidates) {
    const d = describe(c);
    const s = norm(d.subject) === subject, p = !!preview && norm(d.preview) === preview;
    if (s && (p || !preview)) return { config: c, exact: true };
    if (p && !byPreview) byPreview = c;
    if (s && !bySubject) bySubject = c;
  }
  return { config: byPreview || bySubject || candidates[0], exact: false, matched: !!(byPreview || bySubject) };
}
