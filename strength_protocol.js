// The Bodyweight Strength Protocol (working name, 2026-11-17): Lee's second
// low-ticket product, a "joint rebuilder". 21 moves done daily, all open from
// Day 1 (no drip), each major joint assessed first. Same funnel and back
// office as the Handstand Protocol (see product_funnel.js); pages in strength/.
import { createProductFunnel } from "./product_funnel.js";

// Prices live here, server-side only (the browser sends which bumps were
// ticked, never an amount).
export const STRENGTH_PROTOCOL = createProductFunnel({
  sku: "bsp21",
  name: "Bodyweight Strength Protocol",
  price: 17, anchor: 97,
  bumps: [
    { sku: "bsp_knees", name: "Knee & Ankle Rebuild", price: 27, anchor: 47 },
    { sku: "bsp_spine", name: "Low-Back & Spine Rebuild", price: 37, anchor: 67 },
    { sku: "bsp_neck", name: "Upper-Back & Posture Reset", price: 47, anchor: 79 },
  ],
  bundle: { sku: "bsp_bundle", name: "All 3 Add-Ons Bundle", price: 67, anchor: 111, includes: ["bsp_knees", "bsp_spine", "bsp_neck"] },
  base: "/strength-protocol",
  api: "/api/bsp",
  pagesDir: "strength",
  filePrefix: "crm_bsp",
  field: "strengthProtocol",
  checkoutField: "bspCheckoutUrl",
  accessField: "bspAccessUrl",
  tokens: { checkout: "%BSP_CHECKOUT_URL%", access: "%BSP_ACCESS_URL%" },
  appTemplateName: "Bodyweight Strength Protocol",
  bookUrl: "https://www.pacificrimathletics.com/strength-protocol-welcome?src=strength-protocol",
  // The sales page lives on Framer (a duplicate of /handstand-challenge); the CRM base URL redirects there.
  salesUrl: "https://www.pacificrimathletics.com/strength-protocol",
  backupSubject: "You're in: your Bodyweight Strength Protocol login",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. Your Bodyweight Strength Protocol lives in the PRA app. All 21 moves are open right now.{{ADDONS}}</p>
<p><a href="%APP_LOGIN_URL%" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open the protocol</a></p>
<div style="border:1px solid #d9e6f2;background:#f5f9fd;border-radius:8px;padding:14px 16px;margin:16px 0">Your login<br>Username: <b>%APP_EMAIL%</b><br>Password: <b>%APP_PASSWORD%</b></div>
<p>Start with the joint check. Write your numbers down so you can see what changes.</p>
<p>Talk soon,<br>Coach Lee</p>`,
});
