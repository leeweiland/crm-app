// ONE-TIME seed (2026-11-30): the "BIG PICTURE INTAKE" form for newly
// enrolled coaching students, built on the normal forms engine so it stays
// editable in the Form builder. Every question is mapped ("Save to contact
// field") to a contact custom field, and the form has "Save answers after
// every step" on -- each Next writes the answers so far onto the contact,
// even if they never finish. The last step asks for their phone type and
// shows the matching app download button ("Show only if" on two Text
// blocks). Same run-once + idempotent-by-name pattern as seed_kickoff_forms.js:
// an existing form/field is never touched or duplicated, and the marker
// keeps a deleted form from coming back on the next boot.
import { randomUUID } from "crypto";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { readJson, writeJson, DATA_DIR } from "./auth_backend.js";

const FORMS_FILE = "crm_forms.json";
const CUSTOM_FIELDS_FILE = "crm_custom_fields.json";
const FORM_NAME = "BIG PICTURE INTAKE";
// Same links the low-ticket program pages' "Get the app" buttons use.
const IOS_URL = "https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403";
const ANDROID_URL = "https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app";
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const fieldId = () => "f" + Array.from({ length: 8 }, () => ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)]).join("");

// HEIGHT/WEIGHT/AGE already exist (Lee's kickoff fields) and are reused;
// the rest are new. Matched case-insensitively by label.
const CONTACT_FIELDS = [
  "HEIGHT", "WEIGHT", "AGE",
  "INTAKE: INJURIES / SURGERIES / TIGHTNESS",
  "INTAKE: CURRENT ACHES / PAINS",
  "INTAKE: APPEARANCE GOALS",
  "INTAKE: ABILITY GOALS",
  "INTAKE: OTHER TRAINING",
  "INTAKE: WORK / FUN SCHEDULE",
  "INTAKE: TRAINING FIT / PLAN",
  "MOBILE DEVICE",
];

function ensureContactFields() {
  const defs = readJson(CUSTOM_FIELDS_FILE, []);
  const byLabel = {};
  let created = [];
  for (const label of CONTACT_FIELDS) {
    let def = defs.find(d => d.entityType === "contact" && String(d.label || "").trim().toLowerCase() === label.toLowerCase());
    if (!def) {
      def = { id: randomUUID(), entityType: "contact", label, type: "text", order: defs.filter(d => d.entityType === "contact").length, createdAt: new Date().toISOString() };
      defs.push(def);
      created.push(label);
    }
    byLabel[label] = def.id;
  }
  if (created.length) writeJson(CUSTOM_FIELDS_FILE, defs);
  return { byLabel, created };
}

function buildForm(cf) {
  const now = new Date().toISOString();
  const q = (type, label, code, extra = {}) => ({ id: fieldId(), type, label, placeholder: "", required: false, helpText: "", labelFontSize: 15, code, ...extra });
  const headline = (label) => ({ id: fieldId(), type: "headline", label });
  const statement = (label, extra = {}) => ({ id: fieldId(), type: "statement", label, helpText: "", ...extra });
  // One page, every question visible (Lee, 2026-11-30); the logo on top.
  const logo = { id: fieldId(), type: "image", src: "/assets/pra-logo.png", alt: "Pacific Rim Athletics", imageWidth: 180 };

  const device = q("multiple_choice", "What's your mobile device type?", "mobile_device", {
    required: true, mapToCustomFieldId: cf["MOBILE DEVICE"],
    options: [{ id: randomUUID(), label: "iPhone" }, { id: randomUUID(), label: "Android" }],
  });

  const fields = [
    logo,
    // You
    headline("You"),
    statement("Getting to know you! The more we know, the better we can build a sustainable, realistic training plan that fits your life."),
    q("first_name", "First Name", "first_name", { required: true }),
    q("last_name", "Last Name", "last_name", { required: true }),
    q("email", "Email", "email", { required: true }),
    q("phone", "Phone", "phone", { required: true }),
    // Current Body Baseline
    headline("Current Body Baseline"),
    q("short_text", "Height", "height", { mapToCustomFieldId: cf["HEIGHT"] }),
    q("short_text", "Weight", "weight", { mapToCustomFieldId: cf["WEIGHT"] }),
    q("short_text", "Age", "age", { mapToCustomFieldId: cf["AGE"] }),
    q("long_text", "List any surgeries, injuries or areas of tightness (think all the way back to childhood, injuries back then affect the way you move now)", "injuries_surgeries_tightness", { mapToCustomFieldId: cf["INTAKE: INJURIES / SURGERIES / TIGHTNESS"] }),
    q("long_text", "What current aches/pains are you nursing?", "current_aches_pains", { mapToCustomFieldId: cf["INTAKE: CURRENT ACHES / PAINS"] }),
    // Desired outcomes
    headline("Desired Outcomes"),
    q("long_text", "Physical appearance goals, if any (weight loss, weight gain, tone, etc.)", "appearance_goals", { mapToCustomFieldId: cf["INTAKE: APPEARANCE GOALS"] }),
    q("long_text", "Physical ability goals (be as specific or general as applies to you, e.g. increase flexibility or muscle up)", "ability_goals", { mapToCustomFieldId: cf["INTAKE: ABILITY GOALS"] }),
    // Schedule
    headline("Schedule"),
    q("long_text", "What other training, if any, are you doing, and how often?", "other_training", { helpText: "So we keep you safe and don't overwork any one part of your body.", mapToCustomFieldId: cf["INTAKE: OTHER TRAINING"] }),
    q("long_text", "What is a sample work/fun schedule? (e.g. 4 10s, 3 days on 4 off, retired and flexible, long days, work nights)", "work_fun_schedule", { mapToCustomFieldId: cf["INTAKE: WORK / FUN SCHEDULE"] }),
    q("long_text", "We usually recommend 45-60 min, 3-5 days a week. How does this fit your current lifestyle? How often do you plan to work out? Would you like it split up AM/PM, 15-min increments, etc.?", "training_fit_plan", { mapToCustomFieldId: cf["INTAKE: TRAINING FIT / PLAN"] }),
    // Last: device + the matching download button
    headline("Get the App"),
    device,
    statement("Get the app on your iPhone:", { buttonLabel: "Download for iPhone", buttonUrl: IOS_URL, buttonSubmits: true, showIf: { fieldId: device.id, op: "equals", value: "iPhone" } }),
    statement("Get the app on your Android:", { buttonLabel: "Download for Android", buttonUrl: ANDROID_URL, buttonSubmits: true, showIf: { fieldId: device.id, op: "equals", value: "Android" } }),
  ];

  return {
    id: randomUUID(), name: FORM_NAME, status: "published",
    fields,
    settings: {
      submitButtonText: "Submit", confirmationMessage: "Thanks! We got it. We'll use this to build your plan.", redirectUrl: "",
      defaultStatus: "", addTagIds: [], addListIds: [],
      saveEachStep: true,
    },
    // Same as the kickoff forms: black page, #009bff button, white Aldrich text.
    theme: { accentColor: "#009bff", backgroundColor: "#000000", cardBackground: "#000000", textColor: "#ffffff", fontFamily: "aldrich", secondaryFontFamily: "aldrich", borderRadius: "rounded", maxWidth: 680 },
    createdAt: now, updatedAt: now,
  };
}

export function seedBigPictureIntake() {
  const marker = join(DATA_DIR, "_seed_big_picture_intake_2026-11-30.done");
  if (existsSync(marker)) return;
  const forms = readJson(FORMS_FILE, []);
  if (forms.some(f => f.name === FORM_NAME)) { writeFileSync(marker, new Date().toISOString()); return; }
  const { byLabel, created } = ensureContactFields();
  const form = buildForm(byLabel);
  forms.push(form);
  writeJson(FORMS_FILE, forms);
  writeFileSync(marker, new Date().toISOString());
  console.log(`[seed] created form ${FORM_NAME} (${form.id}) at /f/${form.id}${created.length ? `; new contact fields: ${created.join(", ")}` : ""}`);
}
