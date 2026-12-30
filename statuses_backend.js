import { builtInNameOf, saveStatusRefsAsIds, rememberNames, resetStatusRefs } from "./refs.js";
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { renameStatusInSqlite } from "./sqlite_inbox.js";
import { updateAllContactsByField } from "./contacts_db.js";

export const STATUSES_FILE = "crm_statuses.json";

// These three labels are hardcoded, string-literal checks elsewhere in the
// app -- STOP/BLACKLIST drive compliance_backend.js's opt-out/hide logic
// (and import_backend.js's SMS_BLOCKED_STATUSES), ENROLLED drives
// reporting_backend.js's conversion-funnel stage. Renaming the definition
// (even with the contacts.json cascade below) would silently break all of
// that, since those checks compare against the literal string, not this
// record's id. Everything else -- color, isTerminal, and every other
// status's label -- stays freely editable.
const PROTECTED_STATUS_LABELS = ["STOP", "BLACKLIST", "ENROLLED"];

// Seeded from Lee's actual Close "Lead Statuses" list, in real pipeline
// order (POTENTIAL lowest, FINISHED highest) so day-one contacts have a
// familiar, ready-to-use status vocabulary instead of an empty list. This
// order is a real hierarchy, not just display order -- see
// segments_shared.js's applyAdvancingStatus, which every automated status
// change (a form's booking step, a new booking) goes through so it can
// never move a contact backward.
const SEED_STATUSES = [
  "POTENTIAL", "FOLLOW UP (They have a Task / Date set)", "APPLICATION",
  "BOOKED", "WE CANCELLED", "RSVP'ed", "ENROLLED", "STOP", "BLACKLIST", "FINISHED",
].map((label, i) => ({ id: randomUUID(), label, order: i, color: "#5f727f", isTerminal: false, createdAt: new Date().toISOString() }));

function getStatuses() {
  const statuses = readJson(STATUSES_FILE, null);
  if (statuses) return statuses;
  writeJson(STATUSES_FILE, SEED_STATUSES);
  return SEED_STATUSES;
}

// Shared by the PATCH rename and DELETE-with-reassignment paths below --
// same reasoning both times: contact.status is a free-standing string
// COPY of a status's label, not a foreign key, so moving contacts off the
// old label is the caller's job, not something that happens for free.
function cascadeStatusLabel(oldLabel, newLabel) {
  const changed = updateAllContactsByField("status", oldLabel, c => { c.status = newLabel; c.updatedAt = new Date().toISOString(); return c; });
  try { renameStatusInSqlite(oldLabel, newLabel); } catch (e) { console.error("[sqlite_inbox] status cascade sync failed:", e.message); }
  return changed.length;
}

export async function handleStatusesRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/statuses")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/statuses" && req.method === "GET") {
    const statuses = getStatuses().slice().sort((a, b) => a.order - b.order);
    return sendJson(res, 200, { statuses: statuses.map(s => { const builtIn = builtInNameOf(s.id); return builtIn ? { ...s, builtIn } : s; }) });
  }
  if (p === "/api/statuses" && req.method === "POST") {
    const { label, color } = await readJsonBody(req);
    if (!label) return sendJson(res, 400, { error: "label is required" });
    const statuses = getStatuses();
    const status = { id: randomUUID(), label, order: statuses.length, color: color || "#5f727f", isTerminal: false, createdAt: new Date().toISOString() };
    statuses.push(status);
    writeJson(STATUSES_FILE, statuses);
    return sendJson(res, 200, { ok: true, status });
  }
  if (p === "/api/statuses/reorder" && req.method === "POST") {
    const { orderedIds } = await readJsonBody(req);
    if (!Array.isArray(orderedIds)) return sendJson(res, 400, { error: "orderedIds must be an array" });
    const statuses = getStatuses();
    orderedIds.forEach((id, i) => {
      const s = statuses.find(x => x.id === id);
      if (s) s.order = i;
    });
    writeJson(STATUSES_FILE, statuses);
    return sendJson(res, 200, { ok: true });
  }
  const statusMatch = p.match(/^\/api\/statuses\/([^/]+)$/);
  if (statusMatch) {
    const statuses = getStatuses();
    const status = statuses.find(s => s.id === statusMatch[1]);
    if (req.method === "PATCH") {
      if (!status) return sendJson(res, 404, { error: "Status not found" });
      const body = await readJsonBody(req);
      const oldLabel = status.label;
      let renamed = false;
      if ("label" in body && body.label && body.label !== oldLabel) {
        if (PROTECTED_STATUS_LABELS.includes(oldLabel)) {
          return sendJson(res, 400, { error: `"${oldLabel}" can't be renamed -- it's wired into compliance/reporting logic by that exact name.` });
        }
        if (statuses.some(s => s.id !== status.id && s.label === body.label)) {
          return sendJson(res, 400, { error: "Another status already has that name" });
        }
        saveStatusRefsAsIds(); // anything still holding the old name
        rememberNames();
        status.label = body.label;
        renamed = true;
      }
      if ("color" in body) status.color = body.color;
      if ("isTerminal" in body) status.isTerminal = !!body.isTerminal;
      writeJson(STATUSES_FILE, statuses);
      resetStatusRefs();
      // Renaming the definition alone would orphan every contact still
      // holding the old string -- same gap that once left 561 contacts
      // stuck on "BAD FIT / BLACKLIST" after that status got renamed back
      // to plain "BLACKLIST" with nothing to follow it (see
      // compliance_backend.js's BLACKLIST_STATUS_LABEL comment).
      if (renamed) cascadeStatusLabel(oldLabel, status.label);
      return sendJson(res, 200, { ok: true, status });
    }
    if (req.method === "DELETE") {
      if (!status) return sendJson(res, 404, { error: "Status not found" });
      if (PROTECTED_STATUS_LABELS.includes(status.label)) {
        return sendJson(res, 400, { error: `"${status.label}" can't be deleted -- it's wired into compliance/reporting logic by that exact name.` });
      }
      // Optional -- reassigns every contact currently on this status to
      // another one before removing the definition, same cascade the
      // rename path uses. Without it, contacts stay on the now-undefined
      // label (matches this endpoint's old behavior; the caller's choice).
      const { reassignTo } = await readJsonBody(req).catch(() => ({}));
      if (reassignTo) {
        const target = statuses.find(s => s.label === reassignTo && s.id !== status.id);
        if (!target) return sendJson(res, 400, { error: `No other status named "${reassignTo}" to reassign to` });
        cascadeStatusLabel(status.label, target.label);
      }
      writeJson(STATUSES_FILE, statuses.filter(s => s.id !== statusMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  return false;
}
