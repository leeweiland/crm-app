// SigNet (signet.pacificrimathletics.com) - PRA's own e-signature app - as
// "Step 3. SigNet (if requested)" in the Enroll popup (Lee, 2026-12-06; it
// replaced DocuSign there). Works like the DocuSign step: the CRM creates the
// agreement in SigNet with the client + program filled in from the popup,
// PRA STAFF fills/signs first in a SigNet window, then SigNet emails the
// client; SigNet emails us when the client opens it and sends the completed
// PDF to the client and to us. Settings > SigNet edits SigNet's email and
// agreement settings (stored in SigNet, through its x-signet-key API).
// Env: SIGNET_URL, SIGNET_API_KEY. Sent agreements: /data/crm_signet_envelopes.json.
import { randomUUID } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { getContactById } from "./contacts_db.js";
import { logMessage } from "./message_log.js";

const FILE = "crm_signet_envelopes.json";
const base = () => String(process.env.SIGNET_URL || "https://signet.pacificrimathletics.com").replace(/\/+$/, "");
const nowIso = () => new Date().toISOString();
const staffName = (me) => me?.first ? `${me.first} ${me.last || ""}`.trim() : (me?.email || "");
const shortDate = (ymd) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || ""); return m ? `${+m[2]}/${+m[3]}/${m[1].slice(2)}` : ""; };
function monthsOf(program) { let m = /(\d+)\s*year/i.exec(program || ""); if (m) return +m[1] * 12; m = /(\d+)\s*month/i.exec(program || ""); return m ? +m[1] : null; }

async function seg(method, path, body) {
  if (!process.env.SIGNET_API_KEY) throw new Error("SigNet isn't set up on the CRM (SIGNET_API_KEY)");
  const r = await fetch(`${base()}${path}`, { method, headers: { "Content-Type": "application/json", "x-signet-key": process.env.SIGNET_API_KEY }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `SigNet ${r.status}`);
  return j;
}
// SigNet's settings + agreement list, cached a minute.
let cfgCache = null;
async function signetCfg(force) {
  if (!force && cfgCache && Date.now() - cfgCache.at < 60000) return cfgCache.v;
  const v = await seg("GET", "/api/ext/settings");
  cfgCache = { at: Date.now(), v };
  return v;
}

// Popup snapshot -> SigNet field names (templates/*.html in the signet repo).
function prefillFor(templateId, contact, s) {
  const out = {};
  const mo = monthsOf(s.programLabel || s.program);
  const boxes = { online: { 4: "pra_duration_4mo", 6: "pra_duration_6mo", 12: "pra_duration_1yr" }, renewal: { 6: "pra_duration_6mo", 12: "pra_duration_1yr" }, gym: { 12: "pra_duration_12mo" } }[templateId] || {};
  if (mo && boxes[mo]) out[boxes[mo]] = true;
  else if (mo) { out.pra_duration_custom = true; out.pra_duration_custom_text = `${mo} months`; }
  if (templateId !== "gym") out[/modified/i.test(s.program || s.programLabel) ? "pra_type_modified" : "pra_type_regular"] = true;
  const amt = Number(s.amount);
  const money = amt ? amt.toLocaleString("en-US", { minimumFractionDigits: amt % 1 ? 2 : 0, maximumFractionDigits: 2 }) : "";
  if (templateId !== "renewal") {
    out.pra_program = s.programLabel || s.program || "";
    out.pra_total = money;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s.startDate || "")) out.pra_start_date = s.startDate;
    if (s.endDate) out[templateId === "gym" ? "pra_total_notes" : "pra_start_notes"] = `Ends ${shortDate(s.endDate)}`;
  }
  if (templateId === "online" && money) {
    const todayYmd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Anchorage" }).format(new Date());
    const how = ({ Paypal: "PayPal", Na: "", NA: "" })[s.payment] ?? (s.payment || "");
    out.pra_pay1_amount = money;
    out.pra_pay1_notes = [`Paid ${shortDate(todayYmd)}`, how].filter(Boolean).join(" – ");
  }
  if (s.noMedia && templateId !== "gym") out.pra_detail_no_media = true;
  const name = [contact.first, contact.last].filter(Boolean).join(" ");
  out.client_card_name = name;
  if (templateId === "gym" && Array.isArray(s.names)) s.names.slice(1, 5).forEach((n, i) => { const full = [n.first, n.last].filter(Boolean).join(" ").trim(); if (full) out[`p${i + 2}_name`] = full; });
  // application answers already on the contact (two copies of each field exist)
  const cf = contact.customFields || {};
  const firstOf = (...ids) => ids.map(id => String(cf[id] || "").trim()).find(Boolean) || "";
  if (templateId === "gym") {
    out.client_height_weight = firstOf("ec728712-751a-43bd-aeba-a23760e50eb1", "dd61181b-0980-4ed2-a45b-0cf01a844a76").slice(0, 200);
    out.client_health = firstOf("dfa5fac1-3d6f-4db5-8ccd-7a0d858f1f8b", "c2c0b3e5-a831-4bd9-bff6-cf0948923686").slice(0, 300);
    out.client_print_name = name;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== "" && v != null));
}
const note = (o) => { try { logMessage(o); } catch { /* thread note only */ } };

export async function handleSignetRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/signet/")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });
  try {
    if (p === "/api/signet/templates" && req.method === "GET") {
      if (!process.env.SIGNET_API_KEY) return sendJson(res, 200, { configured: false, templates: [], url: base(), canEdit: isAdmin(me) });
      const c = await signetCfg();
      return sendJson(res, 200, { configured: true, templates: c.templates, defaults: c.settings.defaults || {}, url: base(), canEdit: isAdmin(me) });
    }
    // One-time link that opens SigNet signed in as this CRM user (signet-panel.js).
    if (p === "/api/signet/sso" && req.method === "POST") {
      const b = await readJsonBody(req);
      const j = await seg("POST", "/api/ext/sso", { name: staffName(me) || "PRA Staff", email: me.email || "", next: typeof b.next === "string" ? b.next : "/" });
      return sendJson(res, 200, { url: j.url });
    }
    // Settings > SigNet
    if (p === "/api/signet/settings" && req.method === "GET") {
      const c = await signetCfg(true);
      return sendJson(res, 200, { ...c, canEdit: isAdmin(me), apiKeySet: !!process.env.SIGNET_API_KEY });
    }
    if (p === "/api/signet/settings" && req.method === "PUT") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const c = await seg("PUT", "/api/ext/settings", await readJsonBody(req));
      cfgCache = { at: Date.now(), v: c };
      return sendJson(res, 200, { ...c, canEdit: true, apiKeySet: true });
    }
    if (p === "/api/signet/email-preview" && req.method === "POST") {
      const b = await readJsonBody(req);
      return sendJson(res, 200, await seg("POST", "/api/ext/email-preview", { kind: b.kind, by: staffName(me) }));
    }
    if (p === "/api/signet/test-email" && req.method === "POST") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const b = await readJsonBody(req);
      await seg("POST", "/api/ext/test-email", { kind: b.kind, to: me.email, by: staffName(me) });
      return sendJson(res, 200, { ok: true, to: me.email });
    }
    // Send the agreement: client filled in from the popup, PRA STAFF signs now.
    if (p === "/api/signet/send" && req.method === "POST") {
      const b = await readJsonBody(req);
      const contact = b.contactId && getContactById(b.contactId);
      if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
      if (!contact.email) return sendJson(res, 400, { error: "This contact has no email, which SigNet needs" });
      const tpl = (await signetCfg()).templates.find(t => t.id === b.templateId);
      if (!tpl) return sendJson(res, 400, { error: "Pick an agreement" });
      const name = [contact.first, contact.last].filter(Boolean).join(" ") || contact.email;
      const env = await seg("POST", "/api/ext/envelopes", {
        templateId: tpl.id, source: "crm", by: staffName(me),
        client: { name, email: contact.email, phone: contact.phone || "" },
        prefill: prefillFor(tpl.id, contact, b.snapshot || {}),
      });
      const rec = { id: randomUUID(), segnetId: env.id, contactId: contact.id, templateId: tpl.id, templateName: tpl.name, by: staffName(me), byId: me.id, staffEmail: me.email, sentAt: nowIso(), status: env.status, staffUrl: env.staffUrl, clientUrl: env.clientUrl, docUrl: env.docUrl };
      const all = readJson(FILE, []); all.push(rec); writeJson(FILE, all.slice(-3000));
      note({ channel: "activity", direction: "outbound", contactId: contact.id, sourceType: "signet", sourceId: env.id, subject: `SigNet sent: ${tpl.name}`, body: `Sent by ${rec.by}; PRA STAFF signs first, then SigNet emails ${contact.email}`, bodyPreview: tpl.name, status: "sent" });
      return sendJson(res, 200, { ok: true, envelope: rec, signUrl: env.staffUrl });
    }
    // Latest agreement for a contact, status read from SigNet when asked.
    if (p === "/api/signet/status" && req.method === "GET") {
      const contactId = url.searchParams.get("contactId");
      const all = readJson(FILE, []);
      const rec = all.filter(e => e.contactId === contactId).sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0];
      if (!rec) return sendJson(res, 200, { envelope: null });
      if (!["completed", "voided"].includes(rec.status)) {
        try {
          const e = await seg("GET", `/api/ext/envelopes/${rec.segnetId}`);
          const x = all.find(z => z.id === rec.id);
          let changed = false;
          if (e.clientViewedAt && !rec.clientViewedAt) {
            rec.clientViewedAt = e.clientViewedAt; if (x) x.clientViewedAt = e.clientViewedAt; changed = true;
            note({ channel: "activity", direction: "inbound", contactId, sourceType: "signet", sourceId: rec.segnetId, subject: `SigNet opened: ${rec.templateName}`, body: "The client opened the agreement", bodyPreview: rec.templateName, status: "received" });
          }
          if (e.status !== rec.status) {
            rec.status = e.status; if (x) { x.status = e.status; x.statusAt = nowIso(); } changed = true;
            if (e.status === "completed") note({ channel: "activity", direction: "inbound", contactId, sourceType: "signet", sourceId: rec.segnetId, subject: `SigNet signed: ${rec.templateName}`, body: "All parties signed", bodyPreview: rec.templateName, status: "received" });
          }
          if (changed) writeJson(FILE, all);
        } catch { /* last known status */ }
      }
      return sendJson(res, 200, { envelope: { ...rec, canSign: rec.byId === me.id || isAdmin(me) } });
    }
  } catch (e) {
    console.error("[signet]", p, e.message);
    return sendJson(res, 500, { error: e.message || "SigNet error" });
  }
  return sendJson(res, 404, { error: "Not found" });
}
