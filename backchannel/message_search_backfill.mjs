// One-off (resumable): set up the Inbox message search table + trigger
// (messages_schema.js MESSAGE_SEARCH_SQL) and copy the person-to-person
// history into it, gently -- small batches with pauses, so the live CRM
// never notices. Run on the prod container:
//   nohup node /app/backchannel/message_search_backfill.mjs > /data/_message_search_backfill.log 2>&1 &
// Progress/cursor: /data/_message_search_backfill.json (rerun to resume).
import pg from "pg";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { MESSAGE_SEARCH_SQL, MESSAGE_SEARCH_TYPES } from "../messages_schema.js";

const STATE = (process.env.RAILWAY_VOLUME_MOUNT_PATH || "/data") + "/_message_search_backfill.json";
const BATCH = 500, PAUSE_MS = 150;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state));

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query("SET statement_timeout = 120000");

if (!state.ddl) {
  await c.query("SET lock_timeout = 4000");
  for (let i = 0; ; i++) {
    try { await c.query(MESSAGE_SEARCH_SQL); break; }
    catch (e) { if (i > 30 || !/lock timeout/i.test(e.message)) throw e; log("lock busy, retrying", e.message); await sleep(3000); }
  }
  await c.query("SET lock_timeout = 0");
  state.ddl = new Date().toISOString(); save();
  log("table + trigger ready");
}

const COLS = "id, contact_id, channel, direction, source_type, created_at, from_addr, to_addr, subject";
async function copy(rows) {
  if (!rows.length) return 0;
  const r = await c.query(`INSERT INTO message_search (${COLS}, body)
    SELECT ${COLS}, message_search_text(body) FROM messages WHERE id = ANY($1) ON CONFLICT (id) DO NOTHING`, [rows.map(x => x.id)]);
  return r.rowCount;
}

// 1:1 sends: small sets, each on its own index.
if (!state.outboundDone) {
  let n = 0;
  const g = await c.query("SELECT id FROM messages WHERE source_type = 'gmail_sent' AND channel = 'email'");
  for (let i = 0; i < g.rows.length; i += BATCH) { n += await copy(g.rows.slice(i, i + BATCH)); await sleep(PAUSE_MS); }
  for (const t of MESSAGE_SEARCH_TYPES.filter(t => t !== "gmail_sent")) {
    const r = await c.query("SELECT id FROM messages WHERE source_type = $1 AND source_id IS NOT NULL AND channel IN ('sms', 'email')", [t]);
    for (let i = 0; i < r.rows.length; i += BATCH) { n += await copy(r.rows.slice(i, i + BATCH)); await sleep(PAUSE_MS); }
  }
  state.outboundDone = new Date().toISOString(); state.outbound = n; save();
  log("outbound 1:1 copied", n);
}

// Everything they sent in, newest first, walking messages_inbound_recent.
let cursor = state.inboundCursor || ["9999", ""];
let total = state.inbound || 0, batches = 0;
for (;;) {
  const r = await c.query(`SELECT id, created_at, channel ch FROM messages WHERE direction = 'inbound' AND (created_at, id) < ($1, $2)
    ORDER BY created_at DESC, id DESC LIMIT ${BATCH}`, cursor);
  if (!r.rows.length) break;
  total += await copy(r.rows.filter(x => x.ch === 'sms' || x.ch === 'email'));
  const last = r.rows[r.rows.length - 1];
  cursor = [last.created_at, last.id];
  state.inboundCursor = cursor; state.inbound = total; save();
  if (++batches % 20 === 0) log("inbound", total, "at", last.created_at);
  await sleep(PAUSE_MS);
}
state.done = new Date().toISOString(); save();
log("done. inbound", total, "outbound", state.outbound);
await c.end();
