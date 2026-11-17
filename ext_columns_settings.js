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
import { readJson, writeJson, sendJson, readJsonBody } from "./auth_backend.js";

export const EXT_COLUMNS_CONFIG_FILE = "crm_ext_columns_config.json";

export const SOURCES = {
  onlineOptins: { label: "Online opt-ins", desc: "ONLINE LEAD flow runs", field: "emailsOnline", list: "leads" },
  gymOptins: { label: "Gym opt-ins", desc: "GYM LEAD flow runs", field: "emailsGym", list: "leads" },
  checkoutOptins: { label: "Handstand order-form opt-ins", desc: "Step 1 of the $17 order form (name + email), one per person", field: "checkoutLeads", list: "checkoutLeads" },
  lowTicketBuyers: { label: "Handstand Protocol buyers", desc: "Paid $17 orders, refunds left out", field: "buyers", list: "buyers" },
  onlineBookings: { label: "Online bookings", desc: "ONLINE BOOKING flow runs, cancelled ones left out", field: "bookings", list: "calls" },
  gymApps: { label: "Gym applications", desc: "GYM APPLICATION flow runs", field: "applications", list: "calls" },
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
  { k: "leads", label: "Leads", kind: "sum", sources: ["onlineOptins", "gymOptins", "checkoutOptins", "lowTicketBuyers"] },
  { k: "cpl", label: "Cost / lead", kind: "calc", formula: "Spend ÷ Leads" },
  { k: "calls", label: "Calls", kind: "sum", sources: ["onlineBookings", "gymApps"] },
  { k: "cpcall", label: "Cost / call", kind: "calc", formula: "Spend ÷ Calls" },
  { k: "enrollments", label: "Enrolled", kind: "sum", sources: ["coachingEnrolled", "lowTicketBuyers"] },
  { k: "cpe", label: "Cost / enroll", kind: "calc", formula: "Spend ÷ Enrolled" },
  { k: "revenue", label: "Revenue", kind: "sum", sources: ["coachingRevenue", "lowTicketRevenue", "processorCash"] },
  { k: "roas", label: "ROAS", kind: "calc", formula: "Revenue ÷ Spend" },
  { k: "profit", label: "Profit", kind: "calc", formula: "Revenue − Spend" },
  { k: "roi", label: "ROI", kind: "calc", formula: "(Revenue − Spend) ÷ Spend" },
  { k: "buyers", label: "Buyers", kind: "sum", sources: ["lowTicketBuyers"] },
  { k: "cpb", label: "Cost / buyer", kind: "calc", formula: "Spend ÷ Buyers" },
  { k: "netCpb", label: "Net cost / buyer", kind: "calc", formula: "(Spend − Revenue) ÷ Buyers. Negative means the sales paid for the ad" },
  { k: "aov", label: "Avg order", kind: "calc", formula: "Handstand Protocol orders ÷ Buyers" },
  { k: "bumpRate", label: "Add-on %", kind: "calc", formula: "Buyers who took at least one add-on ÷ Buyers" },
  { k: "refunds", label: "Refunds", kind: "sum", sources: ["lowTicketRefunds"] },
  { k: "cash", label: "Cash collected", kind: "sum", sources: ["processorCash"] },
  { k: "customers", label: "Paying customers", kind: "sum", sources: ["payingCustomers"] },
  { k: "cashRoas", label: "Cash ROAS", kind: "calc", formula: "Cash collected ÷ Spend" },
  { k: "leadToCall", label: "Lead → call", kind: "calc", formula: "Calls ÷ Leads" },
  { k: "callToClose", label: "Close rate", kind: "calc", formula: "Enrolled ÷ Calls" },
  { k: "clickToLead", label: "Click → lead", kind: "calc", formula: "Leads ÷ Link clicks" },
  { k: "clickToBuy", label: "Click → buy", kind: "calc", formula: "Buyers ÷ Link clicks" },
  { k: "buyerToCall", label: "Buyer → call", kind: "calc", formula: "Calls ÷ Buyers" },
  { k: "spend", label: "Spend", kind: "calc", formula: "Spend as the CRM pulled it from the platform" },
];
const COL = Object.fromEntries(COLUMNS.map(c => [c.k, c]));

export const DEFAULT_CONFIG = {
  model: "first",
  cols: ["leads", "cpl", "calls", "cpcall", "buyers", "enrollments", "revenue", "roas"],
  sources: {
    leads: ["onlineOptins", "gymOptins", "checkoutOptins"],
    calls: ["onlineBookings", "gymApps"],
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

const payload = (cfg) => ({ ...cfg, catalog: { sources: SOURCES, columns: COLUMNS }, defaults: clean(DEFAULT_CONFIG) });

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
