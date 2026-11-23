// Campaign AI Writer (Campaigns > AI Writer tab). v2 2026-11-22.
// One click, two Claude passes, drafts only -- never sends:
//  1. STRATEGIST (Opus 5.5 + live web search): CRM campaign analytics (last 5
//     per list in full + older stats), ActiveCampaign-era email performance,
//     closed-sale conversations, the writing-archive index + Lee's formulas,
//     quotes and stories, web research on the named copywriters -> evidence
//     note, expert brief, 10 hooks per audience, one chosen per audience.
//  2. WRITER (Opus 5.5): Lee's prompt + the chosen hook + full archive pieces
//     picked for THAT hook (past emails, scripts, stories) -> the emails.
// Each email lands as a DRAFT copied from the newest campaign sent only to
// that list (footer, segment, sender, theme, CTA link); only subject /
// preview / body change.
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, TS_BRIDGE_USER_ID } from "./auth_backend.js";
import { CAMPAIGNS_FILE, rollupStats } from "./campaigns_backend.js";
import { LISTS_FILE, SEGMENTS_FILE } from "./contacts_backend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA = (f) => join(__dirname, "data", f);
const STATE_FILE = "crm_campaign_ai_writer.json";
const EMBED_FILE = "crm_writing_archive_embeddings.json";
const MODEL = "claude-opus-5-5";

export const DEFAULT_PROMPT = `Create two new email campaigns: one for ONLINE coaching and one for the ANCHORAGE GYM. Draft only; never send.

The CRM hands you a research pack: the last 5 emails each list received (full text, open and click rates), older campaign performance, my ActiveCampaign-era email history with open/click rates, real closed-sale conversations, my writing formulas, quotes, life stories, and an index of my 90 audience-tested YouTube scripts and ~360 past emails. A second pass gives the writer the full text of the archive pieces that fit the chosen hook.

1. RESEARCH

- Read the last 5 emails for each list. Name their topics, hooks, stories, promises and CTAs. The new email must not repeat any of them.
- Review older performance. Successful topics from more than 5 emails ago can come back, but with a new hook, story or argument -- never recycled wording.
- Judge performance by clicks first, opens as support. Purchases, applications and bookings are not attributed per email -- say so instead of crediting an email with a sale. Weigh rates against audience size, date, offer and segment.
- Research our actual buyers from the sales conversations: what they wanted, what they feared, the exact words they used. Online buyers and Anchorage gym families/adult students are different people. Our evidence beats generic fitness-avatar assumptions.

2. COPYWRITING REFERENCES (search the web)

Search for current material from Taki Moore (coaching offers, specificity, buyer relevance), Eugene Schwartz (awareness levels, channeling existing desire), John Carlton (concrete hooks, conversational directness), Joanna Wiebe (voice-of-customer language, clear conversion copy) and Robert Collier (enter the conversation already in the reader's mind). Pull the few principles that matter for THIS email and cite where they came from. Use them selectively; write in my voice, not theirs. No guru language.

3. HOOKS

Pitch 10 hooks per audience before choosing. Each hook is built on a concrete spine: an object, a moment, a date, a picture, or a story from my archive or a student -- the way "the wishbone" (Thanksgiving + bending vs breaking) and "20 years from Thursday" (Thanksgiving table, then and now) worked. Look at what is happening this week (holidays, Anchorage weather and season, the current offer) and in my stories and scripts.

Pick the strongest by:
- Relevance to our real buyers.
- Evidence from our analytics.
- Clearly different from the last 5 emails.
- A specific problem our coaching solves.
- A believable bridge to the current offer.

Freshness comes from a new situation, observation, objection or consequence -- not a new subject line.

4. ONLINE EMAIL

Capable adults who want strength, skill and sustainable training. Lead with one specific emotional tension from their real experience: stalled progress, wanting a meaningful physical achievement, uncertainty about training, wanting to feel capable again. Subject is emotionally specific and curious. No shame, no exaggerated fear, no age stereotypes, no "unlock your potential". Show why live coaching and individualized progression solve THIS problem.

5. GYM EMAIL

The gym trains kids, teens AND adults. Picture three people opening this email: a parent, a 20-something, and a 50-year-old guy. It has to land for every one of them -- family friendly, and about something anyone can do or want. Pick ONE concrete topic from what we teach: handstands, tumbling, ninja strength, aerial arts, parkour, confidence earned by learning a skill. Don't write it only to parents about their kids, and don't list every audience in every paragraph. High-curiosity subject that clearly connects to the email -- never "transformation", "potential" or "something exciting".

6. WRITING

- Second person: write to "you" the whole way through. The reader is the one in the story -- "you" kick up, "you" look down. Not "a kid", "people" or "students".
- My voice: reuse my real phrases, rhythm, ellipses and one-line paragraphs from the archive pieces. Direct, conversational, opinionated, a little blunt, never corporate.
- Problem -> Agitate -> Solve as a natural story, never named.
- 100-170 words. Short paragraphs. Concrete words. One central idea.
- Exactly ONE call to action: the CTA link. No P.S., no "hit reply" ask, no second offer.
- Use my current offer and CTA wording from the last 5 emails. Never invent prices, results, deadlines, scarcity or testimonials. Only name a student or a result that appears in the research pack.

7. OUTPUT

- Evidence note: what worked before, what the last 5 emails covered, why these hooks. Mark EVIDENCE vs INFERENCE.
- Expert brief: the principles used and their sources.
- Per audience: the 10 hooks, the chosen one, three subject lines (recommended first), preview text that adds information instead of repeating the subject, and the finished email.
- Missing information that materially affects the drafts. If a source wasn't available, say so.`;

const AUDIENCES = {
  online: { label: "ONLINE", listRe: /^\s*\d*\s*ONLINE\s*$/i },
  gym: { label: "GYM", listRe: /^\s*\d*\s*GYM\s*$/i },
};

function htmlToText(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(div|p|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n").trim();
}
function escapeHtml(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function campaignText(c) { return (c.blocks || []).map(b => b.type === "image" ? "[image]" : htmlToText(b.html || b.text || "")).filter(Boolean).join("\n"); }
function pct(n, d) { return d ? `${((n / d) * 100).toFixed(1)}%` : "n/a"; }
function ctaLinks(c) { return [...(c.blocks || []).map(b => b.html || "").join(" ").matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].map(m => `${htmlToText(m[2])} -> ${m[1]}`); }
// Lee's footer/boilerplate starts at one of these; everything after is cut.
function stripFooter(t) {
  let s = String(t || "");
  for (const re of [/Coach Lee\s+Lee Weiland/i, /To make sure you keep getting these emails/i, /Want out of the loop\?/i, /Lee Weiland\s+Creator Powerbatics/i]) { const i = s.search(re); if (i > 40) s = s.slice(0, i); }
  return s.trim();
}
const cap = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n) + " [...]" : s; };

// ── Writing archive (Lee's own pieces, keyed by title) ─────────────────────
let _archive = null;
function archive() {
  if (_archive) return _archive;
  const pieces = [];
  const add = (file) => { try { for (const [title, text] of Object.entries(JSON.parse(readFileSync(DATA(file), "utf8")))) if (String(text || "").trim().length > 200) pieces.push({ title, text: stripFooter(text) }); } catch (e) { console.error("[campaign-ai-writer] archive", file, e.message); } };
  add("all_writings_content.json");
  add("all_emails_content.json");
  _archive = pieces;
  return pieces;
}
const FIXED_TITLES = [/WRITING FORMULAS/, /EMAILS PROVEN/, /EMAIL STUDY/, /EMAIL ONLY IDEAS/, /LEE STORY 1/, /LEE STORY 2/, /LEE QUOTES/];

async function embed(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 64) {
    const r = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST", headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "text-embedding-3-small", dimensions: 512, input: texts.slice(i, i + 64).map(t => t.slice(0, 6000)) }),
    });
    if (!r.ok) throw new Error(`OpenAI embed ${r.status}: ${(await r.text()).slice(0, 200)}`);
    out.push(...(await r.json()).data.map(d => d.embedding));
  }
  return out;
}
function cosine(a, b) { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return d / (Math.sqrt(x) * Math.sqrt(y) || 1); }
// One embedding per archive piece, computed once and kept in /data.
async function archiveVectors() {
  const pieces = archive();
  const cache = readJson(EMBED_FILE, {});
  const key = p => `${p.title}|${p.text.length}`;
  const missing = pieces.filter(p => !cache[key(p)]);
  if (missing.length) {
    const vecs = await embed(missing.map(p => `${p.title}\n${p.text}`));
    missing.forEach((p, i) => { cache[key(p)] = vecs[i]; });
    writeJson(EMBED_FILE, cache);
  }
  return pieces.map(p => ({ ...p, vec: cache[key(p)] }));
}
async function rankArchive(query, { filter = () => true, topN = 10 } = {}) {
  const [qv] = await embed([query]);
  return (await archiveVectors()).filter(p => p.vec && filter(p)).map(p => ({ ...p, score: cosine(qv, p.vec) })).sort((a, b) => b.score - a.score).slice(0, topN);
}

// ActiveCampaign-era email history (open/click rates) from the daily-synced
// chunks cache. Tiny student/competition sends inflate rates, so they're out.
function acHistory() {
  try {
    const chunks = JSON.parse(readFileSync(DATA("chunks_cache.json"), "utf8")).chunks.filter(c => c.type === "campaign");
    const by = new Map();
    for (const c of chunks) if (!by.has(c.source)) by.set(c.source, c);
    const rows = [...by.values()].filter(c => c.ctr != null && c.open_rate > 3 && c.open_rate < 70 && c.ctr <= 12 && !/student|competition|comp reg|entry|LINK FIXED|\(Copy\)|test/i.test(c.source));
    const fmt = c => `- "${c.source}" open ${c.open_rate}% click ${c.ctr}% :: ${cap(stripFooter(c.text).replace(/\s+/g, " "), 260)}`;
    const topClick = [...rows].sort((a, b) => b.ctr - a.ctr).slice(0, 25);
    const topOpen = [...rows].sort((a, b) => b.open_rate - a.open_rate).filter(c => !topClick.includes(c)).slice(0, 15);
    return `${rows.length} ActiveCampaign-era emails with rates (audience sizes and dates not available; mixed ONLINE/GYM lists).\nTOP BY CLICK RATE:\n${topClick.map(fmt).join("\n")}\nTOP BY OPEN RATE:\n${topOpen.map(fmt).join("\n")}`;
  } catch (e) { return `ActiveCampaign history unavailable: ${e.message}`; }
}

async function buyerEvidence(query) {
  try {
    const { retrieveFromCache } = await import("./data/retrieval.js");
    const chunks = await retrieveFromCache(DATA("sales_convos_cache.json"), query, { topN: 22 });
    let out = "", used = 0;
    for (const c of chunks) { if (used > 30000) break; const t = `--- ${c.source} ---\n${c.text}\n`; out += t; used += t.length; }
    return out;
  } catch (e) { return `Sales conversations unavailable: ${e.message}`; }
}

async function buildResearch(audienceKeys) {
  const lists = readJson(LISTS_FILE, []);
  const segments = readJson(SEGMENTS_FILE, []);
  const listName = id => lists.find(l => l.id === id)?.name || id;
  const segName = id => segments.find(s => s.id === id)?.name || id || "none";
  const sent = readJson(CAMPAIGNS_FILE, []).filter(c => c.status === "sent" && c.sentAt).sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));
  const out = { sections: [], templates: {}, last5: {}, gaps: [] };

  for (const key of audienceKeys) {
    const aud = AUDIENCES[key];
    const list = lists.find(l => aud.listRe.test(l.name || ""));
    if (!list) { out.gaps.push(`No list named like "${aud.label}" found.`); continue; }
    const reached = sent.filter(c => (c.recipients?.listIds || []).includes(list.id));
    const template = sent.find(c => { const ids = c.recipients?.listIds || []; return ids.length === 1 && ids[0] === list.id; });
    if (template) out.templates[key] = template;
    else out.gaps.push(`No sent campaign targets only "${list.name}" -- nothing to copy as the ${aud.label} template.`);
    const line = c => {
      const st = c.stats?.sent ? c.stats : rollupStats(c.id);
      return `${c.sentAt.slice(0, 10)} | "${c.subject}" (campaign "${c.name}") | lists: ${(c.recipients?.listIds || []).map(listName).join("+")} | segment: ${segName(c.recipients?.segmentId)} | sent ${st.sent} | open ${pct(st.opened, st.sent)} | click ${pct(st.clicked, st.sent)} (${st.clicked})`;
    };
    const last5 = reached.slice(0, 5).map(c => `### ${line(c)}\nPreview text: ${c.previewText || "(none)"}\nCTA links: ${ctaLinks(c).join(" ; ") || "none"}\n${campaignText(c)}`).join("\n\n");
    out.last5[key] = last5;
    out.sections.push(`## ${aud.label} LIST ("${list.name}")\nTemplate the draft is copied from: ${template ? `"${template.name}" sent ${template.sentAt.slice(0, 10)}, CTA link ${ctaLinks(template).join(" ; ")}` : "NONE"}\n\n### LAST 5 EMAILS THIS LIST RECEIVED (newest first, full text)\n${last5 || "none"}\n\n### OLDER CRM CAMPAIGNS TO THIS LIST\n${reached.slice(5, 70).map(line).join("\n") || "none"}`);
    const buyersQ = key === "online"
      ? "why they signed up for online coaching, what they wanted to be able to do, injuries, frustrations, objections about price and time"
      : "parent signing up a kid or teen for the Anchorage gym, adult student at the gym, classes, tuition questions, why they joined";
    out.sections.push(`## REAL CLOSED-SALE CONVERSATIONS (buyer evidence for ${aud.label}; the set mixes online and gym buyers)\n${await buyerEvidence(buyersQ)}`);
  }
  out.sections.push(`## ACTIVECAMPAIGN-ERA EMAIL PERFORMANCE (older history)\n${acHistory()}`);

  const pieces = archive();
  if (!pieces.length) out.gaps.push("Writing archive unavailable.");
  const fixed = FIXED_TITLES.map(re => pieces.find(p => re.test(p.title))).filter(Boolean);
  out.sections.push(`## LEE'S WRITING FORMULAS, PROVEN-EMAIL NOTES, LIFE STORIES AND QUOTES\n${fixed.map(p => `--- ${p.title} ---\n${cap(p.text, /QUOTES|STORY 2/.test(p.title) ? 12000 : 7000)}`).join("\n\n")}`);
  try {
    const idx = [];
    for (const key of audienceKeys) {
      const q = key === "online" ? "adults stuck in training, injuries, handstands, strength and skill, feeling capable, coaching" : "kids teens and parents in Anchorage, tumbling, parkour, ninja, aerial, handstands, confidence, the gym";
      idx.push(...(await rankArchive(q, { topN: 40 })).map(p => `- ${p.title} :: ${cap(p.text.replace(/\s+/g, " "), 160)}`));
    }
    out.sections.push(`## ARCHIVE INDEX (titles + openings of the most relevant of Lee's ${pieces.length} pieces; the writer gets full text of the ones that fit the chosen hook)\n${[...new Set(idx)].join("\n")}`);
  } catch (e) { out.gaps.push(`Archive ranking unavailable: ${e.message}`); }
  out.gaps.push("Email replies per campaign are not read (too slow to query live on prod).");
  out.gaps.push("Purchases, applications and bookings are not attributed to individual campaigns in the CRM -- only sends, opens and clicks.");
  return out;
}

// Streamed (long thinking + web search runs past Node fetch's 5-minute
// header timeout on a non-streamed call); events are folded back into the
// same content blocks a non-streamed response would carry.
async function streamMessage(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 400)}`);
  const content = [], partial = {};
  let stop = null, usage = {}, buf = "";
  const dec = new TextDecoder();
  const handle = (ev) => {
    if (ev.type === "message_start") usage = { ...ev.message.usage };
    else if (ev.type === "content_block_start") { content[ev.index] = { ...ev.content_block }; partial[ev.index] = ""; }
    else if (ev.type === "content_block_delta") {
      const b = content[ev.index], d = ev.delta;
      if (d.type === "text_delta") b.text = (b.text || "") + d.text;
      else if (d.type === "thinking_delta") b.thinking = (b.thinking || "") + d.thinking;
      else if (d.type === "signature_delta") b.signature = (b.signature || "") + d.signature;
      else if (d.type === "input_json_delta") partial[ev.index] += d.partial_json;
    } else if (ev.type === "content_block_stop") {
      const b = content[ev.index];
      if (partial[ev.index]) { try { b.input = JSON.parse(partial[ev.index]); } catch {} }
    } else if (ev.type === "message_delta") { stop = ev.delta?.stop_reason ?? stop; usage = { ...usage, ...ev.usage }; }
    else if (ev.type === "error") throw new Error(`Claude stream error: ${JSON.stringify(ev.error).slice(0, 300)}`);
  };
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = frame.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("");
      if (data) handle(JSON.parse(data));
    }
  }
  return { content: content.filter(Boolean), stop_reason: stop, usage };
}

async function claude(body) {
  let messages = body.messages;
  for (let turn = 0; turn < 4; turn++) {
    const data = await streamMessage({ ...body, messages });
    // Server tools (web search) can pause a long turn; continue it as-is.
    if (data.stop_reason === "pause_turn") { messages = [...messages, { role: "assistant", content: data.content }]; continue; }
    if (data.stop_reason === "refusal") throw new Error("Claude declined this request");
    const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    let json = null;
    try { json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch {}
    const sources = (data.content || []).filter(b => b.type === "web_search_tool_result" && Array.isArray(b.content)).flatMap(b => b.content.map(x => x.url)).filter(Boolean);
    return { json, text, usage: data.usage, stop: data.stop_reason, sources };
  }
  throw new Error("Claude kept pausing (web search) without finishing");
}

const HOOK_SCHEMA = (keys) => JSON.stringify({
  evidenceNote: "string -- SHORT and scannable: three labeled sections ('What worked:', 'Last 5 covered:', 'Why these hooks:'), each 2-4 lines starting with '- ', each line under 20 words, tagged (evidence) or (inference)",
  expertBrief: "string -- the copywriting principles that matter for these emails, each with its source (author + URL)",
  missingInfo: "string",
  ...Object.fromEntries(keys.map(k => [k, {
    hooks: [{ hook: "one line: the concrete spine + the tension", why: "evidence/fit, and how it differs from the last 5" }],
    chosen: "number -- index into hooks",
    brief: "string -- writer's brief for the chosen hook: the spine, the story beats (problem, consequence, how coaching solves it), which archive pieces/stories/student evidence to draw on, the bridge to the current offer and CTA",
  }])),
});
const DRAFT_SCHEMA = (keys) => JSON.stringify(Object.fromEntries(keys.map(k => [k, {
  subjects: ["3 subject lines, recommended first"],
  previewText: "string -- adds information, doesn't repeat the subject",
  paragraphs: ["\"%FIRSTNAME%\" first, then short plain-text paragraphs; the CTA line is NOT included"],
  ctaText: "string -- the words of the single CTA link",
}])));

function bodyHtml(draft, template) {
  const href = (template.blocks || []).map(b => b.html || "").join(" ").match(/<a[^>]+href="([^"]+)"/gi)?.pop()?.match(/href="([^"]+)"/i)?.[1] || "";
  const paras = (draft.paragraphs || []).map(p => String(p).trim()).filter(Boolean);
  if (paras[0] !== "%FIRSTNAME%") paras.unshift("%FIRSTNAME%");
  const parts = paras.map(p => `<div>${escapeHtml(p).replace(/\n/g, "<br>")}</div>`);
  if (draft.ctaText) parts.push(href ? `<div><b><a href="${escapeHtml(href)}"><span style="color: rgb(0, 155, 255);">${escapeHtml(draft.ctaText)}</span></a></b></div>` : `<div><b>${escapeHtml(draft.ctaText)}</b></div>`);
  return parts.join("<div><br></div>");
}

function createDraftFromTemplate(key, draft, template, notes) {
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const firstText = (template.blocks || []).find(b => b.type === "text");
  const now = new Date().toISOString();
  const subject = draft.subjects?.[0] || "";
  const campaign = {
    id: randomUUID(), name: `${AUDIENCES[key].label} ${subject}`, status: "draft",
    subject, previewText: draft.previewText || "",
    blocks: [{ id: randomUUID(), type: "text", html: bodyHtml(draft, template), style: JSON.parse(JSON.stringify(firstText?.style || {})) }],
    theme: JSON.parse(JSON.stringify(template.theme || {})), footerTemplateId: template.footerTemplateId ?? null,
    recipients: JSON.parse(JSON.stringify(template.recipients || {})),
    predictiveSend: !!template.predictiveSend, calendarEvent: null, fromUserId: template.fromUserId ?? null,
    scheduledAt: null, sentAt: null,
    stats: { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 },
    aiDraft: { templateId: template.id, templateName: template.name, subjects: draft.subjects, ...notes },
    createdAt: now, updatedAt: now,
  };
  campaigns.push(campaign);
  writeJson(CAMPAIGNS_FILE, campaigns);
  return campaign;
}

const jobs = new Map();
async function runJob(job, prompt, audienceKeys) {
  try {
    const today = new Date().toLocaleDateString("en-US", { timeZone: "America/Anchorage", weekday: "long", year: "numeric", month: "long", day: "numeric" });
    job.stage = "Researching campaigns, analytics, sales conversations and your writing archive";
    const research = await buildResearch(audienceKeys);
    const usable = audienceKeys.filter(k => research.templates[k]);
    if (!usable.length) throw new Error(research.gaps.join(" "));
    const labels = usable.map(k => AUDIENCES[k].label).join(" and ");
    const pack = `# RESEARCH PACK\n${research.sections.join("\n\n")}\n\n# KNOWN GAPS IN THE DATA\n${research.gaps.map(g => `- ${g}`).join("\n")}`;

    job.stage = "Strategist: web research on the copywriters + pitching 10 hooks per audience";
    const s1 = await claude({
      model: MODEL, max_tokens: 64000, output_config: { effort: "high" },
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 6 }],
      system: `You are the strategist for Lee Weiland's email campaigns (Pacific Rim Athletics: Powerbatics online coaching, and the Anchorage, Alaska gym). Today is ${today} in Anchorage. Follow Lee's instructions. Do the web research on the named copywriters, then study the research pack, then pitch 10 hooks per audience (${labels}) and choose one each. Only treat as evidence what is in the research pack or what you found on the web. Do NOT write the emails -- a writer does that from your brief. Finish with ONLY one JSON object (no prose around it, no code fence) shaped like:\n${HOOK_SCHEMA(usable)}`,
      messages: [{ role: "user", content: `# LEE'S INSTRUCTIONS\n${prompt}\n\n${pack}` }],
    });
    const plan = s1.json;
    if (!plan || !usable.some(k => plan[k]?.brief)) throw new Error(`Strategist returned no hooks (stop: ${s1.stop}): ${s1.text.slice(0, 300)}`);

    job.stage = "Writer: pulling the archive pieces that fit each hook + writing";
    const voice = [];
    for (const k of usable) {
      const brief = `${plan[k].hooks?.[plan[k].chosen]?.hook || ""}\n${plan[k].brief}`;
      const emails = await rankArchive(brief, { filter: p => p.title.startsWith("EMAIL:"), topN: 10 });
      const other = await rankArchive(brief, { filter: p => !p.title.startsWith("EMAIL:") && !FIXED_TITLES.some(re => re.test(p.title)), topN: 4 });
      voice.push(`## ${AUDIENCES[k].label}: LEE'S PAST EMAILS CLOSEST TO THIS HOOK (full text -- copy his rhythm and phrases)\n${emails.map(p => `--- ${p.title} ---\n${cap(p.text, 4000)}`).join("\n\n")}\n\n## ${AUDIENCES[k].label}: LEE'S SCRIPTS / WRITING CLOSEST TO THIS HOOK\n${other.map(p => `--- ${p.title} ---\n${cap(p.text, 6000)}`).join("\n\n")}`);
    }
    const formulas = archive().filter(p => /WRITING FORMULAS|LEE QUOTES/.test(p.title)).map(p => `--- ${p.title} ---\n${cap(p.text, 8000)}`).join("\n\n");
    const s2 = await claude({
      model: MODEL, max_tokens: 64000, output_config: { effort: "high" },
      system: `You write as Lee Weiland -- his emails, his voice -- for Pacific Rim Athletics. Today is ${today} in Anchorage. Follow Lee's instructions exactly (second person "you" throughout, word count, one CTA, no invented claims; the GYM email must land for a parent, a 20-something and a 50-year-old alike). Write the ${labels} email(s) from the strategist's chosen hook and brief. Make it sound like the archive pieces, not like marketing copy. The CTA link is fixed to the template's existing link; write CTA words in the style of the last 5 emails. Reply with ONLY one JSON object (no prose, no code fence) shaped like:\n${DRAFT_SCHEMA(usable)}`,
      messages: [{ role: "user", content: `# LEE'S INSTRUCTIONS\n${prompt}\n\n# STRATEGIST'S PLAN\n${JSON.stringify(Object.fromEntries(usable.map(k => [k, { chosenHook: plan[k].hooks?.[plan[k].chosen], brief: plan[k].brief }])), null, 1)}\n\nEXPERT BRIEF:\n${plan.expertBrief || ""}\n\n# LAST 5 EMAILS EACH LIST GOT (don't repeat them; match current offer and CTA wording)\n${usable.map(k => `## ${AUDIENCES[k].label}\n${research.last5[k]}`).join("\n\n")}\n\n# LEE'S VOICE\n${voice.join("\n\n")}\n\n${formulas}` }],
    });
    const out = s2.json;
    if (!out || !usable.some(k => out[k]?.paragraphs)) throw new Error(`Writer returned no drafts (stop: ${s2.stop}): ${s2.text.slice(0, 300)}`);

    job.stage = "Saving drafts";
    const result = {
      evidenceNote: plan.evidenceNote || "", expertBrief: plan.expertBrief || "", webSources: [...new Set(s1.sources)].slice(0, 20),
      missingInfo: plan.missingInfo || "", gaps: research.gaps, audiences: {},
      usage: { strategist: s1.usage, writer: s2.usage }, model: MODEL, finishedAt: new Date().toISOString(),
    };
    for (const k of usable) {
      const d = out[k];
      if (!d) continue;
      const hooks = (plan[k].hooks || []).map((h, i) => `${i === plan[k].chosen ? "★ " : ""}${h.hook}${h.why ? ` — ${h.why}` : ""}`);
      const angle = plan[k].hooks?.[plan[k].chosen]?.hook || "";
      const c = createDraftFromTemplate(k, d, research.templates[k], { angle, brief: plan[k].brief, evidenceNote: result.evidenceNote });
      result.audiences[k] = { ...d, angle, brief: plan[k].brief, anglesConsidered: hooks, campaignId: c.id, campaignName: c.name, templateName: research.templates[k].name };
    }
    for (const k of audienceKeys) if (!usable.includes(k)) result.audiences[k] = { error: research.gaps.find(g => g.includes(AUDIENCES[k].label)) || "No template" };
    const state = readJson(STATE_FILE, {});
    state.lastRun = result;
    writeJson(STATE_FILE, state);
    Object.assign(job, { status: "done", result, stage: "Done" });
  } catch (e) {
    console.error("[campaign-ai-writer]", e);
    Object.assign(job, { status: "error", error: e.message });
  }
}

export async function handleCampaignAiRequest(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/campaign-ai")) return false;
  const me = getSessionUser(req);
  if (!me || me.id === TS_BRIDGE_USER_ID) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/campaign-ai/state" && req.method === "GET") {
    const state = readJson(STATE_FILE, {});
    return sendJson(res, 200, { prompt: state.prompt || DEFAULT_PROMPT, isDefault: !state.prompt, lastRun: state.lastRun || null, running: [...jobs.values()].find(j => j.status === "running") || null });
  }
  if (p === "/api/campaign-ai/prompt" && req.method === "PUT") {
    const { prompt } = await readJsonBody(req);
    const state = readJson(STATE_FILE, {});
    state.prompt = String(prompt || "").trim() && String(prompt).trim() !== DEFAULT_PROMPT.trim() ? String(prompt) : null;
    state.promptUpdatedAt = new Date().toISOString();
    writeJson(STATE_FILE, state);
    return sendJson(res, 200, { ok: true, prompt: state.prompt || DEFAULT_PROMPT });
  }
  if (p === "/api/campaign-ai/generate" && req.method === "POST") {
    if (!process.env.ANTHROPIC_API_KEY) return sendJson(res, 500, { error: "ANTHROPIC_API_KEY is not set" });
    if ([...jobs.values()].some(j => j.status === "running")) return sendJson(res, 409, { error: "A generation is already running" });
    const body = await readJsonBody(req);
    const audienceKeys = body.audience === "online" ? ["online"] : body.audience === "gym" ? ["gym"] : ["online", "gym"];
    const prompt = String(body.prompt || "").trim() || readJson(STATE_FILE, {}).prompt || DEFAULT_PROMPT;
    const job = { id: randomUUID(), status: "running", stage: "Starting", startedAt: new Date().toISOString(), audience: audienceKeys };
    jobs.set(job.id, job);
    for (const [id, j] of jobs) if (j.status !== "running" && Date.now() - new Date(j.startedAt).getTime() > 3600e3) jobs.delete(id);
    runJob(job, prompt, audienceKeys);
    return sendJson(res, 200, { ok: true, jobId: job.id });
  }
  const jobMatch = p.match(/^\/api\/campaign-ai\/jobs\/([^/]+)$/);
  if (jobMatch && req.method === "GET") {
    const job = jobs.get(jobMatch[1]);
    if (!job) return sendJson(res, 404, { error: "Job not found (the server may have restarted)" });
    return sendJson(res, 200, { job });
  }
  return false;
}
