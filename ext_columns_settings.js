// Column settings for the PRA Ads Columns Chrome extension, edited in
// Reporting -> Ad Columns and read by the extension on every Ads Manager /
// Google Ads page load. Settings are "views": a named, ordered column list,
// optionally auto-picked when the campaign you have selected matches a name
// rule (e.g. "HANDSTAND" -> the low-ticket funnel view). The default view is
// used when nothing matches or nothing is selected.
//
// CATALOG is the list the settings page offers. The extension's own
// chrome-ext/columns.js holds the matching formulas -- keep the keys in step.
import { readJson, writeJson, sendJson, readJsonBody } from "./auth_backend.js";

export const EXT_COLUMNS_SETTINGS_FILE = "crm_ext_columns_settings.json";

export const CATALOG = [
  { group: "Leads & calls", cols: [
    { k: "leads", label: "Leads", tip: "Opt-ins (ONLINE LEAD + GYM LEAD flows)" },
    { k: "emailsOnline", label: "Online opt-ins", tip: "ONLINE LEAD flow runs" },
    { k: "emailsGym", label: "Gym opt-ins", tip: "GYM LEAD flow runs" },
    { k: "cpl", label: "Cost / lead", tip: "Spend / leads" },
    { k: "calls", label: "Calls", tip: "Online bookings + gym applications" },
    { k: "bookings", label: "Online bookings", tip: "ONLINE BOOKING flow runs (cancelled ones left out)" },
    { k: "applications", label: "Gym apps", tip: "GYM APPLICATION flow runs" },
    { k: "cpcall", label: "Cost / call", tip: "Spend / calls" },
  ] },
  { group: "Low-ticket funnel (Handstand Protocol)", cols: [
    { k: "buyers", label: "Buyers", tip: "Paid protocol orders, credited to the ad in that order's checkout link (refunds left out)" },
    { k: "cpb", label: "Cost / buyer", tip: "Spend / buyers (Gavin's target: $30-60)" },
    { k: "frontRevenue", label: "Front-end $", tip: "Order totals including add-ons, refunded orders left out" },
    { k: "aov", label: "Avg order", tip: "Front-end $ / buyers (target: $50-100+)" },
    { k: "bumpRate", label: "Add-on %", tip: "Buyers who took at least one add-on (target: 40%)" },
    { k: "netCpb", label: "Net cost / buyer", tip: "(Spend - front-end $) / buyers. Negative = the front end paid for the ad (target: under $10-20)" },
    { k: "frontRoas", label: "Front-end ROAS", tip: "Front-end $ / spend" },
    { k: "clickToBuy", label: "Click → buy", tip: "Buyers / link clicks" },
    { k: "buyerToCall", label: "Buyer → call", tip: "Calls / buyers" },
    { k: "refunds", label: "Refunds", tip: "Protocol orders refunded, by purchase date" },
  ] },
  { group: "Coaching sales", cols: [
    { k: "enrollments", label: "Enrolled", tip: "CALLS TRACKING rows marked Enrolled, by Date Of Enrollment" },
    { k: "cpe", label: "Cost / enroll", tip: "Spend / enrollments" },
    { k: "revenue", label: "Revenue", tip: "Amount Paid on those enrollments (CALLS TRACKING)" },
    { k: "roas", label: "ROAS", tip: "Coaching revenue / spend" },
    { k: "profit", label: "Profit", tip: "Coaching revenue - spend" },
    { k: "roi", label: "ROI", tip: "(Coaching revenue - spend) / spend" },
    { k: "leadToCall", label: "Lead → call", tip: "Calls / leads" },
    { k: "callToClose", label: "Close rate", tip: "Enrollments / calls" },
  ] },
  { group: "Whole funnel", cols: [
    { k: "totalRevenue", label: "Total revenue", tip: "Front-end $ + coaching revenue" },
    { k: "totalRoas", label: "Total ROAS", tip: "(Front-end $ + coaching revenue) / spend" },
    { k: "totalProfit", label: "Total profit", tip: "Front-end $ + coaching revenue - spend" },
  ] },
  { group: "Cash & platform", cols: [
    { k: "cash", label: "Cash collected", tip: "Processor payments in range (Financials)" },
    { k: "customers", label: "Paying customers", tip: "Contacts with a processor payment in range" },
    { k: "cashRoas", label: "Cash ROAS", tip: "Cash collected / spend" },
    { k: "clickToLead", label: "Click → lead", tip: "Leads / link clicks" },
    { k: "spend", label: "Spend", tip: "Spend as the CRM pulled it from the platform" },
  ] },
];
const ALL_KEYS = new Set(CATALOG.flatMap(g => g.cols.map(c => c.k)));

export const DEFAULT_SETTINGS = {
  model: "first",
  defaultView: "handstand",
  views: [
    { id: "handstand", name: "Handstand $17 funnel", match: "HANDSTAND", cols: ["buyers", "cpb", "frontRevenue", "aov", "bumpRate", "netCpb", "calls", "totalRoas"] },
    { id: "coaching", name: "Coaching funnel", match: "", cols: ["leads", "cpl", "calls", "cpcall", "enrollments", "revenue", "roas"] },
  ],
};

function clean(s) {
  const views = (Array.isArray(s?.views) ? s.views : []).slice(0, 20).map((v, i) => ({
    id: String(v?.id || `v${Date.now().toString(36)}${i}`).replace(/[^\w-]/g, "").slice(0, 40) || `v${i}`,
    name: String(v?.name || "Untitled view").trim().slice(0, 60) || "Untitled view",
    match: String(v?.match || "").trim().slice(0, 200),
    cols: [...new Set((Array.isArray(v?.cols) ? v.cols : []).map(String).filter(k => ALL_KEYS.has(k)))].slice(0, 20),
  })).filter(v => v.cols.length);
  if (!views.length) return structuredClone(DEFAULT_SETTINGS);
  const ids = new Set(views.map(v => v.id));
  if (ids.size !== views.length) views.forEach((v, i) => { v.id = `${v.id}_${i}`; });
  return {
    model: s?.model === "last" ? "last" : "first",
    defaultView: views.some(v => v.id === s?.defaultView) ? s.defaultView : views[0].id,
    views,
  };
}

export function getExtColumnsSettings() {
  const s = readJson(EXT_COLUMNS_SETTINGS_FILE, null);
  return s ? clean(s) : structuredClone(DEFAULT_SETTINGS);
}

// GET/PUT /api/reporting/ext-columns/settings (caller has already checked login).
export async function handleExtColumnsSettings(req, res) {
  if (req.method === "GET") return sendJson(res, 200, { ...getExtColumnsSettings(), catalog: CATALOG, defaults: DEFAULT_SETTINGS });
  if (req.method === "PUT") {
    const body = await readJsonBody(req);
    if (!Array.isArray(body?.views) || !body.views.length) return sendJson(res, 400, { error: "Need at least one view" });
    const next = clean(body);
    writeJson(EXT_COLUMNS_SETTINGS_FILE, { ...next, updatedAt: new Date().toISOString() });
    return sendJson(res, 200, { ...next, catalog: CATALOG, defaults: DEFAULT_SETTINGS });
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}
