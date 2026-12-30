import { statusLabel, statusRefsToIds } from "./refs.js";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { readJson, writeJson, readJsonBody, sendJson, getSessionUser } from "./auth_backend.js";
import { findContactMatch, applyAdvancingStatus } from "./segments_shared.js";
import { getAllContacts, writeAllContacts, createContact, getContactsMapByIds, findContactMatchDb, updateContactById, getContactById } from "./contacts_db.js";
import { logMessage } from "./message_log.js";
import { fireTrigger, checkAutomationGoal } from "./automations_backend.js";
import { fireWorkflowTrigger, checkConversionGoal } from "./workflows_backend.js";
import { fireFlowTrigger, applicationSubmitted } from "./flows_backend.js";
import { verifyApplicationLink, attachApplicationToBooking, formResponseApplication } from "./scheduling_backend.js";
import { clientIp, lookupIpLocation, claimVisitorHistory } from "./tracking_backend.js";
import { normalizePhoneForRequest } from "./phone_util.js";
import { EVENT_TYPES_FILE, BOOKINGS_FILE, eventTypeHasSlug } from "./scheduling_backend.js";
import { syncContactFields, getContactRawByEmail } from "./sqlite_inbox.js";
import { clearOptOutsOnEngagement, clearOptOutsOnOptIn, formClearsOptOuts } from "./optin_on_engagement.js";
import { linkProtocolVisitor, INTAKE_PAGE } from "./saved_protocols.js";

const INTAKE_FORM_ID = "53b1e2cc-bf54-4e81-98f5-aa3a862fbd4e"; // 5 BIG PICTURE INTAKE
const __dirname = dirname(fileURLToPath(import.meta.url));

export const FORMS_FILE = "crm_forms.json";
export const RESPONSES_FILE = "crm_form_responses.json";
// Best-effort funnel analytics only (Forms > Drop-offs tab) -- { [formId]:
// { [stepIndex]: { [sid]: "YYYY-MM-DD" } } }, one entry per DISTINCT visitor
// who reached that step, keyed by a client-generated sessionStorage id (see
// public-form.html's stepViewSid), deliberately separate from the vid/
// visitorId ad-attribution cookie since that one is blank for most direct/
// organic traffic and would undercount every step to "1 visitor." The date
// is the visitor's FIRST-seen day for that step (never overwritten on a
// later revisit), in Anchorage's calendar day -- same timezone convention
// reporting.html's own date-range picker uses -- so the Drop-offs tab's
// period filter buckets consistently with every other report in the app.
export const STEP_VIEWS_FILE = "crm_form_step_views.json";
// "Started but not finished" captures -- one record per visitor session
// (public-form.html's sid) per form, see the /progress endpoint and
// processUnfinishedForms below.
export const PARTIALS_FILE = "crm_form_partials.json";
const DEFAULT_UNFINISHED_MINUTES = 5;
// The first Drop-offs release (Sep 13, 10:33 AKDT) stored each step's visitors as
// a plain ARRAY of ids; the date-range picker shipped two hours later switched
// to { id: "YYYY-MM-DD" } objects with no migration. A step still holding the
// old array made every later view a silent no-op (setting a string key on an
// array is dropped by JSON.stringify) -- ONLINE APP's steps all stayed arrays,
// so nothing was recorded for it after that morning -- and the date filter
// never matched the old array's ids either. Old entries were all recorded that
// first morning, hence the fixed date.
const LEGACY_STEP_VIEW_DATE = "2026-09-13";
function normalizeStepViews(forForm) {
  for (const [idx, val] of Object.entries(forForm)) {
    if (Array.isArray(val)) forForm[idx] = Object.fromEntries(val.map(sid => [sid, LEGACY_STEP_VIEW_DATE]));
  }
  return forForm;
}
// Same "which Anchorage calendar day does this instant fall on" question
// ads_backend.js's resolveRange answers for ad spend -- duplicated (not
// imported) since it's a one-line Intl call, not worth a shared module for.
function anchorageDateStr(d) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Anchorage", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// "statement"/"headline"/"image"/"video"/"calendar" are display-only content
// blocks (no answer), "page_break" is a layout marker (splits the public
// renderer into steps, Tally's one-question-at-a-time feel) -- none of
// these are validated as required and none ever carry an answer. "calendar"
// embeds one of scheduling_backend.js's booking pages inline (same
// .scheduling-inline-widget + /widget.js pattern book.html's own embed
// snippet uses) -- the booking itself still happens on that system, this
// step is just where it's shown in the form's flow. "country" is answerable
// but invisible -- public-form.html silently fills its own answer in via
// IP geolocation (see /detect-country below) rather than asking the
// visitor anything, so the SAME per-field logic-rule builder every other
// field already has (equals/contains -> hide_next or redirect) works as a
// country screen for free, no separate mechanism needed.
export const FIELD_TYPES = [
  "short_text", "long_text", "email", "phone", "first_name", "last_name",
  "number", "dropdown", "multiple_choice", "checkboxes", "date", "country",
  "statement", "headline", "image", "video", "calendar", "page_break",
];
const CHOICE_TYPES = ["dropdown", "multiple_choice", "checkboxes"];
const NON_ANSWERABLE_TYPES = ["statement", "headline", "image", "video", "calendar", "page_break"];
const ANSWERABLE_TYPES = FIELD_TYPES.filter(t => !NON_ANSWERABLE_TYPES.includes(t));

// Same two embed patterns scheduling_backend.js's widget.js offers (inline
// auto-scan + JS-driven popup overlay), scoped to forms so the Embed modal
// in form-builder.html can offer the same Inline/Popup/Direct Link choices.
const FORMS_WIDGET_JS = `(function(){
  // Appends the PARENT page's crm_vid (visitor id -- see tracking_backend.js)
  // onto the iframe's own src. The iframe is on the CRM's own origin, so it
  // can't read a cookie set by track.js running here on the Framer origin --
  // this is the only way to hand it across, same reasoning as crm_cid
  // crossing the OTHER direction via a query param on /api/email/click's
  // redirect.
  function withVid(url){
    var m = document.cookie.match(/(?:^|; )crm_vid=([^;]*)/);
    var vid = m && m[1];
    // First visit: this embed can run before track.js has set crm_vid, and the
    // booking/submission then can't be linked to the ad click that brought the
    // visitor in. Set it here instead -- track.js reuses an existing crm_vid.
    if (!vid) {
      vid = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : (function(){ var s = ''; for (var i = 0; i < 32; i++) s += Math.floor(Math.random()*16).toString(16); return s; })();
      document.cookie = 'crm_vid=' + vid + '; max-age=31536000; path=/; SameSite=Lax';
    }
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'vid=' + vid;
  }
  function injectStyles(){
    if (document.getElementById('form-widget-styles')) return;
    var s = document.createElement('style');
    s.id = 'form-widget-styles';
    s.textContent = '.form-overlay{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:999999;display:flex;align-items:center;justify-content:center;padding:20px}.form-overlay iframe{width:100%;max-width:640px;height:90vh;border:0;border-radius:12px;background:#0a0a0d}.form-overlay .form-widget-close{position:absolute;top:20px;right:24px;color:#fff;font-size:32px;cursor:pointer;background:none;border:none;line-height:1}';
    document.head.appendChild(s);
  }
  function openPopup(opts){
    injectStyles();
    var overlay = document.createElement('div');
    overlay.className = 'form-overlay';
    var close = document.createElement('button');
    close.className = 'form-widget-close';
    close.innerHTML = '\\u00d7';
    close.onclick = function(){ document.body.removeChild(overlay); };
    var iframe = document.createElement('iframe');
    iframe.src = withVid(opts.url);
    overlay.appendChild(iframe);
    overlay.appendChild(close);
    overlay.addEventListener('click', function(e){ if (e.target === overlay) document.body.removeChild(overlay); });
    document.body.appendChild(overlay);
  }
  function initInlineWidgets(){
    var els = document.querySelectorAll('.form-inline-widget[data-url]');
    for (var i = 0; i < els.length; i++){
      var el = els[i];
      if (el.getAttribute('data-form-widget-initialized')) continue;
      el.setAttribute('data-form-widget-initialized', '1');
      // Older/hand-pasted embed snippets only set min-width, which lets a
      // flex-based site builder (Framer etc.) shrink the div to its content
      // instead of stretching it to fill its column. Default to full width
      // here so that already-placed embeds pick this up too, without
      // clobbering a width the site owner deliberately set.
      if (!el.style.width) el.style.width = '100%';
      var iframe = document.createElement('iframe');
      iframe.src = withVid(el.getAttribute('data-url'));
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = '0';
      iframe.style.minHeight = el.style.height || '700px';
      el.appendChild(iframe);
    }
  }
  // The 700px fallback above is just what's shown before the form's own
  // page (public-form.html) measures its real content and posts it here --
  // once that arrives, the box fits the actual step instead of showing an
  // ugly inner scrollbar (too short) or dead space (too tall). Matched by
  // event.source since a page can have more than one inline widget.
  window.addEventListener('message', function(e){
    if (!e.data || e.data.type !== 'pf-resize' || !e.data.height) return;
    var frames = document.querySelectorAll('.form-inline-widget iframe');
    for (var i = 0; i < frames.length; i++){
      if (frames[i].contentWindow === e.source) { frames[i].parentElement.style.height = e.data.height + 'px'; break; }
    }
  });
  window.FormWidget = { initPopupWidget: openPopup };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initInlineWidgets);
  else initInlineWidgets();
})();`;

function slugField(field) {
  const base = String(field.label || field.type || field.id).toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return base || field.id;
}

// A field's `code` is the STABLE identifier flows/customFields key answers
// by -- generated once (from whatever the label happens to be at that
// moment) and never touched again, so relabeling a question later can't
// silently sever a {{payload.code}} token in an already-built flow, or
// fragment a contact's customFields history across two different keys.
// Reordering fields never touches this either, since it lives on the field
// object itself, not its position in the array. Truncated at a word
// boundary rather than a hard character cut, so it stays a real (if
// shortened) phrase instead of ending mid-word.
function codeFromLabel(label, type) {
  const base = String(label || type || "field").toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!base) return type || "field";
  let out = "";
  for (const word of base.split("_")) {
    const next = out ? `${out}_${word}` : word;
    if (next.length > 48) break;
    out = next;
  }
  return out || base.slice(0, 48) || type || "field";
}

// Backfills `.code` onto any field that doesn't have one yet (a brand-new
// field, or an existing field from before this migration) -- deduped
// against every other code already in use on this form so two same-worded
// questions ("Email", "Email") don't collide. Idempotent: a field that
// already has a code is never touched, no matter how many times this runs.
function ensureFieldCodes(fields) {
  const used = new Set(fields.map(f => f.code).filter(Boolean));
  for (const f of fields) {
    if (f.code || !ANSWERABLE_TYPES.includes(f.type)) continue;
    const base = codeFromLabel(f.label, f.type);
    let code = base, n = 2;
    while (used.has(code)) code = `${base}_${n++}`;
    f.code = code;
    used.add(code);
  }
  return fields;
}
// Self-heal for a form that's never been re-saved in the builder since this
// migration shipped -- newForm/the PATCH handler are the normal places
// codes get assigned, but only run when someone actually opens the
// builder. Called from both the public GET (so public-form.html's own
// bookingWidgetUrl has real codes to key labeledAnswers by) and the submit
// handler (belt and suspenders, in case the visitor's own load happened
// moments before this shipped). No-ops instantly once every field has one.
function selfHealFieldCodes(form, forms) {
  if (form.fields.some(f => ANSWERABLE_TYPES.includes(f.type) && !f.code)) {
    ensureFieldCodes(form.fields);
    writeJson(FORMS_FILE, statusRefsToIds(forms));
  }
}

function newField(type) {
  const id = randomUUID();
  const field = { id, type, label: "", placeholder: "", required: false, helpText: "" };
  if (CHOICE_TYPES.includes(type)) field.options = [{ id: randomUUID(), label: "Option 1" }];
  if (type === "statement") { field.label = "Statement"; field.helpText = ""; delete field.required; }
  if (type === "page_break") { delete field.label; delete field.placeholder; delete field.required; delete field.helpText; }
  return field;
}

function newForm(name) {
  const emailField = newField("email");
  emailField.label = "Email"; emailField.required = true;
  return {
    id: randomUUID(),
    name: name || "Untitled Form",
    status: "draft",
    fields: ensureFieldCodes([emailField]),
    settings: {
      submitButtonText: "Submit",
      confirmationMessage: "Thanks — we got it!",
      redirectUrl: "",
      defaultStatus: "",
      addTagIds: [],
      addListIds: [],
    },
    theme: { accentColor: "#009bff" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// A headline/statement block's label is rich text (bold/italic/underline
// from the builder's Ctrl+B/I/U), not the plain string every other field's
// label is -- stored and rendered as real HTML, so it has to be sanitized
// down to an explicit allowlist before it's trusted anywhere, since this
// flows straight into a PUBLIC page via innerHTML. Matches any tag-like
// sequence and keeps ONLY these bare tag names, discarding every attribute
// unconditionally (so a real <script>, an <img onerror=>, or the browser's
// own <span style="font-weight:normal"> -- what execCommand('bold')
// actually produces when un-bolding text that's already bold via CSS, e.g.
// a headline -- all collapse to their inner text instead of ever becoming
// live markup or leaking as visible raw-tag text). This is an allowlist,
// not a blocklist trying to catch every dangerous pattern. Idempotent, so
// re-running it on already-sanitized input is harmless.
function sanitizeRichText(raw) {
  const ALLOWED = ["b", "i", "u", "strong", "em", "br"];
  return String(raw ?? "").replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (full, slash, tag) => {
    const t = tag.toLowerCase();
    return ALLOWED.includes(t) ? `<${slash}${t}>` : "";
  });
}
// Also cleans the two per-field extras that reach the public page:
// a statement's optional link button (http/https only, so a saved
// "javascript:" link can never become a live href) and a "Show only if"
// rule (op from the same set the Logic rules use; ai_disqualify isn't
// offered there since it can't be evaluated synchronously).
const SHOW_IF_OPS = ["equals", "not_equals", "contains", "any_of", "contains_any_of", "is_answered", "is_empty"];
function sanitizeFieldExtras(f) {
  const out = { ...f };
  if (out.buttonUrl !== undefined) {
    const u = String(out.buttonUrl || "").trim();
    if (/^https?:\/\/[^\s"'<>]+$/i.test(u)) out.buttonUrl = u; else delete out.buttonUrl;
  }
  if (out.showIf !== undefined) {
    const s = out.showIf;
    if (s && typeof s === "object" && typeof s.fieldId === "string" && s.fieldId && SHOW_IF_OPS.includes(s.op)) {
      out.showIf = { fieldId: s.fieldId, op: s.op, value: String(s.value ?? "").slice(0, 500) };
    } else delete out.showIf;
  }
  return out;
}
function sanitizeRichTextFields(fields) {
  return fields.map(f => sanitizeFieldExtras((f.type === "headline" || f.type === "statement") ? { ...f, label: sanitizeRichText(f.label) } : f));
}
// A field with a "Show only if" rule whose condition isn't met right now
// (e.g. the Android download button while the answer is "iPhone") --
// skipped by required-field validation, same as public-form.html does.
function fieldShown(f, answers, fields) {
  if (!f.showIf?.fieldId) return true;
  if (fields && !fields.some(x => x.id === f.showIf.fieldId)) return true; // its question was deleted
  return evalRuleServerSide(f.showIf, answers[f.showIf.fieldId]);
}

function publicForm(form) {
  // Strips internal routing config (defaultStatus/addTagIds/addListIds) —
  // the public renderer only needs what it displays and submits against.
  // An "ai_disqualify" logic rule's value (the actual disqualification
  // criteria) is stripped -- the client needs to know the rule EXISTS (to
  // call the ai-screen endpoint after that field's answer settles) but
  // never the criteria text itself, or a visitor could read it straight
  // out of the page source and word their answer to dodge it.
  return {
    id: form.id, name: form.name, theme: form.theme,
    fields: sanitizeRichTextFields(form.fields).map(f => {
      if (!(f.logic || []).some(r => r.op === "ai_disqualify")) return f;
      return { ...f, logic: f.logic.map(r => r.op === "ai_disqualify" ? { ...r, value: undefined } : r) };
    }),
    settings: {
      submitButtonText: form.settings.submitButtonText,
      confirmationMessage: form.settings.confirmationMessage,
      redirectUrl: form.settings.redirectUrl,
      captureUnfinished: !!form.settings.captureUnfinished,
      saveEachStep: !!form.settings.saveEachStep,
    },
  };
}

// ── Same raw-fetch pattern ai_agents_backend.js's generateAgentReply uses
// for Claude -- duplicated rather than imported (separate concerns, and
// this only ever needs a single non-streaming yes/no classification, not
// that function's full conversational-reply shape). ──────────────────────
async function askClaudeYesNo(systemPrompt, userText) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-sonnet-5", max_tokens: 10,
      system: systemPrompt,
      messages: [{ role: "user", content: userText }],
    }),
  });
  if (!r.ok) throw new Error(`Anthropic error ${r.status}: ${await r.text()}`);
  const d = await r.json();
  const textBlock = (d.content || []).find(b => b.type === "text");
  return String(textBlock?.text || "").trim().toUpperCase().startsWith("PASS");
}

// Same evalCondition op set public-form.html's client-side logic already
// evaluates -- duplicated here (not imported, this is a fully independent
// deployment) purely for country/ai_disqualify rules, since ONLY those two
// need a server round-trip a client can't fake. equals/not_equals/contains/
// is_answered/is_empty on any other field type were never enforceable
// server-side even before this (a determined visitor could always POST
// straight to /submit) -- not a regression this introduces.
function evalRuleServerSide(rule, value) {
  if (rule.op === "is_answered") return Array.isArray(value) ? value.length > 0 : !!String(value || "").trim();
  if (rule.op === "is_empty") return Array.isArray(value) ? value.length === 0 : !String(value || "").trim();
  // Case-insensitive from here down -- matches the client-side evalCondition
  // in public-form.html (a respondent typing "Unemployed" should trip the
  // same rule as "unemployed"), which matters here since this function is
  // what actually re-verifies a country field's rules server-side.
  const lc = (s) => String(s ?? "").toLowerCase();
  const target = lc(rule.value);
  const arr = Array.isArray(value) ? value.map(lc) : null;
  const scalar = arr ? "" : lc(value);
  if (rule.op === "equals") return arr ? arr.includes(target) : scalar === target;
  if (rule.op === "not_equals") return arr ? !arr.includes(target) : scalar !== target;
  if (rule.op === "contains") return arr ? arr.includes(target) : scalar.includes(target);
  if (rule.op === "any_of") {
    const candidates = target.split(",").map(s => s.trim()).filter(Boolean);
    return arr ? arr.some(v => candidates.includes(v)) : candidates.includes(scalar);
  }
  if (rule.op === "contains_any_of") {
    const candidates = target.split(",").map(s => s.trim()).filter(Boolean);
    return arr ? arr.some(v => candidates.includes(v)) : candidates.some(c => scalar.includes(c));
  }
  return false;
}

// Defense in depth for the two screening mechanisms that matter enough to
// re-verify server-side: a "country" field's own hide_next/redirect rules
// (re-detected from the REAL request IP, not whatever the client claims
// its answers object says) and any ai_disqualify rule (re-run against the
// actually-submitted answer). The client-side gate already keeps a normal
// visitor from reaching Submit in either case -- this is what actually
// stops a submission if that's bypassed. Every other rule type was never
// server-enforced before this either (see evalRuleServerSide above), so
// this intentionally doesn't try to become a general server-side logic
// engine -- just closes the two paths framed as real disqualification.
async function checkSubmissionDisqualified(form, answers, req) {
  const countryFields = form.fields.filter(f => f.type === "country");
  if (countryFields.length) {
    const location = await lookupIpLocation(clientIp(req)).catch(() => null);
    const country = location?.country || "";
    for (const f of countryFields) {
      for (const rule of f.logic || []) {
        if ((rule.action === "hide_next" || rule.action === "redirect") && evalRuleServerSide(rule, country)) return true;
      }
    }
  }
  if (process.env.ANTHROPIC_API_KEY) {
    // Every ai_disqualify rule on the form gets re-checked at submit time
    // (the client-side gate a savvy visitor could bypass isn't enough) --
    // a form with two or three such questions was running these Claude
    // round trips one after another, adding their full latency together
    // on top of the booking itself. They're independent checks, so run
    // them concurrently instead; still disqualified if ANY of them fails.
    const checks = [];
    for (const f of form.fields) {
      for (const rule of f.logic || []) {
        if (rule.op !== "ai_disqualify" || !rule.value) continue;
        if (rule.action !== "hide_next" && rule.action !== "redirect") continue;
        checks.push(
          askClaudeYesNo(
            `You are screening one answer to a single form question against a business's disqualification criteria. Given the criteria and the respondent's answer, decide whether the answer PASSES (does not match the disqualifying criteria) or FAILS (matches it). Reply with EXACTLY one word: PASS or FAIL. Nothing else.\n\nDisqualification criteria: ${rule.value}`,
            `Respondent's answer to "${f.label || "this question"}": ${String(answers[f.id] ?? "")}`
          ).then(pass => !pass).catch(() => false) // a failed/rate-limited call blocks nobody
        );
      }
    }
    if (checks.length) {
      const results = await Promise.all(checks);
      if (results.some(Boolean)) return true;
    }
  }
  return false;
}

function validateAnswers(fields, answers) {
  for (const field of fields) {
    if (!ANSWERABLE_TYPES.includes(field.type) || !field.required) continue;
    if (!fieldShown(field, answers, fields)) continue;
    const val = answers[field.id];
    const empty = field.type === "checkboxes" ? !Array.isArray(val) || val.length === 0 : val === undefined || val === null || String(val).trim() === "";
    if (empty) return `"${field.label || field.type}" is required`;
  }
  return null;
}

// Upserts a CRM contact from a submission the same way import_backend.js's
// manual importer does — matched by email first, then phone, so a repeat
// submission (or a contact who already exists from another channel) merges
// instead of duplicating. Returns null if the form carried neither an email
// nor a phone field with a value AND no bookedIdentity fallback applies,
// since there's nothing to key a contact on.
//
// bookedIdentity is the real name/email/phone a visitor just typed into an
// in-form calendar step's OWN booking form (public-form.html's
// bookCalendarStep forwards it from scheduling_backend.js's booking
// response) -- used ONLY as a fallback for whichever of email/phone/name
// this form has no dedicated field for, so a funnel that collects identity
// exclusively through its trailing calendar step (e.g. "ONLINE APP") still
// matches the SAME contact scheduling_backend.js already created/matched
// for that booking, instead of this function failing to match any contact
// at all (confirmed live 2026-09-13: every response on that form showed
// "Unmatched" despite a real contact existing from the booking).
function upsertContactFromSubmission(form, answers, bookedIdentity) {
  const emailField = form.fields.find(f => f.type === "email");
  const phoneField = form.fields.find(f => f.type === "phone");
  const firstField = form.fields.find(f => f.type === "first_name");
  const lastField = form.fields.find(f => f.type === "last_name");
  const email = emailField ? String(answers[emailField.id] || "").trim().toLowerCase() : String(bookedIdentity?.email || "").trim().toLowerCase();
  const phone = phoneField ? String(answers[phoneField.id] || "").trim() : String(bookedIdentity?.phone || "").trim();
  if (!email && !phone) return null;
  const [bookedFirst, ...bookedRest] = String(bookedIdentity?.name || "").trim().split(/\s+/);
  const bookedLast = bookedRest.join(" ");

  let contact = findContactMatchDb(email, phone);
  const prevStatus = contact ? contact.status : "";
  const prevTags = contact ? [...contact.tags] : [];
  const prevListIds = contact ? [...contact.listIds] : [];
  const isNew = !contact;

  // A field can be explicitly mapped (mapToCustomFieldId, set in the
  // builder's field settings) to an EXISTING custom field definition from
  // crm_custom_fields.json -- e.g. one imported from Close -- so the answer
  // lands in the same field contact-detail.html/segments/etc. already know
  // about, keyed by that definition's real id. Unmapped fields fall back to
  // f.code -- the stable per-field key (see ensureFieldCodes) -- so a
  // question's customField key survives being reworded later instead of
  // fragmenting into a new key every time (slugField(f) is only a last
  // resort now, for the rare field saved before this migration that
  // somehow still has no code).
  const customFields = {};
  for (const f of form.fields) {
    if (!ANSWERABLE_TYPES.includes(f.type)) continue;
    if ([emailField?.id, phoneField?.id, firstField?.id, lastField?.id].includes(f.id)) continue;
    if (answers[f.id] === undefined || answers[f.id] === "") continue;
    customFields[f.mapToCustomFieldId || f.code || slugField(f)] = answers[f.id];
  }

  if (contact) {
    if (firstField && answers[firstField.id]) contact.first = answers[firstField.id];
    else if (!firstField && bookedFirst) contact.first = bookedFirst;
    if (lastField && answers[lastField.id]) contact.last = answers[lastField.id];
    else if (!lastField && bookedLast) contact.last = bookedLast;
    if (email) contact.email = email;
    if (phone) contact.phone = phone;
    contact.customFields = { ...contact.customFields, ...customFields };
    // Only-if-blank is the safe default for a plain lead-capture form (an
    // established contact's real pipeline stage shouldn't get clobbered by
    // someone re-filling a generic form) -- but a form built around booking
    // a call is different: completing it (new or returning contact either
    // way) IS the actual event this status represents, same as the
    // calendar step's own "on booking, set status" in scheduling_backend.js's
    // upsertContactFromBooking. Either way, applyAdvancingStatus only ever
    // moves a contact FORWARD in the Settings > Statuses hierarchy -- a
    // blacklisted contact re-filling a booking-step form, or an already-
    // ENROLLED contact mistakenly booking a second call, must never get
    // silently knocked back down to this form's default status.
    const hasCalendarStep = form.fields.some(f => f.type === "calendar" && f.eventTypeSlug);
    if (form.settings.defaultStatus && (hasCalendarStep || !contact.status)) applyAdvancingStatus(contact, form.settings.defaultStatus);
    if (formClearsOptOuts(form)) clearOptOutsOnEngagement(contact); // gym app or booking = they want to hear from us
    else clearOptOutsOnOptIn(contact, { email, phone }); // any other form they submit = opted back in
  } else {
    contact = {
      id: randomUUID(), type: "lead", accountName: "",
      first: firstField ? (answers[firstField.id] || "") : bookedFirst || "", last: lastField ? (answers[lastField.id] || "") : bookedLast || "",
      email, phone, status: statusLabel(form.settings.defaultStatus) || "", tags: [], listIds: [], customFields,
      source: "form", ownerId: null, emailOptOut: false, smsOptOut: false,
      externalIds: { acContactId: null, closeLeadId: null },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
  }

  (form.settings.addTagIds || []).forEach(tagId => { if (!contact.tags.includes(tagId)) contact.tags.push(tagId); });
  (form.settings.addListIds || []).forEach(listId => { if (!contact.listIds.includes(listId)) contact.listIds.push(listId); });
  contact.updatedAt = new Date().toISOString();
  // Just this one contact -- this used to be writeAllContacts(every contact),
  // i.e. a full 176k-row Postgres upsert (and a reload on every other
  // thread) for each form submission.
  if (isNew) createContact(contact); else updateContactById(contact.id, () => contact);
  // Without this, a form-created (or form-updated) contact's real status/
  // name/etc. never reaches the Inbox sidebar's SQLite snapshot until
  // something else happens to touch this contact -- confirmed live: a
  // brand-new form submission showed up with a blank "Set status..." row
  // even though the contact record itself already had a real status from
  // form.settings.defaultStatus.
  try { syncContactFields(contact.id, contact); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }

  // Same "only fire for genuinely new membership" rule contacts_backend.js
  // uses for its PATCH handler, so a repeat form submission from an already
  // subscribed contact doesn't re-enroll them into a list-subscribe automation.
  contact.tags.filter(id => !prevTags.includes(id)).forEach(tagId => { fireTrigger("tag_added", { contactId: contact.id, tagId }); fireWorkflowTrigger("tag_added", { contactId: contact.id, tagId }); });
  contact.listIds.filter(id => !prevListIds.includes(id)).forEach(listId => { fireTrigger("list_subscribe", { contactId: contact.id, listId }); fireWorkflowTrigger("list_subscribe", { contactId: contact.id, listId }); });

  // A status this form set reaches a goal, same as a status changed by hand.
  if (!isNew && contact.status !== prevStatus) {
    checkConversionGoal("lead_status_change", contact.id, contact.status);
    checkAutomationGoal("lead_status_change", contact.id, contact.status);
  }

  return { contact, isNew };
}

export async function handleFormsRequest(req, res, url) {
  const p = url.pathname;

  // ── Public: form renderer + submission — no auth, only published forms ──
  const publicFormMatch = p.match(/^\/api\/public\/forms\/([^/]+)$/);
  if (publicFormMatch && req.method === "GET") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === publicFormMatch[1]);
    if (!form || form.status !== "published") return sendJson(res, 404, { error: "Form not found" });
    selfHealFieldCodes(form, forms);
    return sendJson(res, 200, { form: publicForm(form) });
  }
  // A "country" field never asks the visitor anything -- this silently
  // resolves it from the real request IP so public-form.html can drop the
  // answer straight into the SAME per-field logic-rule builder (equals/
  // contains -> hide_next/redirect) every other field type already has.
  const detectCountryMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/detect-country$/);
  if (detectCountryMatch && req.method === "GET") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === detectCountryMatch[1]);
    if (!form || form.status !== "published") return sendJson(res, 404, { error: "Form not found" });
    const location = await lookupIpLocation(clientIp(req)).catch(() => null);
    return sendJson(res, 200, { country: location?.country || "" });
  }

  // AI screen: re-reads the field's REAL configured criteria server-side
  // (from its ai_disqualify logic rule, by fieldId) -- a client-supplied
  // prompt is never trusted, or any visitor could point this at an
  // arbitrary Anthropic call on the business's own API key/dime.
  const aiScreenMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/ai-screen$/);
  if (aiScreenMatch && req.method === "POST") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === aiScreenMatch[1]);
    if (!form || form.status !== "published") return sendJson(res, 404, { error: "Form not found" });
    const { fieldId, answer } = await readJsonBody(req);
    const field = form.fields.find(f => f.id === fieldId);
    const rule = field?.logic?.find(r => r.op === "ai_disqualify");
    if (!rule?.value) return sendJson(res, 200, { pass: true }); // screening was turned off/removed since the page loaded -- fail open, not closed
    if (!process.env.ANTHROPIC_API_KEY) return sendJson(res, 200, { pass: true }); // not configured -- same fail-open reasoning
    try {
      const pass = await askClaudeYesNo(
        `You are screening one answer to a single form question against a business's disqualification criteria. Given the criteria and the respondent's answer, decide whether the answer PASSES (does not match the disqualifying criteria) or FAILS (matches it). Reply with EXACTLY one word: PASS or FAIL. Nothing else.\n\nDisqualification criteria: ${rule.value}`,
        `Respondent's answer to "${field.label || "this question"}": ${String(answer ?? "")}`
      );
      return sendJson(res, 200, { pass });
    } catch {
      return sendJson(res, 200, { pass: true }); // a failed/rate-limited call blocks nobody -- same fail-open reasoning as above
    }
  }

  // Best-effort funnel beacon -- fired once per step by public-form.html's
  // renderStep. Never blocks/errors toward the visitor either way (a bad
  // body or an unpublished/missing form just no-ops), since this only feeds
  // the Drop-offs tab, not the actual submission.
  const stepViewMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/step-view$/);
  if (stepViewMatch && req.method === "POST") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === stepViewMatch[1]);
    if (form && form.status === "published") {
      const { stepIndex, sid } = await readJsonBody(req).catch(() => ({}));
      const idx = Number(stepIndex);
      if (Number.isInteger(idx) && idx >= 0 && sid) {
        const views = readJson(STEP_VIEWS_FILE, {});
        const forForm = normalizeStepViews(views[form.id] || (views[form.id] = {}));
        const forStep = forForm[idx] || (forForm[idx] = {});
        if (!(sid in forStep)) { forStep[sid] = anchorageDateStr(new Date()); writeJson(STEP_VIEWS_FILE, views); }
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // Saves a visitor's answers-so-far while they're still on the form (only
  // when the form's "capture unfinished" setting is on). Every Next/Back/
  // answer change sends the answers; any other click just bumps
  // lastActivityAt. processUnfinishedForms (scheduler) fires the
  // form_abandoned flow trigger once they've gone quiet for the form's
  // configured minutes without submitting or booking.
  const progressMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/progress$/);
  if (progressMatch && req.method === "POST") {
    const form = readJson(FORMS_FILE, []).find(f => f.id === progressMatch[1]);
    const body = await readJsonBody(req).catch(() => ({}));
    const { sid, answers, vid, timezone, nextHidden } = body || {};
    if (form && form.status === "published" && form.settings?.captureUnfinished && typeof sid === "string" && sid && sid.length <= 100) {
      const now = new Date().toISOString();
      let cleaned = null;
      if (answers && typeof answers === "object") {
        cleaned = {};
        for (const f of form.fields) {
          if (!ANSWERABLE_TYPES.includes(f.type)) continue;
          const v = answers[f.id];
          if (v === undefined || v === null || v === "") continue;
          cleaned[f.id] = Array.isArray(v) ? v.slice(0, 50).map(x => String(x).slice(0, 500)) : String(v).slice(0, 5000);
        }
      }
      const partials = readJson(PARTIALS_FILE, []);
      let rec = partials.find(x => x.formId === form.id && x.sid === sid);
      if (!rec) {
        rec = { id: randomUUID(), formId: form.id, sid, vid: typeof vid === "string" ? vid.slice(0, 100) : null, answers: {}, startedAt: now, status: "open" };
        partials.push(rec);
      }
      if (rec.status === "open") {
        if (cleaned) {
          // Phone normalized once per new value (same as submit), not on
          // every ping.
          for (const pf of form.fields.filter(ff => ff.type === "phone")) {
            if (!cleaned[pf.id]) continue;
            if (rec.rawPhone === cleaned[pf.id] && rec.answers?.[pf.id]) { cleaned[pf.id] = rec.answers[pf.id]; continue; }
            rec.rawPhone = cleaned[pf.id];
            cleaned[pf.id] = await normalizePhoneForRequest(req, cleaned[pf.id]).catch(() => cleaned[pf.id]);
          }
          rec.answers = cleaned;
        }
        if (typeof timezone === "string" && timezone.length < 64) rec.timezone = timezone;
        if (typeof nextHidden === "boolean") rec.blocked = nextHidden;
        rec.lastActivityAt = now;
        // Closed records older than 30 days and open ones idle 7+ days are
        // dropped so this file stays small. Re-read so a scheduler tick's
        // write in the meantime isn't lost.
        const cutoffClosed = Date.now() - 30 * 86400000, cutoffOpen = Date.now() - 7 * 86400000;
        const fresh = readJson(PARTIALS_FILE, []);
        const idx = fresh.findIndex(x => x.id === rec.id);
        if (idx >= 0) { if (fresh[idx].status === "open") fresh[idx] = rec; } else fresh.push(rec);
        writeJson(PARTIALS_FILE, fresh.filter(x => new Date(x.lastActivityAt || x.startedAt).getTime() > (x.status === "open" ? cutoffOpen : cutoffClosed)));
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // "Save answers after every step" (form setting saveEachStep): public-
  // form.html posts the answers so far once each time the visitor clicks
  // Next past a page break (and when a choice answer changes -- see
  // saveStepNow there), never per keystroke. Writes every MAPPED, non-empty
  // answer onto the contact (found/created by the form's email/phone
  // answers) and keeps ONE draft response per visit (partial: true, keyed
  // by the same per-visit sid the Drop-offs beacon uses) that the final
  // submit completes instead of adding a second row. No flows, no tags/
  // lists/status, no inbox log -- all of that stays on the real submit.
  const saveStepMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/save-step$/);
  if (saveStepMatch && req.method === "POST") {
    const form = readJson(FORMS_FILE, []).find(f => f.id === saveStepMatch[1]);
    if (!form || form.status !== "published" || !form.settings?.saveEachStep) return sendJson(res, 404, { error: "Form not found" });
    if (!saveStepRateOk(clientIp(req), form.id)) return sendJson(res, 429, { error: "Too many requests" });
    const body = await readJsonBody(req).catch(() => ({}));
    const { sid, answers, timezone } = body || {};
    if (typeof sid !== "string" || !sid || sid.length > 100 || !answers || typeof answers !== "object" || Array.isArray(answers)) return sendJson(res, 400, { error: "Bad request" });
    try {
      const result = await saveStepProgress(form, sid, answers, typeof timezone === "string" && timezone.length < 64 ? timezone : "", req);
      // A browser that viewed a saved-protocol page (/p/<slug>): its page goes on this contact.
      if (result?.contactId) linkProtocolVisitor(req, result.contactId);
      return sendJson(res, 200, { ok: true, saved: !!result });
    } catch (e) {
      console.error("[forms] save-step failed", form.id, e.message);
      return sendJson(res, 200, { ok: false }); // best-effort -- never blocks the visitor
    }
  }

  // Name/email/phone for a personal application link (see public-form.html's appLink).
  const prefillMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/application-prefill$/);
  if (prefillMatch && req.method === "GET") {
    const booking = verifyApplicationLink(url.searchParams.get("ab") || "", prefillMatch[1], url.searchParams.get("at") || "");
    if (!booking) return sendJson(res, 404, { error: "Link not found" });
    const c = booking.contactId ? getContactById(booking.contactId) : null;
    const [bf, ...bl] = String(booking.name || "").trim().split(/\s+/);
    return sendJson(res, 200, { first: c?.first || bf || "", last: c?.last || bl.join(" "), email: c?.email || booking.email || "", phone: c?.phone || booking.phone || "" });
  }

  const submitMatch = p.match(/^\/api\/public\/forms\/([^/]+)\/submit$/);
  if (submitMatch && req.method === "POST") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === submitMatch[1]);
    if (!form || form.status !== "published") return sendJson(res, 404, { error: "Form not found" });
    selfHealFieldCodes(form, forms);
    const { answers, vid, bookedIdentity, timezone: rawTimezone, sid, applicationLink } = await readJsonBody(req);
    if (typeof sid === "string" && sid) markPartialCompleted(form.id, sid);
    // IANA name ("Europe/London") from the visitor's browser -- validated
    // since this is an unauthenticated body that ends up in a Sheet/email.
    let timezone = "";
    try { if (typeof rawTimezone === "string" && rawTimezone.length < 64) { new Intl.DateTimeFormat("en-US", { timeZone: rawTimezone }); timezone = rawTimezone; } } catch { /* not a real timezone -- leave blank */ }
    const cleanAnswers = answers && typeof answers === "object" ? answers : {};
    const validationError = validateAnswers(form.fields, cleanAnswers);
    if (validationError) return sendJson(res, 400, { error: validationError });
    // A phone typed in national format ("07956 650003") is made internationally
    // dialable here, once, so the contact, the response record, the flow payload
    // (-> notification email/Sheet) and every later SMS/call all see the same
    // number -- see phone_util.js for how the country is decided.
    for (const pf of form.fields.filter(ff => ff.type === "phone")) {
      if (cleanAnswers[pf.id]) cleanAnswers[pf.id] = await normalizePhoneForRequest(req, cleanAnswers[pf.id]);
    }
    // Defense in depth -- the client-side gate (a country/ai_disqualify
    // logic rule hiding Next) already keeps a normal visitor from ever
    // reaching Submit, but this is what actually stops a submission if
    // that's bypassed.
    if (await checkSubmissionDisqualified(form, cleanAnswers, req).catch(() => false)) {
      return sendJson(res, 403, { error: "This submission doesn't meet the requirements to continue." });
    }

    const result = upsertContactFromSubmission(form, cleanAnswers, bookedIdentity && typeof bookedIdentity === "object" ? bookedIdentity : null);

    // contactId is returned so the form iframe (public-form.html, itself
    // served from the CRM's own origin) can hand it off to the PARENT page
    // via postMessage -- the same cross-origin problem /api/email/click has
    // (see tracking_backend.js/track.js): a cookie set from a response on
    // this origin would never be visible to document.cookie on the Framer
    // site the iframe is embedded in.
    //
    // Sent BEFORE the bookkeeping below (writing to RESPONSES_FILE, logging,
    // firing triggers) -- none of it changes what the visitor sees redirect
    // to, so there's no reason the redirect should wait on it. On a form
    // with a lot of history (RESPONSES_FILE only ever grows, one entry per
    // submission ever taken) that write alone was adding real, and
    // needlessly felt, latency to every single submission.
    sendJson(res, 200, { ok: true, contactId: result?.contact.id || null, confirmationMessage: form.settings.confirmationMessage, redirectUrl: form.settings.redirectUrl || null });

    // setImmediate, not just "unawaited code after sendJson" -- Node is
    // single-threaded, so synchronous work placed right after sendJson()
    // still runs before the process ever yields to actually flush the
    // response over the socket, gaining nothing. Deferring to the next
    // event-loop tick lets the redirect the visitor is waiting on go out
    // first, THEN does this bookkeeping (none of which affects what they
    // see) -- writing to RESPONSES_FILE (which only ever grows, one entry
    // per submission ever taken) was adding real, needlessly felt latency
    // to every single submission otherwise.
    setImmediate(() => {
      // Retroactively attribute every anonymous page visit this browser made
      // BEFORE this submission (the ad click that brought them here, any
      // pages they browsed) to the contact just created/matched -- see
      // claimVisitorHistory's own comment for why.
      if (result?.contact.id && vid) claimVisitorHistory(vid, result.contact.id);
      if (result?.contact.id) linkProtocolVisitor(req, result.contact.id);
      const responses = readJson(RESPONSES_FILE, []);
      // A "save after every step" visit already has a draft row (partial,
      // same sid) -- complete that one in place (same id) rather than
      // adding a second row for the same visit.
      const draftIdx = typeof sid === "string" && sid ? responses.findIndex(r => r.formId === form.id && r.partial && r.sid === sid) : -1;
      const response = { id: draftIdx >= 0 ? responses[draftIdx].id : randomUUID(), formId: form.id, contactId: result?.contact.id || null, answers: cleanAnswers, timezone, submittedAt: new Date().toISOString(), ...(typeof sid === "string" && sid && form.settings?.saveEachStep ? { sid: sid.slice(0, 100) } : {}) };
      if (draftIdx >= 0) { response.startedAt = responses[draftIdx].startedAt; responses[draftIdx] = response; } else responses.push(response);
      writeJson(RESPONSES_FILE, responses);

      // An application sent for a staff-booked call (personal link, or the
      // same form filled some other way while a flow waits for it): put the
      // answers on the booking and let the waiting flow carry on.
      try {
        const linked = applicationLink && typeof applicationLink === "object" ? verifyApplicationLink(String(applicationLink.ab || ""), form.id, String(applicationLink.at || "")) : null;
        if (linked) attachApplicationToBooking(linked.id, formResponseApplication(form, response), `form "${form.name}"`);
        const appContactId = linked?.contactId || result?.contact.id;
        if (appContactId) applicationSubmitted({ contactId: appContactId, formId: form.id, bookingId: linked?.id || null }).catch(e => console.error("[forms] application hand-off failed:", e.message));
      } catch (e) { console.error("[forms] application link failed:", e.message); }

      if (result?.contact.id) {
        // Log the submission itself as an inbound Inbox activity -- otherwise
        // a form fill only shows up as a contact getting created/updated,
        // with no trace in the conversation thread that they reached out.
        const answerLines = form.fields
          .filter(f => ANSWERABLE_TYPES.includes(f.type) && cleanAnswers[f.id] !== undefined && cleanAnswers[f.id] !== "")
          .map(f => `${f.label || f.type}: ${Array.isArray(cleanAnswers[f.id]) ? cleanAnswers[f.id].join(", ") : cleanAnswers[f.id]}`);
        // Full body is one Q&A block per blank-line-separated paragraph --
        // NOT a single "\n" (a multi-line textarea answer already carries its
        // own embedded "\n"s, which would be visually indistinguishable from
        // the separators between different fields once everything's joined
        // into one flat string; "\n\n" can't collide with a single embedded
        // newline). The conversation panel's noteBubbleHtml splits back on
        // "\n\n" to render each field as its own bold-label/plain-answer
        // block. bodyPreview stays " · "-joined on purpose: it's a
        // single-line summary (inbox list rows, sidebar), where line breaks
        // would just collapse anyway.
        const answerSummary = answerLines.join(" · ");
        logMessage({
          channel: "form", direction: "inbound", contactId: result.contact.id,
          sourceType: "form", sourceId: form.id,
          subject: `Form: ${form.name}`, body: answerLines.join("\n\n"), bodyPreview: answerSummary.slice(0, 200),
          status: "received",
        });
        fireTrigger("form_submitted", { contactId: result.contact.id, formId: form.id });
        fireWorkflowTrigger("form_submitted", { contactId: result.contact.id, formId: form.id });
        // Dual-keyed: by f.code (the stable key -- see ensureFieldCodes --
        // that a REGENERATED {{payload.x}} token will use going forward,
        // immune to this question ever being reworded) AND by f.label (kept
        // for backward compat, so a flow template someone already built
        // against the current wording keeps working right up until the
        // next time this question's label actually changes -- exactly the
        // same as it always has, no regression). The "pull sample data"
        // picker (flows_backend.js's /samples, flow-builder.html) filters
        // the label-keyed duplicates back out so it only ever offers the
        // stable one.
        const labeledAnswers = labeledAnswersFor(form, cleanAnswers);
        // Not an answerable question, so it's added here -- never over a
        // real question a form happens to have labeled "Timezone".
        if (timezone && !("Timezone" in labeledAnswers)) labeledAnswers["Timezone"] = timezone;
        fireFlowTrigger("form_submitted", { contactId: result.contact.id, formId: form.id, payload: labeledAnswers });
      }
    });
    return true;
  }

  // Clean public URL (/f/:id) -- just hands back the same static SPA shell
  // as the file route below would; the form id is read client-side from
  // location.pathname, so no server-side templating is needed.
  const shareMatch = p.match(/^\/f\/[^/]+$/);
  if (shareMatch && req.method === "GET") {
    // The Big Picture Intake is the Framer page /big-picture-intake (Lee,
    // 2026-12-29); this address only fills the form inside it. Opened on its
    // own (an old link), it goes to that page.
    if (p === `/f/${INTAKE_FORM_ID}` && req.headers["sec-fetch-dest"] === "document") {
      res.writeHead(302, { Location: INTAKE_PAGE + url.search, "Cache-Control": "no-store", Vary: "Sec-Fetch-Dest" });
      res.end();
      return true;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(readFileSync(join(__dirname, "public-form.html")));
    return true;
  }
  if (p === "/forms-widget.js" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600" });
    res.end(FORMS_WIDGET_JS);
    return true;
  }

  // ── Authed: form + response management ──────────────────────────────────
  if (!p.startsWith("/api/forms")) return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  if (p === "/api/forms" && req.method === "GET") {
    const forms = readJson(FORMS_FILE, []);
    const responses = readJson(RESPONSES_FILE, []);
    // Drafts from "save after every step" (partial) aren't submissions.
    const withCounts = forms.map(f => ({ ...f, responseCount: responses.filter(r => r.formId === f.id && !r.partial).length }));
    return sendJson(res, 200, { forms: withCounts });
  }
  if (p === "/api/forms" && req.method === "POST") {
    const { name } = await readJsonBody(req);
    const forms = readJson(FORMS_FILE, []);
    const form = newForm(name);
    forms.push(form);
    writeJson(FORMS_FILE, statusRefsToIds(forms));
    return sendJson(res, 200, { ok: true, form });
  }

  // Copies everything but identity/history -- the copy starts as a draft
  // with no responses, so it can't start feeding contacts/flows until it's
  // deliberately published. Field ids and codes are kept as-is: codes map
  // answers onto contact custom fields, so a copy writing into the SAME
  // custom fields as its original is the point, not a collision.
  const formDupMatch = p.match(/^\/api\/forms\/([^/]+)\/duplicate$/);
  if (formDupMatch && req.method === "POST") {
    const forms = readJson(FORMS_FILE, []);
    const source = forms.find(f => f.id === formDupMatch[1]);
    if (!source) return sendJson(res, 404, { error: "Form not found" });
    const now = new Date().toISOString();
    const copy = { ...JSON.parse(JSON.stringify(source)), id: randomUUID(), name: `Copy of ${source.name}`, status: "draft", createdAt: now, updatedAt: now };
    forms.push(copy);
    writeJson(FORMS_FILE, statusRefsToIds(forms));
    return sendJson(res, 200, { ok: true, form: copy });
  }

  const formMatch = p.match(/^\/api\/forms\/([^/]+)$/);
  if (formMatch) {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === formMatch[1]);
    if (req.method === "GET") {
      if (!form) return sendJson(res, 404, { error: "Form not found" });
      selfHealFieldCodes(form, forms);
      return sendJson(res, 200, { form });
    }
    if (req.method === "PATCH") {
      if (!form) return sendJson(res, 404, { error: "Form not found" });
      const body = await readJsonBody(req);
      if ("status" in body && !["draft", "published"].includes(body.status)) return sendJson(res, 400, { error: "status must be 'draft' or 'published'" });
      if ("fields" in body) body.fields = ensureFieldCodes(sanitizeRichTextFields(body.fields));
      for (const k of ["name", "status", "fields", "settings", "theme"]) if (k in body) form[k] = body[k];
      form.updatedAt = new Date().toISOString();
      writeJson(FORMS_FILE, statusRefsToIds(forms));
      return sendJson(res, 200, { ok: true, form });
    }
    if (req.method === "DELETE") {
      if (!form) return sendJson(res, 404, { error: "Form not found" });
      writeJson(FORMS_FILE, forms.filter(f => f.id !== formMatch[1]));
      writeJson(RESPONSES_FILE, readJson(RESPONSES_FILE, []).filter(r => r.formId !== formMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
  }

  const responsesMatch = p.match(/^\/api\/forms\/([^/]+)\/responses$/);
  if (responsesMatch && req.method === "GET") {
    const responses = readJson(RESPONSES_FILE, []).filter(r => r.formId === responsesMatch[1]);
    const contactsById = getContactsMapByIds(responses.map(r => r.contactId));
    const withContact = responses.map(r => { const c = contactsById.get(r.contactId); return { ...r, contact: c ? { first: c.first, last: c.last, email: c.email } : null }; });
    withContact.sort((a, b) => new Date(b.submittedAt || b.updatedAt) - new Date(a.submittedAt || a.updatedAt)); // partial drafts have no submittedAt yet
    return sendJson(res, 200, { responses: withContact });
  }
  const deleteResponseMatch = p.match(/^\/api\/forms\/([^/]+)\/responses\/([^/]+)$/);
  if (deleteResponseMatch && req.method === "DELETE") {
    const responses = readJson(RESPONSES_FILE, []);
    writeJson(RESPONSES_FILE, responses.filter(r => !(r.formId === deleteResponseMatch[1] && r.id === deleteResponseMatch[2])));
    return sendJson(res, 200, { ok: true });
  }

  // One-time backfill for responses left "Unmatched" by the bug just fixed
  // above (a form with a calendar step but no email/phone field of its own
  // never matched a contact on submit, even though the booking itself
  // already created/matched one). Only ever SETS contactId on a response
  // that currently has none -- never touches an already-matched response,
  // so this is safe to re-run and only moves rows toward more-matched, never
  // the other direction. Correlates by timing (the booking always completes
  // moments before this form's own submit fires -- see public-form.html's
  // Next handler) and, when more than one booking falls in that window,
  // disambiguates by how many of the response's own answers show up in that
  // booking's formAnswers. Never guesses: a response with no confident
  // single candidate is left Unmatched rather than risk a wrong contact.
  const backfillMatch = p.match(/^\/api\/forms\/([^/]+)\/backfill-contact-matches$/);
  if (backfillMatch && req.method === "POST") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === backfillMatch[1]);
    if (!form) return sendJson(res, 404, { error: "Form not found" });
    const calField = form.fields.find(f => f.type === "calendar" && f.eventTypeSlug);
    if (!calField) return sendJson(res, 400, { error: "This form has no calendar step, so there's nothing to match against." });
    const et = readJson(EVENT_TYPES_FILE, []).find(e => eventTypeHasSlug(e, calField.eventTypeSlug));
    if (!et) return sendJson(res, 400, { error: "The calendar step's event type couldn't be found." });

    const responses = readJson(RESPONSES_FILE, []);
    const unmatched = responses.filter(r => r.formId === form.id && !r.contactId && !r.partial);
    const bookings = readJson(BOOKINGS_FILE, []).filter(b => b.eventTypeId === et.id);
    const claimedBookingIds = new Set();
    let matched = 0;
    const matches = [];
    for (const resp of unmatched) {
      const respTime = new Date(resp.submittedAt).getTime();
      const candidates = bookings.filter(b => {
        if (claimedBookingIds.has(b.id)) return false;
        const delta = respTime - new Date(b.createdAt).getTime();
        return delta >= 0 && delta <= 10 * 60 * 1000; // booking completes shortly BEFORE this form's own submit, within 10 minutes
      });
      if (!candidates.length) continue;
      const scored = candidates.map(b => {
        const fa = b.formAnswers || {};
        let score = 0;
        for (const f of form.fields) {
          if (!f.label) continue;
          const v = resp.answers[f.id];
          if (v === undefined || v === "") continue;
          const flat = Array.isArray(v) ? v.join(", ") : v;
          if (fa[f.label] === flat) score++;
        }
        return { b, score, delta: respTime - new Date(b.createdAt).getTime() };
      }).sort((x, y) => y.score - x.score || x.delta - y.delta);
      const best = scored[0];
      // Ambiguous -- two candidates equally close with equally many
      // matching answers -- skip rather than guess.
      if (scored.length > 1 && scored[1].score === best.score && scored[1].delta === best.delta) continue;
      resp.contactId = best.b.contactId;
      claimedBookingIds.add(best.b.id);
      matches.push({ responseId: resp.id, contactId: best.b.contactId, bookingId: best.b.id });
      matched++;
    }
    if (matched) writeJson(RESPONSES_FILE, responses);
    return sendJson(res, 200, { totalUnmatched: unmatched.length, matched, stillUnmatched: unmatched.length - matched, matches });
  }

  // One row per step (same page_break split as public-form.html's own
  // buildSteps) -- distinct-visitor count who ever reached it, plus the real
  // completion count from RESPONSES_FILE as the final "Completed" row (a step
  // can be VIEWED without the form ever being submitted, e.g. it ends in a
  // calendar step that's abandoned before booking).
  const dropoffsMatch = p.match(/^\/api\/forms\/([^/]+)\/dropoffs$/);
  if (dropoffsMatch && req.method === "GET") {
    const forms = readJson(FORMS_FILE, []);
    const form = forms.find(f => f.id === dropoffsMatch[1]);
    if (!form) return sendJson(res, 404, { error: "Form not found" });
    // start/end are Anchorage calendar-day strings (YYYY-MM-DD), same
    // convention as reporting.html's own date-range picker -- inclusive on
    // both ends. Missing/invalid either one means "no filter" (all-time).
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const start = dateRe.test(url.searchParams.get("start") || "") ? url.searchParams.get("start") : null;
    const end = dateRe.test(url.searchParams.get("end") || "") ? url.searchParams.get("end") : null;
    const inRange = dateStr => (!start || dateStr >= start) && (!end || dateStr <= end);

    const stepCount = form.fields.reduce((n, f) => n + (f.type === "page_break" ? 1 : 0), 0) + 1;
    const stepLabels = [];
    let cur = [];
    for (const f of form.fields) {
      if (f.type === "page_break") { stepLabels.push(cur); cur = []; continue; }
      cur.push(f);
    }
    stepLabels.push(cur);
    const views = normalizeStepViews({ ...(readJson(STEP_VIEWS_FILE, {})[form.id] || {}) });
    const steps = Array.from({ length: stepCount }, (_, i) => ({
      views: Object.values(views[i] || {}).filter(inRange).length,
      label: (stepLabels[i]?.find(f => !["statement", "headline", "image", "video", "calendar", "page_break"].includes(f.type))?.label)
        || stepLabels[i]?.find(f => f.label)?.label || `Step ${i + 1}`,
    }));
    const completed = readJson(RESPONSES_FILE, [])
      .filter(r => r.formId === form.id && !r.partial && inRange(anchorageDateStr(new Date(r.submittedAt))))
      .length;
    return sendJson(res, 200, { steps, completed, start, end });
  }

  return false;
}

// The {{payload.X}} shape a form_submitted flow gets -- dual-keyed by
// f.code and f.label (see the submit handler's comment on why).
function labeledAnswersFor(form, answers) {
  const labeledAnswers = {};
  form.fields.forEach(f => {
    if (ANSWERABLE_TYPES.includes(f.type) && answers[f.id] !== undefined && answers[f.id] !== "") {
      const val = Array.isArray(answers[f.id]) ? answers[f.id].join(", ") : answers[f.id];
      labeledAnswers[f.code || slugField(f)] = val;
      if (f.label) labeledAnswers[f.label] = val;
    }
  });
  return labeledAnswers;
}

function markPartialCompleted(formId, sid) {
  try {
    const partials = readJson(PARTIALS_FILE, []);
    const rec = partials.find(x => x.formId === formId && x.sid === sid);
    if (!rec || rec.status !== "open") return;
    rec.status = "completed"; rec.closedAt = new Date().toISOString();
    writeJson(PARTIALS_FILE, partials);
  } catch (e) { console.error("[forms] mark partial completed failed", e.message); }
}

// Name/email/phone out of a capture: real identity field types first,
// falling back to a short_text whose stable code is first_name/last_name
// (1 GYM APP's original name questions).
function partialIdentity(form, answers) {
  const byType = t => form.fields.find(f => f.type === t);
  const byCode = c => form.fields.find(f => f.code === c);
  const val = f => (f && answers[f.id] ? String(answers[f.id]).trim() : "");
  return {
    email: val(byType("email")).toLowerCase(),
    phone: val(byType("phone")),
    first: val(byType("first_name") || byCode("first_name")),
    last: val(byType("last_name") || byCode("last_name")),
  };
}
// Matches an existing contact (fast email index first, then the full
// email/phone match) or creates a bare one. Never touches status/lists --
// the flow's own Add/Update Contact step decides those.
function findOrCreateContactForPartial({ email, phone, first, last }) {
  const fast = email ? getContactRawByEmail(email) : null;
  if (fast) return fast;
  const existing = findContactMatchDb(email, phone);
  if (existing) return existing;
  const contact = {
    id: randomUUID(), type: "lead", accountName: "", first, last, email, phone,
    status: "", tags: [], listIds: [], customFields: {},
    source: "form", ownerId: null, emailOptOut: false, smsOptOut: false,
    externalIds: { acContactId: null, closeLeadId: null },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  createContact(contact);
  try { syncContactFields(contact.id, contact); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }
  return contact;
}
// Submitted this form, or booked its calendar step's event type, since they
// started -- e.g. finished on another device, or the submit raced the timer.
function finishedSince(form, contactId, startedAt) {
  const since = new Date(startedAt).getTime() - 60000;
  if (readJson(RESPONSES_FILE, []).some(r => r.formId === form.id && !r.partial && r.contactId === contactId && new Date(r.submittedAt).getTime() >= since)) return true;
  const slugs = form.fields.filter(f => f.type === "calendar" && f.eventTypeSlug).map(f => f.eventTypeSlug);
  if (!slugs.length) return false;
  const etIds = readJson(EVENT_TYPES_FILE, []).filter(e => slugs.some(sl => eventTypeHasSlug(e, sl))).map(e => e.id);
  return readJson(BOOKINGS_FILE, []).some(b => b.contactId === contactId && etIds.includes(b.eventTypeId) && new Date(b.createdAt).getTime() >= since);
}

// ── "Save answers after every step" (settings.saveEachStep) ──────────────
// Public + unauthenticated, so: at most 60 saves per IP per form per 10
// minutes (a real visitor sends one per step plus a few choice changes).
const SAVE_STEP_WINDOW_MS = 10 * 60000, SAVE_STEP_MAX = 60;
const saveStepHits = new Map();
function saveStepRateOk(ip, formId) {
  const key = `${ip || "?"}|${formId}`, now = Date.now();
  let e = saveStepHits.get(key);
  if (!e || now - e.start > SAVE_STEP_WINDOW_MS) { e = { start: now, n: 0 }; saveStepHits.set(key, e); }
  e.n++;
  if (saveStepHits.size > 5000) for (const [k, v] of saveStepHits) if (now - v.start > SAVE_STEP_WINDOW_MS) saveStepHits.delete(k);
  return e.n <= SAVE_STEP_MAX;
}
const looksLikeEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// Returns { contactId } or null when nothing was written to a contact
// (no usable email/phone yet, or this visit already submitted).
async function saveStepProgress(form, sid, rawAnswers, timezone, req) {
  // Only real answerable fields, trimmed to sane sizes (same caps /progress uses).
  const answers = {};
  for (const f of form.fields) {
    if (!ANSWERABLE_TYPES.includes(f.type)) continue;
    const v = rawAnswers[f.id];
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
    answers[f.id] = Array.isArray(v) ? v.slice(0, 50).map(x => String(x).slice(0, 500)) : String(v).slice(0, 5000);
  }
  for (const pf of form.fields.filter(ff => ff.type === "phone")) {
    if (answers[pf.id]) answers[pf.id] = await normalizePhoneForRequest(req, answers[pf.id]).catch(() => answers[pf.id]);
  }
  // A late save landing after this visit's final submit must not reopen a
  // draft or overwrite what the submit just wrote.
  if (readJson(RESPONSES_FILE, []).some(r => r.formId === form.id && r.sid === sid && !r.partial)) return null;

  const identity = partialIdentity(form, answers);
  if (identity.email && !looksLikeEmail(identity.email)) identity.email = "";
  if (identity.phone && String(identity.phone).replace(/\D/g, "").length < 7) identity.phone = "";
  let contactId = null;
  if (identity.email || identity.phone) {
    // Mapped questions only ("Maps to contact field" in the builder), and
    // only the ones that are answered -- an empty answer never blanks out
    // what's already on the contact. Same key the final submit writes.
    const mapped = {};
    for (const f of form.fields) {
      if (!f.mapToCustomFieldId || answers[f.id] === undefined) continue;
      if (!fieldShown(f, answers, form.fields)) continue;
      mapped[f.mapToCustomFieldId] = answers[f.id];
    }
    const found = findOrCreateContactForPartial(identity);
    // Only the fields this form owns: customFields (merge/overwrite the
    // mapped keys), plus name/email/phone ONLY where the contact has none.
    // ownerId/status/tags/lists are never touched here.
    const updated = updateContactById(found.id, (c) => {
      c.customFields = { ...(c.customFields || {}), ...mapped };
      if (!c.first && identity.first) c.first = identity.first;
      if (!c.last && identity.last) c.last = identity.last;
      if (!c.email && identity.email) c.email = identity.email;
      if (!c.phone && identity.phone) c.phone = identity.phone;
      c.updatedAt = new Date().toISOString();
      return c;
    });
    if (updated) {
      contactId = updated.id;
      try { syncContactFields(updated.id, updated); } catch (e) { console.error("[sqlite_inbox] contact sync failed:", e.message); }
    }
  }

  // One draft row per visit -- re-read right before writing so a submit
  // that landed during the phone normalization above isn't clobbered.
  const now = new Date().toISOString();
  const responses = readJson(RESPONSES_FILE, []);
  if (responses.some(r => r.formId === form.id && r.sid === sid && !r.partial)) return contactId ? { contactId } : null;
  const draft = responses.find(r => r.formId === form.id && r.partial && r.sid === sid);
  if (draft) {
    draft.answers = answers;
    if (contactId) draft.contactId = contactId;
    if (timezone) draft.timezone = timezone;
    draft.updatedAt = now;
  } else {
    responses.push({ id: randomUUID(), formId: form.id, sid, partial: true, contactId, answers, timezone, startedAt: now, updatedAt: now });
  }
  writeJson(RESPONSES_FILE, responses);
  return contactId ? { contactId } : null;
}

// Scheduler tick: every open capture idle for its form's minutes (default
// 5) is closed out -- "abandoned" (flow fired), "completed" (they finished
// after all), "no_contact" (never got as far as an email/phone), or
// "blocked" (stopped at a disqualified step; never sent to a flow).
export async function processUnfinishedForms() {
  const partials = readJson(PARTIALS_FILE, []);
  const open = partials.filter(x => x.status === "open");
  if (!open.length) return;
  const forms = readJson(FORMS_FILE, []);
  const now = Date.now();
  const updates = new Map();
  for (const rec of open) {
    const form = forms.find(f => f.id === rec.formId);
    if (!form || !form.settings?.captureUnfinished) continue;
    const minutes = Number(form.settings.unfinishedMinutes) > 0 ? Number(form.settings.unfinishedMinutes) : DEFAULT_UNFINISHED_MINUTES;
    if (now - new Date(rec.lastActivityAt || rec.startedAt).getTime() < minutes * 60000) continue;
    const closedAt = new Date().toISOString();
    if (rec.blocked) { updates.set(rec.id, { status: "blocked", closedAt }); continue; }
    const answers = rec.answers || {};
    const identity = partialIdentity(form, answers);
    if (!identity.email && !identity.phone) { updates.set(rec.id, { status: "no_contact", closedAt }); continue; }
    try {
      const contact = findOrCreateContactForPartial(identity);
      if (finishedSince(form, contact.id, rec.startedAt)) { updates.set(rec.id, { status: "completed", closedAt, contactId: contact.id }); continue; }
      const payload = labeledAnswersFor(form, answers);
      if (rec.timezone && !("Timezone" in payload)) payload["Timezone"] = rec.timezone;
      fireFlowTrigger("form_abandoned", { contactId: contact.id, formId: form.id, payload });
      updates.set(rec.id, { status: "abandoned", closedAt, firedAt: closedAt, contactId: contact.id });
      // Best-effort extras -- never block or undo the flow above.
      try {
        if (rec.vid) claimVisitorHistory(rec.vid, contact.id);
        const answerLines = form.fields
          .filter(f => ANSWERABLE_TYPES.includes(f.type) && answers[f.id] !== undefined && answers[f.id] !== "")
          .map(f => `${f.label || f.type}: ${Array.isArray(answers[f.id]) ? answers[f.id].join(", ") : answers[f.id]}`);
        logMessage({
          channel: "form", direction: "inbound", contactId: contact.id,
          sourceType: "form", sourceId: form.id,
          subject: `Form started, not finished: ${form.name}`, body: answerLines.join("\n\n"), bodyPreview: answerLines.join(" \u00b7 ").slice(0, 200),
          status: "received",
        });
      } catch (e) { console.error("[forms] unfinished capture inbox log failed", rec.id, e.message); }
    } catch (e) {
      console.error("[forms] unfinished capture failed", rec.id, e.message);
    }
  }
  if (!updates.size) return;
  // Patched onto a fresh read -- the /progress endpoint may have written
  // this file while this tick ran.
  const fresh = readJson(PARTIALS_FILE, []);
  for (const x of fresh) { const u = updates.get(x.id); if (u && x.status === "open") Object.assign(x, u); }
  writeJson(PARTIALS_FILE, fresh);
}
