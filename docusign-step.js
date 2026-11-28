// "Step 3. DocuSign (if requested)" in the Enroll popup (enroll-popup.js).
// Picks the agreement for the type + sheet, fills the client in from the
// popup, sends it, and opens DocuSign so PRA STAFF signs first; DocuSign then
// emails the client. Admins also get the setup box here until DocuSign is
// connected. Backend: docusign_backend.js.
window.DocusignStep = (function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // Which template fits: [kind, sheet] -> name test.
  function pickTemplate(list, kind, sheet) {
    const n = (t) => t.name.toUpperCase();
    if (kind === "renewal") return list.find(t => n(t).includes("RENEWAL") && n(t).includes(sheet === "gym" ? "GYM" : "ONLINE"));
    if (kind === "new") return list.find(t => n(t) === (sheet === "gym" ? "PRA GYM AGREEMENT" : "PRA ONLINE AGREEMENT")) || list.find(t => n(t).includes(sheet === "gym" ? "GYM AGREEMENT" : "ONLINE AGREEMENT") && !n(t).includes("RENEWAL"));
    return null;
  }
  function injectStyles() {
    if (document.getElementById("dsStepCss")) return;
    const st = document.createElement("style");
    st.id = "dsStepCss";
    st.textContent = `
      .ds-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
      .ds-row select { flex:1; min-width:200px; }
      .ds-btn { border:0; border-radius:8px; padding:8px 16px; background:#4c1d95; color:#fff; font:inherit; font-weight:700; font-size:.86rem; cursor:pointer; }
      .ds-btn:disabled { opacity:.55; cursor:default; }
      .ds-status { margin-top:8px; font-size:.82rem; line-height:1.4; color:var(--pra-dim,#9a9aa5); }
      .ds-status.ok { color:#4ade80; } .ds-status.err { color:#ff6b6b; } .ds-status.wait { color:#ffd36b; }
      .ds-setup { padding:10px; border:1px dashed var(--pra-border,#2a2a33); border-radius:10px; font-size:.82rem; }
      .ds-setup label { display:block; font-size:.76rem; color:var(--pra-dim,#9a9aa5); margin:8px 0 4px; }
      .ds-setup input, .ds-setup select { width:100%; box-sizing:border-box; }
      .ds-setup code { font-size:.74rem; word-break:break-all; color:#fff; }
    `;
    document.head.appendChild(st);
  }

  // Open DocuSign: the app on Android (intent naming com.docusign.ink, website
  // fallback); the website everywhere else.
  function openHref() {
    const web = "https://apps.docusign.com/send/home";
    return /Android/i.test(navigator.userAgent) ? `intent://apps.docusign.com/send/home#Intent;scheme=https;package=com.docusign.ink;S.browser_fallback_url=${encodeURIComponent(web)};end` : web;
  }
  // ctx: { contact, crmApi, getSnapshot(), getKind(), getSheet() }
  function mount(root, ctx) {
    injectStyles();
    const api = (path, opts) => ctx.crmApi(path, opts).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
    let cfg = null, list = [], sending = false;
    const status = (t, k) => { const el = root.querySelector(".ds-status"); if (el) { el.className = "ds-status" + (k ? " " + k : ""); el.innerHTML = t || ""; } };

    function setupBox() {
      if (!cfg.canEdit) return `<div class="ds-status">DocuSign isn't connected yet. Ask Lee to connect it.</div>`;
      return `<div class="ds-setup">
        <div><b>Connect DocuSign</b> (admin only)</div>
        <label>App ID (Integration Key)</label><input class="pra-input" data-k="integrationKey" type="text" autocomplete="off" name="ds-app-id" data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" placeholder="${cfg.keySet ? "saved" : "paste from DocuSign Apps and Keys"}">
        <label>Secret key</label><input class="pra-input" data-k="secret" type="text" style="-webkit-text-security:disc" autocomplete="off" name="ds-app-secret" data-1p-ignore data-lpignore="true" data-bwignore="true" data-form-type="other" placeholder="${cfg.configured ? "saved" : "paste the secret key"}">
        <label>Account</label><select class="pra-select" data-k="env"><option value="demo"${cfg.env !== "prod" ? " selected" : ""}>Developer (testing)</option><option value="prod"${cfg.env === "prod" ? " selected" : ""}>Live (after go-live)</option></select>
        <label>Redirect URI to add in DocuSign</label><code>${esc(cfg.redirectUri)}</code>
        <div class="ds-row" style="margin-top:10px"><button type="button" class="ds-btn" data-a="save">Save</button>${cfg.configured ? `<a class="ds-btn" style="text-decoration:none" href="/api/docusign/connect" target="_blank" rel="noopener">Connect DocuSign</a>` : ""}${cfg.connected && cfg.env !== "prod" ? `<button type="button" class="ds-btn" data-a="warmup">Run go-live test calls</button>` : ""}</div>
        ${cfg.connected ? `<div class="ds-status ok">Connected: ${esc(cfg.accountName)}${cfg.env === "prod" ? "" : " (developer)"}</div>` : ""}
      </div>`;
    }

    async function render() {
      try { cfg = await api("/api/docusign/config"); } catch { root.innerHTML = ""; return; }
      if (!cfg.connected) { root.innerHTML = setupBox() + `<div class="ds-status"></div>`; wireSetup(); return; }
      try { list = (await api("/api/docusign/templates")).templates || []; } catch (e) { root.innerHTML = `<div class="ds-status err">${esc(e.message)}</div>`; return; }
      const pick = pickTemplate(list, ctx.getKind(), ctx.getSheet());
      root.innerHTML = `<div class="ds-row">
          <select class="pra-select" data-k="tpl"><option value="">No agreement</option>${list.map(t => `<option value="${esc(t.id)}"${pick && pick.id === t.id ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select>
          <button type="button" class="ds-btn" data-a="send">Send agreement</button>
          <a class="ds-btn ds-open" href="${openHref()}"${/Android/i.test(navigator.userAgent) ? "" : ' target="_blank" rel="noopener"'} style="text-decoration:none;background:transparent;border:1px solid #7c3aed;color:#c4b5fd">Open DocuSign</a>
        </div>
        <div class="ds-status"></div>
        ${cfg.canEdit ? `<details style="margin-top:8px;font-size:.76rem;color:var(--pra-dim,#9a9aa5)"><summary>DocuSign settings</summary>${setupBox()}</details>` : ""}`;
      root.querySelector('[data-a="send"]').onclick = send;
      wireSetup();
      showLatest();
    }
    function wireSetup() {
      const save = root.querySelector('[data-a="save"]');
      if (save) save.onclick = async () => {
        const body = {}; root.querySelectorAll(".ds-setup [data-k]").forEach(el => { body[el.dataset.k] = el.value.trim(); });
        if (/@/.test(body.integrationKey || "")) { status("That's an email, not the App ID. A password manager may have filled it in: paste the Integration Key (it looks like 4cd4be06-...).", "err"); return; }
        if (body.integrationKey && !/^[0-9a-f-]{36}$/i.test(body.integrationKey)) { status("The App ID should look like 4cd4be06-0626-40ce-... (36 characters).", "err"); return; }
        if (body.secret && !/^[0-9a-f-]{36}$/i.test(body.secret)) { status("That doesn't look like a DocuSign secret key (36 characters like f7738d69-...). A password manager may have filled it in.", "err"); return; }
        try { await api("/api/docusign/keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); render(); } catch (e) { status(esc(e.message), "err"); }
      };
      const warm = root.querySelector('[data-a="warmup"]');
      if (warm) warm.onclick = async () => { warm.disabled = true; status("Running test calls...", "wait"); try { const j = await api("/api/docusign/warmup", { method: "POST" }); status(`${j.ok} successful calls. Now submit the app for go-live in DocuSign.`, "ok"); } catch (e) { status(esc(e.message), "err"); } warm.disabled = false; };
    }
    async function showLatest() {
      try {
        const { envelope: e } = await api(`/api/docusign/status?contactId=${encodeURIComponent(ctx.contact.id)}`);
        if (!e) return;
        const when = new Date(e.sentAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        const label = { completed: "signed by everyone", sent: "sent, waiting for signatures", delivered: "opened, not signed yet", declined: "declined", voided: "voided" }[e.status] || e.status;
        status(`${esc(e.templateName)} ${when}: <b>${esc(label)}</b>${["sent", "delivered"].includes(e.status) && e.byId ? ` <a href="#" data-a="resign">Sign as PRA staff</a>` : ""}`, e.status === "completed" ? "ok" : "wait");
        const rs = root.querySelector('[data-a="resign"]');
        if (rs) rs.onclick = async (ev) => { ev.preventDefault(); try { const j = await api("/api/docusign/sign-link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ envelopeId: e.envelopeId }) }); window.open(j.signUrl, "dsSign", "width=900,height=900"); } catch (er) { status(esc(er.message), "err"); } };
      } catch { /* nothing sent yet */ }
    }
    async function send() {
      if (sending) return;
      const id = root.querySelector('[data-k="tpl"]').value;
      if (!id) { status("Pick the agreement first.", "err"); return; }
      sending = true;
      const btn = root.querySelector('[data-a="send"]'); btn.disabled = true;
      const win = window.open("about:blank", "dsSign", "width=900,height=900"); // opened on the click so it isn't blocked
      status("Sending the agreement...", "wait");
      try {
        const j = await api("/api/docusign/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, templateId: id, snapshot: ctx.getSnapshot() }) });
        if (j.signUrl) { if (win) win.location.href = j.signUrl; else window.open(j.signUrl, "_blank"); status("Sent. Sign as PRA staff in the DocuSign window; then DocuSign emails it to the client.", "ok"); }
        else { if (win) win.close(); status("Sent. DocuSign is emailing it now.", "ok"); }
      } catch (e) { if (win) win.close(); status(esc(e.message), "err"); }
      sending = false; btn.disabled = false;
    }
    window.addEventListener("message", (e) => { if (e.data && e.data.praDocusign && document.body.contains(root)) showLatest(); });
    render();
    return { refresh: render };
  }
  return { mount };
})();
