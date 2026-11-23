// Campaign AI Writer (Campaigns > AI Writer tab, 2026-11-22).
// One click: research (last 5 emails per audience, older campaign stats,
// replies to campaigns, Lee's writing cache, closed-sale conversations) ->
// Claude writes one ONLINE and/or one GYM email -> each lands as a DRAFT
// copied from the newest campaign sent to only that list (same footer,
// segment, sender, theme), with only subject / preview / body swapped.
// Never sends anything.
import { randomUUID } from "crypto";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser, TS_BRIDGE_USER_ID } from "./auth_backend.js";
import { CAMPAIGNS_FILE, rollupStats } from "./campaigns_backend.js";
import { LISTS_FILE, SEGMENTS_FILE } from "./contacts_backend.js";
import { MESSAGES_PG, recentInboundMessages, sourcesForProviderIds } from "./messages_db.js";
import { inboundMessageText } from "./ai_agents_backend.js";
import { retrieveFromCache } from "./data/retrieval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WRITING_CACHE_PATH = join(__dirname, "data", "chunks_cache.json");
const SALES_CACHE_PATH = join(__dirname, "data", "sales_convos_cache.json");
const STATE_FILE = "crm_campaign_ai_writer.json";
const MODEL = "claude-opus-5-5";

export const DEFAULT_PROMPT = `Create two new email campaigns: one for ONLINE coaching and one for the ANCHORAGE GYM.

Use our existing campaigns, email analytics, customer research, and my voice cache. Draft only; do not send.

RESEARCH FIRST

1. Read the last 5 emails for each audience. Identify their topics, hooks, promises, stories, and CTAs so the next emails introduce fresh angles.

2. Review older campaign performance. You may revisit successful topics from more than 5 emails ago, but use a new hook, story, or argument—not recycled wording.

3. Evaluate performance using purchases, qualified replies, applications, bookings, and clicks where available. Treat opens as supporting evidence. Compare rates alongside audience size, send date, offer, and segment; flag missing attribution instead of assuming an email caused a sale.

4. Research our actual buyers using student stories, sales conversations, objections, applications, and renewal feedback. Distinguish online buyers from gym families and adult students. Prioritize our customer evidence over generic fitness-avatar assumptions.

5. Read my voice cache and recent emails written by me. Preserve my vocabulary, rhythm, directness, and opinions. Use my current offers and CTAs; do not invent prices, results, deadlines, scarcity, or testimonials.

COPYWRITING REFERENCES

Research relevant guidance from:
- Taki Moore: coaching offers, specificity, and buyer relevance.
- Eugene Schwartz: awareness levels and existing desire.
- John Carlton: concrete hooks and conversational directness.
- Joanna Wiebe: voice-of-customer language and clear conversion copy.
- Robert Collier: enter the conversation already happening in the reader's mind.

Use their principles selectively. Write in MY voice, not an imitation of theirs. Avoid guru language and formulaic marketing copy.

ANGLE SELECTION

Generate 5 brief angles per audience internally. Select the strongest using:
- Relevance to our buyers.
- Evidence from our analytics.
- Difference from the last 5 emails.
- A specific problem our coaching solves.
- A believable connection to the current offer.

Freshness should come from a new situation, observation, objection, or consequence—not merely a new subject line.

ONLINE EMAIL

Audience: use the actual buyer evidence, including capable adults who want strength, skill, and sustainable training.

Lead with one specific emotional tension grounded in their experience: frustration with stalled progress, wanting a meaningful physical achievement, uncertainty about training, or the desire to feel capable again.

Make the subject emotionally compelling and specific. Avoid shame, exaggerated fear, age stereotypes, and generic "unlock your potential" language.

Connect the problem to our live coaching and individualized progression. Make clear why coaching matters for this particular problem.

GYM EMAIL

Audience: Anchorage families with kids and teens, plus adults.

Choose ONE concrete, family-friendly topic relevant to what we teach: handstands, tumbling, ninja strength, aerial arts, parkour, confidence earned through learning a skill, or another supported topic.

Use a high-curiosity subject with a clear connection to the email. No vague subjects about "transformation," "potential," or "something exciting."

Keep kids, teens, and adults welcome without awkwardly listing every audience in every paragraph. If an angle is primarily for parents, write naturally to parents.

STRUCTURE AND VOICE

Use Problem → Agitate → Solve as a natural progression:
- Identify a recognizable situation.
- Explain its practical or emotional consequence without melodrama.
- Show how our coaching addresses it.
- End with one clear CTA.

Requirements:
- Approximately 100–170 words per email; shorter if the idea is complete.
- Short paragraphs and concrete language.
- Direct, conversational, and recognizably Lee.
- One central idea and one CTA.
- No filler introductions, corporate language, forced hype, or unsupported claims.
- Do not explain the copywriting framework inside the email.
- Make the solution specific to the problem rather than adding a generic sales pitch.

OUTPUT

Start with a short evidence note:
- What worked in previous campaigns.
- What the last 5 emails already covered.
- Why you selected these two angles.
Keep this concise and distinguish evidence from inference.

Then provide, for each audience:
1. Selected angle.
2. Three subject lines, with your recommended one first.
3. Preview text that adds information rather than repeating the subject.
4. Finished email with CTA.

Finish with any missing information that materially affects the drafts. If a source, analytics field, or voice cache is unavailable, say so clearly; do not pretend to have reviewed it.`;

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

// Email replies to campaigns, tied back through In-Reply-To -> SES id.
function campaignReplies() {
  if (!MESSAGES_PG) return { byCampaign: new Map(), note: "Reply attribution unavailable (messages not on Postgres)." };
  const inbound = recentInboundMessages({ channel: "email", limit: 1500 });
  const withRef = inbound.filter(m => m.inReplyTo);
  const idOf = m => (String(m.inReplyTo).match(/<([^<>\s]+)>/)?.[1] || String(m.inReplyTo)).split("@")[0];
  const sources = sourcesForProviderIds([...new Set(withRef.map(idOf))]);
  const byCampaign = new Map();
  for (const m of withRef) {
    const s = sources.get(idOf(m));
    if (!s || s.sourceType !== "campaign") continue;
    if (!byCampaign.has(s.sourceId)) byCampaign.set(s.sourceId, []);
    byCampaign.get(s.sourceId).push({ at: m.createdAt, text: inboundMessageText(m).replace(/\s+/g, " ").slice(0, 280) });
  }
  const oldest = inbound.length ? inbound[inbound.length - 1].createdAt : null;
  return { byCampaign, note: `Replies matched from the newest ${inbound.length} inbound emails (back to ${String(oldest || "").slice(0, 10)}); older campaigns' replies aren't counted.` };
}

async function retrieveSafe(path, query, topN, filter) {
  try { return (await retrieveFromCache(path, query, { topN: topN * 3 })).filter(filter || (() => true)).slice(0, topN); }
  catch (e) { return { error: e.message }; }
}

async function buildResearch(audienceKeys) {
  const lists = readJson(LISTS_FILE, []);
  const segments = readJson(SEGMENTS_FILE, []);
  const listName = id => lists.find(l => l.id === id)?.name || id;
  const segName = id => segments.find(s => s.id === id)?.name || id || "none";
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const sent = campaigns.filter(c => c.status === "sent" && c.sentAt).sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));
  const replies = campaignReplies();
  const out = { sections: [], templates: {}, gaps: [] };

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
      const rep = replies.byCampaign.get(c.id)?.length || 0;
      return `${c.sentAt.slice(0, 10)} | "${c.subject}" (campaign "${c.name}") | lists: ${(c.recipients?.listIds || []).map(listName).join("+")} | segment: ${segName(c.recipients?.segmentId)} | sent ${st.sent} | open ${pct(st.opened, st.sent)} | click ${pct(st.clicked, st.sent)} (${st.clicked}) | email replies ${rep}`;
    };
    const last5 = reached.slice(0, 5).map(c => `### ${line(c)}\nPreview text: ${c.previewText || "(none)"}\nCTA links: ${ctaLinks(c).join(" ; ") || "none"}\n${campaignText(c)}`).join("\n\n");
    const older = reached.slice(5, 60).map(line).join("\n");
    const replyLines = reached.slice(0, 40).flatMap(c => (replies.byCampaign.get(c.id) || []).slice(0, 4).map(r => `- reply to "${c.subject}" (${String(r.at).slice(0, 10)}): ${r.text}`)).slice(0, 40).join("\n");
    out.sections.push(`## ${aud.label} AUDIENCE (list "${list.name}")\nTemplate the draft will be copied from: ${template ? `"${template.name}" sent ${template.sentAt.slice(0, 10)}, CTA link ${ctaLinks(template).join(" ; ")}` : "NONE"}\n\n### LAST 5 EMAILS THIS LIST RECEIVED (newest first, full text)\n${last5 || "none"}\n\n### OLDER CAMPAIGNS TO THIS LIST (performance)\n${older || "none"}\n\n### REAL REPLIES TO RECENT CAMPAIGNS (voice of customer)\n${replyLines || "none matched"}`);

    const voiceQ = key === "online"
      ? "Lee Weiland email to adults about strength, handstands, skill, stalled progress, injuries, feeling capable again, online coaching"
      : "Lee Weiland email to Anchorage parents and kids about handstands, tumbling, ninja, parkour, aerial, confidence, the gym";
    const voice = await retrieveSafe(WRITING_CACHE_PATH, voiceQ, 10, c => c.type !== "sale_conversation");
    if (voice.error) out.gaps.push(`Voice cache unavailable: ${voice.error}`);
    else out.sections.push(`## LEE'S VOICE CACHE -- passages relevant to ${aud.label} (his own writing, scripts, and past emails)\n${voice.map(c => `--- ${c.type === "campaign" ? `EMAIL "${c.source}"${c.open_rate != null ? ` [open ${c.open_rate}%${c.ctr != null ? `, CTR ${c.ctr}%` : ""}]` : ""}` : `DOC: ${c.source}`} ---\n${String(c.text).slice(0, 1600)}`).join("\n\n")}`);

    const buyersQ = key === "online"
      ? "why they signed up for online coaching, injuries, goals, objections about price and time, what they want to be able to do"
      : "parent signing up kids or teen for the Anchorage gym, classes, schedule, tuition questions, adult student at the gym";
    const buyers = await retrieveSafe(SALES_CACHE_PATH, buyersQ, 6);
    if (buyers.error) out.gaps.push(`Sales-conversation cache unavailable: ${buyers.error}`);
    else out.sections.push(`## REAL CLOSED-SALE CONVERSATIONS (buyer evidence, retrieved for ${aud.label} -- may mix online and gym)\n${buyers.map(c => `--- ${c.source} ---\n${String(c.text).slice(0, 1400)}`).join("\n\n")}`);
  }
  out.gaps.push(replies.note);
  out.gaps.push("Purchases, applications and bookings are not attributed to individual campaigns in the CRM -- only sends, opens, clicks and email replies are.");
  return out;
}

const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    angle: { type: "string", description: "The selected angle in one or two sentences." },
    anglesConsidered: { type: "array", items: { type: "string" }, description: "The 5 brief angles you weighed (one line each, with why kept/dropped)." },
    subjects: { type: "array", items: { type: "string" }, description: "Exactly 3 subject lines, recommended first." },
    previewText: { type: "string" },
    paragraphs: { type: "array", items: { type: "string" }, description: "Email body as short paragraphs in order. The first is exactly \"%FIRSTNAME%\". Do NOT include the CTA line here. Plain text, no HTML." },
    ctaText: { type: "string", description: "The words of the single CTA link (it points to the template's existing link)." },
    afterCta: { type: "string", description: "Optional one short closing line after the CTA, or empty." },
  },
  required: ["angle", "anglesConsidered", "subjects", "previewText", "paragraphs", "ctaText"],
};
function toolFor(audienceKeys) {
  const props = { evidenceNote: { type: "string", description: "Short evidence note: what worked, what the last 5 emails covered, why these angles. Mark EVIDENCE vs INFERENCE." }, missingInfo: { type: "string", description: "Missing information that materially affects the drafts, and any source you could not review." } };
  for (const k of audienceKeys) props[k] = DRAFT_SCHEMA;
  return { name: "save_campaign_drafts", description: "Save the finished drafts.", input_schema: { type: "object", properties: props, required: ["evidenceNote", "missingInfo", ...audienceKeys] } };
}

function bodyHtml(draft, template) {
  const href = (template.blocks || []).map(b => b.html || "").join(" ").match(/<a[^>]+href="([^"]+)"/gi)?.pop()?.match(/href="([^"]+)"/i)?.[1] || "";
  const paras = (draft.paragraphs || []).map(p => String(p).trim()).filter(Boolean);
  if (paras[0] !== "%FIRSTNAME%") paras.unshift("%FIRSTNAME%");
  const parts = paras.map(p => `<div>${escapeHtml(p).replace(/\n/g, "<br>")}</div>`);
  if (draft.ctaText) parts.push(href ? `<div><b><a href="${escapeHtml(href)}"><span style="color: rgb(0, 155, 255);">${escapeHtml(draft.ctaText)}</span></a></b></div>` : `<div><b>${escapeHtml(draft.ctaText)}</b></div>`);
  if (draft.afterCta && String(draft.afterCta).trim()) parts.push(`<div>${escapeHtml(String(draft.afterCta).trim())}</div>`);
  return parts.join("<div><br></div>");
}

function createDraftFromTemplate(key, draft, template, notes) {
  const campaigns = readJson(CAMPAIGNS_FILE, []);
  const firstText = (template.blocks || []).find(b => b.type === "text");
  const now = new Date().toISOString();
  const subject = draft.subjects?.[0] || "";
  const campaign = {
    id: randomUUID(), name: `${AUDIENCES[key].label} ${subject} (AI draft)`, status: "draft",
    subject, previewText: draft.previewText || "",
    blocks: [{ id: randomUUID(), type: "text", html: bodyHtml(draft, template), style: JSON.parse(JSON.stringify(firstText?.style || {})) }],
    theme: JSON.parse(JSON.stringify(template.theme || {})), footerTemplateId: template.footerTemplateId ?? null,
    recipients: JSON.parse(JSON.stringify(template.recipients || {})),
    predictiveSend: !!template.predictiveSend, calendarEvent: null, fromUserId: template.fromUserId ?? null,
    scheduledAt: null, sentAt: null,
    stats: { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0 },
    aiDraft: { templateId: template.id, templateName: template.name, angle: draft.angle, subjects: draft.subjects, ...notes },
    createdAt: now, updatedAt: now,
  };
  campaigns.push(campaign);
  writeJson(CAMPAIGNS_FILE, campaigns);
  return campaign;
}

const jobs = new Map();
async function runJob(job, prompt, audienceKeys) {
  try {
    job.stage = "Researching campaigns, replies, voice cache and sales conversations";
    const research = await buildResearch(audienceKeys);
    const usable = audienceKeys.filter(k => research.templates[k]);
    if (!usable.length) throw new Error(research.gaps.join(" "));
    job.stage = `Writing with ${MODEL}`;
    const system = `You write email campaigns for Lee Weiland (Pacific Rim Athletics: Powerbatics online coaching, and the Anchorage gym). You are given Lee's own instructions and a research pack pulled from his CRM today (${new Date().toISOString().slice(0, 10)}). Only treat as evidence what is in the research pack; for copywriting references use what you know of those authors' principles and say so if relevant. Write only the audiences the tool asks for: ${usable.map(k => AUDIENCES[k].label).join(" and ")}. The CTA link is fixed to the template's existing link, so write CTA words that fit it. Return everything through the save_campaign_drafts tool.`;
    const user = `# LEE'S INSTRUCTIONS\n${prompt}\n\n# RESEARCH PACK\n${research.sections.join("\n\n")}\n\n# KNOWN GAPS IN THE DATA\n${research.gaps.map(g => `- ${g}`).join("\n")}`;
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, system, tools: [toolFor(usable)], tool_choice: { type: "tool", name: "save_campaign_drafts" }, messages: [{ role: "user", content: user }] }),
    });
    if (!r.ok) throw new Error(`Claude ${r.status}: ${(await r.text()).slice(0, 400)}`);
    const data = await r.json();
    const out = data.content?.find(b => b.type === "tool_use")?.input;
    if (!out) throw new Error("Claude returned no drafts");
    job.stage = "Saving drafts";
    const result = { evidenceNote: out.evidenceNote || "", missingInfo: out.missingInfo || "", gaps: research.gaps, audiences: {}, usage: data.usage, model: MODEL, finishedAt: new Date().toISOString() };
    for (const k of usable) {
      const d = out[k];
      if (!d) continue;
      const c = createDraftFromTemplate(k, d, research.templates[k], { evidenceNote: result.evidenceNote });
      result.audiences[k] = { ...d, campaignId: c.id, campaignName: c.name, templateName: research.templates[k].name };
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
    state.prompt = String(prompt || "").trim() ? String(prompt) : null;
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
