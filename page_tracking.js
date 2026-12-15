// Sterile, first-party tracking on the pages the CRM serves itself (Lee,
// 2026-12-15: "why is site wide not turned on?"). The Framer site already
// loads /track.js; the CRM's own sales, checkout, welcome and members pages
// didn't, so nobody could see whether a buyer ever opened their protocol.
// Only our own track.js (page visits on our server) -- no third-party code.
const TAG = '<script src="/track.js" async></script>';
export function withTrackJs(html) {
  if (/\/track\.js/.test(html)) return html;
  return html.includes("</head>") ? html.replace("</head>", `${TAG}\n</head>`) : html + TAG;
}

// One "open" per visit: reloads within 30 minutes count as the same open.
const OPEN_GAP_MS = 30 * 60000;
// Stamps the order each time its members page loads the protocol.
export function noteProtocolOpen(order, saveOrder, day) {
  try {
    const now = new Date(), last = Date.parse(order.lastOpenedAt || 0) || 0;
    if (now - last < 60000 && order.lastOpenedDay === day) return; // a quick refresh: nothing new
    if (now - last >= OPEN_GAP_MS) order.opens = (order.opens || 0) + 1;
    order.firstOpenedAt = order.firstOpenedAt || now.toISOString();
    order.lastOpenedAt = now.toISOString();
    if (Number.isFinite(day)) order.lastOpenedDay = day;
    saveOrder(order);
  } catch (e) { console.error("[protocol tracking] open:", e.message); }
}
// A day the buyer actually opened on the members page (beacon from access.html).
export function noteProtocolDay(order, saveOrder, day) {
  day = Math.round(Number(day));
  if (!(day >= 0 && day <= 400) || !order) return;
  try {
    const seen = new Set(order.daysOpened || []);
    order.lastDayOpenedAt = new Date().toISOString();
    if (!seen.has(day)) { seen.add(day); order.daysOpened = [...seen].sort((a, b) => a - b); }
    saveOrder(order);
  } catch (e) { console.error("[protocol tracking] day:", e.message); }
}
// Raw body of a sendBeacon (text/plain) or fetch (JSON) call.
export async function readBeaconDay(req) {
  let body = "";
  await new Promise(resolve => { req.on("data", d => { if (body.length < 2000) body += d; }); req.on("end", resolve); req.on("error", resolve); });
  try { return JSON.parse(body || "{}").day; } catch { return null; }
}
// The fields the Products page shows per order.
export function openStats(o) {
  return { opens: o.opens || 0, firstOpenedAt: o.firstOpenedAt || null, lastOpenedAt: o.lastOpenedAt || null, daysOpened: o.daysOpened || [] };
}
