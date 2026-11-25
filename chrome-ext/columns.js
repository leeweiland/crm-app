// Every column the extension can show. Which columns show, their order, their
// names and -- for counting columns -- which data sources they add up all come
// from the CRM (Reporting -> Ad Columns, GET /api/reporting/ext-columns/settings).
// Here: how calculated columns are worked out. B(k) = a counting column's total
// for one row (the sum of the sources ticked for it); m = that row's raw numbers
// from /api/reporting/ext-columns (spend, linkClicks, frontRevenue, bumpBuyers...).
// Keep the keys in step with ext_columns_settings.js COLUMNS.
const div = (a, b) => (b ? a / b : null);
window.PRA_COLUMNS = [
  { k: "leads", fmt: "n", get: (m, B) => B("leads") },
  { k: "cpl", fmt: "$", get: (m, B) => div(m.spend, B("leads")) },
  { k: "calls", fmt: "n", get: (m, B) => B("calls") },
  { k: "cpcall", fmt: "$", get: (m, B) => div(m.spend, B("calls")) },
  { k: "enrollments", fmt: "n", get: (m, B) => B("enrollments") },
  { k: "cpe", fmt: "$", get: (m, B) => div(m.spend, B("enrollments")) },
  { k: "revenue", fmt: "$", get: (m, B) => B("revenue") },
  { k: "roas", fmt: "x", get: (m, B) => div(B("revenue"), m.spend) },
  { k: "profit", fmt: "$", get: (m, B) => B("revenue") - m.spend, sign: "high" },
  { k: "roi", fmt: "%", get: (m, B) => div(B("revenue") - m.spend, m.spend), sign: "high" },
  { k: "buyers", fmt: "n", get: (m, B) => B("buyers") },
  { k: "cpb", fmt: "$", get: (m, B) => div(m.spend, B("buyers")) },
  { k: "netCpb", fmt: "$", get: (m, B) => div(m.spend - B("revenue"), B("buyers")), sign: "low" },
  { k: "aov", fmt: "$", get: (m, B) => div(m.frontRevenue || 0, m.buyers || 0) },
  { k: "bumpRate", fmt: "%", get: (m, B) => div(m.bumpBuyers || 0, m.buyers || 0) },
  { k: "refunds", fmt: "n", get: (m, B) => B("refunds") },
  { k: "cash", fmt: "$", get: (m, B) => B("cash") },
  { k: "customers", fmt: "n", get: (m, B) => B("customers") },
  { k: "cashRoas", fmt: "x", get: (m, B) => div(B("cash"), m.spend) },
  { k: "leadToCall", fmt: "%", get: (m, B) => div(B("calls"), B("leads")) },
  { k: "callToClose", fmt: "%", get: (m, B) => div(B("enrollments"), B("calls")) },
  { k: "clickToLead", fmt: "%", get: (m, B) => div(B("leads"), m.linkClicks) },
  { k: "clickToBuy", fmt: "%", get: (m, B) => div(B("buyers"), m.linkClicks) },
  { k: "buyerToCall", fmt: "%", get: (m, B) => div(B("calls"), B("buyers")) },
  { k: "spend", fmt: "$", get: (m) => m.spend },
];
// Used only until the CRM settings load (or if they can't).
window.PRA_FALLBACK = {
  model: "first",
  cols: ["leads", "cpl", "calls", "cpcall", "enrollments", "revenue", "roas"],
  sources: { leads: ["onlineOptins", "gymOptins"], calls: ["onlineBookings", "gymBookings"], enrollments: ["coachingEnrolled"], revenue: ["coachingRevenue"] },
  labels: {},
  catalog: {
    sources: {
      onlineOptins: { field: "emailsOnline", list: "leads" }, gymOptins: { field: "emailsGym", list: "leads" },
      onlineBookings: { field: "bookings", list: "calls" }, gymBookings: { field: "gymBookings", list: "calls" }, gymApps: { field: "applications", list: "calls" },
      coachingEnrolled: { field: "enrollments", list: "enrollments" }, coachingRevenue: { field: "revenue", list: "enrollments" },
    },
    columns: [
      { k: "leads", label: "Emails", kind: "sum" }, { k: "cpl", label: "Cost / email", kind: "calc" },
      { k: "calls", label: "Calls", kind: "sum" }, { k: "cpcall", label: "Cost / call", kind: "calc" },
      { k: "enrollments", label: "Enrolled", kind: "sum" }, { k: "revenue", label: "Revenue", kind: "sum" }, { k: "roas", label: "ROAS", kind: "calc" },
    ],
  },
};
window.PRA_FMT = (fmt, v) => {
  if (v == null || !Number.isFinite(v)) return "—";
  if (fmt === "$") return (v < 0 ? "-$" : "$") + (v === 0 ? "0" : Math.abs(v) >= 1000 ? Math.round(Math.abs(v)).toLocaleString("en-US") : Math.abs(v).toFixed(2));
  if (fmt === "x") return v.toFixed(2) + "x";
  if (fmt === "%") return (v * 100).toFixed(v < 0.1 ? 1 : 0) + "%";
  return Math.round(v).toLocaleString("en-US");
};
