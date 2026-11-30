// Red "refund needed" banner on every CRM page (loaded by crm-nav.js), Lee
// 2026-11-30. There is deliberately NO close button: it disappears only when
// PayPal shows the payment refunded (checked server-side by
// /api/financials/refund-reminders). Read on page load and when the tab comes
// back after 5+ minutes, never on a timer.
(function () {
  if (window.__praRefundBanner) return;
  window.__praRefundBanner = true;
  if (/\/(login\.html|book\/|pay\/)/.test(location.pathname)) return;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let lastLoad = 0;

  function injectStyles() {
    if (document.getElementById("praRefundBannerCss")) return;
    const st = document.createElement("style");
    st.id = "praRefundBannerCss";
    st.textContent = `
      #praRefundBanners { position:fixed; bottom:14px; left:50%; transform:translateX(-50%); z-index:2060; display:flex; flex-direction:column; gap:8px; width:min(720px, calc(100% - 20px)); }
      .prb { display:flex; align-items:center; gap:10px; flex-wrap:wrap; background:#dc2626; color:#fff; border-radius:12px; padding:10px 14px; box-shadow:0 6px 24px rgba(0,0,0,.45), 0 0 14px rgba(239,68,68,.55); font-family:"Century Gothic", Poppins, "Trebuchet MS", sans-serif; font-size:.9rem; line-height:1.35; }
      .prb-text { flex:1; min-width:200px; }
      .prb-text b { font-weight:800; }
      .prb a { background:#fff; color:#b91c1c; border-radius:8px; padding:7px 14px; font-weight:800; font-size:.84rem; text-decoration:none; white-space:nowrap; }
    `;
    document.head.appendChild(st);
  }

  function render(items) {
    let box = document.getElementById("praRefundBanners");
    if (!items.length) { if (box) box.remove(); return; }
    injectStyles();
    if (!box) { box = document.createElement("div"); box.id = "praRefundBanners"; document.body.appendChild(box); }
    box.innerHTML = items.map(r => `<div class="prb"><div class="prb-text">${esc(r.text)}</div>${r.linkUrl ? `<a href="${esc(r.linkUrl)}" target="_blank" rel="noopener">${esc(r.linkLabel || "Open")}</a>` : ""}</div>`).join("");
  }

  async function load() {
    lastLoad = Date.now();
    try {
      const r = await fetch("/api/financials/refund-reminders");
      if (!r.ok) return;
      const j = await r.json();
      render(j.reminders || []);
    } catch { /* try again next load */ }
  }

  const start = () => { load(); document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - lastLoad > 5 * 60 * 1000) load(); }); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
