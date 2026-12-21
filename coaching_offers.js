// Coaching upsells after the online protocols (2026-12-21, Lee). Built, not live:
// nothing sends buyers here until the protocol checkouts' "After paying" is
// pointed at /online-coaching.
//
// Upsell 1  /online-coaching          Custom Training Protocol & Body Mastery
//                                      Training Call $347 (was $697), bump: 3
//                                      Private 1:1 Coaching Calls (within 30 days)
//                                      $497 (was $741).
//           /online-coaching-discount  the same, $100 off: $247.
// Upsell 2  /online-training-blocks    4 months $3,800 (was $3,952) or 12 months
//                                      1:1 Private Coaching & Custom Training
//                                      Protocol $5,800 (was $11,856).
//           /online-training-blocks-discount  $500 off: $3,300 / $5,300.
//
// Each price is its own product (own sku, orders file and Products-tab row), so
// the price is fixed on the server. Same checkout as the protocols
// (product_funnel.js), with noApp: no PRA app account and no members page; a
// purchase only runs that product's "Product is purchased" flows. prefillFrom
// fills the buyer's details from the protocol order they just made.
import { createProductFunnel } from "./product_funnel.js";

const PREFILL = ["crm_challenge", "crm_jsk", "crm_oc1", "crm_oc1d", "crm_tb4", "crm_tb12"];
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
export const BLOCKS_4_DISCOUNT = createProductFunnel(common({
  sku: "tb4d", name: "4 Months 1:1 Private Coaching & Custom Training Protocol (Premium Discount)",
  price: 3300, anchor: 3952,
  base: "/online-training-blocks-discount", api: "/api/tb4d", filePrefix: "crm_tb4d", field: "blocks4Discount", tok: "TB4D",
}));
export const BLOCKS_12_DISCOUNT = createProductFunnel(common({
  sku: "tb12d", name: "12 Months 1:1 Private Coaching & Custom Training Protocol (Premium Discount)",
  price: 5300, anchor: 11856,
  base: "/online-training-blocks-discount-12", api: "/api/tb12d", filePrefix: "crm_tb12d", field: "blocks12Discount", tok: "TB12D",
}));
export const BLOCKS_4 = createProductFunnel(common({
  sku: "tb4", name: "4 Months 1:1 Private Coaching & Custom Training Protocol",
  price: 3800, anchor: 3952,
  base: "/online-training-blocks", api: "/api/tb4", filePrefix: "crm_tb4", field: "blocks4", tok: "TB4",
}));
export const BLOCKS_12 = createProductFunnel(common({
  sku: "tb12", name: "12 Months 1:1 Private Coaching & Custom Training Protocol",
  price: 5800, anchor: 11856,
  base: "/online-training-blocks-12", api: "/api/tb12", filePrefix: "crm_tb12", field: "blocks12", tok: "TB12",
}));
