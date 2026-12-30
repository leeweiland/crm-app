// Native push for the "PRA Inbox" Android app (a Capacitor shell around
// /inbox.html, see crm-nav.js's app mode). The app registers its FCM token
// here (bell icon in the Inbox header); every inbound SMS then pushes to
// each registered device. Sending goes straight to FCM's HTTP v1 API with a
// self-signed service-account JWT -- no firebase-admin dependency. The
// service account is the same Firebase project the PRA student app uses
// (env FIREBASE_SERVICE_ACCOUNT_JSON, copied from the chat-app service).
//
// Runs on whichever thread processes the inbound message (sms_worker,
// background_worker, or main) -- everything here is a small JSON file read
// plus a fetch, nothing heavy.
import { createSign } from "crypto";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { refundAgentOwns } from "./refund_cases.js";

const TOKENS_FILE = "crm_push_tokens.json";

let _sa; // parsed service account (undefined = not tried yet, null = missing/bad)
function serviceAccount() {
  if (_sa !== undefined) return _sa;
  try { _sa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON) : null; }
  catch (e) { console.error("[crm_push] FIREBASE_SERVICE_ACCOUNT_JSON parse failed:", e.message); _sa = null; }
  return _sa;
}

let _access = { token: null, exp: 0 };
async function accessToken() {
  if (_access.token && Date.now() < _access.exp - 60_000) return _access.token;
  const sa = serviceAccount();
  if (!sa) throw new Error("Firebase not configured");
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  });
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + sig }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("token exchange failed: " + (j.error_description || j.error || r.status));
  _access = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return _access.token;
}

function getTokens() { return readJson(TOKENS_FILE, []); }

// A stalled connection used to leave a push hanging with nothing logged, so
// each try is capped at 10s and retried once. Every result is logged (kind,
// device, Google's message id -- never the text itself) so "I didn't get a
// notification" can be checked against what was actually sent.
async function sendOne(token, payload, kind = "other") {
  let res;
  for (let i = 0; i < 2; i++) {
    try { res = await sendOnce(token, payload); }
    catch (e) { res = { ok: false, retry: true, error: e.message }; }
    if (res.ok || !res.retry) break;
  }
  const line = `[crm_push] ${kind} contact=${payload.data?.contactId || "-"} device=${token.slice(0, 6)}`;
  if (res.ok) console.log(`${line} sent ${res.id}`);
  else console.error(`${line} FAILED ${res.error}`);
  return res;
}
async function sendOnce(token, { title, body, data }) {
  const sa = serviceAccount();
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: "Bearer " + await accessToken(), "Content-Type": "application/json" },
    body: JSON.stringify({ message: {
      token, notification: { title, body }, data,
      // high priority + explicit sound: a normal-priority message can be
      // deferred/silenced by Doze on a backgrounded app.
      android: { priority: "high", notification: { channel_id: "pra_messages", sound: "default", visibility: "private", color: "#009BFF", tag: data.contactId || undefined } },
    } }),
  });
  if (r.ok) return { ok: true, id: String((await r.json().catch(() => ({}))).name || "").split("/").pop() };
  const j = await r.json().catch(() => ({}));
  const code = j?.error?.details?.find?.(d => d.errorCode)?.errorCode || j?.error?.status;
  const msg = j?.error?.message || String(r.status);
  // Only a token FCM says is gone/invalid gets pruned -- not a payload error.
  return { ok: false, retry: r.status >= 500 || r.status === 429, dead: r.status === 404 || code === "UNREGISTERED" || (code === "INVALID_ARGUMENT" && /registration token/i.test(msg)), error: msg };
}

// One push to every device a single staff user registered (e.g. "your text
// to X failed"). Never throws.
export async function pushToUser(userId, payload) {
  try {
    const targets = getTokens().filter(t => t.userId === userId);
    if (!targets.length || !serviceAccount()) return;
    const dead = [];
    await Promise.all(targets.map(async t => {
      const res = await sendOne(t.token, payload).catch(e => ({ ok: false, error: e.message }));
      if (!res.ok) { console.error("[crm_push] send failed for user", t.userId, res.error); if (res.dead) dead.push(t.token); }
    }));
    if (dead.length) writeJson(TOKENS_FILE, getTokens().filter(t => !dead.includes(t.token)));
  } catch (e) {
    console.error("[crm_push] pushToUser failed:", e.message);
  }
}

// New payments (financials_db.upsertPayments) -> every device registered by
// an admin/superuser. Up to 5 go out one by one; a bigger batch is one summary.
// Never throws.
const money = (n, cur) => {
  const v = Math.abs(Number(n) || 0);
  const s = v.toLocaleString("en-US", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 });
  return !cur || cur === "USD" ? "$" + s : `${s} ${cur}`;
};
const PROVIDER = { paypal: "PayPal", wise: "Wise", kurv: "Kurv", bank: "Bank", swipesimple: "SwipeSimple" };
// Every device registered by an admin/superuser (Lee, Alexis). Never throws.
export async function pushToStaff(payloads) {
  try {
    if (!payloads?.length || !serviceAccount()) return;
    const staff = new Set(readJson("crm_users.json", []).filter(u => !u.archived && (u.role === "admin" || u.role === "superuser")).map(u => u.id));
    const targets = getTokens().filter(t => staff.has(t.userId));
    if (!targets.length) return;
    const dead = [];
    for (const payload of payloads) {
      await Promise.all(targets.map(async t => {
        const res = await sendOne(t.token, payload).catch(e => ({ ok: false, error: e.message }));
        if (!res.ok) { console.error("[crm_push] staff push failed for user", t.userId, res.error); if (res.dead) dead.push(t.token); }
      }));
    }
    if (dead.length) writeJson(TOKENS_FILE, getTokens().filter(t => !dead.includes(t.token)));
  } catch (e) {
    console.error("[crm_push] pushToStaff failed:", e.message);
  }
}
// A low-ticket checkout payment -> its order (by PayPal capture or order id):
// buyer name, add-ons and contact. The order is marked paid by the capture
// call, which usually lands just before PayPal's own notice; one 6s retry
// covers the other order.
const LOW_TICKET_ORDER_FILES = ["crm_challenge_orders.json", "crm_jsk_orders.json", "crm_hca_orders.json", "crm_bsp_orders.json", "crm_ss_orders.json"];
function findOrder(r) {
  const orderId = r.raw?.orderId || null;
  for (const f of LOW_TICKET_ORDER_FILES) {
    const o = readJson(f, []).findLast?.(o => (o.captureId && o.captureId === r.txnId) || (orderId && o.paypalOrderId === orderId));
    if (o) return o;
  }
  return null;
}
// Paid through the Enroll popup (card typed in, or a PayPal/Kurv link): that
// record already knows the contact. Without this a renewal's push had nobody
// attached and a tap opened Financials instead of their chat (2026-12-26).
const findEnrollPayment = (r) => readJson("crm_enroll_payments.json", []).findLast?.(x => r.txnId && (x.captureId === r.txnId || String(x.kurvPaymentId || "") === String(r.txnId))) || null;
async function describePayment(r) {
  let o = r.provider === "paypal" ? findOrder(r) : null;
  if (!o && r.provider === "paypal" && /Protocol|Foundation|Jump Start|Master Session|Strength|Powerbatics/i.test(r.description || "")) {
    await new Promise(ok => setTimeout(ok, 6000));
    o = findOrder(r);
  }
  const enroll = o ? null : findEnrollPayment(r);
  const name = r.payerName || (o ? [o.first, o.last].filter(Boolean).join(" ") : "");
  const addOns = (o?.lines || []).map(l => l.name).filter(Boolean);
  const what = [r.description, addOns.length ? "+ " + addOns.join(", ") : ""].filter(Boolean).join(" ");
  // Most orders/payments carry no contact id: find the contact by the
  // buyer's email/phone so a tap opens their chat, not the Inbox list.
  let contactId = o?.contactId || enroll?.contactId || "";
  if (!contactId) {
    try {
      const { findContactMatchDb } = await import("./contacts_db.js");
      contactId = findContactMatchDb(o?.email || r.payerEmail, o?.phone)?.id || (r.payerEmail && o?.email && o.email !== r.payerEmail ? findContactMatchDb(r.payerEmail)?.id : "") || "";
    } catch { contactId = ""; }
  }
  return { name, what, contactId };
}
export async function pushNewPayments(rows) {
  try {
    if (!rows?.length || !serviceAccount()) return;
    if (rows.length <= 5) rows = await Promise.all(rows.map(async r => ({ ...r, _d: await describePayment(r).catch(() => ({ name: r.payerName || "", what: r.description || "", contactId: "" })) })));
    const payloads = rows.length <= 5
      ? rows.map(r => {
          const usd = r.currency !== "USD" && r.amountUsd != null ? ` (${money(r.amountUsd)})` : "";
          return {
            title: `${money(r.amount, r.currency)}${usd} payment${r._d.name ? " from " + r._d.name : ""}`,
            body: [r._d.what, PROVIDER[r.provider] || r.provider].filter(Boolean).join(" · ").slice(0, 180),
            data: { contactId: String(r._d.contactId || ""), paymentId: String(r.id) },
          };
        })
      : [{ title: `${rows.length} new payments`, body: `${money(rows.reduce((s, r) => s + Number(r.amountUsd ?? r.amount ?? 0), 0))} total`, data: { contactId: "" } }];
    await pushToStaff(payloads);
  } catch (e) {
    console.error("[crm_push] pushNewPayments failed:", e.message);
  }
}

// Refund talk from a low-ticket buyer stays off phones unless the switch in
// Coach Michael's tab (Phone notifications) is on. While he has the
// case the chat stays quiet in the Inbox too (refund_agent_backend.js placeInInbox). Enrolled students always buzz.
function refundPushOff(contact, text) {
  try {
    if (!contact?.id || contact.status === "ENROLLED") return false;
    const agent = readJson("crm_ai_agents.json", []).find(a => a.kind === "refund");
    if (!agent || agent.refundConfig?.notify?.messages !== false) return false;
    if (refundAgentOwns(contact.id)) return true;
    if (!/refund|money back/i.test(String(text || ""))) return false;
    const email = String(contact.email || "").toLowerCase();
    return LOW_TICKET_ORDER_FILES.some(f => readJson(f, []).some(o => ["paid", "refunded"].includes(o.status) && (o.contactId === contact.id || (email && String(o.email || "").toLowerCase() === email))));
  } catch (e) { console.error("[crm_push] refund check failed:", e.message); return false; }
}

// Stops, unsubs, blacklist trigger words and blacklisted contacts stay off
// phones (Settings > Opt Out > Phone Notifications). Lazy import: compliance
// reaches this module through message_log -> failed_sends.
async function optOutMuted(contact, text, channel) {
  try {
    const off = (await import("./compliance_backend.js")).optOutPushOff(contact, text, channel);
    if (off) console.log(`[crm_push] ${channel} contact=${contact?.id || "-"} not sent: stop/unsub/blacklist`);
    return off;
  } catch (e) { console.error("[crm_push] opt-out check failed:", e.message); return false; }
}

// Fire-and-forget from processTwilioInboundMessage. Never throws.
export async function pushInboundSms({ contact, from, body }) {
  try {
    const targets = getTokens();
    if (!targets.length || !serviceAccount() || refundPushOff(contact, body)) return;
    if (await optOutMuted(contact, body, "sms")) return;
    const name = contact ? [contact.first, contact.last].filter(Boolean).join(" ") || contact.phone || from : from;
    const payload = {
      title: name || "New text",
      body: String(body || "").slice(0, 180) || "(no text)",
      data: { contactId: contact?.id ? String(contact.id) : "", phone: String(from || "") }, // "from" is reserved by FCM
    };
    const dead = [];
    await Promise.all(targets.map(async t => {
      const res = await sendOne(t.token, payload, "sms").catch(e => ({ ok: false, error: e.message }));
      if (!res.ok) {
        console.error("[crm_push] send failed for user", t.userId, res.error);
        if (res.dead) dead.push(t.token);
      }
    }));
    if (dead.length) writeJson(TOKENS_FILE, getTokens().filter(t => !dead.includes(t.token)));
  } catch (e) {
    console.error("[crm_push] pushInboundSms failed:", e.message);
  }
}

// Fire-and-forget from gmail_backend.js's processGmailMessage, for a reply
// from a known contact. Gmail reconciliation can find a message hours late,
// so anything older than 30 min is skipped instead of buzzing phones with
// stale mail. Never throws.
// Just what they wrote, like a text: no quoted thread ("On Mon, Dec 7 ...
// wrote:"), forwarded header or "Sent from my iPhone" signature.
const CUTS = [
  /\bOn (Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? /i,
  /\bOn (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d/i,
  /\bOn \d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}/i,
  /-{2,}\s*(Original|Forwarded) message/i,
  /\bFrom: .{1,120}?\b(Sent|Date): /i,
  /\bSent from (my|AOL|Yahoo|Mail|Outlook)\b/i,
  /\bSent via\b/i,
  /\bGet Outlook for\b/i,
  /(^|\s)>\s/,
];
export function cleanEmailReply(text) {
  const t = String(text || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  let cut = t.length;
  for (const re of CUTS) { const m = t.match(re); if (m && m.index < cut) cut = m.index; }
  return t.slice(0, cut).trim();
}

// The person a staff notice (GYM APP / ONLINE BOOKING ...) is about: their own
// Email / Phone lines in the notice. Never our own addresses (footer, sender).
export function leadFromStaffNote(text) {
  const t = String(text || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/g, "&").replace(/&#43;/g, "+").replace(/\s+/g, " ");
  const email = (t.match(/[\w.+'-]+@[\w-]+(?:\.[\w-]+)+/g) || []).find(e => !/@pacificrimathletics\.com$/i.test(e)) || "";
  // LEAD notices have no "Phone" label: the number sits before the ad lines.
  const PH = "(\\+?[\\d(][\\d ().-]{8,17}\\d)";
  const phone = (t.match(new RegExp("\\bPhone\\s+" + PH)) || t.split(/Meta Ads Click|Google Ads Click/)[0].match(new RegExp(PH)))?.[1] || "";
  return { email: email.toLowerCase(), phone };
}
export async function pushInboundEmail({ contact, from, subject, body, fullBody, typed, createdAt }) {
  try {
    if (createdAt && Date.now() - new Date(createdAt).getTime() > 30 * 60_000) return;
    const targets = getTokens();
    if (!targets.length || !serviceAccount()) return;
    // Staff notification emails the flows send (ONLINE LEAD / GYM BOOKING /
    // GYM APP ...). Online opt-ins don't buzz phones (Lee 2026-12-08); the
    // rest show their subject as the title.
    const subj = String(subject || "").trim();
    const staffNote = /^(ONLINE|GYM)( STAFF)? (LEAD|APP|APPLICATION|BOOKING)\b/i.test(subj);
    if (/^ONLINE LEAD\b/i.test(subj)) return;
    // A staff notice is sent from lee@, so its sender's contact is never who it's
    // about: a tap opened a contact that no longer exists, i.e. the Inbox list
    // (Lee, 2026-12-18). Tap = the lead's own chat.
    if (staffNote) {
      contact = null;
      try {
        const lead = leadFromStaffNote(fullBody || body);
        const { findContactMatchDb } = await import("./contacts_db.js");
        if (lead.email || lead.phone) contact = findContactMatchDb(lead.email) || findContactMatchDb("", lead.phone);
      } catch (e) { console.error("[crm_push] staff notice lead lookup failed:", e.message); }
    }
    if (!staffNote && refundPushOff(contact, `${subj} ${cleanEmailReply(body)}`)) return;
    if (!staffNote && await optOutMuted(contact, typed ?? cleanEmailReply(body), "email")) return;
    const name = contact ? [contact.first, contact.last].filter(Boolean).join(" ") || contact.email || from : from;
    const payload = {
      title: staffNote ? subj : (name || "New email"),
      body: (cleanEmailReply(body) || "(no text)").slice(0, 180),
      // open: a booking notice's tap lands on the booking in their thread
      // (crm-nav.js -> inbox.html), not at the bottom of it.
      data: { contactId: contact?.id ? String(contact.id) : "", channel: "email", ...(staffNote && /^(ONLINE|GYM)( STAFF)? BOOKING\b/i.test(subj) ? { open: "booking" } : {}) },
    };
    const dead = [];
    await Promise.all(targets.map(async t => {
      const res = await sendOne(t.token, payload, "email").catch(e => ({ ok: false, error: e.message }));
      if (!res.ok) { console.error("[crm_push] email send failed for user", t.userId, res.error); if (res.dead) dead.push(t.token); }
    }));
    if (dead.length) writeJson(TOKENS_FILE, getTokens().filter(t => !dead.includes(t.token)));
  } catch (e) {
    console.error("[crm_push] pushInboundEmail failed:", e.message);
  }
}

export async function handlePushRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/push/")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/push/register" && req.method === "POST") {
    const { token, platform } = await readJsonBody(req);
    if (!token || typeof token !== "string") return sendJson(res, 400, { error: "token is required" });
    const rest = getTokens().filter(t => t.token !== token);
    rest.push({ token, platform: platform || "android", userId: me.id, userName: [me.first, me.last].filter(Boolean).join(" "), createdAt: new Date().toISOString() });
    writeJson(TOKENS_FILE, rest);
    return sendJson(res, 200, { ok: true, configured: !!serviceAccount() });
  }
  if (p === "/api/push/unregister" && req.method === "POST") {
    const { token } = await readJsonBody(req);
    writeJson(TOKENS_FILE, getTokens().filter(t => t.token !== token));
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/api/push/status" && req.method === "GET") {
    const token = url.searchParams.get("token") || "";
    return sendJson(res, 200, { registered: !!token && getTokens().some(t => t.token === token), configured: !!serviceAccount() });
  }
  if (p === "/api/push/test" && req.method === "POST") {
    const mine = getTokens().filter(t => t.userId === me.id);
    if (!serviceAccount()) return sendJson(res, 500, { error: "Firebase not configured" });
    const results = await Promise.all(mine.map(t => sendOne(t.token, { title: "PRA Inbox", body: "Notifications are on.", data: { contactId: "" } }).catch(e => ({ ok: false, error: e.message }))));
    return sendJson(res, 200, { sent: results.filter(r => r.ok).length, results });
  }
  return false;
}
