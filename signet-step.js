// "Or send with Signet" under Step 3. DocuSign in the Enroll popup
// (enroll-popup.js). Starts the agreement in Signet (PRA's own e-signature app)
// with the client + program filled in, opens Signet so PRA STAFF fills/signs
// first, then Signet emails the client. Backend: signet_backend.js.
window.SignetStep = (function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pick = (kind, sheet) => kind === "renewal" ? (sheet === "gym" ? "" : "renewal") : kind === "new" ? (sheet === "gym" ? "gym" : "online") : "";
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
    `;
    document.head.appendChild(st);
  }
  // ctx: { contact, crmApi, getSnapshot(), getKind(), getSheet() }
  function mount(root, ctx) {
    injectStyles();
    const api = (path, opts) => ctx.crmApi(path, opts).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
    let list = [], sending = false;
    const status = (t, k) => { const el = root.querySelector(".sg-status"); if (el) { el.className = "sg-status" + (k ? " " + k : ""); el.innerHTML = t || ""; } };
    async function render() {
      let cfg;
      try { cfg = await api("/api/signet/templates"); } catch { root.innerHTML = ""; return; }
      list = cfg.templates || [];
      const p = pick(ctx.getKind(), ctx.getSheet());
      root.innerHTML = `<div class="sg-row">
          <select class="pra-select" data-k="tpl"><option value="">No agreement</option>${list.map(t => `<option value="${esc(t.id)}"${t.id === p ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select>
          <button type="button" class="sg-btn" data-a="send">Send with Signet</button>
          <a class="sg-btn ol" href="${esc(cfg.url)}" target="_blank" rel="noopener">Open Signet</a>
        </div><div class="sg-status"></div>`;
      root.querySelector('[data-a="send"]').onclick = send;
      showLatest();
    }
    async function showLatest() {
      try {
        const { envelope: e } = await api(`/api/signet/status?contactId=${encodeURIComponent(ctx.contact.id)}`);
        if (!e) return;
        const when = new Date(e.sentAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        const label = { staff: "waiting on PRA STAFF to sign", client: "sent, waiting on the client", completed: "signed by everyone", voided: "voided" }[e.status] || e.status;
        const link = e.status === "staff" ? ` <a href="${esc(e.staffUrl)}" target="_blank" rel="noopener">Sign as PRA staff</a>` : e.status === "client" ? ` <a href="#" data-a="copy">Copy client link</a>` : e.status === "completed" ? ` <a href="${esc(e.docUrl)}" target="_blank" rel="noopener">View</a>` : "";
        status(`Signet: ${esc(e.templateName)} ${when}: <b>${esc(label)}</b>${link}`, e.status === "completed" ? "ok" : "wait");
        const cp = root.querySelector('[data-a="copy"]');
        if (cp) cp.onclick = (ev) => { ev.preventDefault(); navigator.clipboard && navigator.clipboard.writeText(e.clientUrl); cp.textContent = "Copied"; };
      } catch { /* nothing sent yet */ }
    }
    async function send() {
      if (sending) return;
      const id = root.querySelector('[data-k="tpl"]').value;
      if (!id) { status("Pick the agreement first.", "err"); return; }
      sending = true;
      const btn = root.querySelector('[data-a="send"]'); btn.disabled = true;
      const win = window.open("about:blank", "sgSign", "width=1000,height=900"); // opened on the click so it isn't blocked
      status("Starting the agreement...", "wait");
      try {
        const j = await api("/api/signet/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, templateId: id, snapshot: ctx.getSnapshot() }) });
        if (win) win.location.href = j.signUrl; else window.open(j.signUrl, "_blank");
        status(`Started. Fill in and sign as PRA staff in the Signet window; when you click Finish, Signet emails it to ${esc(ctx.contact.email || "the client")}.`, "ok");
      } catch (e) { if (win) win.close(); status(esc(e.message), "err"); }
      sending = false; btn.disabled = false;
    }
    window.addEventListener("message", (e) => { if (e.data && e.data.signet && document.body.contains(root)) showLatest(); });
    render();
    return { refresh: render };
  }
  return { mount };
})();
