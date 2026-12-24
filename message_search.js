// Inbox "search inside messages" (Lee, 2026-12-24): find who said a word or
// phrase, or who you sent it to. Reads the small message_search side table
// (messages_schema.js MESSAGE_SEARCH_SQL) through the async pool -- never the
// blocking sync helper -- with an 8s cap, so a broad search can't freeze the CRM.
import { contactsPool } from "./contacts_db.js";

const likeEscape = s => s.replace(/[\\%_]/g, m => "\\" + m);

function snippetAround(body, words) {
  const text = String(body || "");
  const low = text.toLowerCase();
  let at = -1;
  for (const w of words) { const i = low.indexOf(w.toLowerCase()); if (i !== -1 && (at === -1 || i < at)) at = i; }
  if (at === -1) return text.slice(0, 160);
  const start = Math.max(0, at - 60);
  return (start ? "…" : "") + text.slice(start, at + 120).trim() + (at + 120 < text.length ? "…" : "");
}

// Phrase first ("rice and beans" exactly); if nothing has it, every word
// somewhere in the same message.
export async function searchMessageText(query, { limit = 40, offset = 0 } = {}) {
  const phrase = String(query || "").trim().replace(/\s+/g, " ");
  if (phrase.length < 3) return { results: [], hasMore: false, mode: "short" };
  const client = await contactsPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = 8000");
    const cols = "id, contact_id, channel, direction, source_type, created_at, from_addr, to_addr, subject, body";
    let mode = "phrase";
    let r = await client.query(`SELECT ${cols} FROM message_search WHERE body ILIKE $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      ["%" + likeEscape(phrase) + "%", limit + 1, offset]);
    let words = [phrase];
    if (!r.rows.length && !offset) {
      words = [...new Set(phrase.split(" ").filter(w => w.length >= 3))];
      if (words.length > 1) {
        mode = "words";
        r = await client.query(`SELECT ${cols} FROM message_search WHERE ${words.map((_, i) => `body ILIKE $${i + 1}`).join(" AND ")} ORDER BY created_at DESC LIMIT ${limit + 1}`,
          words.map(w => "%" + likeEscape(w) + "%"));
      }
    }
    await client.query("COMMIT");
    const rows = r.rows.slice(0, limit);
    return {
      mode, hasMore: r.rows.length > limit,
      results: rows.map(m => ({
        messageId: m.id, contactId: m.contact_id, channel: m.channel, direction: m.direction, sourceType: m.source_type,
        at: m.created_at, from: m.from_addr, to: m.to_addr, subject: m.subject, snippet: snippetAround(m.body, words),
      })),
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (/relation "message_search" does not exist/.test(e.message)) return { results: [], hasMore: false, mode: "not_ready" };
    if (/statement timeout/.test(e.message)) return { results: [], hasMore: false, mode: "too_broad" };
    throw e;
  } finally { client.release(); }
}
