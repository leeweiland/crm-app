// BACK CHANNEL (Lee, 2026-11-27): add the country code to contact phones
// saved in national format ("07956 650003" -> "+447956650003") so the CRM
// dialer can call them. Input: /data/_phone_country_proposals.json, built by
// a read-only analysis (number shape, 00 prefix, Hyros IP country, email
// domain) -- { id, phone, cc, e164, how, conf }.
//
//   node --no-warnings backchannel/phone_country_fix.mjs           dry run, writes nothing
//   node --no-warnings backchannel/phone_country_fix.mjs --write   applies
//
// Safe alongside the live server: Postgres patches via contacts_pg.mjs (the
// app's threads refresh exactly these rows from the NOTIFY), small paced
// transactions, lowest CPU priority. A contact whose phone changed since the
// analysis is skipped. The old value is kept in extra.phoneBeforeCountryFix.
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const WRITE = process.argv.includes("--write");
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || "/data";
const APP_DIR = process.env.APP_DIR || "/app";
const IN = path.join(DATA_DIR, "_phone_country_proposals.json");
const REPORT = path.join(DATA_DIR, "_phone_country_fix_report.json");
const CHUNK = 250;
const sleep = ms => new Promise(r => setTimeout(r, ms));
try { os.setPriority(0, 19); } catch { /* lowest priority so the web server always wins */ }

// Recompute the international form (Hungary's trunk prefix is "06", not "0";
// Italy keeps its leading 0).
const DIAL_OF = (e164, cc) => e164; // proposals already carry the dial code
function finalNumber(p) {
  const digits = String(p.phone).replace(/\D/g, "");
  if (p.how && p.how.startsWith("already")) return "+" + digits.slice(2);
  if (p.cc === "HU" && digits.startsWith("06")) return "+36" + digits.slice(2);
  return DIAL_OF(p.e164, p.cc);
}

const proposals = JSON.parse(fs.readFileSync(IN, "utf8"));
const candidates = proposals.filter(p => p.cc && p.cc !== "?" && p.e164);
const { contactsPool: pool } = await import(pathToFileURL(path.join(APP_DIR, "contacts_db.js")).href);
const { patchContactsPg, closeContactsPg } = await import(pathToFileURL(path.join(APP_DIR, "backchannel", "contacts_pg.mjs")).href);

const current = new Map();
for (let i = 0; i < candidates.length; i += 2000) {
  const r = await pool.query("SELECT id, phone FROM contacts WHERE id = ANY($1)", [candidates.slice(i, i + 2000).map(p => p.id)]);
  for (const row of r.rows) current.set(row.id, row.phone);
}

const changes = [], skipped = { changedSinceAnalysis: 0, missing: 0, invalid: 0 };
for (const p of candidates) {
  if (!current.has(p.id)) { skipped.missing++; continue; }
  if (current.get(p.id) !== p.phone) { skipped.changedSinceAnalysis++; continue; }
  const to = finalNumber(p);
  if (!/^\+[1-9]\d{7,14}$/.test(to)) { skipped.invalid++; continue; }
  changes.push({ id: p.id, from: p.phone, to, cc: p.cc, conf: p.conf, how: p.how });
}
const byConf = changes.reduce((m, c) => (m[c.conf] = (m[c.conf] || 0) + 1, m), {});
console.log(`candidates ${candidates.length} | to update ${changes.length} ${JSON.stringify(byConf)} | skipped ${JSON.stringify(skipped)}`);
console.log("sample:", JSON.stringify(changes.filter((c, i) => i % Math.max(1, Math.floor(changes.length / 12)) === 0).slice(0, 12).map(c => `${c.from} -> ${c.to} (${c.cc}, ${c.how})`)));
const hu = changes.filter(c => c.cc === "HU").slice(0, 3).map(c => `${c.from} -> ${c.to}`);
if (hu.length) console.log("HU check:", JSON.stringify(hu));

if (!WRITE) { console.log("DRY RUN -- nothing written"); await closeContactsPg(); process.exit(0); }

const t0 = Date.now();
const now = new Date().toISOString();
let done = 0;
const sq = await import(pathToFileURL(path.join(APP_DIR, "sqlite_inbox.js")).href).catch(() => null);
for (let i = 0; i < changes.length; i += CHUNK) {
  const chunk = changes.slice(i, i + CHUNK);
  const edited = await patchContactsPg(chunk.map(c => ({ id: c.id, set: { phone: c.to, updated_at: now }, extra: { phoneBeforeCountryFix: c.from } })));
  try { if (sq) for (const c of edited) sq.syncContactFields(c.id, c); } catch (e) { console.error("sqlite sync:", e.message); }
  done += edited.length;
  await sleep(300);
}
fs.writeFileSync(REPORT, JSON.stringify({ ranAt: now, updated: done, skipped, changes }, null, 0));
console.log(`updated ${done} contacts in ${Date.now() - t0}ms -- report ${REPORT}`);
await closeContactsPg();
process.exit(0);
