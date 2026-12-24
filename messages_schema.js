// Postgres schema for the message store (messages_db.js). Applied by
// backchannel/messages_backfill.mjs in this order: TABLES before the bulk
// copy, INDEXES and DAILY_STATS after it (building indexes once over the
// loaded table is far faster than maintaining them row by row during it).

export const TABLES_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  seq                 bigserial,
  id                  text PRIMARY KEY,
  contact_id          text,
  channel             text,
  direction           text,
  source_type         text,
  source_id           text,
  provider_message_id text,
  to_addr             text,
  from_addr           text,
  subject             text,
  body                text,
  body_preview        text,
  status              text,
  fail_reason         text,
  sent_at             text,
  created_at          text,
  status_history      jsonb   NOT NULL DEFAULT '[]',
  inbox_done          boolean NOT NULL DEFAULT false,
  extra               jsonb   NOT NULL DEFAULT '{}',
  open_count          integer NOT NULL DEFAULT 0,
  click_count         integer NOT NULL DEFAULT 0,
  day                 text,
  is_test             boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS message_daily_stats (
  day         text   NOT NULL,
  channel     text   NOT NULL,
  direction   text   NOT NULL,
  source_type text   NOT NULL,
  status      text   NOT NULL,
  n           bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, channel, direction, source_type, status)
);`;

export const INDEXES_SQL = [
  "CREATE INDEX IF NOT EXISTS messages_contact_seq ON messages (contact_id, seq)",
  "CREATE INDEX IF NOT EXISTS messages_provider ON messages (provider_message_id) WHERE provider_message_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS messages_source ON messages (source_type, source_id, seq) WHERE source_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS messages_inbound_recent ON messages (created_at DESC) WHERE direction = 'inbound'",
  "CREATE INDEX IF NOT EXISTS messages_unmatched ON messages (channel) WHERE contact_id IS NULL",
  // Covering indexes (added 2026-10-22 after the live switch): a campaign's
  // messages are scattered across the table, so its views read these
  // instead of the rows.
  "CREATE INDEX IF NOT EXISTS messages_source_status ON messages (source_type, source_id) INCLUDE (status, provider_message_id) WHERE source_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS messages_source_slim ON messages (source_type, source_id, seq) INCLUDE (id, contact_id, to_addr, status, sent_at, created_at, provider_message_id) WHERE source_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS messages_inbound_contact ON messages (contact_id) INCLUDE (channel, created_at) WHERE direction = 'inbound'",
  "CREATE INDEX IF NOT EXISTS messages_inreplyto ON messages (contact_id) WHERE direction = 'inbound' AND extra ? 'inReplyTo'",
  // The Inbox items view's newest unhandled/handled inbound, with or without a channel.
  "CREATE INDEX IF NOT EXISTS messages_inbound_done_recent ON messages (inbox_done, created_at DESC) WHERE direction = 'inbound'",
  "CREATE INDEX IF NOT EXISTS messages_inbound_channel_done_recent ON messages (channel, inbox_done, created_at DESC) WHERE direction = 'inbound'",
  // Reporting's per-person 1:1 count: emails sent from a team member's own Gmail.
  "CREATE INDEX IF NOT EXISTS messages_gmail_sent_from ON messages ((lower(coalesce(substring(from_addr from '<([^>]+)>'), from_addr))), created_at) INCLUDE (contact_id) WHERE source_type = 'gmail_sent'",
];

// Per-day counts by current status, kept exact by triggers: every insert,
// delete, and change of status (or of the fields the bucket is keyed by)
// moves one count. Test contacts' messages (is_test) never count -- the
// same rule crm_daily_message_stats.json applied.
export const DAILY_STATS_SQL = `
CREATE OR REPLACE FUNCTION message_daily_stats_bump(d text, ch text, dir text, st text, s text, delta int) RETURNS void AS $$
BEGIN
  IF d IS NULL THEN RETURN; END IF;
  INSERT INTO message_daily_stats (day, channel, direction, source_type, status, n)
  VALUES (d, coalesce(ch, ''), coalesce(dir, ''), coalesce(st, ''), coalesce(s, ''), delta)
  ON CONFLICT (day, channel, direction, source_type, status) DO UPDATE SET n = message_daily_stats.n + delta;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION message_daily_stats_trg() RETURNS trigger AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND NOT OLD.is_test THEN
    PERFORM message_daily_stats_bump(OLD.day, OLD.channel, OLD.direction, OLD.source_type, OLD.status, -1);
  END IF;
  IF TG_OP IN ('UPDATE', 'INSERT') AND NOT NEW.is_test THEN
    PERFORM message_daily_stats_bump(NEW.day, NEW.channel, NEW.direction, NEW.source_type, NEW.status, 1);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS messages_daily_stats_ins_del ON messages;
CREATE TRIGGER messages_daily_stats_ins_del AFTER INSERT OR DELETE ON messages
  FOR EACH ROW EXECUTE FUNCTION message_daily_stats_trg();
DROP TRIGGER IF EXISTS messages_daily_stats_upd ON messages;
CREATE TRIGGER messages_daily_stats_upd AFTER UPDATE ON messages
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.day IS DISTINCT FROM NEW.day
    OR OLD.channel IS DISTINCT FROM NEW.channel OR OLD.direction IS DISTINCT FROM NEW.direction
    OR OLD.source_type IS DISTINCT FROM NEW.source_type OR OLD.is_test IS DISTINCT FROM NEW.is_test)
  EXECUTE FUNCTION message_daily_stats_trg();`;

// Counts rebuilt from scratch over the whole table (after the bulk copy,
// before the triggers take over).
export const REBUILD_DAILY_STATS_SQL = `
TRUNCATE message_daily_stats;
INSERT INTO message_daily_stats (day, channel, direction, source_type, status, n)
SELECT day, coalesce(channel, ''), coalesce(direction, ''), coalesce(source_type, ''), coalesce(status, ''), count(*)
  FROM messages WHERE day IS NOT NULL AND NOT is_test
 GROUP BY 1, 2, 3, 4, 5;`;

// Inbox message search (Lee, 2026-12-24: "if I wrote 'rice and beans' I want
// to see who I sent that message to, or incoming as well"). A small side
// table holding only the person-to-person messages -- everything they sent
// in by text or email (Close history included), plus 1:1 sends (Inbox,
// Gmail, AI agents) -- never the 18M campaign / automation / sequence /
// imported-activity rows. A trigram index makes "contains" searches
// index lookups. Kept in step with `messages` by a trigger; history copied
// in by backchannel/message_search_backfill.mjs.
export const MESSAGE_SEARCH_TYPES = ["inbox", "gmail_sent", "ai_active", "ai_coverage", "ai_agent", "manual"];
export const MESSAGE_SEARCH_SQL = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE IF NOT EXISTS message_search (
  id          text PRIMARY KEY,
  contact_id  text,
  channel     text,
  direction   text,
  source_type text,
  created_at  text,
  from_addr   text,
  to_addr     text,
  subject     text,
  body        text
);
CREATE INDEX IF NOT EXISTS message_search_body_trgm ON message_search USING gin (body gin_trgm_ops);
CREATE INDEX IF NOT EXISTS message_search_created ON message_search (created_at DESC);
CREATE OR REPLACE FUNCTION message_search_text(b text) RETURNS text AS $$
  SELECT left(regexp_replace(regexp_replace(coalesce(b, ''), '<(style|script)[^>]*>.*?</\\1>|<[^>]+>', ' ', 'gi'), '(&nbsp;|\\s)+', ' ', 'g'), 4000)
$$ LANGUAGE sql IMMUTABLE;
CREATE OR REPLACE FUNCTION message_search_sync() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN DELETE FROM message_search WHERE id = OLD.id; RETURN NULL; END IF;
  IF NEW.channel IN ('sms', 'email') AND (NEW.direction = 'inbound' OR NEW.source_type IN ('inbox', 'gmail_sent', 'ai_active', 'ai_coverage', 'ai_agent', 'manual')) THEN
    INSERT INTO message_search (id, contact_id, channel, direction, source_type, created_at, from_addr, to_addr, subject, body)
    VALUES (NEW.id, NEW.contact_id, NEW.channel, NEW.direction, NEW.source_type, NEW.created_at, NEW.from_addr, NEW.to_addr, NEW.subject, message_search_text(NEW.body))
    ON CONFLICT (id) DO UPDATE SET contact_id = EXCLUDED.contact_id, body = EXCLUDED.body, subject = EXCLUDED.subject;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS message_search_sync ON messages;
CREATE TRIGGER message_search_sync AFTER INSERT OR UPDATE OF body, contact_id OR DELETE ON messages
  FOR EACH ROW EXECUTE FUNCTION message_search_sync();`;
