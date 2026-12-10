// The Bodyweight Strength Protocol (2026-11-17): Lee's second low-ticket
// product. v2 2026-12-10, "I've Trained For 33+ Years. These Are The 6 Things
// I Would Do.": 6 moves (beginner, intermediate, pinnacle demo), 5 days, all
// open from Day 1 (no drip). Past buyers' add-ons (bsp_knees/spine/neck) stay
// in the app template and on their orders' lines; they're just not sold now. Same funnel and back
// office as the Handstand Protocol (see product_funnel.js); pages in strength/.
import { createProductFunnel } from "./product_funnel.js";

// Prices live here, server-side only (the browser sends which bumps were
// ticked, never an amount).
export const STRENGTH_PROTOCOL = createProductFunnel({
  sku: "bsp21",
  name: "Bodyweight Strength Protocol",
  price: 27, anchor: 97,
  bumps: [
    { sku: "bsp_openers", name: "Wrist, Shoulder & Hip Openers", price: 37, anchor: 67 },
    { sku: "bsp_kata", name: "Pre-Foundation Kata", price: 47, anchor: 79 },
    { sku: "bsp_fastpass", name: "Fast Pass", price: 57, anchor: 97 },
  ],
  bundle: { sku: "bsp_bundle", name: "All 3 Add-Ons Bundle", price: 87, anchor: 141, includes: ["bsp_openers", "bsp_kata", "bsp_fastpass"] },
  base: "/strength-protocol",
  api: "/api/bsp",
  pagesDir: "strength",
  filePrefix: "crm_bsp",
  field: "strengthProtocol",
  checkoutField: "bspCheckoutUrl",
  accessField: "bspAccessUrl",
  tokens: { checkout: "%BSP_CHECKOUT_URL%", access: "%BSP_ACCESS_URL%" },
  appTemplateName: "Bodyweight Strength Protocol",
  // The PRA app's template is the master copy: the members page mirrors it over the bridge (60s cache).
  appTemplateSku: "bsp21",
  bookUrl: "https://www.pacificrimathletics.com/strength-protocol-welcome?src=strength-protocol",
  // The sales page lives on Framer (a duplicate of /handstand-challenge); the CRM base URL redirects there.
  salesUrl: "https://www.pacificrimathletics.com/strength-protocol",
  backupSubject: "You're in: your Bodyweight Strength Protocol",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. All 6 moves are open right now.{{ADDONS}}</p>
<p><a href="%BSP_ACCESS_URL%" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open the protocol</a></p>
<p>Start on Day 1: record your time, depth, or number of reps for each of the 6 moves. Retest on Day 5 and beat at least one of them by 10%.</p>
<p>Talk soon,<br>Coach Lee</p>`,
});
