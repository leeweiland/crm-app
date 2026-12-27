// Who bought a low-ticket product, and which one (Lee, 2026-12-27): the green
// $ by the name in the Inbox, the $ in booking notices, and {{lowTicket}} in
// flow emails. Only reads the order files; they belong to challenge_backend.js
// and product_funnel.js. Own small file so any worker can use it.
import { readJson, writeJson } from "./auth_backend.js";

const PRODUCTS = [
  { orders: "crm_challenge_orders.json", settings: "crm_hc_settings.json", name: "Online Handstand Protocol" },
  { orders: "crm_jsk_orders.json", settings: "crm_jsk_settings.json", name: "Online Foundation" },
  { orders: "crm_hca_orders.json", settings: "crm_hca_settings.json", name: "Gym Handstand Protocol" },
  { orders: "crm_bsp_orders.json", settings: "crm_bsp_settings.json", name: "Bodyweight Strength Protocol" },
  { orders: "crm_ss_orders.json", settings: "crm_ss_settings.json", name: "Gym Master Session" },
];
const lower = (v) => String(v || "").trim().toLowerCase();
// Last 10 digits; "" for anything shorter. People buy with one email and book
// with another (Danica, 2026-12-27), so the phone counts too.
const phoneKey = (v) => { const d = String(v || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; };

// Real orders only (no test orders). Fully refunded ones come back marked.
function ordersWithProduct() {
  return PRODUCTS.flatMap((p) => {
    const rows = readJson(p.orders, []).filter((o) => !o.test && ["paid", "refunded"].includes(o.status));
    const product = rows.length ? readJson(p.settings, {}).productName || p.name : p.name;
    return rows.map((o) => ({ o, product }));
  });
}
function isTheirs(o, contact) {
  if (o.contactId && o.contactId === contact.id) return true;
  const e = lower(o.email), ph = phoneKey(o.phone);
  return (!!e && [contact.email, ...(contact.altEmails || [])].some((x) => lower(x) === e))
    || (!!ph && [contact.phone, ...(contact.altPhones || [])].some((x) => phoneKey(x) === ph));
}
function purchasesOf(contact) {
  if (!contact) return [];
  return ordersWithProduct()
    .filter(({ o }) => isTheirs(o, contact))
    .sort((a, b) => String(a.o.paidAt || "").localeCompare(String(b.o.paidAt || "")));
}
// The $ means a purchase we still have: a full refund takes it off.
export function boughtLowTicket(contact) {
  return purchasesOf(contact).some(({ o }) => o.status === "paid");
}

// {{lowTicket}}: one line per order, or "No".
export function lowTicketText(contact) {
  const lines = purchasesOf(contact).map(({ o, product }) => {
    const what = [product, ...(o.lines || []).map((l) => l.name).filter(Boolean)].join(" + ");
    const total = Number(o.total) || 0;
    const day = o.paidAt
      ? new Date(o.paidAt).toLocaleDateString("en-US", { timeZone: "America/Anchorage", month: "short", day: "numeric", year: "numeric" })
      : "";
    return [what, total ? "$" + total.toFixed(2) : "", day, o.status === "refunded" ? "REFUNDED" : ""].filter(Boolean).join(" · ");
  });
  return lines.length ? lines.join("\n") : "No";
}

// Inbox rows: adds lowTicket: true to each buyer's row.
export function markLowTicketRows(rows) {
  try {
    const ids = new Set(), emails = new Set(), phones = new Set();
    for (const { o } of ordersWithProduct()) {
      if (o.status !== "paid") continue;
      if (o.contactId) ids.add(o.contactId);
      if (o.email) emails.add(lower(o.email));
      if (phoneKey(o.phone)) phones.add(phoneKey(o.phone));
    }
    const bought = (r) => r.contactId && (ids.has(r.contactId) || emails.has(lower(r.contact?.email)) || phones.has(phoneKey(r.contact?.phone)));
    return rows.map((r) => (bought(r) ? { ...r, lowTicket: true } : r));
  } catch (e) {
    console.error("[low-ticket] inbox rows:", e.message);
    return rows;
  }
}

// ── The $ in a notice's subject ───────────────────────────────────────────
// One switch per flow, shown in the email step, the calendar and the form.
// Kept out of the flow record so an open flow builder can't save over it.
// On by default for booking flows, off for the rest.
const MARK_FILE = "crm_low_ticket_mark.json";
const FIRST_TOKEN = /\{\{\s*(?:contact\.)?first\s*\}\}|\{\{\s*payload\.(?:first[ _]?name|first)\s*\}\}/i;
export function lowTicketMarkOn(flow) {
  const saved = readJson(MARK_FILE, {})[flow.id];
  return saved === undefined ? flow.trigger?.type === "booking_created" : !!saved;
}
export function setLowTicketMark(flowId, on) {
  writeJson(MARK_FILE, { ...readJson(MARK_FILE, {}), [flowId]: !!on });
}
// An email to us (a typed-in address) with the lead's first name in the subject.
function isNotice(step) {
  const c = step.config || {};
  return step.type === "send_email" && !step.skipped && FIRST_TOKEN.test(c.subject || "") && /@/.test(c.to || "") && !/\{\{/.test(c.to || "");
}
export function noticeSubjects(flow) {
  return Object.values(flow.steps || {}).filter(isNotice).map((s) => s.config.subject);
}
// "ONLINE BOOKING {{first}} ..." becomes "ONLINE BOOKING $ {{first}} ..." for a buyer.
export function markSubject(subject, { flow, step, contact }) {
  try {
    if (!isNotice(step) || !lowTicketMarkOn(flow) || !boughtLowTicket(contact)) return subject;
    return subject.replace(FIRST_TOKEN, (m) => "$ " + m);
  } catch (e) {
    console.error("[low-ticket] subject:", e.message);
    return subject;
  }
}
