// A stop text or an unsubscribe email never turns a chat green, moves it up the
// Inbox or pushes (Lee, 2026-12-29). The chat stays where it was; only
// BLACKLIST hides one. message_index.js skips these when it builds the row.
import { getComplianceSettings } from "./integrations_backend.js";
import { getContactById } from "./contacts_db.js";
import { isStopKeyword, isUnsubscribeReply } from "./unsub_reply.js";
import { stripQuotedReply } from "./quoted_reply.js";
import { getConvoMeta } from "./conversation_meta.js";

// One check per chat: settings and contact are read once, only if needed.
export function quietReplyCheck(contactId) {
  let s = null, contact, quietSince; // quietSince: Coach Michael has their refund
  return (m) => {
    if (m.direction !== "inbound" || (m.channel !== "sms" && m.channel !== "email")) return false;
    try {
      if (quietSince === undefined) quietSince = Date.parse(getConvoMeta(contactId)?.quietSince || "") || 0;
      if (quietSince && new Date(m.createdAt).getTime() >= quietSince) return true;
      s = s || getComplianceSettings();
      const text = m.body || m.bodyPreview;
      if (m.channel === "sms") return !!s.stopKeywordsEnabled && isStopKeyword(text, s.stopKeywords, s.stopContainsKeywords);
      if (!s.emailUnsubRepliesEnabled || !isUnsubscribeReply(stripQuotedReply(text), s.emailUnsubPhrases)) return false;
      // A student's email is left for a person to read (compliance_backend.js isEmailUnsub).
      if (contact === undefined) { try { contact = getContactById(contactId) || null; } catch { contact = null; } }
      return contact?.status !== "ENROLLED";
    } catch (e) { console.error("[quiet-reply]", e.message); return false; }
  };
}
