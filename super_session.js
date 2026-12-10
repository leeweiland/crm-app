// Body Mastery Super Session: Anchorage (2026-12-10, Lee): the gym front end.
// $17 for a 1-on-1, in-person session in all 6 Elements of Powerbatics
// (Foundation, Handbalancing, Ninja Strength, Powermoves, Cirque, Freerun) at
// the Training Lab, plus BONUS 1 Backstage Pass (do real moves on the
// equipment) and BONUS 2 First Flip Unlock (a hand-spotted first Back Flip).
// It replaces The Handstand Protocol: Anchorage (gym_protocol.js) as the gym
// ad offer. Booking is the "3 GYM BOOKING" calendar (/book/gym-session).
//
// The members page is the PRA app template "Body Mastery Super Session:
// Anchorage" (6 moves, 1 per Element, plus the /gym video), mirrored over the
// bridge by sku. Flows "1 GYM SUPER SESSION / UNFINISHED CHECKOUT / REFUND"
// (product_* triggers pinned to bmss-gym) do the visible work.
// Copy: ~/.claude/skills/cao-intake/bid/gym_copy/super_session/.
//
// Bumps: ss_partner (+1 person) and ss_film (session film) are delivered at the
// gym; ss_hc gives a linked $0 Handstand Protocol: Anchorage order (onPaid), which
// runs that product's own flows and is refunded with this order (onRefunded).
import { createProductFunnel } from "./product_funnel.js";
import { GYM_HANDSTAND_PROTOCOL } from "./gym_protocol.js";

const GYM_BOOK_URL = "https://crm-app-production-eb8f.up.railway.app/book/gym-session";

export const SUPER_SESSION = createProductFunnel({
  sku: "bmss-gym",
  name: "Body Mastery Super Session: Anchorage",
  price: 17, anchor: 17,
  bumps: [
    { sku: "ss_partner", name: "Bring A Partner Or Your Kid", price: 17, anchor: 17 },
    { sku: "ss_film", name: "Session Film", price: 9, anchor: 9 },
    { sku: "ss_hc", name: "The 21-Day Handstand Protocol", price: 17, anchor: 17 },
  ],
  bundle: null,
  base: "/super-session",
  api: "/api/ss",
  pagesDir: "super-session",
  filePrefix: "crm_ss",
  field: "superSession",
  checkoutField: "ssCheckoutUrl",
  accessField: "ssAccessUrl",
  tokens: { checkout: "%SS_CHECKOUT_URL%", access: "%SS_ACCESS_URL%" },
  appTemplateName: "Body Mastery Super Session: Anchorage",
  appTemplateSku: "bmss-gym",
  bookUrl: `${GYM_BOOK_URL}?src=super-session`,
  // The sales page lives on Framer; the CRM base URL redirects there.
  salesUrl: "https://www.pacificrimathletics.com/super-session",
  pageVars: () => ({ GYM_BOOK_URL }),
  onPaid: order => {
    if (!(order.bumps || []).includes("ss_hc")) return;
    GYM_HANDSTAND_PROTOCOL.grantIncluded({
      first: order.first, last: order.last, email: order.email, phone: order.phone, test: !!order.test,
      viaSku: "bmss-gym", viaOrderId: order.id, attr: order.attr,
    });
  },
  onRefunded: async order => {
    const linked = GYM_HANDSTAND_PROTOCOL.ordersFor({ email: order.email }).find(o => o.includedWith === order.id && o.status === "paid");
    if (linked) await GYM_HANDSTAND_PROTOCOL.refundOrder(linked.id, order.refundedBy || "Super Session refund", "included");
  },
  includesNote: "Bump \"The 21-Day Handstand Protocol\" (ss_hc): a paid Super Session with this bump gets a linked $0 order of Powerbatics Handstand Protocol: Anchorage (hc21-gym), with its app account and the login email; it skips that product's Product is purchased flows (their emails push the free gym session this buyer already has). Refunding the Super Session refunds the linked order too.",
  backupSubject: "You're in: pick your Super Session time",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. Your Body Mastery Super Session is paid for.{{ADDONS}}</p>
<p><a href="${GYM_BOOK_URL}?src=super-session" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Pick My Super Session Time</a></p>
<p>Then try your 6 moves, 1 from each Element: <a href="%SS_ACCESS_URL%">open my 6 moves</a>.</p>
<p>See you in the Lab,<br>Coach Lee</p>`,
});
