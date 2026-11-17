// Every column the extension can show. m = one row's numbers from the CRM
// (/api/reporting/ext-columns): spend/impressions/clicks/linkClicks from the
// ad platform; leads, emailsOnline, emailsGym, bookings, applications, calls,
// enrollments, revenue, cash, customers, buyers, frontRevenue, bumpBuyers,
// refunds from the CRM. Which columns show is set in the CRM (Reporting ->
// Ad Columns); keep these keys in step with ext_columns_settings.js CATALOG. drill = which contact
// list a click on the number opens.
const div = (a, b) => (b ? a / b : null);
window.PRA_COLUMNS = [
  { k: "leads", label: "Leads", tip: "Opt-ins (ONLINE EMAIL + GYM EMAIL)", fmt: "n", get: m => m.leads, drill: "leads" },
  { k: "emailsOnline", label: "Online opt-ins", fmt: "n", get: m => m.emailsOnline, drill: "leads" },
  { k: "emailsGym", label: "Gym opt-ins", fmt: "n", get: m => m.emailsGym, drill: "leads" },
  { k: "cpl", label: "Cost / lead", fmt: "$", get: m => div(m.spend, m.leads) },
  { k: "calls", label: "Calls", tip: "Online bookings + gym applications", fmt: "n", get: m => m.calls, drill: "calls" },
  { k: "bookings", label: "Online bookings", fmt: "n", get: m => m.bookings, drill: "calls" },
  { k: "applications", label: "Gym apps", fmt: "n", get: m => m.applications, drill: "calls" },
  { k: "cpcall", label: "Cost / call", fmt: "$", get: m => div(m.spend, m.calls) },
  { k: "enrollments", label: "Enrolled", tip: "CALLS TRACKING rows marked Enrolled, by Date Of Enrollment", fmt: "n", get: m => m.enrollments, drill: "enrollments" },
  { k: "cpe", label: "Cost / enroll", fmt: "$", get: m => div(m.spend, m.enrollments) },
  { k: "revenue", label: "Revenue", tip: "Amount Paid on those enrollments (CALLS TRACKING)", fmt: "$", get: m => m.revenue, drill: "enrollments" },
  { k: "cash", label: "Cash collected", tip: "Processor payments in range (Financials)", fmt: "$", get: m => m.cash, drill: "cash" },
  { k: "customers", label: "Paying customers", fmt: "n", get: m => m.customers, drill: "cash" },
  { k: "roas", label: "ROAS", tip: "Revenue / spend", fmt: "x", get: m => div(m.revenue, m.spend) },
  { k: "cashRoas", label: "Cash ROAS", fmt: "x", get: m => div(m.cash, m.spend) },
  { k: "profit", label: "Profit", tip: "Revenue - spend", fmt: "$", get: m => m.revenue - m.spend },
  { k: "roi", label: "ROI", tip: "(Revenue - spend) / spend", fmt: "%", get: m => div(m.revenue - m.spend, m.spend) },
  { k: "leadToCall", label: "Lead → call", fmt: "%", get: m => div(m.calls, m.leads) },
  { k: "callToClose", label: "Close rate", tip: "Enrollments / calls", fmt: "%", get: m => div(m.enrollments, m.calls) },
  { k: "clickToLead", label: "Click → lead", tip: "Leads / link clicks", fmt: "%", get: m => div(m.leads, m.linkClicks) },
  { k: "spend", label: "Spend", tip: "Spend as the CRM pulled it from the platform", fmt: "$", get: m => m.spend },
  // Low-ticket funnel (Handstand Protocol orders, credited to the ad in each order's checkout link)
  { k: "buyers", label: "Buyers", tip: "Paid protocol orders (refunds left out)", fmt: "n", get: m => m.buyers, drill: "buyers" },
  { k: "cpb", label: "Cost / buyer", tip: "Spend / buyers", fmt: "$", get: m => div(m.spend, m.buyers) },
  { k: "frontRevenue", label: "Front-end $", tip: "Order totals incl. add-ons", fmt: "$", get: m => m.frontRevenue, drill: "buyers" },
  { k: "aov", label: "Avg order", tip: "Front-end $ / buyers", fmt: "$", get: m => div(m.frontRevenue, m.buyers) },
  { k: "bumpRate", label: "Add-on %", tip: "Buyers who took an add-on", fmt: "%", get: m => div(m.bumpBuyers, m.buyers) },
  { k: "netCpb", label: "Net cost / buyer", tip: "(Spend - front-end $) / buyers; negative = front end paid for the ad", fmt: "$", get: m => div(m.spend - m.frontRevenue, m.buyers), lowGood: true },
  { k: "frontRoas", label: "Front-end ROAS", tip: "Front-end $ / spend", fmt: "x", get: m => div(m.frontRevenue, m.spend) },
  { k: "clickToBuy", label: "Click → buy", tip: "Buyers / link clicks", fmt: "%", get: m => div(m.buyers, m.linkClicks) },
  { k: "buyerToCall", label: "Buyer → call", tip: "Calls / buyers", fmt: "%", get: m => div(m.calls, m.buyers) },
  { k: "refunds", label: "Refunds", tip: "Protocol orders refunded", fmt: "n", get: m => m.refunds },
  // Whole funnel
  { k: "totalRevenue", label: "Total revenue", tip: "Front-end $ + coaching revenue", fmt: "$", get: m => m.frontRevenue + m.revenue },
  { k: "totalRoas", label: "Total ROAS", tip: "(Front-end $ + coaching revenue) / spend", fmt: "x", get: m => div(m.frontRevenue + m.revenue, m.spend) },
  { k: "totalProfit", label: "Total profit", tip: "Front-end $ + coaching revenue - spend", fmt: "$", get: m => m.frontRevenue + m.revenue - m.spend },
];
window.PRA_DEFAULT_COLS = ["leads", "cpl", "calls", "cpcall", "enrollments", "revenue", "roas"];
window.PRA_FMT = (fmt, v) => {
  if (v == null || !Number.isFinite(v)) return "—";
  if (fmt === "$") return (v < 0 ? "-$" : "$") + (v === 0 ? "0" : Math.abs(v) >= 1000 ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(2));
  if (fmt === "x") return v.toFixed(2) + "x";
  if (fmt === "%") return (v * 100).toFixed(v < 0.1 ? 1 : 0) + "%";
  return Math.round(v).toLocaleString("en-US");
};
