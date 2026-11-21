// ONE-TIME seed: the "8 CERTIFICATE" flow (Lee, 2026-11-21).
// A coach moves a student up a level on the Levels sheet -> the PRA app
// fires the level_up trigger (POST /api/bridge/level-up) -> wait 5 minutes
// (time to fix a slip) -> Level Still Up? -> STILL UP: make the certificate
// and post it in their app group, text it (MMS), email it. PUT BACK: nothing.
// Marker-gated, so editing or deleting the flow in the builder sticks.
import { randomUUID } from "crypto";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { readJson, writeJson, DATA_DIR } from "./auth_backend.js";

const FLOWS_FILE = "crm_flows.json";
const MARKER = "_seed_certificate_flow_2026-11-21.done";
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const stepId = () => "st" + Array.from({ length: 8 }, () => ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)]).join("");
const CONGRATS = "Congrats {{contact.first}} on Leveling Up!  Here's a copy of your certificate if you wanted to share it online.";

export function seedCertificateFlow() {
  const marker = join(DATA_DIR, MARKER);
  if (existsSync(marker)) return;
  const flows = readJson(FLOWS_FILE, []);
  if (flows.some(f => /^\s*8\s+CERTIFICATE\s*$/i.test(f.name || ""))) { writeFileSync(marker, new Date().toISOString()); return; }
  const ids = { wait: stepId(), check: stepId(), app: stepId(), sms: stepId(), email: stepId() };
  const step = (id, type, config, extra = {}) => ({ id, type, config, nextStepId: null, yesStepId: null, noStepId: null, ...extra });
  const steps = {
    [ids.wait]: step(ids.wait, "delay", { amount: 5, unit: "minutes" }, { nextStepId: ids.check }),
    [ids.check]: step(ids.check, "level_check", {}, { yesStepId: ids.app, noStepId: null }),
    [ids.app]: step(ids.app, "post_certificate_app", { postToApp: true, message: CONGRATS }, { nextStepId: ids.sms }),
    [ids.sms]: step(ids.sms, "send_sms", { to: "{{contact.phone}}", body: CONGRATS, mediaUrl: "{{payload.certificateUrl}}" }, { nextStepId: ids.email }),
    [ids.email]: step(ids.email, "send_email", {
      to: "{{contact.email}}", from: "", subject: "Here's your certificate!", previewText: "Congrats on leveling up!",
      blocks: [
        { id: randomUUID(), type: "text", html: "<p>Congrats {{contact.first}} on Leveling Up!&nbsp; Here's a copy of your certificate if you wanted to share it online.</p>" },
        { id: randomUUID(), type: "image", src: "{{payload.certificateUrl}}", link: "{{payload.certificateUrl}}", width: 600 },
      ],
      theme: {},
    }),
  };
  flows.push({
    id: randomUUID(), name: "8 CERTIFICATE", active: true,
    trigger: { type: "level_up", config: { category: null } },
    steps, startStepId: ids.wait,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  writeJson(FLOWS_FILE, flows);
  writeFileSync(marker, new Date().toISOString());
  console.log("[seed] created flow 8 CERTIFICATE");
}
