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
      #praRefundBanners { position:fixed; top:6px; left:50%; transform:translateX(-50%); z-index:2060; display:flex; flex-direction:column; gap:4px; width:max-content; max-width:calc(100% - 20px); }
      .prb { display:flex; align-items:center; gap:8px; background:#dc2626; color:#fff; border-radius:8px; padding:4px 6px 4px 10px; box-shadow:0 3px 12px rgba(0,0,0,.4); font-family:"Century Gothic", Poppins, "Trebuchet MS", sans-serif; font-size:.74rem; line-height:1.25; }
      .prb-text { min-width:0; }
      .prb a { background:#fff; color:#b91c1c; border-radius:6px; padding:3px 8px; font-weight:800; font-size:.7rem; text-decoration:none; white-space:nowrap; }
      body.has-refund-banner #praEnrollBanners { top:40px; }
    `;
    document.head.appendChild(st);
  }

  function render(items) {
    let box = document.getElementById("praRefundBanners");
    if (!items.length) { if (box) box.remove(); document.body.classList.remove("has-refund-banner"); return; }
    injectStyles();
    if (!box) { box = document.createElement("div"); box.id = "praRefundBanners"; document.body.appendChild(box); }
    document.body.classList.add("has-refund-banner");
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
