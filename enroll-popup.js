// "Mark as Enrolled" popup -- fires from wherever a contact's status is
// changed to ENROLLED (inline-edit.js, the chat panel's status select, and
// both contact-detail/Inbox-overlay autosave paths). Captures the sale
// details as customFields and PATCHes status to ENROLLED in one request --
// the actual sheet write is a real, editable Flow step ("Enrollment
// Recording (migrated)" in the Flows list) that fires off that status
// change, not something this popup talks to directly. Browser global, same
// convention as call-popup.js.
window.EnrollPopup = (function () {
  // The PRA app's admin Details panel loads this same file and points it at
  // its CRM proxy (window.PRA_CRM_API_BASE); in the CRM it's just "".
  const crmApi = (p, o) => fetch((window.PRA_CRM_API_BASE || "") + p, o);
  // The one source of truth for these lists is calls_sheet_backend.js (which
  // also re-validates against them on save) -- fetched once and cached, so
  // this file never risks drifting from what the server actually accepts.
  let optionsPromise = null;
  function loadOptions() {
    if (!optionsPromise) optionsPromise = crmApi("/api/calls-sheet/options").then(r => r.json()).catch(() => ({ programOptions: { online: [], gym: [] }, paymentOptions: [] }));
    return optionsPromise;
  }

  function todayLocalDateInput() {
    const d = new Date();
    const p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  // "4 Month Standard" -> 4, "1Year Standard" -> 12, "Retreat"/"Other"/"NA" -> null
  // (nothing sensible to suggest). Only ever offered as a starting point --
  // End Date stays a plain date input the person can always overwrite.
  function suggestedMonths(program) {
    let m = /(\d+)\s*year/i.exec(program || "");
    if (m) return +m[1] * 12;
    m = /(\d+)\s*month/i.exec(program || "");
    return m ? +m[1] : null;
  }
  function addMonths(dateInputValue, months) {
    if (!dateInputValue || !months) return "";
    const [y, m, d] = dateInputValue.split("-").map(Number);
    const dt = new Date(y, m - 1 + months, d);
    const p = n => String(n).padStart(2, "0");
    return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
  }
  function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  // Payment dropdown = the processors the payment box (enroll-pay.js) knows,
  // most automatic first; Stripe and Shopify are off (Lee, 2026-11-28). Any
  // other option saved in Settings stays at the end.
  // Program prices (Lee, 2026-11-28) -- Amount Paid fills in from the Program
  // dropdown until someone types their own amount. Renewals: 6 months is
  // $2,800 online / $1,600 gym.
  const PROGRAM_PRICES = {
    online: { "1Year Standard": 7800, "6 Month Standard": 5800, "4 Month Standard": 3800, "4 Month Modified": 2800, "Retreat": 1500, "Renewal 6 Month Standard": 2800 },
    gym: { "1Year Standard": 3000, "6 Month Standard": 2000, "4 Month Standard": 1600 },
  };
  const RENEWAL_PRICES = { online: { "Renewal 6 Month Standard": 2800, "6 Month Standard": 2800 }, gym: { "6 Month Standard": 1600 } };
  const RENEWAL_PROGRAM = { online: "Renewal 6 Month Standard", gym: "6 Month Standard" };
  // The sheet's own dropdowns (and every past row) say "1Year Standard"; only
  // the label gets the space.
  const programLabel = (o) => o === "1Year Standard" ? "1 Year Standard" : o;
  const PAY_ORDER = ["Paypal", "Kurv", "Venmo", "Wise", "SwipeSimple", "Melio", "Zelle", "Bank Transfer", "Cash"];
  function payChoices(saved) {
    const extra = (saved || []).filter(o => !PAY_ORDER.some(p => p.toLowerCase() === String(o).toLowerCase()) && !/^(stripe|shopify|na)$/i.test(o));
    return [...PAY_ORDER, ...extra];
  }
  let payScript = null;
  // CRM only: the PRA app's Details panel (PRA_CRM_API_BASE) keeps the plain
  // dropdown, its CRM proxy doesn't pass the payment endpoints.
  function loadPayBox() {
    if (window.PRA_CRM_API_BASE) return Promise.reject(new Error("not in the PRA app"));
    if (window.EnrollPay) return Promise.resolve(window.EnrollPay);
    if (!payScript) payScript = new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = "/enroll-pay.js?v=7";
      s.onload = () => window.EnrollPay ? res(window.EnrollPay) : rej(new Error("no EnrollPay"));
      s.onerror = () => { payScript = null; rej(new Error("enroll-pay.js didn't load")); };
      document.head.appendChild(s);
    });
    return payScript;
  }
  function toast(msg, isError) { if (window.showToast) window.showToast(msg, isError); }

  // "2026-09-22" -> "September 22, 2026" -- the sheet-write flow step just
  // resolves whatever's in these customFields as-is (no date math of its
  // own), so dates need to already be in the sheet's own long-form display
  // style by the time they're written here.
  function longDate(dateInputValue) {
    if (!dateInputValue) return "";
    const d = new Date(dateInputValue + "T00:00:00");
    return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  }
  function formatNote(template, notes, enrollmentDateInputValue) {
    if (!notes) return "";
    return template.replace("{date}", longDate(enrollmentDateInputValue) || new Date().toLocaleDateString("en-US")).replace("{notes}", notes);
  }

  // "Nick Kiriako, Victoria Kiriako" -> [{first:"Nick",last:"Kiriako"}, ...].
  // The family's own last name is kept whole even when it's several words
  // ("De La Cruz"); otherwise the last word is the last name.
  function parseMemberList(value, familyLast) {
    const fl = String(familyLast || "").trim();
    return String(value || "").split(/[,\n;]+/).map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean).map(full => {
      if (fl && full.toLowerCase().endsWith(" " + fl.toLowerCase())) return { first: full.slice(0, -fl.length - 1).trim(), last: full.slice(-fl.length) };
      const i = full.lastIndexOf(" ");
      return i > 0 ? { first: full.slice(0, i), last: full.slice(i + 1) } : { first: full, last: "" };
    });
  }
  // "Johnson" -> "The Johnsons", "Ross" -> "The Rosses"; two last names ->
  // "The Smiths & Joneses".
  function familyNameFor(names, fallbackLast) {
    const plural = (l) => /(s|x|z|ch|sh)$/i.test(l) ? l + "es" : l + "s";
    const lasts = [...new Map(names.map(n => n.last || fallbackLast || "").filter(Boolean).map(l => [l.toLowerCase(), l])).values()];
    return lasts.length ? "The " + lasts.map(plural).join(" & ") : "";
  }
  function injectStyles() {
    if (document.getElementById("epFamilyStyles")) return;
    const st = document.createElement("style");
    st.id = "epFamilyStyles";
    st.textContent = `
      .ep-name-row { display:flex; gap:8px; margin-bottom:8px; align-items:center; }
      .ep-name-row .pra-input { flex:1; min-width:0; }
      .ep-name-remove { flex-shrink:0; width:34px; height:34px; border-radius:8px; border:1px solid var(--pra-border); background:transparent; color:var(--pra-dim); font-size:1.2rem; cursor:pointer; }
      .ep-name-remove:hover { color:#fff; border-color:#ff5c5c; background:rgba(255,92,92,.12); }
      .ep-add-name { width:100%; display:flex; align-items:center; justify-content:center; gap:10px; padding:12px; border:2px dashed var(--pra-blue); border-radius:10px; background:rgba(0,155,255,.08); color:var(--pra-blue); font:inherit; font-weight:800; font-size:.95rem; letter-spacing:.04em; text-transform:uppercase; cursor:pointer; }
      .ep-add-name:hover { background:rgba(0,155,255,.18); color:#fff; }
      .ep-add-plus { display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:50%; background:var(--pra-blue); color:#fff; font-size:1.3rem; line-height:1; }
      .ep-step { margin:18px 0 10px; padding-top:14px; border-top:1px solid var(--pra-border); font-weight:800; font-size:1rem; color:#fff; letter-spacing:.02em; }
      .ep-family-label { font-size:1.05rem; font-weight:800; color:#fff; margin-bottom:8px; }
      .ep-member { margin-bottom:10px; }
      .ep-member .ep-name-row { margin-bottom:6px; }
      .ep-plan { display:flex; gap:10px; }
      .ep-plan-item { flex:1; display:flex; align-items:center; gap:8px; min-width:0; }
      .ep-plan-item > span { font-size:.72rem; font-weight:700; letter-spacing:.04em; text-transform:uppercase; color:var(--pra-dim); }
      .ep-plan .enroll-kind-toggle { flex:1; }
      .ep-plan .enroll-kind-option { padding:5px 6px; font-size:.76rem; }
    `;
    document.head.appendChild(st);
  }

  // ── Scheduled payments ───────────────────────────────────────────────
  // customFields.scheduledPayments = JSON [{ id, amount, due, paidOn }]. From
  // 14 days before the earliest unpaid one, their chat glows orange like a
  // renewal (paymentLevel in sqlite_inbox.js) until it's marked paid.
  const PAY_SOON_DAYS = 14;
  const parsePayments = (contact) => { try { const l = JSON.parse(contact?.customFields?.scheduledPayments || "[]"); return Array.isArray(l) ? l.filter(p => p && p.due) : []; } catch { return []; } };
  const money = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const shortDue = (ymd) => new Date(ymd + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const daysUntil = (ymd) => Math.round((new Date(ymd + "T12:00:00") - new Date(todayLocalDateInput() + "T12:00:00")) / 86400000);
  function injectPayStyles() {
    if (document.getElementById("epPayRowStyles")) return;
    const st = document.createElement("style");
    st.id = "epPayRowStyles";
    st.textContent = `
      .ep-sched-row { display:flex; gap:8px; align-items:center; margin-bottom:8px; padding:6px; border:1px solid transparent; border-radius:10px; }
      .ep-sched-row .pra-input { flex:1; min-width:0; }
      .ep-sched-row.soon { border-color:#ff9f1c; box-shadow:0 0 12px rgba(255,159,28,.45); }
      .ep-sched-row.paid .pra-input { opacity:.5; text-decoration:line-through; }
      .ep-sched-paid { display:flex; align-items:center; gap:5px; font-size:.78rem; cursor:pointer; white-space:nowrap; }
      .ep-sched-row.paid .ep-sched-paid { color:#4ade80; font-weight:700; }
      .pay-pill { font-family:inherit; cursor:pointer; margin-left:8px; padding:2px 9px; border-radius:10px; border:1px solid #ff9f1c; background:rgba(255,159,28,.13); color:#ff9f1c; font-size:.72rem; font-weight:700; white-space:nowrap; box-shadow:0 0 8px rgba(255,159,28,.45); }
      .pay-sched-list { border:1px solid var(--pra-border); border-left:3px solid #ff9f1c; border-radius:9px; padding:8px 11px; margin-bottom:14px; font-size:.84rem; }
      .pay-sched-list > div { display:flex; justify-content:space-between; gap:10px; padding:2px 0; }
      .pay-sched-list .soon { color:#ff9f1c; font-weight:700; }
      .pay-sched-list .paid { opacity:.6; }
      .pay-sched-edit { margin-top:6px; padding:0; border:0; background:none; color:var(--pra-blue); font:inherit; font-weight:700; cursor:pointer; }
    `;
    document.head.appendChild(st);
  }
  // The editable rows, used by the Enroll popup and the payments popup.
  function mountPayRows(el, initial) {
    injectPayStyles();
    let rows = initial.map(p => ({ ...p, saved: true }));
    function render() {
      el.innerHTML = rows.map((p, i) => `
        <div class="ep-sched-row" data-i="${i}">
          <input class="pra-input" data-k="amount" type="number" min="0" step="0.01" placeholder="Amount" aria-label="Payment amount" value="${esc(p.amount ?? "")}"/>
          <input class="pra-input" data-k="due" type="date" aria-label="Payment due date" value="${esc(p.due || "")}"/>
          ${p.saved ? `<label class="ep-sched-paid"><input type="checkbox" ${p.paidOn ? "checked" : ""}/> Paid</label>` : ""}
          <button type="button" class="ep-name-remove" title="Remove">&times;</button>
        </div>`).join("") + `<button type="button" class="ep-add-name" data-add><span class="ep-add-plus">+</span> Add payment</button>`;
      const mark = (row, p) => { row.classList.toggle("paid", !!p.paidOn); row.classList.toggle("soon", !p.paidOn && !!p.due && daysUntil(p.due) <= PAY_SOON_DAYS); };
      el.querySelectorAll(".ep-sched-row").forEach(row => {
        const p = rows[+row.dataset.i];
        mark(row, p);
        row.querySelectorAll("[data-k]").forEach(inp => inp.addEventListener("input", () => { p[inp.dataset.k] = inp.value; mark(row, p); }));
        const paid = row.querySelector(".ep-sched-paid input");
        if (paid) paid.onchange = () => { p.paidOn = paid.checked ? todayLocalDateInput() : null; mark(row, p); };
        row.querySelector(".ep-name-remove").onclick = () => { rows.splice(+row.dataset.i, 1); render(); };
      });
      el.querySelector("[data-add]").onclick = () => {
        rows.push({ id: Math.random().toString(36).slice(2, 10), amount: "", due: "", paidOn: null });
        render();
        const a = el.querySelectorAll('[data-k="amount"]'); a[a.length - 1].focus();
      };
    }
    render();
    const filled = () => rows.filter(p => p.amount !== "" || p.due);
    return {
      error: () => filled().some(p => !(Number(p.amount) > 0) || !p.due) ? "Every upcoming payment needs an amount and a date" : null,
      value: () => filled().map(p => ({ id: p.id, amount: Number(p.amount), due: p.due, paidOn: p.paidOn || null })).sort((a, b) => a.due.localeCompare(b.due)),
      addMissing: (list) => { for (const p of list || []) if (p && !rows.some(r => r.id === p.id)) rows.push({ ...p }); render(); },
    };
  }
  // Pages hold their own copy of the contact; a just-saved one wins until
  // theirs is reloaded.
  const justSaved = new Map();
  function paymentDueOf(contact) {
    const s = justSaved.get(contact?.id);
    return s && String(s.updatedAt || "") > String(contact.updatedAt || "") ? s.paymentDue : contact?.paymentDue;
  }
  function pillInner(id, pd) {
    if (!pd) return "";
    injectPayStyles();
    return `<button type="button" class="pay-pill" data-pay-manage="${esc(id)}" title="Open their payments">${esc(money(pd.amount))} ${pd.overdue ? "was due" : "due"} ${esc(shortDue(pd.dueDate))}</button>`;
  }
  function paymentPillHtml(contact) { return contact?.id ? `<span data-pay-pill="${esc(contact.id)}">${pillInner(contact.id, paymentDueOf(contact))}</span>` : ""; }
  function paymentsSaved(contact) {
    if (!contact?.id) return;
    justSaved.set(contact.id, { updatedAt: contact.updatedAt, paymentDue: contact.paymentDue || null });
    document.querySelectorAll("[data-pay-pill]").forEach(s => { if (s.dataset.payPill === contact.id) s.innerHTML = pillInner(contact.id, contact.paymentDue); });
    window.dispatchEvent(new CustomEvent("pra-payments-saved", { detail: contact }));
  }
  // Read-only list for the contact popup's Enrollment card.
  function paymentListHtml(contact) {
    const list = parsePayments(contact);
    injectPayStyles();
    // None yet: a student still gets a way in, so a forgotten payment never
    // means pressing Enroll again (that records a second sale).
    if (!list.length) {
      if (!contact?.id || !(String(contact.status || "").toUpperCase() === "ENROLLED" || window.HoldPopup?.is(contact.status))) return "";
      injectStyles();
      return `<button type="button" class="ep-add-name" style="margin-bottom:14px" data-pay-manage="${esc(contact.id)}"><span class="ep-add-plus">+</span> Add payments</button>`;
    }
    return `<div class="pay-sched-list">${list.map(p => `<div class="${p.paidOn ? "paid" : daysUntil(p.due) <= PAY_SOON_DAYS ? "soon" : ""}"><span>${esc(money(p.amount))} due ${esc(shortDue(p.due))}</span><span>${p.paidOn ? "Paid " + esc(shortDue(p.paidOn)) : ""}</span></div>`).join("")}<button type="button" class="pay-sched-edit" data-pay-manage="${esc(contact.id)}">Edit payments</button></div>`;
  }
  async function openPayments(contactId) {
    let contact;
    try { const r = await crmApi(`/api/contacts/${contactId}`); if (!r.ok) throw new Error(); contact = (await r.json()).contact; }
    catch { toast("Could not load their payments", true); return; }
    injectStyles();
    document.getElementById("epPaymentsPopup")?.remove();
    const box = document.createElement("div");
    box.id = "epPaymentsPopup";
    box.className = "enroll-modal-backdrop show";
    box.innerHTML = `<div class="pra-panel modal-box" style="max-width:480px">
        <button type="button" class="popup-x" data-x title="Close">&times;</button>
        <div class="pra-h2" style="margin-bottom:12px">Upcoming Payments</div>
        <div class="pra-muted" style="font-size:.82rem;margin-bottom:12px">${esc([contact.first, contact.last].filter(Boolean).join(" ") || "This contact")}</div>
        <div data-rows></div>
        <div class="btn-row" style="display:flex;gap:10px;margin-top:16px"><button class="pra-btn" data-save style="flex:1">Save</button><button class="pra-btn pra-btn-ghost" data-x>Cancel</button></div>
        <div class="pra-muted" data-msg style="font-size:.8rem;margin-top:8px;min-height:1em"></div>
      </div>`;
    document.body.appendChild(box);
    const rows = mountPayRows(box.querySelector("[data-rows]"), parsePayments(contact));
    const msg = box.querySelector("[data-msg]"), save = box.querySelector("[data-save]");
    box.querySelectorAll("[data-x]").forEach(b => { b.onclick = () => box.remove(); });
    save.onclick = async () => {
      const err = rows.error();
      if (err) { msg.textContent = err; return; }
      const list = rows.value();
      save.disabled = true; msg.textContent = "Saving...";
      try {
        const r = await crmApi(`/api/contacts/${contactId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ customFieldsPatch: { scheduledPayments: list.length ? JSON.stringify(list) : "" } }) });
        if (!r.ok) throw new Error();
        paymentsSaved((await r.json()).contact);
        toast("Payments saved");
        box.remove();
      } catch { save.disabled = false; msg.textContent = "Could not save"; }
    };
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest?.("[data-pay-manage]");
    if (b) { e.preventDefault(); e.stopPropagation(); openPayments(b.dataset.payManage); }
  }, true);

  let backdropEl = null;
  function close() { backdropEl?.remove(); backdropEl = null; }

  // The contact's status only actually BECOMES Enrolled once this popup's
  // own Save succeeds (see the Save handler below, which PATCHes it there,
  // not before) -- every caller reverts its own optimistic display back to
  // whatever it was BEFORE calling this, so nothing anywhere shows
  // "Enrolled" prematurely. opts.onCommitted() is how the caller finds out
  // it's real and can now show it.
  // "manual" (status only, no sheet write) is no longer offered (Lee,
  // 2026-11-13): it left Online/Gym unset and no buyers-sheet row, so real
  // students showed up as Online in the student app. Its handling below
  // stays only so an old forceKind:"manual" can't break the popup.
  const KIND_LABELS = { new: "New Enrollment", renewal: "Renewal", travel: "Travel" };
  // Step 2 button wording per type (Lee, 2026-11-28).
  const KIND_BUTTONS = { new: "Enroll", renewal: "Renew", travel: "Travel", manual: "Enroll" };
  const KIND_TITLES = { new: "Record Enrollment", renewal: "Record Renewal", travel: "Record Travel Booking", manual: "Mark as Enrolled" };
  // What each kind does on Save, spelled out right under the toggle so it's
  // never a surprise which sheet is about to get a new row -- see each
  // kind's own flow (Flows list: "3 ENROLLMENT FORM" / "3 RENEWAL FORM" /
  // "3 TRAVEL FORM") for the actual write.
  const KIND_SUBTITLES = {
    new: "updates their row in the CALLS TRACKING sheet (ONLINE/GYM tab).",
    renewal: "adds a new row to the CALLS TRACKING sheet's ONLINE/GYM RENEWALS &amp; PAYOFFS tab.",
    travel: "adds a new row to the CALLS TRACKING sheet's ONLINE/GYM TRAVEL tab.",
    manual: "just sets their status to Enrolled -- nothing is written to any sheet.",
  };

  // opts.forceKind: optional -- pre-select a kind instead of the default
  // (New, or Renewal when the contact is already Enrolled).
  async function open(contactId, opts = {}) {
    close();
    let contact, sheetOptions;
    try {
      const [contactRes, loadedOptions] = await Promise.all([
        crmApi(`/api/contacts/${contactId}`).then(r => { if (!r.ok) throw new Error(); return r.json(); }),
        loadOptions(),
      ]);
      contact = contactRes.contact;
      sheetOptions = loadedOptions;
    } catch { toast("Could not load the contact to record the enrollment", true); return; }
    // ON HOLD contact picked as Enrolled = resume from hold, not a new sale.
    if (window.HoldPopup?.is(contact.status)) { window.HoldPopup.openResume(contact, opts); return; }
    const { programOptions, paymentOptions, notesTemplate } = sheetOptions;

    const initialSheet = contact.programType === "gym" ? "gym" : "online"; // defaults to online when unset -- both stay one click away
    const today = todayLocalDateInput();
    // Already enrolled -> this is never a first-time enrollment, so default
    // to Renewal instead (still just a default -- Travel/New stay one click
    // away via the toggle).
    const initialKind = (opts.forceKind && KIND_LABELS[opts.forceKind] ? opts.forceKind : null) || (String(contact.status || "").toUpperCase() === "ENROLLED" ? "renewal" : "new");

    injectStyles();
    backdropEl = document.createElement("div");
    // NOT .modal-backdrop -- see crm-design-system.css's own comment on
    // .enroll-modal-backdrop for why (crm-nav.js's global click-outside
    // handler would silently bypass requestClose's confirm gate below).
    backdropEl.className = "enroll-modal-backdrop show";
    backdropEl.innerHTML = `
      <div class="pra-panel modal-box">
        <button type="button" class="popup-x" id="epCloseX" title="Close">&times;</button>
        <div class="pra-h2" style="margin-bottom:4px" id="epTitle">${KIND_TITLES[initialKind]}</div>
        <div class="pra-muted" style="font-size:.82rem;margin-bottom:12px">${esc([contact.first, contact.last].filter(Boolean).join(" ") || "This contact")} -- <span id="epSubtitle">${KIND_SUBTITLES[initialKind]}</span></div>

        <div class="field">
          <label class="pra-label">Type</label>
          <div class="enroll-kind-toggle" role="radiogroup" aria-label="Enrollment type">
            ${Object.entries(KIND_LABELS).map(([k, label]) => `
              <label class="enroll-kind-option${k === initialKind ? " checked" : ""}">
                <input type="radio" name="epKind" value="${k}" ${k === initialKind ? "checked" : ""}/>${esc(label)}
              </label>`).join("")}
            ${String(contact.status || "").toUpperCase() === "ENROLLED" ? `<button type="button" class="enroll-kind-option" id="epKindPay" style="border:0;font-family:inherit" title="Add or edit upcoming payments, no new sale recorded">Payments</button>` : ""}
          </div>
        </div>
        <div id="epFields">
        <div class="field">
          <label class="pra-label">Sheet</label>
          <div style="display:flex;gap:16px;align-items:center">
            <label style="display:flex;align-items:center;gap:6px;font-weight:400;cursor:pointer"><input type="radio" name="epSheet" value="online" ${initialSheet === "online" ? "checked" : ""}/> Online</label>
            <label style="display:flex;align-items:center;gap:6px;font-weight:400;cursor:pointer"><input type="radio" name="epSheet" value="gym" ${initialSheet === "gym" ? "checked" : ""}/> Gym</label>
            <label style="display:flex;align-items:center;gap:5px;font-weight:400;cursor:pointer;margin-left:auto;font-size:.76rem;color:var(--pra-dim)" title="No photos or videos of them shared anywhere"><input type="checkbox" id="epNoMedia" ${String(contact.customFields?.noMedia || "") === "yes" ? "checked" : ""}/> No media</label>
          </div>
        </div>
        <div class="field">
          <label class="pra-label">Students</label>
          <div class="ep-family-label" id="epFamilyLabel"></div>
          <div id="epNames"></div>
          <button type="button" class="ep-add-name" id="epAddName"><span class="ep-add-plus">+</span> Add names</button>
          <div class="pra-muted" style="font-size:.74rem;margin-top:6px">Family or couple on one enrollment? Add each person who trains. Group and Protocol: Same shares the first person's, New gets their own.</div>
        </div>
        <div class="field">
          <label class="pra-label">Program</label>
          <select class="pra-select" id="epProgram"></select>
        </div>
        <div class="field">
          <label class="pra-label">Notes</label>
          <textarea class="pra-input" id="epNotes" rows="2" placeholder="Leave blank to leave the sheet's Notes cell untouched"></textarea>
        </div>
        <div class="field">
          <label class="pra-label">Enrollment Date</label>
          <input class="pra-input" id="epEnrollDate" type="date" value="${today}"/>
        </div>
        <div class="field">
          <label class="pra-label">Start Date</label>
          <input class="pra-input" id="epStartDate" type="date" value="${today}"/>
        </div>
        <div class="field">
          <label class="pra-label">Bonus Months</label>
          <input class="pra-input" id="epBonusMonths" type="number" min="0" max="24" step="1" value="0"/>
        </div>
        <div class="field">
          <label class="pra-label">End Date</label>
          <input class="pra-input" id="epEndDate" type="date"/>
        </div>

        <div class="ep-step">Step 1. Collect Payment</div>
        <div class="field">
          <label class="pra-label">Amount Paid</label>
          <input class="pra-input" id="epAmount" type="number" min="0" step="0.01" placeholder="0.00"/>
        </div>
        <div class="field">
          <label class="pra-label">Payment</label>
          <select class="pra-select" id="epPayment">${payChoices(paymentOptions).map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}</select>
          <div id="epPayBox"></div>
        </div>
        <div class="field">
          <label class="pra-label">Upcoming Payments</label>
          <div id="epSched"></div>
        </div>
        </div>

        <div class="ep-step">Step 2. Enroll Them Into System</div>
        <div class="btn-row" style="display:flex;gap:10px;margin-top:16px">
          <button class="pra-btn" id="epSaveBtn" style="flex:1">${KIND_BUTTONS[initialKind] || "Enroll"}</button>
          <button class="pra-btn pra-btn-ghost" id="epCancelBtn">Cancel</button>
        </div>
        <div class="pra-muted" id="epMsg" style="font-size:.8rem;margin-top:8px;min-height:1em"></div>
        <div id="epSgWrap" hidden><div class="ep-step">Step 3. SigNet (if requested)</div><div id="epSignet"></div></div>
      </div>
    `;
    document.body.appendChild(backdropEl);

    const schedRows = mountPayRows(backdropEl.querySelector("#epSched"), parsePayments(contact));
    let selectedKind = initialKind;
    const titleEl = backdropEl.querySelector("#epTitle");
    const subtitleEl = backdropEl.querySelector("#epSubtitle");
    backdropEl.querySelectorAll('input[name="epKind"]').forEach(r => r.addEventListener("change", () => {
      selectedKind = r.value;
      titleEl.textContent = KIND_TITLES[selectedKind];
      backdropEl.querySelector("#epSaveBtn").textContent = KIND_BUTTONS[selectedKind] || "Enroll";
      subtitleEl.innerHTML = KIND_SUBTITLES[selectedKind];
      backdropEl.querySelector("#epFields").style.display = selectedKind === "manual" ? "none" : "";
      backdropEl.querySelectorAll(".enroll-kind-option").forEach(o => o.classList.toggle("checked", !!o.querySelector("input")?.checked));
    }));

    if (selectedKind === "manual") backdropEl.querySelector("#epFields").style.display = "none";

    // Students on this enrollment. One row = the contact alone (nothing
    // saved). Two or more = a family/couple: saved to the contact's FAMILY
    // MEMBERS / FAMILY NAME fields, which the PRA app reads to count each
    // person, give each their own levels, and set up whoever joins later.
    const fam = sheetOptions.familyFields || { members: "family-members", name: "family-name" };
    const savedMembers = parseMemberList(contact.customFields?.[fam.members], contact.last);
    let nameRows = savedMembers.length ? savedMembers : [{ first: contact.first || "", last: contact.last || "" }];
    // Each added person: Same/New group and Same/New protocol as the first
    // person (shared group + protocol, shared group + own protocols, or
    // everyone their own). Saved as customFields.familyPlan (JSON).
    let savedPlan = [];
    try { savedPlan = JSON.parse(contact.customFields?.familyPlan || "[]"); } catch {}
    const planKey = n => `${n.first} ${n.last}`.trim().toLowerCase();
    nameRows.forEach((n, i) => {
      const hit = savedPlan.find(p => String(p.name || "").trim().toLowerCase() === planKey(n));
      n.group = hit?.group === "new" ? "new" : "same";
      n.protocol = hit?.protocol === "new" ? "new" : "same";
    });
    const namesEl = backdropEl.querySelector("#epNames");
    const familyLabelEl = backdropEl.querySelector("#epFamilyLabel");
    function filledNames() { return nameRows.map(n => ({ first: n.first.trim(), last: n.last.trim(), group: n.group || "same", protocol: n.protocol || "same" })).filter(n => n.first); }
    function updateFamilyLabel() {
      const names = filledNames();
      familyLabelEl.textContent = names.length > 1 ? `${familyNameFor(names, contact.last)} · ${names.length} students` : "";
      familyLabelEl.style.display = names.length > 1 ? "" : "none";
    }
    function renderNames() {
      const seg = (i, key, label) => `
        <div class="ep-plan-item"><span>${label}</span>
          <div class="enroll-kind-toggle">${["same", "new"].map(v => `
            <label class="enroll-kind-option${nameRows[i][key] === v ? " checked" : ""}"><input type="radio" name="epPlan_${key}_${i}" value="${v}" ${nameRows[i][key] === v ? "checked" : ""}/>${v === "same" ? "Same" : "New"}</label>`).join("")}
          </div>
        </div>`;
      namesEl.innerHTML = nameRows.map((n, i) => `
        <div class="ep-member" data-i="${i}">
        <div class="ep-name-row">
          <input class="pra-input ep-name-first" placeholder="First name" value="${esc(n.first)}"/>
          <input class="pra-input ep-name-last" placeholder="Last name" value="${esc(n.last)}"/>
          ${nameRows.length > 1 ? `<button type="button" class="ep-name-remove" title="Remove">&times;</button>` : ""}
        </div>
        ${i > 0 ? `<div class="ep-plan">${seg(i, "group", "Group")}${seg(i, "protocol", "Protocol")}</div>` : ""}
        </div>`).join("");
      namesEl.querySelectorAll(".ep-member").forEach(row => {
        const i = +row.dataset.i;
        row.querySelectorAll(".ep-plan input").forEach(r => r.addEventListener("change", () => {
          nameRows[i][r.name.split("_")[1]] = r.value;
          r.closest(".enroll-kind-toggle").querySelectorAll(".enroll-kind-option").forEach(o => o.classList.toggle("checked", o.querySelector("input").checked));
        }));
        row.querySelector(".ep-name-first").addEventListener("input", e => { nameRows[i].first = e.target.value; updateFamilyLabel(); });
        row.querySelector(".ep-name-last").addEventListener("input", e => { nameRows[i].last = e.target.value; updateFamilyLabel(); });
        const rm = row.querySelector(".ep-name-remove");
        if (rm) rm.onclick = () => { nameRows.splice(i, 1); renderNames(); };
      });
      updateFamilyLabel();
    }
    backdropEl.querySelector("#epAddName").onclick = () => {
      nameRows.push({ first: "", last: (nameRows[0]?.last || contact.last || "").trim(), group: "same", protocol: "same" });
      renderNames();
      const inputs = namesEl.querySelectorAll(".ep-name-first");
      inputs[inputs.length - 1]?.focus();
    };
    renderNames();

    const programSel = backdropEl.querySelector("#epProgram");
    const endDateEl = backdropEl.querySelector("#epEndDate");
    let endDateTouched = false;
    endDateEl.addEventListener("input", () => { endDateTouched = true; });
    function renderProgramOptions() {
      const sheet = backdropEl.querySelector('input[name="epSheet"]:checked').value;
      const prev = programSel.value;
      programSel.innerHTML = programOptions[sheet].map(o => `<option value="${esc(o)}">${esc(programLabel(o))}</option>`).join("");
      if (programOptions[sheet].includes(prev)) programSel.value = prev;
      applyEndDateSuggestion();
      applyPrice();
    }
    // Amount Paid follows the program (and Renewal) until it's typed by hand.
    const amountInput = backdropEl.querySelector("#epAmount");
    let amountTouched = false, renewalPicked = false;
    amountInput.addEventListener("input", () => { amountTouched = true; });
    function applyPrice() {
      if (amountTouched) return;
      const sheet = backdropEl.querySelector('input[name="epSheet"]:checked').value;
      const table = selectedKind === "renewal" ? RENEWAL_PRICES[sheet] : PROGRAM_PRICES[sheet];
      const price = table && table[programSel.value];
      amountInput.value = price ? String(price) : "";
    }
    function pickRenewalProgram() {
      if (selectedKind !== "renewal" || renewalPicked) return;
      const sheet = backdropEl.querySelector('input[name="epSheet"]:checked').value;
      const want = RENEWAL_PROGRAM[sheet];
      if (want && programOptions[sheet].includes(want)) { programSel.value = want; renewalPicked = true; applyEndDateSuggestion(); }
    }
    // Bonus Months push the End Date out by that many months on top of the
    // program length; a hand-typed End Date shifts by the change too.
    const bonusEl = backdropEl.querySelector("#epBonusMonths");
    const bonusMonths = () => Math.max(0, Math.min(24, Math.trunc(Number(bonusEl.value) || 0)));
    let appliedBonus = 0;
    function applyEndDateSuggestion() {
      if (endDateTouched) return;
      const months = suggestedMonths(programSel.value);
      appliedBonus = bonusMonths();
      endDateEl.value = months ? addMonths(backdropEl.querySelector("#epStartDate").value || today, months + appliedBonus) : "";
    }
    bonusEl.addEventListener("input", () => {
      const next = bonusMonths();
      if (endDateTouched && endDateEl.value && next !== appliedBonus) { endDateEl.value = addMonths(endDateEl.value, next - appliedBonus); appliedBonus = next; }
      else applyEndDateSuggestion();
    });
    backdropEl.querySelectorAll('input[name="epSheet"]').forEach(r => r.onchange = () => { renewalPicked = false; renderProgramOptions(); pickRenewalProgram(); applyPrice(); });
    programSel.addEventListener("change", () => { applyEndDateSuggestion(); applyPrice(); });
    backdropEl.querySelectorAll('input[name="epKind"]').forEach(r => r.addEventListener("change", () => { renewalPicked = false; pickRenewalProgram(); applyPrice(); }));
    backdropEl.querySelector("#epStartDate").addEventListener("change", applyEndDateSuggestion);
    renderProgramOptions();
    pickRenewalProgram();
    applyPrice();

    // Payment box under the dropdown (enroll-pay.js): card boxes / payment
    // link / pay details / open the processor, per processor. When PayPal or
    // Kurv confirms the payment, the enrollment saves by itself.
    const paySel = backdropEl.querySelector("#epPayment");
    const amountEl = backdropEl.querySelector("#epAmount");
    let payBox = null, payWaiting = false, paidRec = null;
    function payValidate() {
      if (!(Number(amountEl.value) > 0)) return "Enter the amount first";
      if (!programSel.value) return "Pick the program first";
      if (filledNames().some(n => !n.last)) return "Every added name needs a last name";
      return null;
    }
    // The whole form, saved with a payment so it can be finished later
    // (banner Enroll Now / reopening Enroll) without retyping.
    function getSnapshot() {
      const v = (id) => backdropEl.querySelector(id).value;
      return { kind: selectedKind, sheet: backdropEl.querySelector('input[name="epSheet"]:checked').value, names: filledNames(), program: programSel.value, amount: amountEl.value, payment: paySel.value, notes: v("#epNotes"), enrollDate: v("#epEnrollDate"), startDate: v("#epStartDate"), bonus: v("#epBonusMonths"), endDate: endDateEl.value, noMedia: backdropEl.querySelector("#epNoMedia").checked, scheduled: JSON.stringify(schedRows.value()) }; // string: the server keeps only names in snapshot arrays
    }
    function fillFromSnapshot(sn) {
      if (!sn) return;
      const kindR = backdropEl.querySelector(`input[name="epKind"][value="${sn.kind}"]`);
      if (kindR && !kindR.checked) { kindR.checked = true; kindR.dispatchEvent(new Event("change")); }
      const sheetR = backdropEl.querySelector(`input[name="epSheet"][value="${sn.sheet}"]`);
      if (sheetR && !sheetR.checked) { sheetR.checked = true; renderProgramOptions(); }
      if (Array.isArray(sn.names) && sn.names.length) { nameRows = sn.names.map(n => ({ first: n.first || "", last: n.last || "" })); renderNames(); }
      if (sn.program && [...programSel.options].some(o => o.value === sn.program)) programSel.value = sn.program;
      const set = (id, val) => { if (val != null && val !== "") backdropEl.querySelector(id).value = val; };
      set("#epNotes", sn.notes); set("#epEnrollDate", sn.enrollDate); set("#epStartDate", sn.startDate); set("#epBonusMonths", sn.bonus);
      if (sn.endDate) { endDateEl.value = sn.endDate; endDateTouched = true; }
      if (sn.amount) { amountEl.value = sn.amount; amountTouched = true; }
      if (sn.payment && [...paySel.options].some(o => o.value === sn.payment)) { paySel.value = sn.payment; payBox && payBox.render(paySel.value); }
      if (sn.scheduled) { try { schedRows.addMissing(JSON.parse(sn.scheduled)); } catch {} }
      if (sn.noMedia) backdropEl.querySelector("#epNoMedia").checked = true;
    }
    function applyPaid(rec) {
      paidRec = rec;
      amountTouched = true;
      amountEl.value = Number(rec.paidAmount || rec.amount).toFixed(2);
      const val = rec.processor === "kurv" ? "Kurv" : "Paypal";
      if ([...paySel.options].some(o => o.value === val)) paySel.value = val;
    }
    loadPayBox().then(EP => {
      if (!backdropEl || !document.body.contains(paySel)) return;
      payBox = EP.mount(backdropEl.querySelector("#epPayBox"), {
        contact, crmApi, toast,
        getSnapshot,
        getAmount: () => Number(amountEl.value),
        getProgram: () => programSel.value,
        validate: payValidate,
        onWaitingChange: (w) => { payWaiting = w; },
        onPaid: (rec) => { applyPaid(rec); doSave(rec); },
      });
      payBox.render(paySel.value);
      paySel.addEventListener("change", () => payBox.render(paySel.value));
      payBox.resume(opts.paymentId).then(rec => {
        if (!rec || !backdropEl) return;
        fillFromSnapshot(rec.snapshot);
        const m = backdropEl.querySelector("#epMsg");
        const when = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        if (rec.status === "paid") {
          applyPaid(rec);
          m.innerHTML = `<span style="color:#4ade80;font-weight:700">Paid $${esc(Number(rec.paidAmount || rec.amount).toFixed(2))} on ${esc(when(rec.paidAt))}. Check the details and finish in Step 2.</span>`;
          if (!rec.snapshot && rec.program && [...programSel.options].some(o => o.value === rec.program)) { programSel.value = rec.program; applyEndDateSuggestion(); }
        } else if (rec.status === "pending") {
          paidRec = rec; // Enroll marks this one done
          m.innerHTML = `<span style="color:#ffd36b;font-weight:700">Saved ${esc(when(rec.createdAt))}: $${esc(Number(rec.amount).toFixed(2))} by ${esc(rec.processorLabel || rec.processor)}. Finish in Step 2 once the money is in.</span>`;
        }
      });
    }).catch(() => { /* plain dropdown */ });

    // Step 3. SigNet (signet-step.js): PRA's own e-signature app, CRM only.
    // DocuSign (docusign-step.js) is no longer shown here (Lee, 2026-12-06).
    if (!window.PRA_CRM_API_BASE) {
      const loadSg = window.SignetStep ? Promise.resolve() : new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = "/signet-step.js?v=6"; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); });
      loadSg.then(() => {
        if (!backdropEl || !window.SignetStep) return;
        backdropEl.querySelector("#epSgWrap").hidden = false;
        const sgBox = window.SignetStep.mount(backdropEl.querySelector("#epSignet"), {
          contact, crmApi,
          getKind: () => selectedKind,
          getSheet: () => backdropEl.querySelector('input[name="epSheet"]:checked').value,
          getSnapshot: () => ({ ...getSnapshot(), programLabel: programLabel(programSel.value) }),
        });
        backdropEl.querySelectorAll('input[name="epKind"], input[name="epSheet"]').forEach(r => r.addEventListener("change", () => sgBox.refresh()));
      }).catch(() => {});
    }

    // Closing WITHOUT saving means this contact does NOT get enrolled --
    // confirm that's really the intent rather than silently dropping
    // whatever was already filled in, same as any other "you're about to
    // lose this" moment. Backdrop click ("click away") goes through the
    // exact same gate as the Cancel button, not a silent close.
    function requestClose() {
      const verb = selectedKind === "renewal" ? "record this renewal" : selectedKind === "travel" ? "record this travel booking" : "enroll this contact";
      if (selectedKind === "manual") { close(); return; } // nothing was filled in -- no need to confirm
      const ask = payWaiting
        ? "They haven't paid yet. If you close this, the enrollment won't save by itself -- once they pay, opening Enroll for them again shows it as paid. Close anyway?"
        : `Are you sure you don't want to ${verb}?`;
      if (confirm(ask)) { payBox && payBox.destroy(); close(); }
    }
    // No media: checking it asks first -- most students who say no to media
    // haven't heard why it matters (Lee, 2026-11-24).
    const noMediaEl = backdropEl.querySelector("#epNoMedia");
    noMediaEl.addEventListener("change", () => {
      if (!noMediaEl.checked) return;
      noMediaEl.checked = false;
      const box = document.createElement("div");
      box.className = "modal-backdrop";
      box.style.cssText = "position:fixed;inset:0;z-index:100001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.6)";
      box.innerHTML = `<div class="pra-card" style="position:relative;max-width:440px;width:calc(100% - 32px);padding:20px;border:1px solid #ff9f1c66"><button type="button" class="popup-x" data-a="keep" title="Close">&times;</button>
        <div style="font-weight:800;font-size:1rem;margin-bottom:10px">Mark ${esc(contact.first || "them")} as No Media?</div>
        <div style="font-size:.86rem;line-height:1.5;color:var(--pra-white)">
          <p style="margin:0 0 8px">Did you have a thorough conversation with them about media?</p>
          <ul style="margin:0 0 8px 18px;padding:0">
            <li>They're only ever shown in a good light.</li>
            <li>Their progress is what motivates and inspires other students who are where they started.</li>
            <li>No Media means no photos or videos of them anywhere, their name shows as first name + last initial, and their video feed is turned off in the app.</li>
          </ul>
          <p style="margin:0">Are you absolutely certain?</p>
        </div>
        <div style="display:flex;gap:10px;margin-top:16px">
          <button class="pra-btn" data-a="keep" style="flex:1">Keep media on</button>
          <button class="pra-btn pra-btn-ghost" data-a="yes" style="flex:1;color:#ffb44d;border-color:#ff9f1c88">Yes, I'm certain</button>
        </div></div>`;
      box.addEventListener("click", (e) => {
        const a = e.target?.dataset?.a;
        if (e.target === box || a === "keep") box.remove();
        else if (a === "yes") { noMediaEl.checked = true; box.remove(); }
      });
      document.body.appendChild(box);
    });
    // Payments: their upcoming payments only, never a new sale (Lee, 2026-12-30).
    const kindPay = backdropEl.querySelector("#epKindPay");
    if (kindPay) kindPay.onclick = () => {
      if (payWaiting && !confirm("They haven't paid yet. If you leave this, the enrollment won't save by itself. Go to payments anyway?")) return;
      payBox && payBox.destroy();
      close();
      openPayments(contactId);
    };
    backdropEl.querySelector("#epCancelBtn").onclick = requestClose;
    backdropEl.querySelector("#epCloseX").onclick = requestClose;
    backdropEl.addEventListener("click", (e) => { if (e.target === backdropEl) requestClose(); });
    backdropEl.querySelector("#epSaveBtn").onclick = () => doSave();
    // paid: the payment record when the payment box (enroll-pay.js) just took
    // the money -- marked recorded once the enrollment is saved.
    async function doSave(paid) {
      const btn = backdropEl.querySelector("#epSaveBtn"), msg = backdropEl.querySelector("#epMsg");
      // Manual: status only. No programType, no sale fields -- the earlier
      // enrollment's own values stay exactly as they were on the contact.
      if (selectedKind === "manual") {
        btn.disabled = true; msg.textContent = "Saving...";
        try {
          const r = await crmApi(`/api/contacts/${contactId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "ENROLLED", customFieldsPatch: { enrollKind: "manual" } }) });
          if (!r.ok) { btn.disabled = false; msg.textContent = "Could not save"; return; }
          toast("Marked as Enrolled");
          opts.onCommitted && opts.onCommitted("manual");
          close();
        } catch { btn.disabled = false; msg.textContent = "Could not reach the server"; }
        return;
      }
      const bonus = selectedKind === "manual" ? 0 : bonusMonths();
      const notes = [backdropEl.querySelector("#epNotes").value.trim(), bonus ? `+${bonus} bonus month${bonus === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
      const enrollmentDate = backdropEl.querySelector("#epEnrollDate").value;
      // Everything the sheet-write flow step needs, captured as customFields
      // BEFORE the status PATCH below -- that PATCH is what actually fires
      // the flow's status_changed trigger, so these values need to already
      // be on the contact by the time it runs. customFieldsPatch (not
      // customFields) so this never wipes out unrelated custom fields
      // already set on the contact.
      const customFieldsPatch = {
        // Which of the 3 flows (Flows list: "3 ENROLLMENT FORM" / "3 RENEWAL
        // FORM" / "3 TRAVEL FORM") actually does the sheet write -- all three
        // share the same status->ENROLLED trigger, and each one's own leading
        // filter step reads this field to decide whether it's the one that
        // should run (see seed_renewal_travel_flows.js).
        enrollKind: selectedKind,
        enrollProgramType: backdropEl.querySelector('input[name="epSheet"]:checked').value,
        enrollProgram: programSel.value,
        enrollAmountPaid: backdropEl.querySelector("#epAmount").value,
        enrollPayment: backdropEl.querySelector("#epPayment").value,
        enrollNotesFormatted: formatNote(notesTemplate, notes, enrollmentDate),
        enrollStartDate: longDate(backdropEl.querySelector("#epStartDate").value),
        enrollEndDate: longDate(endDateEl.value),
        enrollDate: longDate(enrollmentDate),
        enrollBonusMonths: String(bonus),
        // not a field definition of its own -- a flag the chat app reads (name
        // shown as First L., video feed off, Levels NO MEDIA tab)
        noMedia: backdropEl.querySelector("#epNoMedia").checked ? "yes" : "",
      };
      const names = filledNames();
      if (names.some(n => !n.last)) { msg.textContent = "Every added name needs a last name"; return; }
      if (names.length > 1) {
        customFieldsPatch[fam.members] = names.map(n => `${n.first} ${n.last}`).join(", ");
        customFieldsPatch[fam.name] = familyNameFor(names, contact.last);
        // first person is the anchor; everyone after is Same/New vs them
        customFieldsPatch.familyPlan = JSON.stringify(names.slice(1).map(n => ({ name: `${n.first} ${n.last}`, group: n.group, protocol: n.protocol })));
      } else if (savedMembers.length) {
        // Back down to one person: clear the family so they count once again.
        customFieldsPatch[fam.members] = "";
        customFieldsPatch[fam.name] = "";
        customFieldsPatch.familyPlan = "";
      }
      const schedErr = schedRows.error();
      if (schedErr) { msg.textContent = schedErr; return; }
      const sched = schedRows.value();
      if (sched.length || contact.customFields?.scheduledPayments) customFieldsPatch.scheduledPayments = sched.length ? JSON.stringify(sched) : "";
      btn.disabled = true; msg.textContent = "Saving...";
      try {
        // programType (top-level, not just the customFields copy above) is
        // what the flow's If/Then step actually branches ONLINE vs. GYM on --
        // plenty of older contacts never had this set at all, so without
        // writing it here too, the flow would silently route based on
        // whatever (or nothing) was already there instead of what was just
        // picked in this popup.
        const r = await crmApi(`/api/contacts/${contactId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "ENROLLED", programType: customFieldsPatch.enrollProgramType, customFieldsPatch }) });
        if (!r.ok) { btn.disabled = false; msg.textContent = "Could not save"; return; }
        if ("scheduledPayments" in customFieldsPatch) r.clone().json().then(d => paymentsSaved(d.contact)).catch(() => {});
        toast(selectedKind === "renewal" ? "Renewal recorded -- adding it to the sheet now" : selectedKind === "travel" ? "Travel booking recorded -- adding it to the sheet now" : "Enrolled -- recording the sale in the sheet now");
        const rec = paid || paidRec || (payBox && payBox.lastRec());
        if (rec && payBox) await payBox.markRecorded(rec.id);
        payBox && payBox.destroy();
        opts.onCommitted && opts.onCommitted(selectedKind);
        close();
      } catch { btn.disabled = false; msg.textContent = "Could not reach the server"; }
    }
  }

  return { open, openPayments, paymentPillHtml, paymentListHtml };
})();
