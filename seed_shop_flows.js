// ONE-TIME seed: PRA Shop (Shopify) follow-ups (Lee, 2026-12-05).
//
//  "1 SHOP: CLOTHING CHECKOUT" (flow, list, email automation, SMS sequence):
//    someone starts checkout in the shop and doesn't pay within the hour ->
//    3 emails (now, +1 day, +2 days) + 1 text, each with the photos of what's
//    in their cart and an AI paragraph written from those products' own
//    descriptions in Lee's voice (writing cache on).
//  "1 SHOP: CLOTHING" (flow, list, email automation, SMS sequence): an order
//    comes in -> stops the checkout follow-up, then 2 emails (now, +4 days) +
//    1 text with the LET'S GET IT card: 20% off the next order, code GETIT.
//
// Same shape as the "1 PROTOCOL: ... CHECKOUT" ones. Marker-gated, so edits
// in the builders stick. Also ticks "Use my voice/cache" on the applicant
// emails' AI paragraphs (it was always on; now the box shows it).
import { randomUUID } from "crypto";
import { existsSync, writeFileSync, copyFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, DATA_DIR } from "./auth_backend.js";

const MARKER = "_seed_shop_flows_2026-12-05.done";
const HERE = dirname(fileURLToPath(import.meta.url));
const FOOTER_ONLINE_LEE = "7efed313-8389-41ed-9a7c-192aec58e842";
const THEME = { background: "#ffffff", maxWidth: 650, fontFamily: "Arial, Helvetica, sans-serif", fontSize: 16, textColor: "#222222", linkColor: "#009bff", lineHeight: 1.5, bodyPadding: 24 };
const SHOP = "https://www.pacificrimathletics.com/shop";
const CARD = "/uploads/getit_20.jpg";
const AI_MODEL = "claude-opus-5-5";

const P = t => `<p>${t}</p>`;
const text = (...paras) => ({ id: randomUUID(), type: "text", html: paras.map(P).join(""), style: {} });
const ai = (prompt, show) => ({ id: randomUUID(), type: "ai", source: "shop", show, useVoice: true, model: AI_MODEL, prompt, style: {} });
const cart = show => ({ id: randomUUID(), type: "cart", show, style: { padding: "4px 0 8px" } });
const button = (label, link) => ({ id: randomUUID(), type: "button", text: label, link, style: { padding: "4px 0 16px" }, linkAction: null });
const image = (src, link, width) => ({ id: randomUUID(), type: "image", src, link, width, style: { padding: "8px 0 8px" }, linkAction: null });
const email = (subject, previewText, blocks) => ({ type: "send_email", config: { subject, previewText, blocks, theme: THEME, footerTemplateId: FOOTER_ONLINE_LEE } });
const wait = (amount, unit = "days") => ({ type: "wait", config: { amount, unit } });

const CART_AI = (angle) => `ONE short paragraph, 2-3 sentences, under 55 words, about the gear they left in their cart, built from its product description: the design and the story behind it, and what it's made for in training. ${angle} Motivational and fun. If there are several items, focus on the one that stands out and name the rest in passing. Don't mention the cart, checkout, price or a discount, and don't end on "let's GET IT" -- the rest of the email does that. Name the Skills themselves, never "kicking up", "working on" or "chasing". Start with a capital letter.`;
const ORDER_AI = (angle) => `ONE short paragraph, 2-3 sentences, under 55 words, about what they just bought, built from its product description: the design and the story behind it, and what it's made for in training. ${angle} Motivational, let's GET IT energy. If there are several items, focus on the one that stands out and name the rest in passing. Don't mention price, shipping times or a discount, and don't end on "let's GET IT" -- the rest of the email does that. Name the Skills themselves, never "kicking up", "working on" or "chasing". Start with a capital letter.`;

function checkoutEmails() {
  return [
    email("still in your cart", "saved right where you left it...", [
      text("%FIRSTNAME%", "Your cart is still saved right where you left it..."),
      ai(CART_AI("Open with the design and its story, and make them picture training in it."), "cart"),
      cart("cart"),
      button("Finish My Order NOW", "%SHOP_CHECKOUT_URL%"),
      text("Everything in the PRA Shop is something we use in our own training, at the Training Lab right here in Anchorage and online.", "Let's GET IT!"),
    ]),
    wait(1),
    email("train different", "the foundation of how we train...", [
      text("%FIRSTNAME%", "Train Different.", "It's the foundation of how we train. Strength, Skill, and Sustainability over reps, sets, and higher weights. Handstands, V Stands, and Muscle Ups over the same old routine."),
      ai(CART_AI("Focus on the Skills and the training it's made for (Handstands, Powermoves, Flips, Aerial, whatever its description names), tied to training different. Never open with or quote the description's first line."), "cart"),
      text("And it's a whole lot more fun when your gear is made for it..."),
      cart("cart"),
      button("Grab My Gear TODAY", "%SHOP_CHECKOUT_URL%"),
      text("Your cart is still saved, so it only takes a minute.", "All the way to MASTERY!"),
    ]),
    wait(2),
    email("stronger than yesterday", "be it physical strength...or mental strength", [
      text("%FIRSTNAME%", "Become Stronger Than You Were Yesterday.", "Be it physical strength...or mental strength.", "Sometimes it's a brand new Skill. Sometimes it's 1 more second in your Handstand. Sometimes it's just showing up and training when you didn't feel like it."),
      ai(CART_AI("Focus on who they become when they train in it, stronger than they were yesterday, one Skill at a time. Never open with or quote the description's first line, and don't list its features again."), "cart"),
      cart("cart"),
      button("Finish My Order And Let's GET IT", "%SHOP_CHECKOUT_URL%"),
      text("Your cart is saved right here whenever you're ready.", "P.S. Hit reply and tell me: what's 1 Skill you're going after next!?!"),
    ]),
  ];
}
function orderEmails() {
  return [
    email("let's get it!", "your order is in (plus 20% off the next one)", [
      text("%FIRSTNAME%", "Your order is in!", "Now you can rep Pacific Rim Athletics wherever you train."),
      ai(ORDER_AI("Make them excited for it to show up."), "order"),
      cart("order"),
      text("And here's a little something to keep the momentum going...", "<b>20% off your next order with code GETIT.</b>"),
      image(CARD, SHOP, 480),
      button("Shop With Code GETIT", SHOP),
      text("Wear it. Train in it. Become stronger than you were yesterday.", "Let's GET IT!"),
    ]),
    wait(4),
    email("become that thing", "when you identify with something...", [
      text("%FIRSTNAME%", "When you identify with something, you begin to become that thing."),
      ai(ORDER_AI("Picture their first training session in it: upside down in Handstands, on the bar, flipping, whatever it's made for. Never open with or quote the description's first line."), "order"),
      text("So when your gear shows up, put it on and train in it. Handstands, Pullups, Rolls, Flips...whatever your next Skill is.", "And your 20% off with code GETIT is still good for your next order."),
      button("Use Code GETIT For 20% Off", SHOP),
      text("P.S. Hit reply and tell me: what's 1 Skill you're going after in your new gear!?!"),
    ]),
  ];
}

// A chain of steps -> automation { steps, startStepId }, ending in Wait 10000 days.
function automation(name, chain) {
  const all = [...chain, wait(10000)];
  const ids = all.map((s, i) => `${s.type === "send_email" ? "shop_email" : "shop_wait"}_${i}_${randomUUID().slice(0, 6)}`);
  const steps = {};
  all.forEach((s, i) => { steps[ids[i]] = { id: ids[i], ...s, nextStepId: ids[i + 1] || null, yesStepId: null, noStepId: null }; });
  const now = new Date().toISOString();
  return { id: randomUUID(), name, active: true, createdAt: now, updatedAt: now, versions: [], triggers: [], startStepId: ids[0], steps };
}
function smsSequence(name, body, mediaUrl) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(), name, active: true, trigger: { type: "", config: {} },
    steps: [
      { id: "wst_shop_" + randomUUID().slice(0, 8), order: 0, delayValue: 0, delayUnit: "days", type: "sms", config: { body, mediaUrl } },
      { id: "wst_shop_" + randomUUID().slice(0, 8), order: 1, delayValue: 10000, delayUnit: "days", type: "wait", config: {} },
    ],
    conversionGoals: [], triggers: [],
    recipientSettings: { runMode: "once", sendingDays: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], sendingWindow: { start: "08:00", end: "21:00" }, timezone: "America/Anchorage", blackoutDates: [] },
    createdAt: now, updatedAt: now,
  };
}
function flow(name, triggerType, chain) {
  const ids = chain.map((_, i) => `shop_${i}_${randomUUID().slice(0, 6)}`);
  const steps = {};
  chain.forEach((s, i) => { steps[ids[i]] = { id: ids[i], type: s[0], config: s[1], nextStepId: ids[i + 1] || null, yesStepId: null, noStepId: null }; });
  const now = new Date().toISOString();
  return { id: randomUUID(), name, active: true, trigger: { type: triggerType, config: { productSku: "shop" } }, steps, startStepId: ids[0], createdAt: now, updatedAt: now };
}

export function seedShopFlows() {
  // The GETIT card the order emails and text show.
  try {
    const dest = join(DATA_DIR, "uploads", "getit_20.jpg");
    if (!existsSync(dest)) { mkdirSync(dirname(dest), { recursive: true }); copyFileSync(join(HERE, "assets", "shop", "getit_20.jpg"), dest); }
  } catch (e) { console.error("[seed] getit card:", e.message); }

  const marker = join(DATA_DIR, MARKER);
  if (existsSync(marker)) return;
  const flows = readJson("crm_flows.json", []);
  if (flows.some(f => /^1 SHOP: CLOTHING/i.test(f.name || ""))) { writeFileSync(marker, new Date().toISOString()); return; }

  const lists = readJson("crm_lists.json", []);
  const order = Math.max(0, ...lists.map(l => Number(l.order) || 0));
  const listCheckout = { id: randomUUID(), name: "1 SHOP: CLOTHING CHECKOUT", order: order + 1, createdAt: new Date().toISOString() };
  const listOrder = { id: randomUUID(), name: "1 SHOP: CLOTHING", order: order + 2, createdAt: new Date().toISOString() };
  writeJson("crm_lists.json", [...lists, listOrder, listCheckout]);

  const autoCheckout = automation("1 SHOP: CLOTHING CHECKOUT", checkoutEmails());
  const autoOrder = automation("1 SHOP: CLOTHING", orderEmails());
  const autos = readJson("crm_automations.json", []);
  // "Use my voice/cache" shown ticked on the applicant emails' AI paragraphs.
  for (const a of autos) for (const st of Object.values(a.steps || {})) for (const b of st.config?.blocks || []) if (b.type === "ai" && b.useVoice === undefined) b.useVoice = true;
  writeJson("crm_automations.json", [...autos, autoOrder, autoCheckout]);

  const smsCheckout = smsSequence("1 SHOP: CLOTHING CHECKOUT", "%FIRSTNAME% it's Coach Lee. Your %SHOP_ITEM% is still in your cart, saved right where you left it. Let's GET IT! %SHOP_CHECKOUT_URL%", "%SHOP_ITEM_IMAGE%");
  const smsOrder = smsSequence("1 SHOP: CLOTHING", "%FIRSTNAME% it's Coach Lee. Your order is in! Now you can rep PRA wherever you train. Here's 20% off your next order with code GETIT. Let's GET IT! pacificrimathletics.com/shop", CARD);
  writeJson("crm_workflows.json", [...readJson("crm_workflows.json", []), smsOrder, smsCheckout]);

  flows.push(
    flow("1 SHOP: CLOTHING CHECKOUT", "product_checkout_abandoned", [
      ["add_to_list", { listId: listCheckout.id }],
      ["enroll_automation", { automationId: autoCheckout.id }],
      ["enroll_workflow", { workflowId: smsCheckout.id }],
    ]),
    flow("1 SHOP: CLOTHING", "product_purchased", [
      ["add_to_list", { listId: listOrder.id }],
      ["unenroll_automation", { automationId: autoCheckout.id }],
      ["unenroll_workflow", { workflowId: smsCheckout.id }],
      ["remove_from_list", { listId: listCheckout.id }],
      ["enroll_automation", { automationId: autoOrder.id }],
      ["enroll_workflow", { workflowId: smsOrder.id }],
    ]),
  );
  writeJson("crm_flows.json", flows);
  writeFileSync(marker, new Date().toISOString());
  console.log("[seed] created the 1 SHOP: CLOTHING flows, emails and texts");
}
