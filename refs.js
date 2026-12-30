// Lee renames things (2026-12-29: status "1/2 REFUND" -> "REFUND 1/2" left a
// refunded buyer with a blank status). So every flow, automation, text
// sequence, form, calendar, segment and agent stores a status's ID, and its
// name is looked up when it's used. contact.status itself stays the name;
// statuses_backend.js moves contacts over on a rename.
import { existsSync, copyFileSync } from "fs";
import { join } from "path";
import { isMainThread } from "worker_threads";
import { readJson, writeJson, DATA_DIR } from "./auth_backend.js";

const STATUSES_FILE = "crm_statuses.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let _idx = null, _at = 0; // 1s memo: a segment pass asks once per contact
export function resetStatusRefs() { _idx = null; }
function idx() {
  if (!_idx || Date.now() - _at > 1000) {
    const list = readJson(STATUSES_FILE, null) || [];
    _idx = { byId: new Map(list.map(s => [s.id, s.label])), byLabel: new Map(list.map(s => [s.label, s.id])) };
    _at = Date.now();
  }
  return _idx;
}
// id (or a name saved before IDs) -> today's name. A deleted status -> "".
export function statusLabel(ref) {
  if (!ref) return ref;
  const { byId } = idx();
  return byId.has(ref) ? byId.get(ref) : UUID.test(ref) ? "" : ref;
}
export function statusId(ref) { return ref && idx().byLabel.get(ref) || ref; }
// Blank = any status.
export function statusMatches(ref, label) { return !ref || statusLabel(ref) === label; }

// Every place a saved config points at a status, run through fn.
export function mapStatusRefs(o, fn, parentKey = "") {
  let n = 0;
  const put = (obj, k) => { const v = obj[k]; if (typeof v !== "string" || !v) return; const w = fn(v); if (w !== v) { obj[k] = w; n++; } };
  if (Array.isArray(o)) { for (const x of o) n += mapStatusRefs(x, fn, parentKey); return n; }
  if (!o || typeof o !== "object") return 0;
  put(o, "statusId"); put(o, "defaultStatus");
  if (o.field === "status") { if (Array.isArray(o.value)) o.value.forEach((_, i) => put(o.value, i)); else put(o, "value"); }
  if (o.type === "goal" && o.config && (o.config.trigger || "lead_status_change") === "lead_status_change") put(o.config, "status");
  if (parentKey === "targeting" && Array.isArray(o.statuses)) o.statuses.forEach((_, i) => put(o.statuses, i));
  for (const [k, v] of Object.entries(o)) if (v && typeof v === "object") n += mapStatusRefs(v, fn, k);
  return n;
}
// A page opened before this change still sends names: saved as IDs anyway.
export function statusRefsToIds(o) { mapStatusRefs(o, statusId); return o; }

const FILES = ["crm_flows.json", "crm_automations.json", "crm_workflows.json", "crm_forms.json", "crm_event_types.json", "crm_segments.json", "crm_ai_agents.json"];
// Runs at boot and right before a status is renamed or deleted.
export function saveStatusRefsAsIds(fn = statusId) {
  for (const f of FILES) {
    const data = readJson(f, null);
    if (!data) continue;
    const copy = JSON.parse(JSON.stringify(data)), n = mapStatusRefs(copy, fn);
    if (!n) continue;
    const bak = join(DATA_DIR, `_before_status_ids_${f}`);
    if (!existsSync(bak) && existsSync(join(DATA_DIR, f))) copyFileSync(join(DATA_DIR, f), bak);
    writeJson(f, copy);
    console.log(`[status-ids] ${f}: ${n} saved by ID`);
  }
}

// ── Things the code itself looks for by name ─────────────────────────────
// Whatever matches the name is remembered by ID, so renaming it later doesn't
// lose it. Something new with the name still counts too.
const PINS_FILE = "crm_name_pins.json";
export function pinnedIds(key, matchingIds = []) {
  const pins = readJson(PINS_FILE, {}), had = pins[key] || [];
  const all = [...new Set([...had, ...matchingIds])];
  if (all.length > had.length && isMainThread) writeJson(PINS_FILE, { ...pins, [key]: all });
  return all;
}
export const FLOW_NEEDLES = ["ONLINE LEAD", "GYM LEAD", "ONLINE BOOKING", "ONLINE STAFF BOOKING", "GYM APPLICATION"];
export function flowIdsFor(needle, flows = readJson("crm_flows.json", [])) {
  const ids = new Set(pinnedIds(`flow:${needle}`, flows.filter(f => (f.name || "").toUpperCase().includes(needle)).map(f => f.id)));
  return flows.filter(f => ids.has(f.id)).map(f => f.id);
}
export function isGymAppForm(form) {
  return pinnedIds("form:GYM APP", /\bGYM\s+APP/i.test(form?.name || "") && form.id ? [form.id] : []).includes(form?.id);
}
// The statuses the code acts on, by today's name.
const BUILT_IN = ["LOW TICKET", "APPLICATION", "BOOKED", "ON HOLD", "FINISHED", "REFUNDED", "REFUND 1/2"];
export const refundStatuses = () => [builtInStatus("REFUNDED"), builtInStatus("REFUND 1/2")];
export function builtInStatus(name) {
  const now = idx().byLabel.get(name), had = readJson(PINS_FILE, {})[`status:${name}`];
  const id = had?.[0] || (now && pinnedIds(`status:${name}`, [now])[0]);
  return id && idx().byId.get(id) || name;
}
export function builtInNameOf(id) { const pins = readJson(PINS_FILE, {}); return BUILT_IN.find(n => pins[`status:${n}`]?.[0] === id) || null; }
export function rememberNames() {
  try {
    const flows = readJson("crm_flows.json", []);
    for (const n of FLOW_NEEDLES) flowIdsFor(n, flows);
    for (const f of readJson("crm_forms.json", [])) isGymAppForm(f);
    for (const n of BUILT_IN) builtInStatus(n);
  } catch (e) { console.error("[name-pins]", e.message); }
}
