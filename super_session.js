// Anchorage Master Session (2026-12-15, Lee; was the $17 Super Session from
// 2026-12-10): the gym front end. $27 (regular $247) for a 1-on-1, in-person
// session where you experience all 6 Elements of Powerbatics on the apparatus
// at the Training Lab, plus BONUS Home Self-Test (Frog Stand, L Stand, Bridge,
// Dead Hang, on the members page) and BONUS First Vault or Flip. Bump:
// ms_stretch (Middle Splits, Lotus, Bridge), a template bump on the members page.
// Booking is the "3 GYM BOOKING & APPLICATION" calendar (/book/gym-booking-application).
//
// The members page is the PRA app template "Anchorage Master Session" (app
// config productPrograms["bmss-gym"]), rendered on Framer by the app's own
// program-view.js through `/api/ss/program/<token>` (bridge program-view).
// Flows "1 GYM MASTER SESSION / UNFINISHED CHECKOUT / REFUND" (product_* triggers
// pinned to bmss-gym) do the visible work.
// Copy: ~/.claude/skills/cao-intake/bid/gym_copy/master_session/.
//
// Old Super Session orders may carry ss_hc (a linked $0 Handstand Protocol:
// Anchorage order); onRefunded still refunds that linked order.
import { createProductFunnel } from "./product_funnel.js";
import { GYM_HANDSTAND_PROTOCOL } from "./gym_protocol.js";

const GYM_BOOK_URL = "https://www.pacificrimathletics.com/gym-master-session-booking"; // Framer page with the "3 GYM BOOKING & APPLICATION" calendar on it

export const SUPER_SESSION = createProductFunnel({
  sku: "bmss-gym",
  name: "Anchorage Master Session",
  price: 27, anchor: 247,
  bumps: [
    { sku: "ms_stretch", name: "Stretches: Middle Splits, Lotus & Bridge", price: 17, anchor: 17 },
  ],
  bundle: null,
  base: "/gym-master-session",
  api: "/api/ss",
  pagesDir: "super-session",
  filePrefix: "crm_ss",
  field: "superSession",
  checkoutField: "ssCheckoutUrl",
  accessField: "ssAccessUrl",
  tokens: { checkout: "%SS_CHECKOUT_URL%", access: "%SS_ACCESS_URL%" },
  appTemplateName: "Anchorage Master Session",
  appTemplateSku: "bmss-gym",
  bookUrl: "https://www.pacificrimathletics.com/gym-master-session-booking?src=master-session",
  // The sales page lives on Framer; the CRM base URL redirects there.
  salesUrl: "https://www.pacificrimathletics.com/gym-master-session",
  pageVars: () => ({ GYM_BOOK_URL }),
  onRefunded: async order => {
    const linked = GYM_HANDSTAND_PROTOCOL.ordersFor({ email: order.email }).find(o => o.includedWith === order.id && o.status === "paid");
    if (linked) await GYM_HANDSTAND_PROTOCOL.refundOrder(linked.id, order.refundedBy || "Super Session refund", "included");
  },
  backupSubject: "You're in: pick your Master Session time",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. Your Anchorage Master Session is paid for.{{ADDONS}}</p>
<p><a href="${GYM_BOOK_URL}?src=master-session" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Pick My Master Session Time</a></p>
<p>Then take your Home Self-Test before you come in: <a href="%SS_ACCESS_URL%">open my Home Self-Test</a>.</p>
<p>See you in the Lab,<br>Coach Lee</p>`,
});
