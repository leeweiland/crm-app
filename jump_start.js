// The 6-Day Powerbatics Foundation: Body Mastery Jump Start (2026-12-15, Lee):
// the third online low-ticket product, a duplicate of the Handstand Protocol
// funnel. 6 days, 1 new move a day (Frog Stand, Planche Lean, L Hip Lift,
// Seated Stalder Hold, Crab Stand, Low Bridge), 5 x 60s holds, then Test Day
// (all 7 moves + the Foundation Kata). Bonuses: Foundation Kata, Leg Iron
// Cross, Body Mastery Call. $27 (was $247). Bumps: Knee & Ankle Rebuild $27,
// Wrist & Shoulder $37, Spine & Hips $47, all 3 for $67.
//
// The members page is the PRA app template "Powerbatics Foundation Body
// Mastery Jump Start" (sku jsk6), rendered on Framer by the app's own
// program-view.js through `/api/jsk/program/<token>`. Flows "1 ONLINE JUMP
// START / UNFINISHED CHECKOUT / REFUND" (product_* triggers pinned to jsk6)
// do the visible work. Copy: ~/.claude/skills/cao-intake/bid/jumpstart_copy/.
import { createProductFunnel } from "./product_funnel.js";

export const JUMP_START = createProductFunnel({
  sku: "jsk6",
  name: "Powerbatics Foundation Body Mastery Jump Start",
  price: 27, anchor: 247,
  bumps: [
    { sku: "jsk_knees", name: "Knee & Ankle Rebuild", price: 27, anchor: 47 },
    { sku: "jsk_wrist_shoulder", name: "Wrist & Shoulder Rebuild", price: 37, anchor: 67 },
    { sku: "jsk_spine_hips", name: "Spine & Hips Rebuild", price: 47, anchor: 79 },
  ],
  bundle: { sku: "jsk_bundle", name: "All 3 Rebuilds Bundle", price: 67, anchor: 111, includes: ["jsk_knees", "jsk_wrist_shoulder", "jsk_spine_hips"] },
  base: "/online-foundation", // public Framer path (renamed /online-foundation 2026-12-16); CRM routes live under it too
  oldBases: ["/online-jump-start"],
  api: "/api/jsk",
  pagesDir: "jump-start",
  filePrefix: "crm_jsk",
  field: "jumpStart",
  checkoutField: "jsCheckoutUrl",
  accessField: "jsAccessUrl",
  tokens: { checkout: "%JS_CHECKOUT_URL%", access: "%JS_ACCESS_URL%" },
  appTemplateName: "Powerbatics Foundation Body Mastery Jump Start",
  appTemplateSku: "jsk6",
  bookUrl: "https://www.pacificrimathletics.com/online-foundation-fast-track-call?src=jump-start",
  salesUrl: "https://www.pacificrimathletics.com/online-foundation",
  backupSubject: "You're in: your Body Mastery Jump Start",
  backupHtml: `<p>Hey %FIRSTNAME%,</p>
<p>You're in. Day 1 of your Body Mastery Jump Start is open right now.{{ADDONS}}</p>
<p><a href="%JS_ACCESS_URL%" style="display:inline-block;background:#009bff;color:#ffffff;padding:13px 28px;border-radius:6px;text-decoration:none;font-weight:bold">Open my Jump Start</a></p>
<p>1 new move a day. 5 rounds of 60 seconds. Write down every round.</p>
<p>Talk soon,<br>Coach Lee</p>`,
});
