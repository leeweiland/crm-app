// Green "finish this enrollment" banner on every CRM page (loaded by
// crm-nav.js). Lee, 2026-11-28: one banner per payment that still needs the
// Enroll click --
//   - PayPal / Kurv paid while the Enroll popup was closed  -> shows at once
//   - manual processors (Zelle, Venmo, Wise, bank, SwipeSimple, Melio, Cash)
//     the CRM can't see -> 2 hours after the details went out, then 9 AM
// Enroll Now opens the Enroll popup filled in from what was typed on the
// call; Cancel wipes the saved enrollment; x hides it until 9 AM tomorrow.
// Read once on page load (and when the tab comes back after 5+ minutes),
// never on a timer. Backend: enroll_pay_backend.js /api/enroll-pay/banner.
(function () {
  if (window.__praEnrollBanner) return;
  window.__praEnrollBanner = true;
  if (/\/(login\.html|book\/|pay\/)/.test(location.pathname)) return;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let lastLoad = 0;

  function injectStyles() {
    if (document.getElementById("praEnrollBannerCss")) return;
    const st = document.createElement("style");
    st.id = "praEnrollBannerCss";
    st.textContent = `
      #praEnrollBanners { position:fixed; top:10px; left:50%; transform:translateX(-50%); z-index:2050; display:flex; flex-direction:column; gap:8px; width:min(720px, calc(100% - 20px)); }
      .peb { display:flex; align-items:center; gap:10px; flex-wrap:wrap; background:#16a34a; color:#fff; border-radius:12px; padding:10px 12px 10px 14px; box-shadow:0 6px 24px rgba(0,0,0,.45), 0 0 14px rgba(34,197,94,.5); font-family:"Century Gothic", Poppins, "Trebuchet MS", sans-serif; font-size:.9rem; line-height:1.35; }
      body:has(.enroll-modal-backdrop) #praEnrollBanners { display:none; }
      .peb-text { flex:1; min-width:200px; }
      .peb-text b { font-weight:800; }
      .peb button { border:0; border-radius:8px; padding:7px 14px; font:inherit; font-weight:800; font-size:.84rem; cursor:pointer; }
      .peb .peb-enroll { background:#009bff; color:#fff; border:1px solid #39b2ff; box-shadow:0 0 10px rgba(0,155,255,.75); }
      .peb .peb-enroll:hover { background:#18a6ff; box-shadow:0 0 14px 2px rgba(0,155,255,.85); }
      .peb .peb-cancel { background:transparent; color:#fff; border:1px solid rgba(255,255,255,.7); }
      .peb .peb-x { background:transparent; color:#fff; font-size:1.2rem; line-height:1; padding:2px 6px; opacity:.85; }
    `;
    document.head.appendChild(st);
  }
  function host() {
    let el = document.getElementById("praEnrollBanners");
    if (!el) { el = document.createElement("div"); el.id = "praEnrollBanners"; document.body.appendChild(el); }
    return el;
  }
  function loadPopup() {
    if (window.EnrollPopup) return Promise.resolve();
    return new Promise((res, rej) => { const s = document.createElement("script"); s.src = "/enroll-popup.js?v=8"; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }
  const post = (path) => fetch(path, { method: "POST" }).then(r => r.ok);

  function text(p) {
    const who = esc(p.name || "This contact");
    const prog = p.program ? ` (${esc(p.program)})` : "";
    const by = p.by ? ` · ${esc(p.by)}` : "";
    if (p.status === "paid") return `<b>Paid: $${money(p.paidAmount || p.amount)} ${esc(p.processorLabel)}</b> from ${who}${prog}. Enroll them now.${by}`;
    return `<b>Confirm payment: $${money(p.amount)} ${esc(p.processorLabel)}</b> from ${who}${prog}. Has it come in?${by}`;
  }

  function render(items) {
    const box = host();
    box.innerHTML = "";
    for (const p of items) {
      const el = document.createElement("div");
      el.className = "peb";
      el.innerHTML = `<div class="peb-text">${text(p)}</div>
        <button class="peb-enroll" type="button">Enroll Now</button>
        <button class="peb-cancel" type="button">Cancel</button>
        ${p.status === "pending" ? `<button class="peb-x" type="button" title="Hide until 9 AM">&times;</button>` : ""}`;
      el.querySelector(".peb-enroll").onclick = async () => {
        try { await loadPopup(); } catch { return; }
        window.EnrollPopup.open(p.contactId, { paymentId: p.id, ...(p.snapshot?.kind ? { forceKind: p.snapshot.kind } : {}), onCommitted: () => { el.remove(); } });
      };
      el.querySelector(".peb-cancel").onclick = async () => {
        if (!confirm(`Wipe the saved enrollment for ${p.name || "this contact"}? Nothing was enrolled yet, so nothing else changes.`)) return;
        if (await post(`/api/enroll-pay/cancel/${p.id}`)) el.remove();
      };
      const x = el.querySelector(".peb-x");
      if (x) x.onclick = async () => { if (await post(`/api/enroll-pay/snooze/${p.id}`)) el.remove(); };
      box.appendChild(el);
    }
  }

  async function load() {
    lastLoad = Date.now();
    try {
      const r = await fetch("/api/enroll-pay/banner");
      if (!r.ok) return;
      const { items } = await r.json();
      injectStyles();
      render(items || []);
    } catch { /* offline: try next page load */ }
  }

  const start = () => { load(); document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - lastLoad > 5 * 60000) load(); }); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
