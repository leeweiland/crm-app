// The 50% refund on a product order, shared by the Handstand Protocol
// (challenge_backend.js) and every other product (product_funnel.js).
// Half the order total goes back through PayPal (a TEST order skips PayPal).
// The order stays "paid": they keep the program and the app. It starts the
// "Product is 1/2 refunded" flows (not "Product is refunded"), and everything
// that happens to the contact is a step in those (Lee, 2026-12-29). A later full refund sends back
// only what's left (PayPal refunds the remainder on an empty body).
import { logMessage } from "./message_log.js";
import { fireFlowTrigger } from "./flows_backend.js";

const money = n => (Math.round(n * 100) / 100).toFixed(2);
export const halfOf = total => Math.round(Number(total || 0) * 50) / 100;
const _busy = new Set();

export async function refundHalf({ orderId, readOrders, saveOrder, publicOrder, paypal, idem, productName, payload, by, via }) {
  const find = () => readOrders().find(o => o.id === orderId);
  let order = find();
  if (!order) return { ok: false, error: "Order not found." };
  if (order.status === "refunded") return { ok: false, error: "This order is already refunded in full." };
  if (order.refundedAmount > 0) return { ok: true, already: true, order: publicOrder(order) };
  if (order.status !== "paid") return { ok: false, error: `Order is ${order.status}, not paid.` };
  const amount = halfOf(order.total);
  if (!(amount > 0)) return { ok: false, error: "Nothing was paid on this order." };
  if (!order.test && !order.captureId) return { ok: false, error: "No PayPal payment on this order to refund." };
  if (_busy.has(orderId)) return { ok: false, error: "This order is already being refunded." };
  _busy.add(orderId);
  try {
    let refund = null;
    if (!order.test) {
      refund = await paypal("POST", `/v2/payments/captures/${encodeURIComponent(order.captureId)}/refund`,
        { amount: { value: money(amount), currency_code: "USD" } }, `${idem}-refund50-${order.id}`);
      if (!["COMPLETED", "PENDING"].includes(refund.status)) return { ok: false, error: `PayPal refund status: ${refund.status}` };
      order = find() || order;
    }
    Object.assign(order, { refundedAmount: amount, halfRefundedAt: new Date().toISOString(), halfRefundedBy: by || null, halfRefundVia: via || null, halfRefundId: refund?.id || null });
    saveOrder(order);
    if (order.contactId) {
      try {
        const lines = [`50% of $${money(order.total)}${order.test ? " (TEST, no payment)" : ""}`, "They keep the program and the app", `Refunded by ${by || "staff"}`];
        logMessage({
          channel: "purchase", direction: "inbound", contactId: order.contactId, sourceType: "refund", sourceId: order.id,
          subject: `Refunded 50%: ${productName}${order.test ? " (TEST)" : ""} $${money(amount)}`,
          body: lines.join("\n"), bodyPreview: lines.join(" · ").slice(0, 200), status: "received",
        });
      } catch (e) { console.error("[refund50] activity log failed:", e.message); }
      try { fireFlowTrigger("product_half_refunded", { contactId: order.contactId, payload: payload(order, { refundedBy: by || "", refundedAmount: money(amount) }) }); }
      catch (e) { console.error("[refund50] product_half_refunded flows failed:", e.message); }
    }
    console.log(`[refund50] ${order.id} $${money(amount)} by ${by || "-"} via ${via || "-"}`);
    return { ok: true, order: publicOrder(find() || order) };
  } catch (e) {
    return { ok: false, error: `PayPal: ${e.message}` };
  } finally { _busy.delete(orderId); }
}
