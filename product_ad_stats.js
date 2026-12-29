// Ad numbers per product for the Products page (Lee, 2026-12-18): ad spend,
// leads, $/lead, sales, $/sale, bookings, $/booking, revenue, ROAS, then SAR
// (sales after refunds), $/SAR, SAR ROAS. Sales + revenue count every sale,
// refunded later or not. Leads, bookings and revenue add up the sources ticked in
// Reporting -> Ad Columns, so coaching enrollments count here too and SAR ROAS is
// the ROAS shown in Ads Manager (Lee, 2026-12-29).
//
// Same numbers as the black columns in Ads Manager: the extColumns report
// (ext_columns_backend.js), run in the report worker's own process and reused
// for 35 minutes, so opening the page never slows the CRM down and Meta is
// only asked when someone looks. A campaign belongs to a product by its name.
import { runReportJob } from "./report_worker_client.js";
import { readJson, writeJson } from "./auth_backend.js";
import { SOURCES, getExtColumnsConfig } from "./ext_columns_settings.js";

const FIRST_SALE_DAY = "2026-11-16"; // the first protocol went on sale
// First match wins: "PROTOCOL HANDSTAND GYM" is the Anchorage protocol, not the online one.
const CAMPAIGN_RULES = [
  ["bmss-gym", /MASTER SESSION/i],
  ["jsk6", /FOUNDATION|JUMP START|BODY MASTERY/i],
  ["bsp21", /BODYWEIGHT STRENGTH|STRENGTH PROTOCOL/i],
  ["hc21-gym", /(?=.*HANDSTAND)(?=.*(GYM|ANCHORAGE))/i],
  ["hc21", /HANDSTAND/i],
];
export const skuForCampaign = (name) => (CAMPAIGN_RULES.find(([, rx]) => rx.test(String(name || ""))) || [])[0] || null;

const anchorageDay = (daysAgo = 0) => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Anchorage", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(Date.parse(today + "T00:00:00Z") - daysAgo * 86400000).toISOString().slice(0, 10);
};
const RANGES = {
  today: () => [anchorageDay(0), anchorageDay(0)],
  yesterday: () => [anchorageDay(1), anchorageDay(1)],
  "7d": () => [anchorageDay(6), anchorageDay(0)],
  "30d": () => [anchorageDay(29), anchorageDay(0)],
  all: () => [FIRST_SALE_DAY, anchorageDay(0)],
};

export function rollUp(report) {
  const out = Object.fromEntries(CAMPAIGN_RULES.map(([sku]) => [sku, { spend: 0, leads: 0, sales: 0, bookings: 0, revenue: 0, sar: 0, sarRevenue: 0, campaigns: [] }]));
  const names = report.names?.campaign || {};
  const picked = getExtColumnsConfig().sources;
  const sum = (col, v) => (picked[col] || []).reduce((n, id) => n + (v[SOURCES[id]?.field] || 0), 0);
  for (const [id, v] of Object.entries(report.campaign || {})) {
    const s = out[skuForCampaign(names[id])];
    if (!s) continue;
    s.spend += v.spend; s.leads += sum("leads", v); s.sales += v.allSales; s.bookings += sum("calls", v);
    s.sar += v.buyers;
    const net = sum("revenue", v); // coaching + low ticket after refunds, as in Ads Manager
    s.sarRevenue += net;
    s.revenue += net + (picked.revenue.includes("lowTicketRevenue") ? v.allSalesRevenue - v.frontRevenue : 0);
    s.campaigns.push(names[id]);
  }
  for (const s of Object.values(out)) { s.spend = Math.round(s.spend * 100) / 100; s.revenue = Math.round(s.revenue * 100) / 100; s.sarRevenue = Math.round(s.sarRevenue * 100) / 100; }
  return out;
}

// The last numbers for each date range are kept on disk, so the page shows them
// at once (also right after a deploy) and asks again with live=1 when they are
// older than 35 minutes (Lee, 2026-12-29: the page took 16 seconds).
const SAVED_FILE = "crm_product_ad_stats_v2.json"; // v2: same sources as Ad Columns
const SAVED_FRESH_MS = 35 * 60 * 1000;
export function savedProductAdStats(range) {
  const key = RANGES[range] ? range : "all";
  const hit = readJson(SAVED_FILE, {})[key];
  if (!hit) return null;
  const [start, end] = RANGES[key]();
  // Yesterday's "today" is a different day, not an older copy of it.
  if ((key === "today" || key === "yesterday") && hit.start !== start) return null;
  return { ...hit, stale: hit.end !== end || Date.now() - hit.at > SAVED_FRESH_MS };
}

export async function productAdStats(range) {
  const key = RANGES[range] ? range : "all";
  const [start, end] = RANGES[key]();
  const report = await runReportJob("extColumns", { platform: "meta", model: getExtColumnsConfig().model, start, end });
  if (report.spendError) throw new Error(`Meta: ${report.spendError}`);
  const out = { range: key, start, end, at: Date.now(), products: rollUp(report) };
  try { writeJson(SAVED_FILE, { ...readJson(SAVED_FILE, {}), [key]: out }); } catch (e) { console.error("[product-ad-stats] save:", e.message); }
  return out;
}
