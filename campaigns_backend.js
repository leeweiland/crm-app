import { bestSendHours, releaseAtForHour } from "./send_time_db.js";
import { randomUUID } from "crypto";
import { isMainThread } from "worker_threads";
import { statSync } from "fs";
import { join } from "path";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, DATA_DIR, TS_BRIDGE_USER_ID } from "./auth_backend.js";
import { matchesSegment, SEGMENTS_FILE } from "./contacts_backend.js";
import { segmentMembers } from "./segments_shared.js";
import { getAllContacts, filterContacts, getContactById, contactsPool } from "./contacts_db.js";
import { sendEmail, reconstructEmailBody, previewEmailForContact } from "./email_backend.js";
import { getMessagesForSource, logMessagesBatch } from "./message_log.js";
import { MESSAGES_PG, sourceStatusCounts } from "./messages_db.js";
import { maybeSnapshotVersion, listVersions, getVersion } from "./versions_shared.js";
import { getEmailTheme } from "./integrations_backend.js";
import { AC_CAMPAIGN_META_FILE, AC_CAMPAIGN_BODIES_FILE, AC_CAMPAIGN_STATS_FILE, getAcCampaignHtml, acPlainPreview } from "./ac_sync.js";
import { getBackgroundWorker } from "./background_worker_handle.js";
import { getSendWorker } from "./send_worker_handle.js";
import { buildIcs, campaignEventDetails, campaignCalendarLinks, applyCalendarLinksToBlocks, blocksUseCalendarTokens } from "./calendar_links.js";

export const CAMPAIGNS_FILE = "crm_campaigns.json";
export const CAMPAIGN_VERSIONS_FILE = "crm_campaign_versions.json";
// Live send progress + heartbeat, kept OUT of crm_campaigns.json (2026-12-01).
// Every batch used to read-modify-write the whole campaigns file from a
// worker thread; an editor's autosave landing between that read and write
// got overwritten by the older copy, which reverted the draft's updatedAt
// too, so the builder's next save hit 409 "changed somewhere else" and
// reloaded (losing the last few seconds of typing). Shape:
// { [campaignId]: { sendProgress, at } }.
export const CAMPAIGN_PROGRESS_FILE = "crm_campaign_progress.json";
export function readCampaignProgress() {
  const p = readJson(CAMPAIGN_PROGRESS_FILE, {});
  return p && typeof p === "object" && !Array.isArray(p) ? p : {};
}
// Last sign of life of a sending campaign: its own updatedAt (stamped when a
// send/resume starts) or the newest progress heartbeat, whichever is later.
export function campaignLastActivityMs(c, progress) {
  return Math.max(Date.parse(c?.updatedAt) || 0, Date.parse(progress?.[c?.id]?.at) || 0);
}
// The badge's numbers: the heartbeat's when it's newer than the campaign's
// own stamp, else whatever the campaign row holds (start/final counts).
function withLiveProgress(c, progress) {
  const live = progress[c.id];
  if (c.status === "sending" && live?.sendProgress && (Date.parse(live.at) || 0) >= (Date.parse(c.updatedAt) || 0)) {
    return { ...c, sendProgress: live.sendProgress };
  }
  return c;
}
const VERSIONED_FIELDS = ["name", "subject", "previewText", "blocks", "theme", "footerTemplateId", "recipients", "predictiveSend", "calendarEvent", "fromUserId"];
// "From" on a campaign: a CRM user's own name + address (e.g. Alexis), or
// null = the account's default sender. Archived users fall back to default.
export function campaignFromAddress(campaign) {
  if (!campaign?.fromUserId) return null;
  const u = readJson("crm_users.json", []).find(x => x.id === campaign.fromUserId && !x.archived);
  return u?.email ? `${`${u.first || ""} ${u.last || ""}`.trim() || u.email} <${u.email}>` : null;
}
function campaignSnapshotFields(campaign) {
  const out = {};
  for (const k of VERSIONED_FIELDS) out[k] = campaign[k];
  return out;
}

// Each POPULATED criterion (lists, tags, segment) narrows the audience --
// AND across categories, same as any normal filter UI ("in this list AND
// matches this segment"), OR only within a category ("in any of these
// lists"). Previously ORed every category together, so picking a segment
// to narrow an already-selected list did nothing (segment membership is
// near-always a subset of a list that broad) -- confirmed live: adding the
// 157k-member ONLINE list to a 23-person "last 72h" segment jumped the
// recipient count to 80k instead of narrowing it, since matching the list
// ALONE was enough to qualify. An empty category is skipped entirely
// (doesn't restrict), so leaving Tags blank while using Lists+Segment still
// works as expected.
function resolveRecipients({ listIds, tagIds, segmentId, excludeListIds, excludeContacts }) {
  // Exclude individuals: specific people picked by search in the builder.
  const excludedIds = new Set((excludeContacts || []).map(x => x && x.id).filter(Boolean));
  const segment = segmentId ? readJson(SEGMENTS_FILE, []).find(s => s.id === segmentId) : null;
  // A segment with a limit is a fixed set of members (segmentMembers), not just a per-contact test.
  const limitedIds = segment && Number(segment.limit) > 0 ? new Set(segmentMembers(segment).map(c => c.id)) : null;
  const hasFilters = (listIds?.length) || (tagIds?.length) || segment;
  // Postgres narrows to emailable contacts in the chosen lists/tags first;
  // the exact rule below still decides every one.
  const params = [];
  let pre = "NOT email_opt_out AND coalesce(email, '') <> ''";
  if (listIds?.length) { params.push(listIds); pre += ` AND list_ids && $${params.length}::text[]`; }
  if (tagIds?.length) { params.push(tagIds); pre += ` AND tags && $${params.length}::text[]`; }
  return filterContacts(c => {
    if (c.emailOptOut || !c.email) return false;
    if (excludeListIds?.length && (c.listIds || []).some(id => excludeListIds.includes(id))) return false;
    if (excludedIds.has(c.id)) return false;
    if (!hasFilters) return true; // no targeting = everyone (minus opt-outs/exclusions above)
    if (listIds?.length && !(c.listIds || []).some(id => listIds.includes(id))) return false;
    if (tagIds?.length && !(c.tags || []).some(id => tagIds.includes(id))) return false;
    if (segment && (limitedIds ? !limitedIds.has(c.id) : !matchesSegment(c, segment.filter))) return false;
    return true;
  }, { sql: pre, params });
}

// message_log.js's updateMessageStatusByProviderId deliberately NEVER
// writes a plain "delivered" status onto a campaign's own per-source file
// (see its own comment, 2026-10-06 -- a full-file rewrite per Delivery
// notification was timing out the SES-notification worker on any large
// send). So a message that was delivered but never opened/clicked just
// sits frozen at "sent" in THAT file forever -- confirmed live, this made
// a campaign's "delivered" count exactly equal its "opened" count, every
// time, which is what actually surfaced this (a 15,847-recipient send
// showing a mathematically-impossible 100% open-rate-of-delivered).
// crm_provider_id_index.json is never skipped for any status, so it's
// cross-referenced here as the real source of truth per message -- the
// per-source file is still used for which messages exist and their
// bounced/complained/failed flags (unaffected by the skip), just not for
// delivered/opened/clicked, where the index's status wins.
const PROVIDER_ID_INDEX_FILE = "crm_provider_id_index.json";
// 2026-10-20: no longer reads crm_provider_id_index.json. That file reached
// 286MB, and the Campaigns list called this once per sent campaign (~47),
// each a full parse on the main thread -- it froze and then OOM-crashed the
// CRM. The per-source file is right for every status except plain
// "delivered" (see above), so a message SES accepted that hasn't bounced,
// complained, or failed counts as delivered (SES delivers ~99% of these).
// Recomputed only when the campaign's message file or its status overlay
// actually changed (one statSync each) -- the Campaigns list asks for every
// sent campaign's stats on each load, and almost none of them change
// between loads.
const _statsCache = new Map();
function statsCacheKey(campaignId) {
  const m = (dir) => { try { const st = statSync(join(DATA_DIR, dir, `campaign__${campaignId}.json`)); return `${st.mtimeMs}:${st.size}`; } catch { return "-"; } };
  return `${m("msg_by_source")}|${m("msg_by_source_status")}`;
}
export function rollupStats(campaignId) {
  // Postgres: status counts straight from an index (milliseconds, always
  // current) -- the file-change cache key below has nothing to watch here.
  if (MESSAGES_PG) {
    const stats = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 };
    for (const { status, hasPid, n } of sourceStatusCounts("campaign", campaignId)) {
      if (["sent", "delivered", "opened", "clicked"].includes(status)) stats.sent += n;
      if (["delivered", "opened", "clicked"].includes(status) || (status === "sent" && hasPid)) stats.delivered += n;
      if (["opened", "clicked"].includes(status)) stats.opened += n;
      if (status === "clicked") stats.clicked += n;
      if (status === "bounced") stats.bounced += n;
      if (status === "complained") stats.unsubscribed += n;
    }
    return stats;
  }
  const key = statsCacheKey(campaignId);
  const hit = _statsCache.get(campaignId);
  if (hit && hit.key === key) return { ...hit.stats };
  const stats = computeRollupStats(campaignId);
  _statsCache.set(campaignId, { key, stats });
  return { ...stats };
}
// Campaigns list (2026-12-09): one stats query per sent campaign ran
// synchronously on every page load -- 140 campaigns = ~1.5s with the whole
// server blocked, and it grew with every new campaign. Now: one async
// grouped query for every campaign whose cached stats went stale (recent
// sends refresh each minute, older ones every 30 min).
const _listStats = new Map(); // id -> { stats, at }
function listStatsTtlMs(c) {
  const sentMs = Date.parse(c.sentAt || c.updatedAt) || 0;
  return Date.now() - sentMs < 3 * 86400000 ? 60 * 1000 : 30 * 60 * 1000;
}
let _listStatsInflight = null;
async function refreshListStats(ids) {
  const now = Date.now();
  const { rows } = await contactsPool.query(
    `SELECT source_id, status, provider_message_id IS NOT NULL AS has_pid, count(*)::int AS n FROM messages
      WHERE source_type = 'campaign' AND source_id = ANY($1) GROUP BY 1, 2, 3`, [ids]);
  const fresh = new Map(ids.map(id => [id, { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 }]));
  for (const { source_id, status, has_pid, n } of rows) {
    const st = fresh.get(source_id); if (!st) continue;
    if (["sent", "delivered", "opened", "clicked"].includes(status)) st.sent += n;
    if (["delivered", "opened", "clicked"].includes(status) || (status === "sent" && has_pid)) st.delivered += n;
    if (["opened", "clicked"].includes(status)) st.opened += n;
    if (status === "clicked") st.clicked += n;
    if (status === "bounced") st.bounced += n;
    if (status === "complained") st.unsubscribed += n;
  }
  for (const [id, stats] of fresh) _listStats.set(id, { stats, at: now });
}
// Never-seen campaigns are awaited; stale ones show their last numbers and
// refresh in the background (one refresh at a time).
async function listRollupStats(campaigns) {
  if (!MESSAGES_PG) { for (const c of campaigns) c.stats = rollupStats(c.id); return; }
  const now = Date.now();
  const missing = campaigns.filter(c => !_listStats.has(c.id)).map(c => c.id);
  const stale = campaigns.filter(c => { const h = _listStats.get(c.id); return h && now - h.at > listStatsTtlMs(c); }).map(c => c.id);
  if (missing.length) { try { await refreshListStats(missing); } catch (e) { console.error("[campaigns] list stats:", e.message); } }
  if (stale.length && !_listStatsInflight) {
    _listStatsInflight = refreshListStats(stale).catch(e => console.error("[campaigns] list stats:", e.message)).finally(() => { _listStatsInflight = null; });
  }
  for (const c of campaigns) { const h = _listStats.get(c.id); if (h) c.stats = { ...h.stats }; }
}
// Warm the cache a minute after boot so the first page load isn't the slow one.
if (isMainThread && MESSAGES_PG && process.env.DATABASE_URL) setTimeout(() => {
  listRollupStats(readJson(CAMPAIGNS_FILE, []).filter(c => c.status === "sent")).catch(() => {});
}, 60 * 1000).unref?.();
// The list only needs the email's words for search, not every block's HTML.
function campaignSearchText(c) {
  return (c.blocks || []).map(b => b.html || b.text || "").join(" ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
function computeRollupStats(campaignId) {
  const messages = getMessagesForSource("campaign", campaignId);
  const stats = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 };
  for (const m of messages) {
    const status = m.status;
    if (["sent", "delivered", "opened", "clicked"].includes(status)) stats.sent++;
    if (["delivered", "opened", "clicked"].includes(status) || (status === "sent" && m.providerMessageId)) stats.delivered++;
    if (["opened", "clicked"].includes(status)) stats.opened++;
    if (status === "clicked") stats.clicked++;
    if (status === "bounced") stats.bounced++;
    if (status === "complained") stats.unsubscribed++;
  }
  return stats;
}

// Exported so scheduler.js can trigger a due scheduled campaign without an
// HTTP round-trip -- same "small reusable function, not internal HTTP"
// convention as sendEmail() itself.
// Kicks off sending and returns immediately -- does NOT await the send
// loop. A 20k-recipient campaign sending one-at-a-time (SES has no bulk
// endpoint) can take many minutes; the old version awaited the entire loop
// inside the HTTP request handler, so the browser's Send Now request would
// sit open for that whole duration with zero feedback, almost certainly
// past any reverse-proxy/browser timeout on a large list. Progress is
// written to campaign.sendProgress after every send so campaigns.html can
// poll and show a live "Sending X/Y" badge; status becomes "sent" only
// once the loop actually finishes, or "send_error" if the loop itself
// throws (an individual recipient's send failure is NOT fatal -- sendEmail
// already reports {ok:false} for that one and the loop continues, same as
// before this change).
// Resumable: skips anyone who already has a logged message for this
// campaign (any status -- sent/delivered/opened/bounced all mean "already
// contacted", never re-send that same person). This is what makes it safe
// to call sendCampaignNow again on a campaign that's already partway sent
// -- necessary because the loop below runs in-process with zero
// persistence, and a deploy restarting the container mid-send kills it
// silently, no error, no retry. Confirmed live: a real campaign got stuck
// at "sending" for 2 days after an unrelated deploy landed mid-flight,
// with 1035 of 1640 recipients never contacted and nothing surfacing the
// failure. See scheduler.js's own auto-resume job, which calls this
// exact function again on anything stuck.
//
// ONE exception to "any status counts as contacted": a row logged "failed"
// with NO providerMessageId never reached SES at all -- the request itself
// failed or timed out before SES accepted it (email_backend.js's SES client
// now has hard timeouts, so a hung connection surfaces exactly this way).
// Confirmed live (2026-10-04): 23 such rows, 0 with a providerMessageId,
// in two tight ~1-minute clusters of 12 and 11 -- two whole batches whose
// connections hung, not 23 bad addresses. Treating those as "contacted"
// silently and permanently dropped them from every resume. A row WITH a
// providerMessageId (SES accepted it, even if it later bounced/failed) is
// still skipped -- re-sending that person would be a real duplicate. The
// residual risk: a send SES accepted whose response was lost in transit
// has no id here and would be retried once -- narrow, and far better than
// guaranteeing those recipients are never reached.
function alreadyContactedIds(campaignId) {
  return new Set(getMessagesForSource("campaign", campaignId)
    .filter(m => !(m.status === "failed" && !m.providerMessageId))
    .map(m => m.contactId).filter(Boolean));
}

// sendProgress the UI can trust. `sent` is the count of this campaign's
// messages SES actually accepted (rows with a providerMessageId) -- it is
// monotonic and does not depend on who matches the audience right now.
// `total` is everyone already reached plus everyone this run still has to
// reach. Previously `sent` was recomputed on every resume as
// allRecipients.length - remaining.length, i.e. "how many of the people
// who match the segment RIGHT NOW are already contacted". For a rolling
// segment ("Opened last 30 days") contacted people age out of the
// audience between resumes and silently drop out of the count. Confirmed
// live (2026-10-04): the badge read 947 while message_log held 1,353
// SES-accepted sends for the same campaign, and it had visibly gone DOWN
// across resumes (1227 -> 911 -> 947). Nothing was lost; the number was
// measuring the wrong thing.
//
// No longer re-derived by re-reading the whole per-source file on every
// batch (2026-10-07) -- confirmed live the fix above traded one bug for
// another: that file only grows across a campaign's life (this one hit
// 4.5MB+ sending to 17k), and re-reading+re-parsing it after EVERY batch
// meant the cost of "how many have I sent" grew right along with the
// campaign, occasionally stalling for several seconds whenever that read
// landed while the disk was busy -- invisible to send_timing.js, which
// only wraps the raw SES call, so it showed up as a growing gap BETWEEN
// batches rather than a slow send. The fix here keeps the same accuracy
// guarantee (still a real count of accepted sends, never a segment-
// membership guess) without the growing-file cost: re-derive ONCE per run
// from alreadyContactedIds (already paid for at the top of
// runCampaignSendLoop, not an extra read), then just add each batch's OWN
// accepted count on top -- in memory, no file touched. A resume (new run)
// re-syncs from the real file exactly once, so it can never drift from
// ground truth across a crash/restart; it only avoids re-reading
// continuously WITHIN one already-trusted run.
//
// Dispatched to the background worker (not written inline here) for the
// same reason -- even a bounded, modest-size file read+write
// (crm_campaigns.json, under 1MB) is still a synchronous disk op on the
// send-worker thread; firing it at another thread instead means the next
// batch's pacing never waits on it. Nothing awaits this -- the UI just
// polls crm_campaigns.json whenever it next asks, same as before.
export function applyCampaignProgressUpdate(campaignId, sendProgress) {
  // Own small file, never crm_campaigns.json (see CAMPAIGN_PROGRESS_FILE).
  const all = readCampaignProgress();
  const now = Date.now();
  for (const [id, v] of Object.entries(all)) if (now - (Date.parse(v?.at) || 0) > 14 * 86400000) delete all[id];
  all[campaignId] = { sendProgress, at: new Date(now).toISOString() };
  writeJson(CAMPAIGN_PROGRESS_FILE, all);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Confirmed live via SES's own GetAccount API: this account's real
// MaxSendRate is 28/sec (Max24HourSend 100,000; was 14/sec + 50,000 until
// 2026-12-05, when the CRM ran 13/sec + 12 concurrent) -- the actual ceiling on
// how fast ANY sender using this account can go. Targeted at 26/sec (a
// hair under, not right up against it).
// SENDING_CONCURRENCY is NOT "raise this and throughput goes up" --
// confirmed live raising it 10 -> 20 made real throughput WORSE (5.8/sec
// -> 4.5/sec), because every send in the same campaign appends to the
// SAME shared file (msg_by_source/campaign__<id>.json, see
// appendSourceMessage), lock-protected (withFileLock in auth_backend.js)
// against concurrent writers. More concurrent sends just means more of
// them queued up contending for that one lock, not more real parallelism
// -- the actual bottleneck is that shared serialized write, not SES's own
// round-trip latency. Left at a moderate 12 (close to the target rate
// itself) rather than over-provisioning against a bottleneck concurrency
// can't fix; the per-batch pad below is what enforces 26/sec once a batch
// completes faster than its fair share of a second.
const SENDING_CONCURRENCY = 24;
const SES_MAX_SEND_RATE = 26;

// Split from sendCampaignNow so the actual per-recipient work can run on
// the background worker thread instead of inline on whichever thread
// kicked it off -- see background_worker.js's own header comment: this
// exact "bulk send + resulting webhook flood pins the main thread" pattern
// is what that worker was built for, but the campaign /send route never
// actually got wired to hand off to it (only the SES/Twilio webhook routes
// did) -- confirmed live: manually re-triggering a send via the API,
// versus letting the scheduler's own stuck-campaign resume pick it back
// up, was the difference between the whole CRM hanging and not. Re-derives
// recipients/remaining fresh rather than taking them as arguments -- this
// can run on a different thread than whatever called sendCampaignNow, so
// nothing from that call's closure is safe to rely on here.
// Guards against two concurrent invocations of the SAME campaign on this
// thread. Confirmed live (2026-10-04) as the actual cause of 225 contacts
// receiving ONLINE sundown 2-4 times each: scheduler.js's stuck-campaign
// rescue calls sendCampaignNow -> runCampaignSendLoop again after
// STUCK_SEND_THRESHOLD_MS of no progress, but a loop stalled on a hung
// batch (see email_backend.js's SES timeout fix) is still ALIVE, just
// slow -- it was never killed or signaled, so the rescue's new invocation
// ran CONCURRENTLY with it on the same thread. Both independently
// resolved "who's already contacted" before either had logged its own
// sends, both sent to the same people, and both then shared one SES rate
// budget, each also paying its own resolveRecipients() (a full clone of
// the whole contact list). This Set is per-thread, which is exactly
// right: sendCampaignNow always calls this function on a single specific
// thread for a given run (the dedicated send worker when SEND_WORKER=1,
// otherwise the background worker), never both.
const activeSendLoops = new Set();
export async function runCampaignSendLoop(campaignId) {
  if (activeSendLoops.has(campaignId)) {
    console.log(`[campaign send] ${campaignId} already running on this thread -- skipping duplicate invocation`);
    return;
  }
  activeSendLoops.add(campaignId);
  try {
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const campaign = campaigns.find(c => c.id === campaignId);
  if (!campaign) return;
  const allRecipients = resolveRecipients(campaign.recipients || {});
  const contacted = alreadyContactedIds(campaignId);
  const remaining = allRecipients.filter(c => !contacted.has(c.id));
  // Ground truth for THIS run, paid for by the alreadyContactedIds read
  // above (not an extra read) -- see the comment on applyCampaignProgressUpdate
  // for why this is no longer re-derived every batch.
  let acceptedCount = contacted.size;
  // Predictive sending: each recipient's release time is their best
  // engagement hour (send_time_db.js) after the moment the send started --
  // anchored on predictiveStartedAt (persisted by sendCampaignNow), not
  // "now", so a deploy/restart mid-window recomputes the SAME schedule
  // instead of pushing everyone another day out. Sorted so the loop can
  // send everything due, then idle until the next release.
  const releaseAt = new Map();
  if (campaign.predictiveSend) {
    const base = Date.parse(campaign.predictiveStartedAt) || Date.now();
    const { hours, globalHour } = bestSendHours(remaining.map(c => c.id));
    for (const c of remaining) releaseAt.set(c.id, releaseAtForHour(base, hours.has(c.id) ? hours.get(c.id) : globalHour));
    remaining.sort((a, b) => releaseAt.get(a.id) - releaseAt.get(b.id));
    console.log(`[campaign send] ${campaignId} predictive: ${hours.size}/${remaining.length} recipients have a personal hour, fallback hour ${globalHour ?? "none (send now)"}`);
  }
  // Add-to-calendar buttons resolve to the campaign's one event -- same
  // links for every recipient, so built once here, not per send.
  const sendBlocks = applyCalendarLinksToBlocks(campaign.blocks, campaignCalendarLinks(campaign));
  const postProgress = (sendProgress) => {
    const progressWorker = getBackgroundWorker();
    if (progressWorker) progressWorker.postMessage({ type: "update_campaign_progress", campaignId, sendProgress });
    else applyCampaignProgressUpdate(campaignId, sendProgress);
  };

  try {
    let sentThisRun = 0;
      // SENDING_CONCURRENCY recipients in flight at once instead of one at
      // a time -- confirmed live this was the actual reason a send to
      // thousands of contacts took hours instead of minutes: each
      // sendEmail is a real network round-trip, and awaiting them fully
      // sequentially meant total time scaled linearly with recipient
      // count, nowhere close to what this SES account can actually sustain.
      for (let i = 0; i < remaining.length; ) {
        // Re-read fresh every batch (not just trust the in-memory
        // `campaign` from when this run started) -- this is how Cancel
        // actually stops an in-flight send: flipping status away from
        // "sending" (see the /cancel route below) is picked up here within
        // one batch, instead of the loop having no way to know and running
        // to completion regardless.
        const liveCampaigns = readJson(CAMPAIGNS_FILE, []);
        const live = liveCampaigns.find(c => c.id === campaignId);
        if (!live || live.status !== "sending") {
          console.log(`[campaign send] ${campaignId} stopping -- status is now "${live?.status ?? "(deleted)"}", not "sending"`);
          return;
        }
        // Predictive: next recipient isn't due yet -- idle in <=60s steps,
        // re-checking cancel each time, and re-post progress so updatedAt
        // stays fresh (the stuck-send rescue fires on 3 minutes of silence).
        const nextAt = releaseAt.get(remaining[i].id) || 0;
        if (nextAt > Date.now()) {
          await sleep(Math.min(60000, nextAt - Date.now()));
          postProgress({ total: acceptedCount + (remaining.length - i), sent: acceptedCount, predictive: true, nextReleaseAt: new Date(nextAt).toISOString() });
          continue;
        }
        const now = Date.now();
        let batchEnd = i;
        while (batchEnd < remaining.length && batchEnd - i < SENDING_CONCURRENCY && (releaseAt.get(remaining[batchEnd].id) || 0) <= now) batchEnd++;
        const batch = remaining.slice(i, batchEnd);
        const batchStartedAt = Date.now();
        // Collected here instead of each sendEmail() call logging itself
        // immediately -- confirmed live via /proc/pressure/io that the
        // production disk is under sustained I/O pressure, and
        // SENDING_CONCURRENCY concurrent sends each separately writing to
        // the SAME two shared files (the global message log, this
        // campaign's own per-source log) serialized through
        // acquireFileLock's blocking retry wait, one at a time, for no
        // reason other than each insisting on its own lock cycle. Flushed
        // once below, right after the batch settles, via logMessagesBatch.
        const batchLog = [];
        // Caught per-send (not left to reject the whole batch/run) --
        // before this, ANY single failure (a bad address, a transient SES
        // error) killed the entire remaining send via the outer catch;
        // that's tolerable at one-at-a-time speed but would waste a huge
        // amount of an already-in-flight batch at real concurrency.
        await Promise.all(batch.map((contact) =>
          sendEmail({
            to: contact.email, subject: campaign.subject, previewText: campaign.previewText, blocks: sendBlocks, theme: campaign.theme,
            footerTemplateId: campaign.footerTemplateId, contactId: contact.id,
            sourceType: "campaign", sourceId: campaign.id, batchLog, from: campaignFromAddress(campaign),
          }).catch((e) => console.error(`[campaign send] ${campaignId} contact ${contact.id} failed:`, e.message))
        ));
        logMessagesBatch(batchLog);
        sentThisRun += batch.length;
        acceptedCount += batchLog.filter((r) => r.providerMessageId).length;
        i += batch.length;
        postProgress({ total: acceptedCount + Math.max(0, remaining.length - i), sent: acceptedCount, ...(campaign.predictiveSend ? { predictive: true } : {}) });
        // Pad this batch's own wall-clock time up to what SENDING_CONCURRENCY
        // sends should minimally take at the account's real rate limit,
        // rather than assuming SES call latency alone keeps us under it --
        // a fast batch (SES responding quickly, little else contending)
        // could otherwise exceed 28/sec and get throttled.
        const minBatchMs = (batch.length / SES_MAX_SEND_RATE) * 1000;
        const elapsed = Date.now() - batchStartedAt;
        if (elapsed < minBatchMs) await sleep(minBatchMs - elapsed);
      }
      // One real, final read-derived count here (not the running tally) --
      // happens once per run, not once per batch, so paying the real cost
      // exactly here is fine; it's also the one moment "sent" gets frozen
      // for good, worth getting from ground truth rather than the tally.
      // Computed BEFORE reading the campaigns file (2026-12-01): these take
      // seconds, and the old order (read file, compute, write) wrote back a
      // seconds-old copy of every campaign, reverting draft edits made in
      // between. Now the read and the write are back to back.
      const finalProgress = { total: contacted.size + sentThisRun, sent: getMessagesForSource("campaign", campaignId).filter((m) => m.providerMessageId).length };
      const finalStats = rollupStats(campaignId);
      const finalCampaigns = readJson(CAMPAIGNS_FILE, []);
      const finalCampaign = finalCampaigns.find(c => c.id === campaignId);
      // Still "sending" (not cancelled out from under us mid-loop) --
      // the cancel check above already returns early otherwise.
      if (finalCampaign && finalCampaign.status === "sending") {
        finalCampaign.status = "sent";
        finalCampaign.sentAt = finalCampaign.sentAt || new Date().toISOString();
        finalCampaign.sendProgress = finalProgress;
        finalCampaign.stats = finalStats;
        writeJson(CAMPAIGNS_FILE, finalCampaigns);
      }
  } catch (e) {
    console.error(`[campaign send] ${campaignId} failed:`, e.message);
    const errCampaigns = readJson(CAMPAIGNS_FILE, []);
    const errCampaign = errCampaigns.find(c => c.id === campaignId);
    if (errCampaign) { errCampaign.status = "send_error"; errCampaign.sendError = e.message; writeJson(CAMPAIGNS_FILE, errCampaigns); }
  }
  } finally {
    activeSendLoops.delete(campaignId);
  }
}

// Sets up (marks "sending", captures the initial progress numbers the
// caller's HTTP response needs) then hands the actual work to
// runCampaignSendLoop -- on the background worker thread when one's
// available (see background_worker.js), inline otherwise (no
// BACKGROUND_WORKER configured, e.g. local dev). getBackgroundWorker()
// only ever returns non-null on the MAIN thread (that's the only thread
// server.js's setBackgroundWorker call runs on) -- so when the SCHEDULER's
// own tick (which already runs ON the worker thread once BACKGROUND_WORKER
// is set) calls this for a due/stuck campaign, it correctly falls through
// to running the loop directly right there instead of trying to hand off
// to itself.
export function sendCampaignNow(campaignId) {
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const campaign = campaigns.find(c => c.id === campaignId);
  if (!campaign) return { ok: false, reason: "not_found" };
  const allRecipients = resolveRecipients(campaign.recipients || {});
  const contacted = alreadyContactedIds(campaignId);
  const remaining = allRecipients.filter(c => !contacted.has(c.id));
  campaign.status = "sending";
  // Anchor for predictive sending's 24h window -- set once, kept across
  // resumes (see runCampaignSendLoop).
  if (campaign.predictiveSend && !campaign.predictiveStartedAt) campaign.predictiveStartedAt = new Date().toISOString();
  // One real, read-derived count here -- happens once per send/resume
  // click, not once per batch, so it's fine to pay for ground truth here
  // (same reasoning as runCampaignSendLoop's own final-write below).
  campaign.sendProgress = { total: contacted.size + remaining.length, sent: getMessagesForSource("campaign", campaignId).filter((m) => m.providerMessageId).length };
  // Set immediately (not just at each progress checkpoint below) so the
  // scheduler's stuck-campaign check -- which looks at how long updatedAt
  // has been stale -- doesn't see a JUST-(re)started send as already stale
  // and try to resume it a second time in parallel.
  campaign.updatedAt = new Date().toISOString();
  writeJson(CAMPAIGNS_FILE, campaigns);

  // Prefers the dedicated send worker (see send_worker.js) when it's
  // running, so a send never shares a thread with Gmail polling,
  // automations, or any other scheduler phase -- falls back to the
  // existing background worker, then fully inline, exactly as before
  // SEND_WORKER existed. Same reasoning as BACKGROUND_WORKER's own
  // opt-in rollout: nothing about this changes until SEND_WORKER=1 is
  // actually set.
  const sendWorker = getSendWorker();
  const worker = getBackgroundWorker();
  if (sendWorker) sendWorker.postMessage({ type: "send_campaign", campaignId });
  else if (worker) worker.postMessage({ type: "send_campaign", campaignId });
  else runCampaignSendLoop(campaignId);

  return { ok: true, recipientCount: remaining.length, totalRecipients: allRecipients.length };
}

const recipientPageCache = new Map();
export async function handleCampaignsRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/campaigns")) return false;
  // Public: the "Add to Apple Calendar" button's .ics, opened by recipients
  // who aren't logged in -- same reason as the booking .ics route.
  const icsMatch = p.match(/^\/api\/campaigns\/([^/]+)\/event\.ics$/);
  if (icsMatch && req.method === "GET") {
    const campaign = readJson(CAMPAIGNS_FILE, []).find(c => c.id === icsMatch[1]);
    const d = campaignEventDetails(campaign);
    if (!d) return sendJson(res, 404, { error: "Not found" });
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `attachment; filename="event.ics"` });
    res.end(buildIcs(d));
    return true;
  }
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/campaigns" && req.method === "GET") {
    const progress = readCampaignProgress();
    const campaigns = readJson(CAMPAIGNS_FILE, []).map(c => withLiveProgress(c, progress))
      .sort((a, b) => campaignLastActivityMs(b, progress) - campaignLastActivityMs(a, progress));
    // rollupStats used to only ever run ONCE, the instant a send loop
    // finished -- frozen into campaign.stats forever after. Confirmed live:
    // that's the moment FEWEST SES Delivery/Open/Click webhooks have had
    // time to arrive (they trickle in over hours/days, opens especially),
    // so every campaign's stats page showed something close to its worst
    // possible snapshot and never improved, no matter how much real
    // engagement happened afterward -- a campaign checked 9 days later
    // still showed single digits while its real per-message log had
    // hundreds of opens. Recomputed live here instead of trusting the
    // stale stored field, for "sent" campaigns only (a "sending" one's
    // live progress already comes from sendProgress, not stats).
    await listRollupStats(campaigns.filter(c => c.status === "sent"));
    const slim = campaigns.map(({ blocks, theme, ...c }) => ({ ...c, searchText: campaignSearchText({ blocks }) }));
    return sendJson(res, 200, { campaigns: slim });
  }
  // Full HTML for one native campaign, fetched separately from the list
  // (which never needs more than name/subject/stats) -- placed ahead of
  // the generic /api/campaigns/:id match below so this literal path wins.
  const campaignBodyMatch = p.match(/^\/api\/campaigns\/([^/]+)\/body$/);
  if (campaignBodyMatch && req.method === "GET") {
    const html = reconstructEmailBody({ sourceType: "campaign", sourceId: campaignBodyMatch[1], contactId: null, id: null });
    return sendJson(res, 200, { html, note: html ? null : "No preview available yet -- this campaign hasn't sent a real email to reconstruct from." });
  }
  // Read-only ActiveCampaign-sourced bulk campaigns (not automation-
  // triggered -- those live in automations.html's own Templates tab
  // instead, see automations_backend.js's identical split) -- a separate
  // list/endpoint rather than merged into the native campaigns above:
  // clicking a native row navigates to campaign-builder.html to EDIT it,
  // which makes no sense for a campaign that only ever existed in AC.
  if (p === "/api/campaigns/external" && req.method === "GET") {
    const acMeta = readJson(AC_CAMPAIGN_META_FILE, {});
    const acBodies = readJson(AC_CAMPAIGN_BODIES_FILE, {});
    const acStats = readJson(AC_CAMPAIGN_STATS_FILE, {});
    const external = Object.entries(acMeta)
      .filter(([, meta]) => !meta.isAutomation)
      .map(([campaignId, meta]) => ({
        id: campaignId, subject: meta.subject || meta.name || "(no subject)",
        // Cheap -- already sitting in the shared store from getAcCampaignHtml's
        // own fetch, just read and stripped here, no extra AC API call.
        bodyPreview: acPlainPreview(acBodies[campaignId], 140),
        // Tallied incrementally by ac_sync.js's reference-fill batch.
        stats: acStats[campaignId] || null,
      }));
    return sendJson(res, 200, { campaigns: external });
  }
  const externalBodyMatch = p.match(/^\/api\/campaigns\/external\/([^/]+)\/body$/);
  if (externalBodyMatch && req.method === "GET") {
    const html = await getAcCampaignHtml(externalBodyMatch[1]);
    return sendJson(res, 200, { html: html || null });
  }
  if (p === "/api/campaigns" && req.method === "POST") {
    const { name } = await readJsonBody(req);
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = {
      id: randomUUID(), name: name || "Untitled Campaign", status: "draft",
      subject: "", previewText: "", blocks: [], theme: getEmailTheme(), footerTemplateId: null,
      recipients: { listIds: [], tagIds: [], segmentId: null, excludeListIds: [] },
      scheduledAt: null, sentAt: null,
      stats: { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    campaigns.push(campaign);
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign });
  }

  const duplicateMatch = p.match(/^\/api\/campaigns\/([^/]+)\/duplicate$/);
  if (duplicateMatch && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const source = campaigns.find(c => c.id === duplicateMatch[1]);
    if (!source) return sendJson(res, 404, { error: "Not found" });
    const copy = {
      id: randomUUID(), name: `${source.name} (copy)`, status: "draft",
      subject: source.subject, previewText: source.previewText || "", blocks: JSON.parse(JSON.stringify(source.blocks)),
      theme: JSON.parse(JSON.stringify(source.theme || getEmailTheme())),
      footerTemplateId: source.footerTemplateId,
      recipients: JSON.parse(JSON.stringify(source.recipients)),
      scheduledAt: null, sentAt: null,
      stats: { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    campaigns.push(copy);
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign: copy });
  }

  // Bulk reset (Settings > Email Theme's "reset all" button) -- re-copies
  // the current org theme into every campaign. A single campaign's own
  // "Reset to default" (in its editor) just updates local state and goes
  // out through the normal autosave path instead of a dedicated endpoint.
  if (p === "/api/campaigns/reset-all-themes" && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const theme = getEmailTheme();
    campaigns.forEach(c => { c.theme = { ...theme }; c.updatedAt = new Date().toISOString(); });
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, count: campaigns.length });
  }

  const campaignMatch = p.match(/^\/api\/campaigns\/([^/]+)$/);
  if (campaignMatch) {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === campaignMatch[1]);
    if (req.method === "GET") {
      if (!campaign) return sendJson(res, 404, { error: "Not found" });
      // Same stale-snapshot fix as the list endpoint above -- a report page
      // opened days after sending should show today's real numbers, not
      // the moment sending finished.
      if (campaign.status === "sent") campaign.stats = rollupStats(campaign.id);
      return sendJson(res, 200, { campaign });
    }
    if (req.method === "PATCH") {
      if (!campaign) return sendJson(res, 404, { error: "Not found" });
      // Thumbnail Studio's key may only edit drafts (see auth_backend.js).
      if (me.id === TS_BRIDGE_USER_ID && campaign.status !== "draft") return sendJson(res, 403, { error: "Only draft campaigns can be edited from Thumbnail Studio" });
      const body = await readJsonBody(req);
      const locked = campaign.status === "sent" || campaign.status === "sending";
      // Once sent, everything that actually went out (subject/blocks/
      // recipients/etc) has to stay locked -- editing those after the fact
      // would misrepresent what was really sent. But the campaign's name
      // is just an internal organizational label nobody outside this CRM
      // ever sees, so there's no reason renaming a sent campaign (for
      // tidying up the list later) needs to be blocked along with it. The
      // frontend's autosave always PATCHes the full field set (not just
      // whatever changed), so a locked campaign quietly no-ops every field
      // except name instead of rejecting the whole request.
      if (locked && !("name" in body)) return sendJson(res, 400, { error: "Can't edit a campaign that's already sending or sent" });
      // A builder tab sends the version it was editing; a stale one (left
      // open while the campaign changed elsewhere) is refused rather than
      // allowed to overwrite the newer content.
      if (!locked && body.expectedUpdatedAt && campaign.updatedAt && body.expectedUpdatedAt !== campaign.updatedAt) {
        return sendJson(res, 409, { error: "This campaign changed since this page loaded", campaign });
      }
      const fieldsToApply = locked ? ["name"] : VERSIONED_FIELDS;
      // Snapshot the pre-change state before overwriting it -- throttled
      // (see versions_shared.js) so this doesn't create a new version on
      // every debounced autosave, just roughly once per editing session.
      if (!locked) maybeSnapshotVersion(CAMPAIGN_VERSIONS_FILE, "campaignId", campaign.id, campaignSnapshotFields(campaign));
      for (const k of fieldsToApply) if (k in body) campaign[k] = body[k];
      campaign.updatedAt = new Date().toISOString();
      writeJson(CAMPAIGNS_FILE, campaigns);
      return sendJson(res, 200, { ok: true, campaign });
    }
    if (req.method === "DELETE") {
      writeJson(CAMPAIGNS_FILE, campaigns.filter(c => c.id !== campaignMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  const versionsMatch = p.match(/^\/api\/campaigns\/([^/]+)\/versions$/);
  if (versionsMatch && req.method === "GET") {
    return sendJson(res, 200, { versions: listVersions(CAMPAIGN_VERSIONS_FILE, "campaignId", versionsMatch[1]) });
  }
  const restoreMatch = p.match(/^\/api\/campaigns\/([^/]+)\/versions\/([^/]+)\/restore$/);
  if (restoreMatch && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === restoreMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Campaign not found" });
    const version = getVersion(CAMPAIGN_VERSIONS_FILE, "campaignId", campaign.id, restoreMatch[2]);
    if (!version) return sendJson(res, 404, { error: "Version not found" });
    // Snapshot the current (pre-restore) state too, unthrottled -- a
    // restore is a deliberate action, not a routine autosave, so it always
    // gets its own undo point even if one was just taken seconds ago.
    maybeSnapshotVersion(CAMPAIGN_VERSIONS_FILE, "campaignId", campaign.id, campaignSnapshotFields(campaign), { force: true });
    Object.assign(campaign, version.snapshot);
    campaign.updatedAt = new Date().toISOString();
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign });
  }

  const previewMatch = p.match(/^\/api\/campaigns\/([^/]+)\/preview-recipients$/);
  if (previewMatch && req.method === "GET") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === previewMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    const recipients = resolveRecipients(campaign.recipients || {});
    return sendJson(res, 200, { count: recipients.length });
  }

  // "Preview as recipient": the campaign's real (saved) audience, a page at a
  // time, name-sorted, optional search. The resolved list is kept a minute so
  // scrolling doesn't re-resolve the whole audience per page.
  const pageMatch = p.match(/^\/api\/campaigns\/([^/]+)\/recipients-page$/);
  if (pageMatch && req.method === "GET") {
    const campaign = readJson(CAMPAIGNS_FILE, []).find(c => c.id === pageMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    const key = JSON.stringify(campaign.recipients || {});
    let cached = recipientPageCache.get(campaign.id);
    if (!cached || cached.key !== key || Date.now() - cached.at > 60000) {
      const list = resolveRecipients(campaign.recipients || {}).map(c => ({ id: c.id, name: `${c.first || ""} ${c.last || ""}`.trim(), email: c.email || "" }))
        .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
      cached = { key, at: Date.now(), list };
      recipientPageCache.set(campaign.id, cached);
    }
    const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
    const items = q ? cached.list.filter(r => r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q)) : cached.list;
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0), limit = Math.min(100, Number(url.searchParams.get("limit")) || 50);
    return sendJson(res, 200, { total: items.length, items: items.slice(offset, offset + limit) });
  }
  const previewForMatch = p.match(/^\/api\/campaigns\/([^/]+)\/preview-for$/);
  if (previewForMatch && req.method === "POST") {
    const campaign = readJson(CAMPAIGNS_FILE, []).find(c => c.id === previewForMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    const body = await readJsonBody(req);
    const contact = getContactById(body.contactId);
    if (!contact) return sendJson(res, 404, { error: "Contact not found" });
    // The editor's current (maybe unsaved) content, so what you see is what you have now.
    const draft = { ...campaign, ...["subject", "previewText", "blocks", "theme", "footerTemplateId", "calendarEvent"].reduce((o, k) => (k in body ? { ...o, [k]: body[k] } : o), {}) };
    const blocks = applyCalendarLinksToBlocks(draft.blocks, campaignCalendarLinks(draft));
    const out = await previewEmailForContact({ contact, subject: draft.subject, previewText: draft.previewText, blocks, theme: draft.theme, footerTemplateId: draft.footerTemplateId, sourceType: "campaign", sourceId: campaign.id });
    return sendJson(res, 200, { ok: true, ...out, contactName: `${contact.first || ""} ${contact.last || ""}`.trim() || contact.email });
  }

  const sendMatch = p.match(/^\/api\/campaigns\/([^/]+)\/send$/);
  if (sendMatch && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === sendMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    if (!campaign.subject || !campaign.blocks?.length) return sendJson(res, 400, { error: "Add a subject and at least one block before sending" });
    if (blocksUseCalendarTokens(campaign.blocks) && !campaignEventDetails(campaign)) return sendJson(res, 400, { error: "This email has Add to Calendar buttons -- set the event date & time first" });
    // sendCampaignNow is synchronous now and kicks off the actual send loop
    // in the background -- this returns almost immediately regardless of
    // recipient count (see its own comment), so the browser doesn't sit on
    // an open request for a large send.
    const result = sendCampaignNow(campaign.id);
    return sendJson(res, 200, result);
  }

  // Stops an in-flight send within one batch (see sendCampaignNow's own
  // fresh-status re-read each iteration) -- everyone already sent to stays
  // sent, tracked exactly the same way a resumed/re-sent campaign already
  // skips them (alreadyContactedIds). Re-sending later (POST .../send
  // again) picks up only whoever's left, same as resuming after a crash.
  const cancelMatch = p.match(/^\/api\/campaigns\/([^/]+)\/cancel$/);
  if (cancelMatch && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === cancelMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    if (campaign.status !== "sending") return sendJson(res, 400, { error: "Not currently sending" });
    campaign.status = "cancelled";
    campaign.updatedAt = new Date().toISOString();
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign });
  }

  const scheduleMatch = p.match(/^\/api\/campaigns\/([^/]+)\/schedule$/);
  if (scheduleMatch && req.method === "POST") {
    const { scheduledAt } = await readJsonBody(req);
    if (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now()) return sendJson(res, 400, { error: "scheduledAt must be a valid future date/time" });
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === scheduleMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    if (!campaign.subject || !campaign.blocks?.length) return sendJson(res, 400, { error: "Add a subject and at least one block before scheduling" });
    if (blocksUseCalendarTokens(campaign.blocks) && !campaignEventDetails(campaign)) return sendJson(res, 400, { error: "This email has Add to Calendar buttons -- set the event date & time first" });
    campaign.status = "scheduled";
    campaign.scheduledAt = scheduledAt;
    campaign.updatedAt = new Date().toISOString();
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign });
  }

  const unscheduleMatch = p.match(/^\/api\/campaigns\/([^/]+)\/unschedule$/);
  if (unscheduleMatch && req.method === "POST") {
    const campaigns = readJson(CAMPAIGNS_FILE, []);
    const campaign = campaigns.find(c => c.id === unscheduleMatch[1]);
    if (!campaign) return sendJson(res, 404, { error: "Not found" });
    campaign.status = "draft";
    campaign.scheduledAt = null;
    writeJson(CAMPAIGNS_FILE, campaigns);
    return sendJson(res, 200, { ok: true, campaign });
  }

  return false;
}
