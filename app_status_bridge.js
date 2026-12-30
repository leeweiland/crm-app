import { builtInStatus } from "./refs.js";
// Tells the PRA app when a contact becomes FINISHED or BLACKLIST, so the
// app account follows (FINISHED -> plain User, BLACKLIST -> archived; each
// switchable in the app's Admin Panel > User Management). Fire-and-forget:
// a slow or down app never holds up a CRM save.
const APP_BASE = () => String(process.env.PRA_APP_BASE_URL || "https://app-production-3c6a1.up.railway.app").replace(/\/+$/, "");
export function notifyAppStatus(contact, prevStatus) {
  try {
    // The app only knows FINISHED, whatever that status is called here now.
    const appName = v => v && v === builtInStatus("FINISHED") ? "FINISHED" : String(v || "").toUpperCase();
    const status = appName(contact?.status);
    if (!["FINISHED", "BLACKLIST"].includes(status) || status === appName(prevStatus)) return;
    const key = process.env.PRA_APP_BRIDGE_KEY;
    if (!key || (!contact.email && !contact.phone)) return;
    fetch(`${APP_BASE()}/api/bridge/student-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-pra-app-key": key },
      body: JSON.stringify({ email: contact.email || "", phone: contact.phone || "", status }),
      signal: AbortSignal.timeout(10000),
    }).then(r => r.json()).then(d => { if (d?.action && d.action !== "none") console.log("[app status bridge]", contact.id, status, d.action); })
      .catch(e => console.error("[app status bridge]", e.message));
  } catch (e) { console.error("[app status bridge]", e.message); }
}

// ENROLLED -> their app account and coaching group are made right away, like a
// low-ticket purchase (Lee, 2026-12-29). An account they already have moves up
// to Online/Gym; someone already set up is left alone, so it's safe to repeat
// (renewals). Travel sales aren't coaching. If the app is down it catches up
// from the ENROLLED list on its own within 15 minutes.
export function notifyAppEnrolled(contact) {
  try {
    if (String(contact?.status || "").toUpperCase() !== "ENROLLED") return;
    const key = process.env.PRA_APP_BRIDGE_KEY, cf = contact.customFields || {};
    if (!key || (!contact.email && !contact.phone)) return;
    fetch(`${APP_BASE()}/api/bridge/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-pra-app-key": key },
      body: JSON.stringify({
        email: contact.email || "", phone: contact.phone || "", altEmails: contact.altEmails || [], altPhones: contact.altPhones || [],
        first: contact.first || "", last: contact.last || "", programType: contact.programType || cf.enrollProgramType || "", enrollKind: cf.enrollKind || "",
      }),
      signal: AbortSignal.timeout(20000),
    }).then(r => r.json()).then(d => console.log("[app enroll bridge]", contact.id, d?.action || d?.error || "")).catch(e => console.error("[app enroll bridge]", contact.id, e.message));
  } catch (e) { console.error("[app enroll bridge]", e.message); }
}

// No-media flag (Enroll popup checkbox, 2026-11-24): the app shows the
// student as "First L.", turns their video feed off and lists them on the
// Levels NO MEDIA tab. Sent only when the flag actually changes.
export function notifyAppNoMedia(contact, prevNoMedia) {
  try {
    const now = String(contact?.customFields?.noMedia || "") === "yes";
    if (now === (String(prevNoMedia || "") === "yes")) return;
    const key = process.env.PRA_APP_BRIDGE_KEY;
    if (!key || (!contact.email && !contact.phone)) return;
    fetch(`${APP_BASE()}/api/bridge/no-media`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-pra-app-key": key },
      body: JSON.stringify({ email: contact.email || "", phone: contact.phone || "", first: contact.first || "", last: contact.last || "", programType: contact.programType || contact.customFields?.enrollProgramType || "", noMedia: now }),
      signal: AbortSignal.timeout(10000),
    }).then(r => r.json()).then(d => console.log("[app no-media bridge]", contact.id, now, d?.action || "")).catch(e => console.error("[app no-media bridge]", e.message));
  } catch (e) { console.error("[app no-media bridge]", e.message); }
}
