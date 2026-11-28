// DocuSign for the Enroll popup's "Step 3. DocuSign (if requested)" (Lee,
// 2026-11-28). Sends the PRA agreement templates with the client filled in
// from the popup; PRA STAFF (the first signer) signs right away in a DocuSign
// window opened from the CRM, then DocuSign emails the client.
//
// Setup: an app (integration key + secret) made in a DocuSign developer
// account, pasted into the popup's admin box, connected once (Authorization
// Code grant), then promoted to the live account through DocuSign's go-live
// review -- after which the env switches to "prod" and gets connected again.
// Everything is stored under integrations.docusign; tokens refresh by
// themselves. Envelopes sent are kept in /data/crm_docusign_envelopes.json.
import { randomUUID, randomBytes } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, isAdmin } from "./auth_backend.js";
import { getContactById } from "./contacts_db.js";
import { logMessage } from "./message_log.js";
import { getPublicBaseUrl } from "./integrations_backend.js";

const INTEGRATIONS_FILE = "crm_integrations.json";
const ENVELOPES_FILE = "crm_docusign_envelopes.json";
const OAUTH = { demo: "https://account-d.docusign.com", prod: "https://account.docusign.com" };
const publicBase = () => String(process.env.HC_PUBLIC_URL || getPublicBaseUrl() || "https://crm-app-production-eb8f.up.railway.app").replace(/\/+$/, "");
const redirectUri = () => `${publicBase()}/api/docusign/callback`;
const nowIso = () => new Date().toISOString();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function cfg() { return readJson(INTEGRATIONS_FILE, {}).docusign || {}; }
function saveCfg(patch) {
  const all = readJson(INTEGRATIONS_FILE, {});
  all.docusign = { ...(all.docusign || {}), ...patch, updatedAt: nowIso() };
  writeJson(INTEGRATIONS_FILE, all);
  return all.docusign;
}
const oauthBase = (c) => OAUTH[c.env === "prod" ? "prod" : "demo"];
const basicAuth = (c) => "Basic " + Buffer.from(`${c.integrationKey}:${c.secret}`).toString("base64");

async function tokenRequest(c, body) {
  const r = await fetch(`${oauthBase(c)}/oauth/token`, { method: "POST", headers: { Authorization: basicAuth(c), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`DocuSign sign-in failed: ${j.error_description || j.error || r.status}`);
  return j;
}
async function accessToken() {
  const c = cfg();
  if (!c.refreshToken) throw new Error("DocuSign isn't connected yet");
  if (c.accessToken && c.expiresAt && Date.parse(c.expiresAt) > Date.now() + 120000) return { token: c.accessToken, c };
  const j = await tokenRequest(c, { grant_type: "refresh_token", refresh_token: c.refreshToken });
  const next = saveCfg({ accessToken: j.access_token, refreshToken: j.refresh_token || c.refreshToken, expiresAt: new Date(Date.now() + (Number(j.expires_in) || 3600) * 1000).toISOString() });
  return { token: j.access_token, c: next };
}
async function ds(method, path, body) {
  const { token, c } = await accessToken();
  const r = await fetch(`${c.baseUri}/restapi/v2.1/accounts/${c.accountId}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.message || j.errorCode || `DocuSign ${r.status}`); e.ds = j; throw e; }
  return j;
}

// Templates + their roles and fill-in boxes, cached 10 minutes.
let tplCache = null;
async function templates(force) {
  if (!force && tplCache && Date.now() - tplCache.at < 600000) return tplCache.list;
  const j = await ds("GET", "/templates?include=recipients&count=100");
  const list = [];
  for (const t of j.envelopeTemplates || []) {
    const signers = (t.recipients?.signers || []).slice().sort((a, b) => Number(a.routingOrder || 0) - Number(b.routingOrder || 0));
    let labels = [];
    try {
      const rec = await ds("GET", `/templates/${t.templateId}/recipients?include_tabs=true`);
      for (const s of rec.signers || []) for (const kind of ["textTabs", "numberTabs", "dateTabs"]) for (const tab of s.tabs?.[kind] || []) if (tab.tabLabel) labels.push({ role: s.roleName, label: tab.tabLabel, kind });
    } catch { /* roles only */ }
    list.push({ id: t.templateId, name: t.name, roles: signers.map(s => s.roleName).filter(Boolean), labels });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  tplCache = { at: Date.now(), list };
  return list;
}

// What a fill-in box on the client's agreement gets, by its label.
function valueFor(label, v) {
  const l = String(label || "").toLowerCase();
  if (/e-?mail/.test(l)) return v.email;
  if (/phone|mobile|cell/.test(l)) return v.phone;
  if (/start/.test(l)) return v.startDate;
  if (/end|expir/.test(l)) return v.endDate;
  if (/enroll.*date|sign.*date|^date$/.test(l)) return v.enrollDate;
  if (/amount|price|total|paid|fee|investment|tuition|cost/.test(l)) return v.amount;
  if (/program|package|plan|term|membership/.test(l)) return v.program;
  if (/bonus/.test(l)) return v.bonus;
  if (/first/.test(l)) return v.first;
  if (/last/.test(l)) return v.last;
  if (/name/.test(l)) return v.name;
  return null;
}

// Lee's three templates have unnamed boxes ("Text tab 7", "Text 1cbe..."), so
// each one was matched by position to the label printed next to it on the
// PDF (2026-11-28). Tick-boxes get "X"; the rest gets a value. Anything not
// listed stays for PRA STAFF to type while signing.
const shortDate = (ymd) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || ""); return m ? `${+m[2]}/${+m[3]}/${m[1].slice(2)}` : ""; };
function monthsOf(program) { let m = /(\d+)\s*year/i.exec(program || ""); if (m) return +m[1] * 12; m = /(\d+)\s*month/i.exec(program || ""); return m ? +m[1] : null; }
const TEMPLATE_FILL = {
  "PRA ONLINE AGREEMENT": (v) => {
    const mo = monthsOf(v.program), staff = [];
    const dur = { 4: "Text tab 7", 6: "Text tab 8", 12: "Text tab 23" }[mo];
    staff.push({ tabLabel: dur || "Text tab 9", value: "X" });
    if (mo === 4) staff.push({ tabLabel: "Text tab 34", value: "X" }); // two boxes stacked on "4 months"; tab 34 is the visible one
    staff.push({ tabLabel: /modified/i.test(v.program) ? "Text tab 19" : "Text tab 35", value: "X" });
    if (v.programLabel) staff.push({ tabLabel: "Text tab 32", value: v.programLabel });
    if (v.amount) staff.push({ tabLabel: "Text tab 25", value: v.amount });
    if (v.startShort) staff.push({ tabLabel: "Text tab 31", value: v.startShort });
    if (v.endShort) staff.push({ tabLabel: "Text tab 30", value: `Ends ${v.endShort}` });
    return { staff, client: [] };
  },
  "PRA GYM AGREEMENT": (v) => {
    const mo = monthsOf(v.program), staff = [];
    if (mo === 12) staff.push({ tabLabel: "Text 1cbec695-1b71-47d2-8373-b2f1bf21d7fe", value: "X" });
    else if (mo) { staff.push({ tabLabel: "Text d2042d4e-c1bf-4faf-bf2d-6233527329e1", value: "X" }); staff.push({ tabLabel: "Text c76b6b6f-0a4e-495d-977f-b848f915fbd2", value: `${mo} months` }); }
    if (v.amount) staff.push({ tabLabel: "Text 61bd27db-fa56-480d-a65d-4273d964c346", value: v.amount });
    if (v.startShort) staff.push({ tabLabel: "Text 9fb5e37c-3187-49ef-b243-9c5e3f9a7dad", value: v.startShort });
    if (v.endShort) staff.push({ tabLabel: "Text 4f242eb7-e50a-42e2-a26d-097f8255d1a3", value: `Ends ${v.endShort}` });
    const client = [];
    if (v.name) { client.push({ tabLabel: "Text 3e2817ad-1980-47ee-978b-c219ec3509bb", value: v.name }); client.push({ tabLabel: "Text 1f68c486-2aaf-4f50-bcf4-66e7c7180471", value: v.name }); }
    if (v.email) { client.push({ tabLabel: "Text 88926118-e9db-48f5-9afe-83c083ed8c27", value: v.email }); client.push({ tabLabel: "Text 24622afa-12e4-4616-91cc-2147dafddf76", value: v.email }); }
    if (v.phone) client.push({ tabLabel: "Text 28717525-7cda-4a24-8d1f-2a944fb11370", value: v.phone });
    return { staff, client };
  },
  "PRA ONLINE RENEWAL AGREEMENT": (v) => {
    const mo = monthsOf(v.program), staff = [];
    if (mo === 6) staff.push({ tabLabel: "Text 8cf1a2e2-caa3-4969-afa9-b0b1f09f957c", value: "X" });
    else if (mo === 12) staff.push({ tabLabel: "Text 8d341acf-4317-44fe-9a56-85972d4c7898", value: "X" });
    else if (mo) { staff.push({ tabLabel: "Text cafcc492-377c-49a8-8e12-2b013122e2c7", value: "X" }); staff.push({ tabLabel: "Text 93037854-8a1f-4dee-a37b-f6235b6cbce0", value: `${mo} months` }); }
    staff.push({ tabLabel: /modified/i.test(v.program) ? "Text 459345b0-8f16-419b-86cf-d6222cf0c100" : "Text 1aae2acf-1c19-49cf-997b-677885a46b6c", value: "X" });
    return { staff, client: [] };
  },
};

function readEnvelopes() { return readJson(ENVELOPES_FILE, []); }
function saveEnvelope(rec) { const all = readEnvelopes(); all.push(rec); writeJson(ENVELOPES_FILE, all.slice(-2000)); }
const staffName = (me) => me?.first ? `${me.first} ${me.last || ""}`.trim() : (me?.email || "");

export async function handleDocusignRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/docusign/")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  try {
    if (p === "/api/docusign/config" && req.method === "GET") {
      const c = cfg();
      return sendJson(res, 200, { configured: !!(c.integrationKey && c.secret), connected: !!(c.refreshToken && c.accountId), env: c.env === "prod" ? "prod" : "demo", accountName: c.accountName || "", redirectUri: redirectUri(), canEdit: isAdmin(me), keySet: !!c.integrationKey });
    }
    if (p === "/api/docusign/keys" && req.method === "POST") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const b = await readJsonBody(req);
      const c = cfg();
      const patch = { env: b.env === "prod" ? "prod" : "demo" };
      if (typeof b.integrationKey === "string" && b.integrationKey.trim()) patch.integrationKey = b.integrationKey.trim();
      if (typeof b.secret === "string" && b.secret.trim()) patch.secret = b.secret.trim();
      // New keys or a different account = connect again.
      if (patch.integrationKey !== c.integrationKey || patch.env !== (c.env || "demo")) Object.assign(patch, { refreshToken: "", accessToken: "", accountId: "", baseUri: "" });
      saveCfg(patch); tplCache = null;
      return sendJson(res, 200, { ok: true });
    }
    if (p === "/api/docusign/connect" && req.method === "GET") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      const c = cfg();
      if (!c.integrationKey) return sendJson(res, 400, { error: "Save the DocuSign app ID first" });
      const state = randomBytes(16).toString("hex");
      saveCfg({ oauthState: state, oauthStateAt: nowIso() });
      const q = new URLSearchParams({ response_type: "code", scope: "signature", client_id: c.integrationKey, redirect_uri: redirectUri(), state });
      res.writeHead(302, { Location: `${oauthBase(c)}/oauth/auth?${q}` }); res.end(); return true;
    }
    if (p === "/api/docusign/callback" && req.method === "GET") {
      const c = cfg();
      const page = (msg) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;background:#000;color:#fff;padding:40px;text-align:center"><p>${esc(msg)}</p><p><a style="color:#009bff" href="/logs.html">Back to the CRM</a></p></body>`); return true; };
      if (!isAdmin(me)) return page("Only an admin can connect DocuSign.");
      if (!url.searchParams.get("code") || url.searchParams.get("state") !== c.oauthState) return page("DocuSign didn't finish connecting. Try Connect DocuSign again.");
      const j = await tokenRequest(c, { grant_type: "authorization_code", code: url.searchParams.get("code") });
      const ui = await (await fetch(`${oauthBase(c)}/oauth/userinfo`, { headers: { Authorization: `Bearer ${j.access_token}` } })).json();
      const acct = (ui.accounts || []).find(a => a.is_default) || (ui.accounts || [])[0];
      if (!acct) return page("DocuSign connected, but no account came back.");
      saveCfg({ accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: new Date(Date.now() + (Number(j.expires_in) || 3600) * 1000).toISOString(), accountId: acct.account_id, baseUri: acct.base_uri, accountName: acct.account_name || "", connectedBy: staffName(me), connectedAt: nowIso(), oauthState: "" });
      tplCache = null;
      return page(`DocuSign connected (${acct.account_name || "account"}${c.env === "prod" ? "" : ", developer"}). You can close this tab.`);
    }
    if (p === "/api/docusign/templates" && req.method === "GET") {
      return sendJson(res, 200, { templates: await templates(url.searchParams.get("refresh") === "1") });
    }
    // Send the agreement: client filled in from the popup, PRA STAFF signs now.
    if (p === "/api/docusign/send" && req.method === "POST") {
      const b = await readJsonBody(req);
      const contact = b.contactId && getContactById(b.contactId);
      if (!contact) return sendJson(res, 400, { error: "Unknown contact" });
      if (!contact.email) return sendJson(res, 400, { error: "This contact has no email, which DocuSign needs" });
      const tpl = (await templates()).find(t => t.id === b.templateId);
      if (!tpl) return sendJson(res, 400, { error: "Pick an agreement" });
      const clientRole = tpl.roles.find(r => /client|student|member|customer|signer/i.test(r)) || tpl.roles[tpl.roles.length - 1];
      const staffRole = tpl.roles.find(r => r !== clientRole) || null;
      const s = b.snapshot || {};
      const name = [contact.first, contact.last].filter(Boolean).join(" ") || contact.email;
      const vals = { name, first: contact.first || "", last: contact.last || "", email: contact.email, phone: contact.phone || "", program: s.programLabel || s.program || "", amount: s.amount ? `$${Number(s.amount).toLocaleString("en-US", { minimumFractionDigits: Number(s.amount) % 1 ? 2 : 0, maximumFractionDigits: 2 })}` : "", startDate: s.startDateLong || s.startDate || "", endDate: s.endDateLong || s.endDate || "", enrollDate: s.enrollDateLong || s.enrollDate || "", bonus: s.bonus && s.bonus !== "0" ? String(s.bonus) : "" };
      vals.startShort = shortDate(s.startDate); vals.endShort = shortDate(s.endDate); vals.programLabel = s.programLabel || s.program || ""; vals.program = s.program || "";
      const fixed = TEMPLATE_FILL[tpl.name.toUpperCase().trim()] ? TEMPLATE_FILL[tpl.name.toUpperCase().trim()](vals) : null;
      const tabsFor = (role) => {
        let textTabs = [];
        if (fixed) textTabs = role === staffRole ? fixed.staff : fixed.client;
        else for (const t of tpl.labels.filter(x => x.role === role && x.kind === "textTabs")) { const v = valueFor(t.label, vals); if (v) textTabs.push({ tabLabel: t.label, value: String(v) }); }
        textTabs = textTabs.filter(t => t.value);
        return textTabs.length ? { textTabs } : undefined;
      };
      const staffEmail = me.email;
      const roles = [];
      if (staffRole) roles.push({ roleName: staffRole, name: staffName(me) || "PRA Staff", email: staffEmail, clientUserId: me.id, ...(tabsFor(staffRole) ? { tabs: tabsFor(staffRole) } : {}) });
      roles.push({ roleName: clientRole, name, email: contact.email, ...(tabsFor(clientRole) ? { tabs: tabsFor(clientRole) } : {}) });
      // Admin check: draft:true builds the envelope without sending it, reads
      // back what got filled in, then deletes the draft.
      if (b.draft && isAdmin(me)) {
        const d = await ds("POST", "/envelopes", { templateId: tpl.id, templateRoles: roles, status: "created" });
        const rec = await ds("GET", `/envelopes/${d.envelopeId}/recipients?include_tabs=true`);
        const filled = [];
        for (const sg of rec.signers || []) for (const t of sg.tabs?.textTabs || []) if (t.value) filled.push({ role: sg.roleName, label: t.tabLabel, value: t.value });
        try { await ds("PUT", "/folders/recyclebin", { envelopeIds: [d.envelopeId] }); } catch { /* draft stays in Drafts */ }
        return sendJson(res, 200, { ok: true, draft: true, filled });
      }
      const env = await ds("POST", "/envelopes", { templateId: tpl.id, templateRoles: roles, status: "sent" });
      const rec = { id: randomUUID(), envelopeId: env.envelopeId, contactId: contact.id, templateId: tpl.id, templateName: tpl.name, by: staffName(me), byId: me.id, staffEmail, sentAt: nowIso(), status: "sent", filled: Object.fromEntries(Object.entries(vals).filter(([, v]) => v)) };
      saveEnvelope(rec);
      try { logMessage({ channel: "activity", direction: "outbound", contactId: contact.id, sourceType: "docusign", sourceId: env.envelopeId, subject: `DocuSign sent: ${tpl.name}`, body: `Sent by ${rec.by}${staffRole ? `; ${staffRole} signs first` : ""}`, bodyPreview: tpl.name, status: "sent" }); } catch { /* thread note only */ }
      let signUrl = null;
      if (staffRole) {
        const v = await ds("POST", `/envelopes/${env.envelopeId}/views/recipient`, { returnUrl: `${publicBase()}/api/docusign/signed?e=${env.envelopeId}`, authenticationMethod: "none", email: staffEmail, userName: staffName(me) || "PRA Staff", clientUserId: me.id });
        signUrl = v.url;
      }
      return sendJson(res, 200, { ok: true, envelope: rec, signUrl });
    }
    // PRA STAFF's signing window comes back here.
    if (p === "/api/docusign/signed" && req.method === "GET") {
      const ev = url.searchParams.get("event") || "";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;background:#000;color:#fff;padding:40px;text-align:center"><p>${ev === "signing_complete" ? "Signed. DocuSign is emailing it to the client now. You can close this window." : "Not signed yet (" + esc(ev || "closed") + "). Reopen it from the Enroll popup."}</p><script>try{window.opener&&window.opener.postMessage({praDocusign:${JSON.stringify(ev)}},"*")}catch(e){};setTimeout(function(){window.close()},2500)</script></body>`);
      return true;
    }
    // Latest agreement for a contact, status read from DocuSign when asked.
    if (p === "/api/docusign/status" && req.method === "GET") {
      const contactId = url.searchParams.get("contactId");
      const mine = readEnvelopes().filter(e => e.contactId === contactId).sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      const rec = mine[0];
      if (!rec) return sendJson(res, 200, { envelope: null });
      if (!["completed", "declined", "voided"].includes(rec.status)) {
        try {
          const e = await ds("GET", `/envelopes/${rec.envelopeId}`);
          if (e.status && e.status !== rec.status) {
            const all = readEnvelopes(); const x = all.find(z => z.id === rec.id); if (x) { x.status = e.status; x.statusAt = nowIso(); writeJson(ENVELOPES_FILE, all); }
            rec.status = e.status;
            if (e.status === "completed") { try { logMessage({ channel: "activity", direction: "inbound", contactId, sourceType: "docusign", sourceId: rec.envelopeId, subject: `DocuSign signed: ${rec.templateName}`, body: "All parties signed", bodyPreview: rec.templateName, status: "received" }); } catch {} }
          }
        } catch { /* show the last known status */ }
      }
      return sendJson(res, 200, { envelope: rec });
    }
    // Staff signing link again (window closed before signing).
    if (p === "/api/docusign/sign-link" && req.method === "POST") {
      const { envelopeId } = await readJsonBody(req);
      const rec = readEnvelopes().find(e => e.envelopeId === envelopeId);
      if (!rec || rec.byId !== me.id) return sendJson(res, 403, { error: "Only the person who sent it can sign as PRA staff here" });
      const v = await ds("POST", `/envelopes/${envelopeId}/views/recipient`, { returnUrl: `${publicBase()}/api/docusign/signed?e=${envelopeId}`, authenticationMethod: "none", email: rec.staffEmail, userName: staffName(me) || "PRA Staff", clientUserId: me.id });
      return sendJson(res, 200, { signUrl: v.url });
    }
    // Go-live needs 20 successful API calls in the developer account.
    if (p === "/api/docusign/warmup" && req.method === "POST") {
      if (!isAdmin(me)) return sendJson(res, 403, { error: "Admins only" });
      let ok = 0;
      for (let i = 0; i < 22; i++) { try { await ds("GET", "/templates?count=1"); ok++; } catch { /* count only successes */ } }
      return sendJson(res, 200, { ok });
    }
  } catch (e) {
    console.error("[docusign]", p, e.message, e.ds ? JSON.stringify(e.ds).slice(0, 300) : "");
    return sendJson(res, 500, { error: e.message || "DocuSign error" });
  }
  return sendJson(res, 404, { error: "Not found" });
}
