// "On Hold" popup (Lee, 2026-11-22). Opens wherever a contact's status is
// changed to ON HOLD (same five status controls that open EnrollPopup).
// A resume date is REQUIRED; if there isn't a clear one, a reconnect date is
// required instead. The End Date moves out by the length of the hold
// (editable before saving). Save = one contact PATCH (status ON HOLD + the
// hold fields + the new end date) plus one Task on the resume/reconnect date.
// The sheet writes are the visible "9 ON HOLD" flow that fires off that
// status change. Resuming: picking Enrolled on an ON HOLD contact opens
// HoldPopup.openResume (EnrollPopup hands off to it) -- status back to
// ENROLLED with enrollKind "manual" so no new sale is recorded; the
// "10 OFF HOLD" flow puts the buyers sheet back to ENROLLED.
window.HoldPopup = (function () {
  // The PRA app's admin Details panel loads this same file and points it at
  // its CRM proxy (window.PRA_CRM_API_BASE); in the CRM it's just "".
  const crmApi = (p, o) => fetch((window.PRA_CRM_API_BASE || "") + p, o);
  const END_DATE_FIELD = "d49b092b-3054-4d5c-b7fa-d4ac32e9df3b"; // the END DATE custom field
  // What the On Hold status is called now (Lee can rename it).
  let holdName = "ON HOLD";
  crmApi("/api/statuses").then(r => r.ok ? r.json() : null).then(d => { holdName = d?.statuses?.find(s => s.builtIn === "ON HOLD")?.label || holdName; }).catch(() => {});
  const is = label => String(label || "").toUpperCase() === holdName.toUpperCase();
  let backdropEl = null;
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (m, err) => { if (window.showToast) window.showToast(m, err); };
  const pad = n => String(n).padStart(2, "0");
  const toInput = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayInput = () => toInput(new Date());
  const longDate = v => { if (!v) return ""; const d = new Date(v + "T00:00:00"); return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }); };
  // Sheet/CRM dates come in many shapes ("March 22, 2027", "2026-09-21", "9/21/2026").
  function parseAnyDate(s) {
    s = String(s || "").trim(); if (!s) return null;
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s); if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(s); if (m) { let y = +m[3]; if (y < 100) y += 2000; return new Date(y, +m[1] - 1, +m[2]); }
    const d = new Date(s); return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  const dayDiff = (a, b) => Math.round((b - a) / 86400000);
  function close() { if (backdropEl) { backdropEl.remove(); backdropEl = null; } }
  function currentEnd(contact) { const cf = contact.customFields || {}; return cf[END_DATE_FIELD] || cf.enrollEndDate || ""; }
  function name(contact) { return [contact.first, contact.last].filter(Boolean).join(" ") || "This contact"; }
  function shell(html) {
    close();
    backdropEl = document.createElement("div");
    backdropEl.className = "enroll-modal-backdrop show";
    backdropEl.innerHTML = `<div class="pra-panel modal-box"><button type="button" class="popup-x" title="Close">&times;</button>${html}</div>`;
    document.body.appendChild(backdropEl);
    backdropEl.querySelector('.popup-x').onclick = close;
    backdropEl.addEventListener("click", e => { if (e.target === backdropEl) close(); });
    return backdropEl;
  }
  async function loadContact(contactId) {
    const r = await crmApi(`/api/contacts/${contactId}`); if (!r.ok) throw new Error();
    return (await r.json()).contact;
  }

  async function open(contactId, opts = {}) {
    let contact; try { contact = await loadContact(contactId); } catch { toast("Could not load the contact", true); return; }
    const prevEndRaw = currentEnd(contact), prevEnd = parseAnyDate(prevEndRaw);
    const el = shell(`
      <div class="pra-h2" style="margin-bottom:4px">Put on Hold</div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:12px">${esc(name(contact))} -- the "9 ON HOLD" flow updates their buyers sheet row and CALLS TRACKING end date.</div>
      <div class="field"><label class="pra-label">Hold Starts</label><input class="pra-input" id="hpStart" type="date" value="${todayInput()}"/></div>
      <div class="field"><label class="pra-label">When do they come back?</label>
        <div style="display:flex;flex-direction:column;gap:6px">
          <label style="display:flex;align-items:center;gap:6px;font-weight:400;cursor:pointer"><input type="radio" name="hpKind" value="resume" checked/> Clear resume date</label>
          <label style="display:flex;align-items:center;gap:6px;font-weight:400;cursor:pointer"><input type="radio" name="hpKind" value="reconnect"/> No clear resume date -- reconnect date</label>
        </div></div>
      <div class="field"><label class="pra-label" id="hpDateLabel">Resume Date (required)</label><input class="pra-input" id="hpDate" type="date"/></div>
      <div class="field"><label class="pra-label">Current End Date</label><div class="pra-muted" style="font-size:.9rem">${esc(prevEndRaw || "none on file")}</div></div>
      <div class="field"><label class="pra-label">New End Date</label><input class="pra-input" id="hpEnd" type="date"/>
        <div class="pra-muted" style="font-size:.74rem;margin-top:4px" id="hpEndHint">Moves out by the length of the hold. Change it if needed.</div></div>
      <div class="btn-row" style="display:flex;gap:10px;margin-top:16px">
        <button class="pra-btn" id="hpSave" style="flex:1">Put on Hold</button>
        <button class="pra-btn pra-btn-ghost" id="hpCancel">Cancel</button>
      </div>
      <div class="pra-muted" id="hpMsg" style="font-size:.8rem;margin-top:8px;min-height:1em"></div>`);
    const $ = s => el.querySelector(s);
    const kind = () => el.querySelector('input[name="hpKind"]:checked').value;
    let endTouched = false;
    $("#hpEnd").addEventListener("input", () => { endTouched = true; });
    function suggest() {
      $("#hpDateLabel").textContent = kind() === "resume" ? "Resume Date (required)" : "Reconnect Date (required)";
      if (endTouched) return;
      const start = parseAnyDate($("#hpStart").value), back = parseAnyDate($("#hpDate").value);
      if (prevEnd && start && back && back > start) { const d = new Date(prevEnd); d.setDate(d.getDate() + dayDiff(start, back)); $("#hpEnd").value = toInput(d); }
      else if (prevEnd) $("#hpEnd").value = toInput(prevEnd);
    }
    el.querySelectorAll('input[name="hpKind"]').forEach(r => r.onchange = suggest);
    $("#hpStart").addEventListener("change", suggest); $("#hpDate").addEventListener("change", suggest); $("#hpDate").addEventListener("input", suggest);
    suggest();
    $("#hpCancel").onclick = close;
    $("#hpSave").onclick = async () => {
      const msg = $("#hpMsg"), btn = $("#hpSave");
      const start = $("#hpStart").value, date = $("#hpDate").value, end = $("#hpEnd").value, k = kind();
      if (!start) { msg.textContent = "Pick the date the hold starts"; return; }
      if (!date) { msg.textContent = k === "resume" ? "A resume date is required" : "A reconnect date is required"; return; }
      if (date <= start) { msg.textContent = (k === "resume" ? "Resume" : "Reconnect") + " date has to be after the hold starts"; return; }
      const cfp = { holdActive: "yes", holdKind: k, holdStartDate: longDate(start), holdResumeDate: k === "resume" ? longDate(date) : "", holdReconnectDate: k === "reconnect" ? longDate(date) : "", holdPrevEndDate: prevEndRaw };
      if (end) { cfp.enrollEndDate = longDate(end); cfp[END_DATE_FIELD] = longDate(end); }
      btn.disabled = true; msg.textContent = "Saving...";
      try {
        const r = await crmApi(`/api/contacts/${contactId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: holdName, customFieldsPatch: cfp }) });
        if (!r.ok) throw new Error();
        await crmApi("/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          contactId, type: "task", dueAt: new Date(date + "T09:00:00").toISOString(),
          title: k === "resume" ? `${name(contact)} resumes training today (on hold since ${longDate(start)}) -- set status back to Enrolled` : `Reconnect with ${name(contact)} about resuming training (on hold since ${longDate(start)})`,
        }) }).catch(() => {});
        toast(`On hold${end ? " -- new end date " + longDate(end) : ""}`);
        opts.onCommitted && opts.onCommitted(holdName);
        close();
      } catch { btn.disabled = false; msg.textContent = "Could not save"; }
    };
  }

  // Enrolled picked on an ON HOLD contact: back to ENROLLED, no new sale.
  async function openResume(contact, opts = {}) {
    const cf = contact.customFields || {};
    const el = shell(`
      <div class="pra-h2" style="margin-bottom:4px">Resume from Hold</div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:12px">${esc(name(contact))} has been on hold since ${esc(cf.holdStartDate || "?")}. This sets them back to Enrolled without recording a new sale; the "10 OFF HOLD" flow puts their buyers sheet row back to ENROLLED.</div>
      <div class="field"><label class="pra-label">End Date</label><div class="pra-muted" style="font-size:.9rem">${esc(currentEnd(contact) || "none on file")}</div></div>
      <div class="btn-row" style="display:flex;gap:10px;margin-top:16px">
        <button class="pra-btn" id="hpResume" style="flex:1">Resume -- set Enrolled</button>
        <button class="pra-btn pra-btn-ghost" id="hpCancel">Cancel</button>
      </div>
      <div class="pra-muted" id="hpMsg" style="font-size:.8rem;margin-top:8px;min-height:1em"></div>`);
    el.querySelector("#hpCancel").onclick = close;
    el.querySelector("#hpResume").onclick = async () => {
      const btn = el.querySelector("#hpResume"), msg = el.querySelector("#hpMsg");
      btn.disabled = true; msg.textContent = "Saving...";
      try {
        const r = await crmApi(`/api/contacts/${contact.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "ENROLLED", customFieldsPatch: { enrollKind: "manual", holdResumedOn: longDate(todayInput()) } }) });
        if (!r.ok) throw new Error();
        toast("Resumed -- Enrolled");
        opts.onCommitted && opts.onCommitted("manual");
        close();
      } catch { btn.disabled = false; msg.textContent = "Could not save"; }
    };
  }

  return { open, openResume, close, is, name: () => holdName };
})();
