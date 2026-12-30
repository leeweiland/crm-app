// Column settings for the PRA Ads Columns Chrome extension, edited in
// Reporting -> Ad Columns. One fixed set of columns everywhere (no per-campaign
// views). Each counting column (Leads, Calls, Enrolled, Revenue...) adds up the
// data SOURCES ticked for it -- e.g. Revenue = CALLS TRACKING Amount Paid +
// Handstand Protocol orders. Calculated columns (Cost / lead, ROAS...) follow
// whatever their inputs add up to.
//
// The extension reads SOURCES/COLUMNS from GET .../settings (field = the number
// in each /api/reporting/ext-columns row, list = which contact list a click on
// it opens), so only the calculated formulas live in chrome-ext/columns.js.
import { flowIdsFor } from "./refs.js";
import { readJson, writeJson, sendJson, readJsonBody } from "./auth_backend.js";
import { getAdsSettings } from "./ads_backend.js";
import { getConversionSettings } from "./conversions_backend.js";

const FLOWS_FILE = "crm_flows.json"; // flows_backend.js -- read directly to keep this module import-light

export const EXT_COLUMNS_CONFIG_FILE = "crm_ext_columns_config.json";

export const SOURCES = {
  onlineOptins: { label: "Online opt-ins", desc: "ONLINE LEAD flow runs", field: "emailsOnline", list: "leads" },
  gymOptins: { label: "Gym opt-ins", desc: "GYM LEAD flow runs", field: "emailsGym", list: "leads" },
  checkoutOptins: { label: "Handstand order-form opt-ins", desc: "Step 1 of the $27 order form (name + email), one per person", field: "checkoutLeads", list: "checkoutLeads" },
  lowTicketBuyers: { label: "Handstand Protocol buyers", desc: "Paid $27 orders, refunds left out", field: "buyers", list: "buyers" },
  onlineBookings: { label: "Online calendar bookings", desc: "Bookings on every online CRM calendar (any calendar without \"gym\" in its name), cancelled ones left out", field: "bookings", list: "calls" },
  gymBookings: { label: "Gym calendar bookings", desc: "Bookings on every CRM calendar with \"gym\" in its name, cancelled ones left out", field: "gymBookings", list: "calls" },
  gymApps: { label: "Gym apps", desc: "GYM APPLICATION form submissions (flow runs)", field: "applications", list: "calls" },
  coachingEnrolled: { label: "CALLS TRACKING enrollments", desc: "Rows marked Enrolled, by Date Of Enrollment", field: "enrollments", list: "enrollments" },
  coachingRevenue: { label: "CALLS TRACKING Amount Paid", desc: "Amount Paid on rows marked Enrolled", field: "revenue", list: "enrollments" },
  lowTicketRevenue: { label: "Handstand Protocol orders", desc: "Order totals including add-ons, refunds left out", field: "frontRevenue", list: "buyers" },
  processorCash: { label: "Processor payments (Financials)", desc: "Every PayPal/Wise/card payment in range. Already includes protocol orders and enrollment payments, so don't combine it with those", field: "cash", list: "cash" },
  payingCustomers: { label: "Paying customers (Financials)", desc: "Contacts with a processor payment in range", field: "customers", list: "cash" },
  lowTicketRefunds: { label: "Handstand Protocol refunds", desc: "Orders refunded, by purchase date", field: "refunds", list: "buyers" },
};

// kind "sum": adds up the ticked sources. kind "calc": formula shown as text.
// Every attribution: protocol orders and order-form opt-ins are credited to the
// ad in their own link; everything else to the contact's first/last tracked touch.
export const COLUMNS = [
  { k: "leads", label: "Emails", kind: "sum", sources: ["onlineOptins", "gymOptins", "checkoutOptins", "lowTicketBuyers"] },
  { k: "cpl", label: "Cost / email", kind: "calc", f: ["spend", "÷", "leads"] },
  { k: "calls", label: "Calls", kind: "sum", sources: ["onlineBookings", "gymBookings", "gymApps"] },
  { k: "cpcall", label: "Cost / call", kind: "calc", f: ["spend", "÷", "calls"] },
  { k: "enrollments", label: "Enrolled", kind: "sum", sources: ["coachingEnrolled", "lowTicketBuyers"] },
  { k: "cpe", label: "Cost / enroll", kind: "calc", f: ["spend", "÷", "enrollments"] },
  { k: "revenue", label: "Revenue", kind: "sum", sources: ["coachingRevenue", "lowTicketRevenue", "processorCash"] },
  { k: "roas", label: "ROAS", kind: "calc", f: ["revenue", "÷", "spend"] },
  { k: "profit", label: "Profit", kind: "calc", f: ["revenue", "−", "spend"] },
  { k: "roi", label: "ROI", kind: "calc", f: ["(", "revenue", "−", "spend", ")", "÷", "spend"] },
  { k: "buyers", label: "Low ticket", kind: "sum", sources: ["lowTicketBuyers"] },
  { k: "cpb", label: "Cost / low ticket", kind: "calc", f: ["spend", "÷", "buyers"] },
  { k: "netCpb", label: "Net cost / low ticket", kind: "calc", f: ["(", "spend", "−", "revenue", ")", "÷", "buyers"] },
  { k: "aov", label: "Avg order", kind: "calc", f: ["src:lowTicketRevenue", "÷", "src:lowTicketBuyers"] },
  { k: "bumpRate", label: "Add-on %", kind: "calc", f: ["orders with an add-on", "÷", "src:lowTicketBuyers"] },
  { k: "refunds", label: "Refunds", kind: "sum", sources: ["lowTicketRefunds"] },
  { k: "cash", label: "Cash collected", kind: "sum", sources: ["processorCash"] },
  { k: "customers", label: "Paying customers", kind: "sum", sources: ["payingCustomers"] },
  { k: "cashRoas", label: "Cash ROAS", kind: "calc", f: ["cash", "÷", "spend"] },
  { k: "leadToCall", label: "Email → call", kind: "calc", f: ["calls", "÷", "leads"] },
  { k: "callToClose", label: "Close rate", kind: "calc", f: ["enrollments", "÷", "calls"] },
  { k: "clickToLead", label: "Click → email", kind: "calc", f: ["leads", "÷", "link clicks"] },
  { k: "clickToBuy", label: "Click → low ticket", kind: "calc", f: ["buyers", "÷", "link clicks"] },
  { k: "buyerToCall", label: "Low ticket → call", kind: "calc", f: ["calls", "÷", "buyers"] },
  { k: "spend", label: "Spend", kind: "calc", f: ["spend"] },
];
const COL = Object.fromEntries(COLUMNS.map(c => [c.k, c]));

export const DEFAULT_CONFIG = {
  model: "first",
  cols: ["leads", "cpl", "calls", "cpcall", "buyers", "enrollments", "revenue", "roas"],
  sources: {
    leads: ["onlineOptins", "gymOptins", "checkoutOptins"],
    calls: ["onlineBookings", "gymBookings"],
    enrollments: ["coachingEnrolled"],
    revenue: ["coachingRevenue", "lowTicketRevenue"],
    buyers: ["lowTicketBuyers"],
    refunds: ["lowTicketRefunds"],
    cash: ["processorCash"],
    customers: ["payingCustomers"],
  },
  labels: {},
};

function clean(s) {
  const cols = [...new Set((Array.isArray(s?.cols) ? s.cols : []).map(String).filter(k => COL[k]))].slice(0, 20);
  const sources = {}, labels = {};
  for (const c of COLUMNS) {
    if (c.kind !== "sum") continue;
    const want = Array.isArray(s?.sources?.[c.k]) ? s.sources[c.k] : DEFAULT_CONFIG.sources[c.k] || [];
    sources[c.k] = c.sources.filter(id => want.includes(id));
  }
  for (const [k, v] of Object.entries(s?.labels || {})) {
    const t = String(v || "").trim().slice(0, 24);
    if (COL[k] && t && t !== COL[k].label) labels[k] = t;
  }
  return { model: s?.model === "last" ? "last" : "first", cols: cols.length ? cols : DEFAULT_CONFIG.cols.slice(), sources, labels };
}

export function getExtColumnsConfig() {
  return clean(readJson(EXT_COLUMNS_CONFIG_FILE, null) || DEFAULT_CONFIG);
}

// What each source actually is, as a name + link the settings page shows: the
// exact flow (found the same way the report finds it), the CALLS TRACKING
// sheet, Financials, the ad account.
function sourceLinks() {
  const flows = readJson(FLOWS_FILE, []);
  const byNeedle = (needle) => { const ids = flowIdsFor(needle, flows); return flows.find(f => ids.includes(f.id)); }; // = ads_backend crmEventRuns
  const byTrigger = (type) => flows.find(f => f.active && (f.trigger?.type || f.triggerType) === type && /HANDSTAND/i.test(f.name || ""))
    || flows.find(f => (f.trigger?.type || f.triggerType) === type);
  const flow = (f, fallback) => f ? { name: f.name, url: `/flow-builder.html?id=${encodeURIComponent(f.id)}` } : { name: fallback, url: null };
  let sheet = null;
  try { sheet = getAdsSettings().callsSheetId; } catch { /* not configured */ }
  const calls = { name: "CALLS TRACKING", url: sheet ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheet)}/edit` : null };
  const fin = { name: "Financials", url: "/settings.html?tab=financials" };
  const bought = flow(byTrigger("product_purchased"), "Handstand Protocol purchase");
  let act = "";
  try { act = String(getConversionSettings().metaAdAccountId || "").replace(/^act_/, ""); } catch { /* not configured */ }
  return {
    onlineOptins: flow(byNeedle("ONLINE LEAD"), "ONLINE LEAD"),
    gymOptins: flow(byNeedle("GYM LEAD"), "GYM LEAD"),
    checkoutOptins: flow(byTrigger("product_checkout_abandoned"), "Handstand order form"),
    lowTicketBuyers: bought,
    lowTicketRevenue: bought,
    lowTicketRefunds: flow(byTrigger("product_refunded"), "Handstand Protocol refund"),
    onlineBookings: { name: "Online calendars", url: "/scheduling.html" },
    gymBookings: { name: "Gym calendars", url: "/scheduling.html" },
    gymApps: flow(byNeedle("GYM APPLICATION"), "GYM APPLICATION"),
    coachingEnrolled: calls,
    coachingRevenue: calls,
    processorCash: fin,
    payingCustomers: fin,
    spend: { name: "Spend", url: act ? `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${act}` : null },
  };
}

const payload = (cfg) => {
  let links = {};
  try { links = sourceLinks(); } catch (e) { console.error("[ext-columns] links:", e.message); }
  return { ...cfg, catalog: { sources: SOURCES, columns: COLUMNS, links }, defaults: clean(DEFAULT_CONFIG) };
};

// GET/PUT /api/reporting/ext-columns/settings (caller has already checked login).
export async function handleExtColumnsSettings(req, res) {
  if (req.method === "GET") return sendJson(res, 200, payload(getExtColumnsConfig()));
  if (req.method === "PUT") {
    const body = await readJsonBody(req);
    if (!Array.isArray(body?.cols) || !body.cols.length) return sendJson(res, 400, { error: "Pick at least one column" });
    const next = clean(body);
    writeJson(EXT_COLUMNS_CONFIG_FILE, { ...next, updatedAt: new Date().toISOString() });
    return sendJson(res, 200, payload(next));
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}
