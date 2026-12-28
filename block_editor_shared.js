// Email block schema + render-to-HTML. This is a pure function used both by
// the campaign/automation-step builder's live preview (a near-identical copy
// runs client-side in block-editor-client.js, since the browser can't import
// this ESM server module directly) and by the actual send-time email body in
// email_backend.js -- keeping the algorithm this simple is what makes it
// practical to keep both copies in sync by hand.
//
// Block shape:
//   { id, type: "text", html, style: {background,border,margin,padding,textAlign} }
//   { id, type: "image", src, link, width, style: {...}, linkAction: null|{type:"add_tag",tagId} }
//   { id, type: "button", text, link, style: {...}, linkAction: null|{type:"add_tag",tagId} }
// Theme: { background, maxWidth }
// linkAction is resolved and executed server-side at click time (see
// email_backend.js's /api/email/click handler) -- it's not rendered into
// the HTML itself, just carried on the block so the click handler can look
// it up by matching the clicked URL back to its source block.

function styleAttr(style) {
  if (!style) return "";
  const parts = [];
  if (style.background) parts.push(`background:${style.background}`);
  if (style.border) parts.push(`border:${style.border}`);
  if (style.margin) parts.push(`margin:${style.margin}`);
  if (style.padding) parts.push(`padding:${style.padding}`);
  if (style.textAlign) parts.push(`text-align:${style.textAlign}`);
  return parts.length ? ` style="${parts.join(";")}"` : "";
}

// Pasting from ActiveCampaign's designer (or any browser editor) drags its
// clipboard debris along: every element carries a style attribute full of
// Tailwind custom properties (--tw-ring-inset: ; ...), plus
// class="ac-designer-copy", readability="..." and <!--StartFragment-->
// markers. Chrome (the editor preview) shrugs that off, but the recipient's
// mail client does not -- a real send of a pasted AC email arrived in Gmail
// all bold with no colors, because the bold-canceling and color overrides
// live in those same style attributes. Custom properties mean nothing in
// email anyway, so this strips them (and the junk attributes) at render time
// instead of trusting whatever got pasted; ordinary declarations in the same
// style attribute (color, font-weight, ...) are kept as-is.
export function cleanPastedHtml(html) {
  if (!html) return "";
  return String(html)
    .replace(/<!--\s*(?:Start|End)Fragment\s*-->/gi, "")
    .replace(/\s(?:class="ac-designer-copy"|readability="[^"]*")/gi, "")
    .replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (m, q, v) => {
      if (!v.includes("--") || /url\(/i.test(v)) return m;
      const kept = v.split(";").map(d => d.trim()).filter(d => d && !d.startsWith("--"));
      return kept.length ? ` style=${q}${kept.join("; ")}${q}` : "";
    });
}

function renderBlock(block) {
  if (block.type === "text") {
    return `<div${styleAttr(block.style)}>${cleanPastedHtml(block.html)}</div>`;
  }
  if (block.type === "image") {
    const img = `<img src="${block.src || ""}" width="${block.width || 600}" style="max-width:100%;display:inline-block;border:0"/>`;
    return `<div${styleAttr(block.style)}>${block.link ? `<a href="${block.link}">${img}</a>` : img}</div>`;
  }
  if (block.type === "button") {
    return `<div${styleAttr(block.style)}><a href="${block.link || "#"}" style="display:inline-block;background:#009bff;color:#fff;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold;font-family:sans-serif">${block.text || "Click here"}</a></div>`;
  }
  return "";
}

// Applied wherever a theme value is missing -- both at send time
// (renderEmailBody below) and by the editor's own canvas (block-editor-
// client.js keeps a matching copy), so an email with no explicit theme
// still renders identically in both places instead of each falling back
// to whatever its own context's ambient default happens to be.
export const DEFAULT_THEME = {
  background: "#ffffff",
  maxWidth: 650,
  fontFamily: "Arial, Helvetica, sans-serif",
  fontSize: 16,
  textColor: "#222222",
  linkColor: "#009bff",
  lineHeight: 1.5,
  bodyPadding: 24,
};

export function renderBlocksToHtml(blocks, theme) {
  const t = { ...DEFAULT_THEME, ...(theme || {}) };
  const body = renderBlocksInner(blocks);
  return `<div style="background:${t.background};padding:${t.bodyPadding}px 0;font-family:${t.fontFamily};font-size:${t.fontSize}px;line-height:${t.lineHeight};color:${t.textColor}"><div style="max-width:${t.maxWidth}px;margin:0 auto;background:#ffffff">${body}</div></div>`;
}

// The actual send-time renderer -- body and footer blocks share ONE wrapper
// (one background/padding/max-width/font container), not two independently
// closed ones. They used to be built and concatenated separately, which
// left the footer with no width constraint of its own once its own inner
// wrapper was removed (see resolveFooterHtml in email_backend.js) -- it
// rendered full-bleed instead of matching the body's column width.
export function renderEmailBody(bodyBlocks, footerHtml, theme) {
  const t = { ...DEFAULT_THEME, ...(theme || {}) };
  const body = renderBlocksInner(bodyBlocks);
  let wrapped = `<div style="background:${t.background};padding:${t.bodyPadding}px 0;font-family:${t.fontFamily};font-size:${t.fontSize}px;line-height:${t.lineHeight};color:${t.textColor}"><div style="max-width:${t.maxWidth}px;margin:0 auto;background:#ffffff">${body}${footerHtml || ""}</div></div>`;
  // Run before applyDefaultLinkColor -- a bare (unlinked) email address in
  // plain text gets auto-detected and auto-linkified by Gmail/etc. with
  // their OWN default blue once the email actually arrives, regardless of
  // the surrounding text's color (this is a client-side rendering step, not
  // something in the HTML we sent -- happened even inside the muted-gray
  // footer disclaimer). Pre-empting it with a real link the color:inherit's
  // from wherever it sits stops the recipient's client from re-styling it.
  wrapped = autoLinkPlainEmails(wrapped);
  wrapped = colorStreetAddresses(wrapped);
  return applyDefaultLinkColor(wrapped, t.linkColor);
}

function autoLinkPlainEmails(html) {
  const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  return html.split(/(<a\b[^>]*>[\s\S]*?<\/a>)/gi).map(part => {
    if (/^<a\b/i.test(part)) return part;
    return part.replace(emailRe, (m) => `<a href="mailto:${m}" style="color:inherit;text-decoration:inherit">${m}</a>`);
  }).join("");
}
// Gmail turns a street number + street name into its own blue "location
// chip", client-side, regardless of the surrounding text's color -- three
// prior attempts to stop it from happening at all (wrapping in a plain
// link, an HTML comment, a zero-width character) all failed against a real
// send. This doesn't try to prevent the chip -- just wraps the specific
// span Gmail targets in a link of our own with !important, which a real
// send confirmed DOES win where plain style="color:inherit" (no
// !important) didn't. Uses inherit rather than a fixed color -- this can
// sit inside body copy, a footer disclaimer, or anywhere else, each
// potentially a different color, so it needs to match whatever actually
// surrounds it, not one hardcoded guess.
function colorStreetAddresses(html) {
  const streetRe = /(\d{1,6}\s+[A-Z][a-zA-Z]*(?:\s+[A-Z][a-zA-Z]*){0,3}\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Rd|Road|Ln|Lane|Pkwy|Parkway|Way|Ct|Court|Pl|Place|Cir|Circle|Ter|Terrace|Hwy|Highway)\.?)/g;
  return html.split(/(<a\b[^>]*>[\s\S]*?<\/a>)/gi).map(part => {
    if (/^<a\b/i.test(part)) return part;
    return part.replace(streetRe, (m) => `<a href="https://maps.google.com/?q=${encodeURIComponent(m)}" style="color:inherit !important;text-decoration:inherit !important;pointer-events:none">${m}</a>`);
  }).join("");
}

// A link gets the theme's link color unless it already carries its own
// explicit color (something a user picked in the Link popover) -- an email
// has no stylesheet to inherit surrounding text color from the way the
// editor's own page CSS does, so an unstyled <a> otherwise falls back to
// whatever blue the recipient's mail client defaults to, not what the
// editor showed.
function applyDefaultLinkColor(html, linkColor) {
  return html.replace(/<a\s+([^>]*?)>/gi, (match, attrs) => {
    if (/style\s*=\s*["'][^"']*color\s*:/i.test(attrs)) return match;
    if (/style\s*=\s*"([^"]*)"/i.test(attrs)) {
      return `<a ${attrs.replace(/style\s*=\s*"([^"]*)"/i, (m2, v) => `style="color:${linkColor};${v}"`)}>`;
    }
    if (/style\s*=\s*'([^']*)'/i.test(attrs)) {
      return `<a ${attrs.replace(/style\s*=\s*'([^']*)'/i, (m2, v) => `style="color:${linkColor};${v}"`)}>`;
    }
    return `<a style="color:${linkColor}" ${attrs}>`;
  });
}

// Just the blocks themselves, no outer canvas/background wrapper -- for
// embedding inside content that already has its own wrapper (the footer,
// appended inside the body's existing canvas rather than starting a second
// nested one).
export function renderBlocksInner(blocks) {
  return (blocks || []).map(renderBlock).join("");
}

// PRA app login tokens (Handstand Protocol buyers, see challenge_backend.js):
// the app account the CRM made for this contact lives on
// customFields.appEmail / appPassword / appPasswordNote / appLoginUrl.
//   %APP_EMAIL%      the app username (falls back to the contact's email)
//   %APP_LOGIN_URL%  app login page, landing on the training protocol
//   %APP_PASSWORD%   NEVER revealed here: applyMergeTags runs on everything
//                    that gets stored or shown in the CRM (stored bodies,
//                    previews, the inbox's rebuilt copy), so it renders a
//                    mask. Only sendEmail's transmitted HTML gets the real
//                    value (appPasswordForSend below).
export const DEFAULT_APP_LOGIN_URL = "https://app-production-3c6a1.up.railway.app/chat-app/login.html?next=/chat-app/training-protocol.html";
// %HC_ACCESS_URL%: the buyer's private no-login Handstand Protocol page
// (customFields.hcAccessUrl, set by challenge_backend.js). Without one it
// falls back to the "Get my link" page, which emails the link to a buyer.
export const DEFAULT_HC_ACCESS_URL = "https://www.pacificrimathletics.com/handstand-challenge-access";
export const DEFAULT_HC_CHECKOUT_URL = "https://www.pacificrimathletics.com/handstand-challenge-checkout";
// %SS_ACCESS_URL% / %SS_CHECKOUT_URL%: the same two links for the Anchorage Master Session (super_session.js; was the Super Session).
export const DEFAULT_SS_ACCESS_URL = "https://www.pacificrimathletics.com/gym-master-session-access";
export const DEFAULT_SS_CHECKOUT_URL = "https://www.pacificrimathletics.com/gym-master-session-checkout";
// %JS_ACCESS_URL% / %JS_CHECKOUT_URL%: the same two links for the Body Mastery Jump Start (jump_start.js).
export const DEFAULT_JS_ACCESS_URL = "https://www.pacificrimathletics.com/online-foundation-access";
export const DEFAULT_JS_CHECKOUT_URL = "https://www.pacificrimathletics.com/online-foundation-checkout";
// Checkout links saved on contacts before 2026-12-15 point at the CRM's old
// checkout copy (deleted; it only redirects now): send the Framer page directly.
// The Super Session pages were renamed /gym-master-session-* on 2026-12-15.
const ssRenamed = u => u.replace(/^https:\/\/www\.pacificrimathletics\.com\/super-session-/, "https://www.pacificrimathletics.com/gym-master-session-").replace(/^https:\/\/www\.pacificrimathletics\.com\/(online-)?jump-start-/, "https://www.pacificrimathletics.com/online-foundation-");
function framerAccess(u) { return ssRenamed(String(u || "").replace(/^https:\/\/crm-app-production-eb8f\.up\.railway\.app\/(handstand-challenge|strength-protocol|handstand-anchorage|super-session|online-foundation|online-jump-start|jump-start)\/access\/([a-f0-9]{32})/, "https://www.pacificrimathletics.com/$1-access?lt=$2").replace(/-access\?t=([a-f0-9]{32})/, "-access?lt=$1")); } // ?lt= = low-ticket token; t is TikTok (2026-12-22)
function framerCheckout(u) { return ssRenamed(String(u || "").replace(/^https:\/\/crm-app-production-eb8f\.up\.railway\.app\/(handstand-challenge|strength-protocol|handstand-anchorage|super-session|online-foundation|online-jump-start|jump-start)\/checkout/, "https://www.pacificrimathletics.com/$1-checkout")); }
// %APP_LOGIN_URL%: a low-ticket buyer gets their access page (Lee, 2026-12-27). Contacts
// saved before that still hold the app's login screen, so their access link is used instead.
function appLoginFor(cf) {
  const saved = String(cf.appLoginUrl || "");
  if (saved && !/\/chat-app\/login\.html/.test(saved)) return framerAccess(saved);
  return framerAccess(cf.hcAccessUrl || cf.jsAccessUrl || cf.ssAccessUrl) || saved || DEFAULT_APP_LOGIN_URL;
}
export const APP_PASSWORD_MASK = "••••••••";
export const APP_PASSWORD_FALLBACK = "Use the password you already use for the PRA app (or tap \"Forgot password?\" on the login page)";
function escTok(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
// The real value, for the SES payload only. Never log or store its result.
export function appPasswordForSend(contact) {
  const cf = contact?.customFields || {};
  return escTok(cf.appPassword || cf.appPasswordNote || APP_PASSWORD_FALLBACK);
}
function appPasswordDisplay(contact) {
  const cf = contact?.customFields || {};
  return cf.appPassword ? APP_PASSWORD_MASK : escTok(cf.appPasswordNote || APP_PASSWORD_FALLBACK);
}

// AC-style %TOKEN% merge tags (not {{token}}) so Lee's existing AC email
// templates paste in and work unchanged.
export function applyMergeTags(html, contact) {
  const cf = contact?.customFields || {};
  return String(html || "")
    // Plain Framer access links (Lee types real URLs, not %..._ACCESS_URL% tags) get the
    // buyer's private ?lt= token, so the protocol loads and #day-N opens that day's accordion.
    .replace(/https:\/\/www\.pacificrimathletics\.com\/(online-foundation|handstand-challenge|gym-master-session)-access(?![?\w-])/g, (m, p) => {
      const own = framerAccess(p === "online-foundation" ? cf.jsAccessUrl : p === "handstand-challenge" ? cf.hcAccessUrl : cf.ssAccessUrl);
      return /\?lt=[a-f0-9]{32}$/.test(own) ? escTok(own) : m;
    })
    .replace(/%FIRSTNAME%/gi, contact?.first || "")
    .replace(/%LASTNAME%/gi, contact?.last || "")
    .replace(/%EMAIL%/gi, contact?.email || "")
    .replace(/%PHONE%/gi, contact?.phone || "")
    .replace(/%APP_EMAIL%/gi, escTok(cf.appEmail || contact?.email || ""))
    .replace(/%APP_LOGIN_URL%/gi, () => escTok(appLoginFor(cf)))
    .replace(/%HC_ACCESS_URL%/gi, escTok(framerAccess(cf.hcAccessUrl || DEFAULT_HC_ACCESS_URL)))
    // Unfinished Handstand Protocol checkout: pre-filled checkout link.
    .replace(/%HC_CHECKOUT_URL%/gi, escTok(framerCheckout(cf.hcCheckoutUrl || DEFAULT_HC_CHECKOUT_URL)))
    // Deleted products (2026-12-18): old stored emails still carry these, so they open the live pages.
    .replace(/%BSP_ACCESS_URL%/gi, DEFAULT_JS_ACCESS_URL)
    .replace(/%BSP_CHECKOUT_URL%/gi, DEFAULT_JS_CHECKOUT_URL)
    .replace(/%HCA_ACCESS_URL%/gi, DEFAULT_HC_ACCESS_URL)
    .replace(/%HCA_CHECKOUT_URL%/gi, DEFAULT_HC_CHECKOUT_URL)
    .replace(/%SS_ACCESS_URL%/gi, escTok(framerAccess(cf.ssAccessUrl || DEFAULT_SS_ACCESS_URL)))
    .replace(/%SS_CHECKOUT_URL%/gi, escTok(framerCheckout(cf.ssCheckoutUrl || DEFAULT_SS_CHECKOUT_URL)))
    .replace(/%JS_ACCESS_URL%/gi, escTok(framerAccess(cf.jsAccessUrl || DEFAULT_JS_ACCESS_URL)))
    .replace(/%JS_CHECKOUT_URL%/gi, escTok(framerCheckout(cf.jsCheckoutUrl || DEFAULT_JS_CHECKOUT_URL)))
    // PRA Shop (shop_backend.js): their unfinished checkout, and the first
    // item in their cart / last order.
    .replace(/%SHOP_CHECKOUT_URL%/gi, escTok(cf.shopCheckoutUrl || "https://www.pacificrimathletics.com/shop"))
    .replace(/%SHOP_ITEM_URL%/gi, escTok(cf.shopItemUrl || "https://www.pacificrimathletics.com/shop"))
    .replace(/%SHOP_ITEM%/gi, escTok(cf.shopItem || "your PRA gear"))
    .replace(/%APP_PASSWORD%/gi, appPasswordDisplay(contact));
}

// Adds an "el=<value>" link-attribution tag directly onto a URL -- "el"
// (not configurable) to match the convention already used everywhere else
// this business tags links by hand (ads, social, YouTube), so CRM-sent
// links read exactly the same way and stay recognizable/short instead of
// pointing through a redirect on this CRM's own domain. The tradeoff,
// explicit and intentional: there's no way to know FOR CERTAIN a specific
// recipient clicked (that would need a redirect, which was tried and
// rejected -- see git history), only that a page visit later showed up
// carrying that campaign's el= value. Uses the URL API instead of string
// concatenation so it correctly handles a link that already has its own
// query string or fragment; a malformed URL is left untouched rather than
// risked being corrupted.
// paramName defaults to "el" (the existing hand-tagging convention already
// used for ads/social/YouTube links) -- email_backend.js's send/click paths
// pass "e" explicitly instead, per Lee's request to keep email-sourced
// traffic under its own distinct query param rather than folded into the
// same "el=" bucket as everything else. Nothing else calls this with a
// different paramName today, so "el" stays the default for any future/
// other caller (SMS, once appendSourceTagToSmsBody below is actually wired
// up somewhere).
export function appendSourceTag(rawUrl, value, paramName = "el") {
  if (!value) return rawUrl;
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const u = new URL(rawUrl);
      u.searchParams.set(paramName, value);
      return u.toString();
    } catch {
      return rawUrl;
    }
  }
  // Protocol-less mention (this app's own SMS templates routinely write
  // "PacificRimAthletics.com/videos/x" with no "https://") -- appended via
  // plain string logic instead of round-tripping through the URL API,
  // which would lowercase the hostname and change how the link reads.
  return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}${paramName}=${encodeURIComponent(value)}`;
}
// Applies appendSourceTag to every <a href="..."> in a rendered email.
export function tagHtmlLinksWithSource(html, value, paramName = "el") {
  if (!value) return html;
  return String(html || "").replace(/href="([^"]+)"/g, (match, url) => {
    if (url.startsWith("mailto:") || url.startsWith("#")) return match;
    // Unsubscribe links are never tagged. %unsubscribe% is still a
    // placeholder here (email_backend.js swaps in the real URL afterward),
    // so the tag landed as "%unsubscribe%?e=..." and the final link became
    // "...unsubscribe?c=<id>?e=..." -- a contact id no unsubscribe could match.
    if (/^%unsubscribe%/i.test(url) || url.includes("/api/email/unsubscribe")) return match;
    return `href="${appendSourceTag(url, value, paramName)}"`;
  });
}
// Same idea, but for a plain-text SMS body -- finds every URL, WITH or
// WITHOUT a leading http(s)://, and appends the tag to each. Requires a
// trailing "/path" so a bare "info@pacificrimathletics.com" email mention
// (no path after the domain) is never mistaken for a link.
export function appendSourceTagToSmsBody(body, value, paramName = "el") {
  if (!value) return body;
  return String(body || "").replace(/(?<!@)(?:https?:\/\/)?(?:www\.)?[a-zA-Z0-9][a-zA-Z0-9-]*\.[a-zA-Z]{2,}\/[^\s]*/g, (url) => appendSourceTag(url, value, paramName));
}
