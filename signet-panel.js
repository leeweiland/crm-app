// SigNet inside the CRM: a big panel (50px margins, full screen on phones)
// with SigNet in an iframe, signed in as the logged-in CRM user through a
// one-time link from /api/signet/sso -- no separate SigNet login and no trip
// out to another browser. SignetPanel.open(path) opens any SigNet page:
// "/" (dashboard), "/sign/<token>" (sign as PRA staff), "/doc/<token>".
window.SignetPanel = (function () {
  let el = null, onMsg = null;
  const api = (p, o) => fetch((window.PRA_CRM_API_BASE || "") + p, o).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
  // sso: { contactId, snapshot, kind, sheet } fills SigNet's New agreement box from the CRM contact.
  const link = (path, sso) => api("/api/signet/sso", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...(sso || {}), next: path || "/" }) }).then(j => j.url);
  function styles() {
    if (document.getElementById("sgPanelCss")) return;
    const st = document.createElement("style");
    st.id = "sgPanelCss";
    st.textContent = `
      .sgp-bg { position:fixed; inset:0; z-index:200000; background:rgba(0,0,0,.72); }
      .sgp { position:fixed; inset:50px; z-index:200001; display:flex; flex-direction:column; background:#000; border:1px solid var(--pra-border,#26262e); border-radius:14px; overflow:hidden; box-shadow:0 20px 70px rgba(0,0,0,.6); }
      .sgp-bar { display:flex; align-items:center; gap:10px; padding:8px 10px 8px 16px; border-bottom:1px solid var(--pra-border,#26262e); color:#fff; font-family:var(--font-primary,'Century Gothic',sans-serif); font-weight:700; }
      .sgp-bar .t { flex:1; min-width:0; font-family:var(--font-secondary,'Aldrich',sans-serif); font-weight:400; letter-spacing:.06em; font-size:1rem; }
      .sgp-bar button { background:transparent; border:1px solid var(--pra-border,#26262e); color:var(--pra-dim,#9a9aa5); border-radius:8px; padding:6px 12px; font:inherit; font-size:.8rem; cursor:pointer; }
      .sgp-bar button:hover { color:#fff; border-color:var(--pra-blue,#009bff); }
      .sgp-bar .x { font-size:1.15rem; line-height:1; padding:4px 11px; }
      .sgp iframe { flex:1; width:100%; border:0; background:#eef0f3; }
      .sgp-wait { flex:1; display:flex; align-items:center; justify-content:center; color:var(--pra-dim,#9a9aa5); font-size:.9rem; }
      @media (max-width: 760px) { .sgp { inset:0; border-radius:0; border:0; } }
    `;
    document.head.appendChild(st);
  }
  function close() {
    if (!el) return;
    el.bg.remove(); el.box.remove(); el = null;
    document.removeEventListener("keydown", onKey, true);
  }
  function onKey(e) { if (e.key === "Escape" && el) { e.stopPropagation(); close(); } }
  // opts: { title, onSigned() } -- onSigned runs when PRA staff finishes signing inside the panel
  async function open(path, opts = {}) {
    styles();
    close();
    const bg = document.createElement("div"); bg.className = "sgp-bg";
    const box = document.createElement("div"); box.className = "sgp";
    box.innerHTML = `<div class="sgp-bar"><div class="t">${(opts.title || "SigNet").replace(/[<>&]/g, "")}</div><button type="button" data-a="tab">Open in new tab</button><button type="button" class="x" data-a="close" aria-label="Close">&times;</button></div><div class="sgp-wait">Opening SigNet...</div>`;
    document.body.append(bg, box);
    el = { bg, box };
    bg.onclick = close;
    box.querySelector('[data-a="close"]').onclick = close;
    box.querySelector('[data-a="tab"]').onclick = async () => { try { const w = window.open("about:blank", "_blank"); const u = await link(path, opts.sso); if (w) w.location.href = u; } catch (e) { alert(e.message); } };
    document.addEventListener("keydown", onKey, true);
    if (onMsg) window.removeEventListener("message", onMsg);
    onMsg = (e) => { if (e.data && e.data.signet === "staff_signed" && typeof opts.onSigned === "function") opts.onSigned(e.data); };
    window.addEventListener("message", onMsg);
    try {
      const url = await link(path, opts.sso);
      if (!el || el.box !== box) return;
      const f = document.createElement("iframe");
      f.src = url; f.title = "SigNet"; f.allow = "clipboard-write";
      box.querySelector(".sgp-wait").replaceWith(f);
    } catch (e) {
      const w = box.querySelector(".sgp-wait"); if (w) { w.textContent = e.message; w.style.color = "#ff6b6b"; }
    }
  }
  return { open, close };
})();
