// ONE-TIME seed (2026-11-30): the contact custom field "PROTOCOL PAGE" --
// the saved-protocol page (/p/<slug>, e.g. week-1-homework) a new student
// viewed before sending a CRM form from the same browser. saved_protocols.js
// writes it; the PRA app reads it (GET /api/bridge/protocol-page) to start a
// new online student on that page's protocol. Staff can also type a slug in
// by hand. Same run-once + idempotent-by-label pattern as
// seed_big_picture_intake.js: an existing field is never touched or
// duplicated, and the marker keeps a deleted field from coming back.
import { randomUUID } from "crypto";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { readJson, writeJson, DATA_DIR } from "./auth_backend.js";

const CUSTOM_FIELDS_FILE = "crm_custom_fields.json";
const LABEL = "PROTOCOL PAGE";

export function seedProtocolPageField() {
  const marker = join(DATA_DIR, "_seed_protocol_page_field_2026-11-30.done");
  if (existsSync(marker)) return;
  const defs = readJson(CUSTOM_FIELDS_FILE, []);
  if (!defs.some(d => d.entityType === "contact" && String(d.label || "").trim().toUpperCase() === LABEL)) {
    const def = { id: randomUUID(), entityType: "contact", label: LABEL, type: "text", order: defs.filter(d => d.entityType === "contact").length, createdAt: new Date().toISOString() };
    defs.push(def);
    writeJson(CUSTOM_FIELDS_FILE, defs);
    console.log(`[seed] created contact field ${LABEL} (${def.id})`);
  }
  writeFileSync(marker, new Date().toISOString());
}
