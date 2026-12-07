// "Step 3. SigNet (if requested)" in the Enroll popup (enroll-popup.js) -
// same as the DocuSign step it replaced: picks the agreement for the type +
// sheet (Settings > SigNet sets which), fills the client in from the popup,
// creates it in SigNet (PRA's own e-signature app) and opens SigNet so PRA
// STAFF signs first; SigNet then emails the client. Backend: signet_backend.js.
window.SignetStep = (function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function injectStyles() {
    if (document.getElementById("sgStepCss")) return;
    const st = document.createElement("style");
    st.id = "sgStepCss";
    st.textContent = `
      .sg-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
      .sg-row select { flex:1; min-width:200px; }
      .sg-btn { border:0; border-radius:8px; padding:8px 16px; background:var(--pra-blue,#009bff); color:#fff; font:inherit; font-weight:700; font-size:.86rem; cursor:pointer; text-decoration:none; }
      a.sg-btn.ol { background:transparent; border:1.5px solid var(--pra-blue,#009bff); color:var(--pra-blue,#009bff); }
      .sg-btn:hover { box-shadow:0 0 14px var(--pra-blue-glow,rgba(0,155,255,.55)); }
      .sg-btn:disabled { opacity:.55; cursor:default; }
      .sg-status { margin-top:8px; font-size:.82rem; line-height:1.4; color:var(--pra-dim,#9a9aa5); }
      .sg-status.ok { color:#4ade80; } .sg-status.err { color:#ff6b6b; } .sg-status.wait { color:#ffd36b; }
      .sg-status a { color:var(--pra-blue,#009bff); }
      .sg-set { margin-top:8px; font-size:.76rem; }
      .sg-set a { color:var(--pra-dim,#9a9aa5); }
    `;
    document.head.appendChild(st);
  }
  const loadPanel = () => window.SignetPanel ? Promise.resolve() : new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = "/signet-panel.js?v=2"; sc.onload = res; sc.onerror = rej; document.head.appendChild(sc); });
  const pathOf = (u) => { try { return new URL(u).pathname; } catch { return "/"; } };
  // ctx: { contact, crmApi, getSnapshot(), getKind(), getSheet() }
  function mount(root, ctx) {
    injectStyles();
    const panel = (path, title, sso) => loadPanel().then(() => window.SignetPanel.open(path, { title, sso, onSigned: () => showLatest() })).catch(e => status(esc(e.message), "err"));
    const api = (path, opts) => ctx.crmApi(path, opts).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
    let cfg = null, sending = false;
    const status = (t, k) => { const el = root.querySelector(".sg-status"); if (el) { el.className = "sg-status" + (k ? " " + k : ""); el.innerHTML = t || ""; } };
    const pick = () => {
      const kind = ctx.getKind(), sheet = ctx.getSheet() === "gym" ? "gym" : "online";
      if (kind !== "new" && kind !== "renewal") return "";
      return (cfg.defaults || {})[`${kind}_${sheet}`] || "";
    };
    async function render() {
      try { cfg = await api("/api/signet/templates"); } catch (e) { root.innerHTML = `<div class="sg-status err">${esc(e.message)}</div>`; return; }
      if (!cfg.configured) { root.innerHTML = `<div class="sg-status">SigNet isn't connected yet.${cfg.canEdit ? ` <a href="/settings.html?tab=signet">Settings &gt; SigNet</a>` : " Ask Lee to connect it."}</div>`; return; }
      const p = pick();
      root.innerHTML = `<div class="sg-row">
          <select class="pra-select" data-k="tpl"><option value="">No agreement</option>${cfg.templates.map(t => `<option value="${esc(t.id)}"${t.id === p ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select>
          <button type="button" class="sg-btn" data-a="send">Send agreement</button>
          <a class="sg-btn ol" href="${esc(cfg.url)}" data-a="open">Open SigNet</a>
        </div>
        <div class="sg-status"></div>
        ${cfg.canEdit ? `<div class="sg-set"><a href="/settings.html?tab=signet" target="_blank" rel="noopener">SigNet settings</a></div>` : ""}`;
      root.querySelector('[data-a="send"]').onclick = send;
      root.querySelector('[data-a="open"]').onclick = (ev) => { ev.preventDefault(); panel("/", "SigNet", { contactId: ctx.contact.id, snapshot: ctx.getSnapshot(), kind: ctx.getKind(), sheet: ctx.getSheet() }); };
      showLatest();
    }
    async function showLatest() {
      try {
        const { envelope: e } = await api(`/api/signet/status?contactId=${encodeURIComponent(ctx.contact.id)}`);
        if (!e) return;
        const when = new Date(e.sentAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        const st = e.status === "client" ? (e.clientViewedAt ? "delivered" : "sent") : e.status;
        const label = { staff: "waiting on PRA staff to sign", sent: "sent, waiting for signatures", delivered: "opened, not signed yet", completed: "signed by everyone", voided: "voided" }[st] || st;
        const links = [];
        if (st === "staff" && e.canSign) links.push(`<a href="#" data-a="sign">Sign as PRA staff</a>`);
        if (st === "sent" || st === "delivered") links.push(`<a href="#" data-a="copy">Copy client link</a>`);
        if (st === "completed") links.push(`<a href="#" data-a="view">View</a>`, `<a href="${esc(e.docUrl)}.pdf?dl=1">PDF</a>`);
        status(`${esc(e.templateName)} ${when}: <b>${esc(label)}</b>${links.length ? " " + links.join(" · ") : ""}`, st === "completed" ? "ok" : "wait");
        const cp = root.querySelector('[data-a="copy"]');
        if (cp) cp.onclick = (ev) => { ev.preventDefault(); navigator.clipboard && navigator.clipboard.writeText(e.clientUrl); cp.textContent = "Copied"; };
        const sg = root.querySelector('[data-a="sign"]');
        if (sg) sg.onclick = (ev) => { ev.preventDefault(); panel(pathOf(e.staffUrl), `${e.templateName} - sign as PRA staff`); };
        const vw = root.querySelector('[data-a="view"]');
        if (vw) vw.onclick = (ev) => { ev.preventDefault(); panel(pathOf(e.docUrl), e.templateName); };
      } catch { /* nothing sent yet */ }
    }
    async function send() {
      if (sending) return;
      const id = root.querySelector('[data-k="tpl"]').value;
      if (!id) { status("Pick the agreement first.", "err"); return; }
      sending = true;
      const btn = root.querySelector('[data-a="send"]'); btn.disabled = true;
      status("Sending the agreement...", "wait");
      try {
        const j = await api("/api/signet/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, templateId: id, snapshot: ctx.getSnapshot() }) });
        const name = (root.querySelector('[data-k="tpl"] option:checked') || {}).textContent || "Agreement";
        panel(pathOf(j.signUrl), `${name} - sign as PRA staff`);
        status("Created. Review, fill in and sign as PRA staff in the SigNet panel; when you click Finish, SigNet emails it to the client.", "ok");
        showLatest();
      } catch (e) { status(esc(e.message), "err"); }
      sending = false; btn.disabled = false;
    }
    render();
    return { refresh: render };
  }
  return { mount };
})();
