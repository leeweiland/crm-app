// What the person typed, without the quoted copy of our email under it. No
// imports, so any thread can use it.
function stripStyleAndScript(html) {
  return String(html || "").replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
}
export function plainJourneyText(s) {
  return stripStyleAndScript(s)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&nbsp;/gi, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\s+/g, " ").trim();
}
const QUOTE_CUT_HTML = [
  /<div[^>]*class="[^"]*gmail_quote[^"]*"[\s\S]*$/i,
  /<blockquote[\s\S]*$/i,
  /<div[^>]*id="(divRplyFwdMsg|appendonsend)"[\s\S]*$/i,
  /<hr[^>]*>\s*(?:<[^>]+>\s*)*From:[\s\S]*$/i,
];
const QUOTE_CUT_TEXT = [
  /-{3,}\s*(Original|Forwarded) message\s*-{3,}[\s\S]*$/i,
  /-{3,}\s*Original Message\s*-{3,}[\s\S]*$/,
  /\bOn\s.{5,160}?\bwrote:[\s\S]*$/,
  /\bFrom:\s.{3,160}?\b(Sent|Date|To):[\s\S]*$/,
  /\bYahoo Mail: Search, organi[sz]e, conquer[\s\S]*$/,
  /\bSent from (my )?(iPhone|iPad|Galaxy|Samsung|Android|Yahoo|Outlook)[\s\S]*$/i,
];
export function stripQuotedReply(html) {
  let s = String(html || "");
  for (const re of QUOTE_CUT_HTML) s = s.replace(re, "");
  let t = plainJourneyText(s);
  for (const re of QUOTE_CUT_TEXT) t = t.replace(re, "");
  return t.trim();
}
