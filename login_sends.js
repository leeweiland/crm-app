// When a buyer's own access link went out to them, for Coach Michael's facts
// (Lee, 2026-12-30: he sends the login over with when it was first sent).
// A send counts only when that order's private link is really in the message.
const ms = v => new Date(v || 0).getTime();
export function loginSends(messages, order, bodyOf) {
  let token = "";
  try { token = [...new URL(order.accessUrl).searchParams.values()].find(v => v.length >= 16) || ""; } catch {}
  if (!token) return [];
  return messages
    .filter(m => m.direction === "outbound" && ["email", "sms"].includes(m.channel) && m.status !== "failed" && ms(m.createdAt) >= ms(order.paidAt) - 60000)
    .filter(m => String(m.body || bodyOf(m) || "").includes(token))
    .sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
    .map(m => {
      const h = m.statusHistory || [];
      // An "open" in the first minute is the mail app loading pictures, not a person.
      const open = h.find(x => x.status === "opened" && !x.inferred && ms(x.at) - ms(m.createdAt) > 60000);
      return { channel: m.channel === "sms" ? "text" : "email", at: m.createdAt, subject: m.channel === "email" ? m.subject || "" : "", openedAt: open?.at || null, bounced: m.status === "bounced" || h.some(x => x.status === "bounced") };
    });
}
// The first few and the latest, one line for the facts.
export function loginSendsLine(sends, date) {
  if (!sends.length) return "";
  const show = sends.length > 4 ? [...sends.slice(0, 3), sends.at(-1)] : sends;
  return `  When we sent them their link: ${show.map(s => `${s.channel} on ${date(s.at)}${s.subject ? `, subject "${s.subject}"` : ""}${s.bounced ? " (bounced, it never arrived)" : s.openedAt ? ` (they opened it ${date(s.openedAt)})` : ""}`).join("; ")}.`;
}
