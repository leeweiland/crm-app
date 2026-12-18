// The Handstand Protocol: Anchorage (2026-12-03, Lee): the live Powerbatics
// Handstand Protocol (challenge_backend.js, sku hc21) duplicated for the
// Anchorage gym. Same 21 days, same videos, same add-ons and the same price
// (imported from challenge_backend.js, so Black Friday flips both at once).
// The big change is the bonus: a FREE in-person Body Mastery Session at the
// Anchorage training facility, booked on the "3 GYM BOOKING" calendar
// (/book/gym-session). Gym terms close at the gym or by SMS afterwards.
//
// The program itself is the PRA app template "Powerbatics Handstand Protocol:
// Anchorage" (the app is the master copy; the members page mirrors it over
// the bridge by sku). Flows "1 GYM HANDSTAND PROTOCOL / UNFINISHED CHECKOUT /
// REFUND" (product_* triggers pinned to hc21-gym) do the visible work.
import { createProductFunnel } from "./product_funnel.js";
import { BLACK_FRIDAY, PRODUCT as HC, BUMPS as HC_BUMPS, BUNDLE as HC_BUNDLE } from "./challenge_backend.js";

const GYM_BOOK_URL = "https://www.pacificrimathletics.com/gym-scheduler"; // Framer page with the "3 GYM BOOKING (Lee Calendar)" calendar on it
const bumpsOf = list => list.map(b => ({ sku: b.sku, name: b.name, price: b.price, anchor: b.anchor, regular: b.regular }));

export const GYM_HANDSTAND_PROTOCOL = createProductFunnel({
  sku: "hc21-gym",
  name: "Powerbatics Handstand Protocol: Anchorage",
  price: HC.price, anchor: HC.anchor,
  // Same add-on skus as the online protocol: the app delivers the same add-on content.
  bumps: bumpsOf(HC_BUMPS),
  bundle: { sku: HC_BUNDLE.sku, name: HC_BUNDLE.name, price: HC_BUNDLE.price, anchor: HC_BUNDLE.anchor, regular: HC_BUNDLE.regular, includes: [...HC_BUNDLE.includes] },
  base: "/handstand-anchorage",
  api: "/api/hca",
  pagesDir: "handstand-anchorage",
  filePrefix: "crm_hca",
  field: "handstandAnchorage",
  checkoutField: "hcaCheckoutUrl",
  accessField: "hcaAccessUrl",
  tokens: { checkout: "%HCA_CHECKOUT_URL%", access: "%HCA_ACCESS_URL%" },
  appTemplateName: "Powerbatics Handstand Protocol: Anchorage",
  // The members page mirrors the app's template for this sku (bridge, 60s cache).
  appTemplateSku: "hc21-gym",
  bookUrl: `${GYM_BOOK_URL}?src=handstand-anchorage`,
  // The sales page lives on Framer (a duplicate of /handstand-challenge); the CRM base URL redirects there.
  salesUrl: "https://www.pacificrimathletics.com/handstand-anchorage",
  // Same Black Friday strike/tag lines the Handstand checkout shows.
  pageVars: () => ({
    REG_STRIKE: !BLACK_FRIDAY && HC.regular > HC.price ? `<s>$${HC.regular}</s> ` : "",
    SALE_TAG: BLACK_FRIDAY ? `<div class="line fine"><span>Black Friday ENDS TODAY</span><span>Save $${HC.anchor - HC.price}</span></div>` : "",
    ...Object.fromEntries(HC_BUMPS.map(b => [`BUMP_${b.sku.toUpperCase()}_STRIKE`, !BLACK_FRIDAY && b.regular > b.price ? `<s>$${b.regular}</s> ` : ""])),
    GYM_BOOK_URL,
  }),
  backupSubject: "You're in: your Handstand Protocol + free Body Mastery Session",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. All 21 days are open right now.{{ADDONS}}</p>
<p><a href="%HCA_ACCESS_URL%" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open Day 1</a></p>
<p>Your bonus is a FREE Body Mastery Session at our training facility in Anchorage. Grab a time here: <a href="${GYM_BOOK_URL}?src=handstand-anchorage">book your session</a>.</p>
<p>Talk soon,<br>Coach Lee</p>`,
});
