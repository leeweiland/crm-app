// Coaching upsells after the online protocols (2026-12-21, Lee). Built, not live:
// nothing sends buyers here until the protocol checkouts' "After paying" is
// pointed at /online-coaching.
//
// Upsell 1  /online-coaching          Custom Training Protocol & Body Mastery
//                                      Training Call $347 (was $697), bump: 3
//                                      Private 1:1 Coaching Calls (within 30 days)
//                                      $497 (was $741).
//           /online-coaching-discount  the same, $100 off: $247.
// Upsell 2  /online-training-blocks          4 months $3,800 (was $3,952), tick to
//                                             upgrade to 12 months 1:1 Private Coaching &
//                                             Custom Training Protocol: $5,800 (was $11,856).
//           /online-training-blocks-discount $500 off: $3,300 / $5,300.
//
// Each price is its own product (own sku, orders file and Products-tab row), so
// the price is fixed on the server. Same checkout as the protocols
// (product_funnel.js), with noApp: no PRA app account and no members page; a
// purchase only runs that product's "Product is purchased" flows. prefillFrom
// fills the buyer's details from the protocol order they just made.
import { createProductFunnel } from "./product_funnel.js";

const PREFILL = ["crm_challenge", "crm_jsk", "crm_oc1", "crm_oc1d", "crm_tb", "crm_tbd"];
const BOOK = "https://www.pacificrimathletics.com/online-training-call";
const common = (o) => ({
  noApp: true,
  prefillFrom: PREFILL,
  bookUrl: BOOK,
  salesUrl: `https://www.pacificrimathletics.com${o.base}`,
  pagesDir: "coaching-offers",
  appTemplateName: "",
  tokens: { checkout: `%${o.tok}_CHECKOUT_URL%`, access: `%${o.tok}_ACCESS_URL%` },
  checkoutField: `${o.field}CheckoutUrl`,
  accessField: `${o.field}AccessUrl`,
  ...o,
});
const CALLS = (price) => ({ sku: "oc_calls3", name: "3 Private 1:1 Coaching Calls (within 30 days)", price, anchor: 741 });

// The discount products are registered first: their paths start with the
// full-price path, and the first funnel whose base matches a CRM path claims it.
export const COACHING_DISCOUNT = createProductFunnel(common({
  sku: "oc1d", name: "Custom Training Protocol & Body Mastery Training Call (Premium Discount)",
  price: 247, anchor: 697, bumps: [CALLS(497)],
  base: "/online-coaching-discount", api: "/api/oc1d", filePrefix: "crm_oc1d", field: "coachingDiscount", tok: "OC1D",
}));
export const COACHING = createProductFunnel(common({
  sku: "oc1", name: "Custom Training Protocol & Body Mastery Training Call",
  price: 347, anchor: 697, bumps: [CALLS(497)],
  base: "/online-coaching", api: "/api/oc1", filePrefix: "crm_oc1", field: "coaching", tok: "OC1",
}));
// Upsell 2 is one product: 4 months, with a tick to upgrade to 12 months
// (+$2,000, so $5,800 total; $5,300 on the discount page). The 12-month buyers
// are the orders whose bumpSkus include tb_12mo.
const UPGRADE = { sku: "tb_12mo", name: "Upgrade to 12 Months 1:1 Private Coaching & Custom Training Protocol", price: 2000, anchor: 7904 };
export const BLOCKS_DISCOUNT = createProductFunnel(common({
  sku: "tbd", name: "4 Months 1:1 Private Coaching & Custom Training Protocol (Premium Discount)",
  price: 3300, anchor: 3952, bumps: [UPGRADE],
  base: "/online-training-blocks-discount", api: "/api/tbd", filePrefix: "crm_tbd", field: "blocksDiscount", tok: "TBD",
}));
export const BLOCKS = createProductFunnel(common({
  sku: "tb", name: "4 Months 1:1 Private Coaching & Custom Training Protocol",
  price: 3800, anchor: 3952, bumps: [UPGRADE],
  base: "/online-training-blocks", api: "/api/tb", filePrefix: "crm_tb", field: "blocks", tok: "TB",
}));
