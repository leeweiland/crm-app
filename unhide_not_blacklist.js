// One time (Lee, 2026-12-29): "Get them all out of hidden if they're not
// blacklist". Real messages from the last 7 days come back as new; older ones
// come back read, so hundreds of old chats don't all turn green.
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { readJson, writeJson, DATA_DIR, USERS_FILE } from "./auth_backend.js";
import { getContactById } from "./contacts_db.js";
import { CONVERSATION_META_FILE, setConvoMeta, getConvoMeta } from "./conversation_meta.js";
import { getContactMessages, markContactMessagesDone, recomputeConversationSummary, countsAsNew } from "./message_index.js";
import { quietReplyCheck } from "./quiet_reply.js";

export async function unhideNotBlacklist() {
  const marker = join(DATA_DIR, "_unhide_not_blacklist_2026-12-29.done");
  if (existsSync(marker)) return;
  const ids = readJson(CONVERSATION_META_FILE, []).filter(m => m.hidden).map(m => m.contactId);
  writeJson("_unhide_not_blacklist_2026-12-29_undo.json", ids.map(id => getConvoMeta(id)));
  const since = Date.now() - 7 * 86400_000, seen = Object.fromEntries(readJson(USERS_FILE, []).map(u => [u.id, new Date().toISOString()]));
  let out = 0, fresh = 0, kept = 0;
  for (const id of ids) {
    try {
      const contact = getContactById(id);
      if (contact?.status === "BLACKLIST") { kept++; continue; }
      const quiet = quietReplyCheck(id);
      const isNew = getContactMessages(id).some(m => m.direction === "inbound" && !m.inboxDone && countsAsNew(m) && new Date(m.createdAt).getTime() > since && !quiet(m));
      if (!isNew) markContactMessagesDone(id);
      const meta = getConvoMeta(id);
      setConvoMeta(id, { hidden: false, hiddenBy: null, ...(isNew ? {} : { lastSeenBy: { ...(meta?.lastSeenBy || {}), ...seen } }) });
      recomputeConversationSummary(id);
      out++; if (isNew) fresh++;
    } catch (e) { console.error("[unhide]", id, e.message); }
    await new Promise(r => setTimeout(r, 15)); // the app keeps answering in between
  }
  writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), out, fresh, kept }));
  console.log(`[unhide] ${out} back in the Inbox (${fresh} with something new), ${kept} blacklisted stay hidden`);
}
