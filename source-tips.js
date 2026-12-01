// "Processors" / "Plaid" words in the Logs + Reporting money rows (Lee,
// 2026-12-01): hover (or long-press on a phone) shows which accounts feed
// that number -- each PayPal / Wise / Kurv account, and each bank connected
// through Plaid with its accounts. Data: GET /api/financials/sources.
(function () {
  if (window.SourceTips) return;
  let data = null, loading = null;
  const load = () => loading || (loading = fetch('/api/financials/sources').then(r => r.ok ? r.json() : null).then(d => (data = d)).catch(() => null));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const style = document.createElement('style');
  style.textContent = `
    .src-tip { cursor: help; border-bottom: 1px dotted currentColor; -webkit-touch-callout: none; user-select: none; }
    .src-tip.src-processors { color: #5b93c4; }
    .src-tip.src-plaid { color: #7fae6c; }
    .src-pop { position: fixed; z-index: 3000; max-width: min(320px, calc(100vw - 24px)); background: #0b0f16; border: 1px solid rgba(91,147,196,.55); box-shadow: 0 4px 14px rgba(0,0,0,.45); border-radius: 10px; padding: 10px 12px; font-size: .78rem; line-height: 1.45; color: #e8f4ff; pointer-events: none; }
    .src-pop.plaid { border-color: rgba(127,174,108,.55); }
    .src-pop .h { font-weight: 800; letter-spacing: .04em; text-transform: uppercase; font-size: .68rem; margin-bottom: 6px; color: #5b93c4; }
    .src-pop.plaid .h { color: #7fae6c; }
    .src-pop .it { padding: 2px 0; }
    .src-pop .it b { font-weight: 700; }
    .src-pop .sub { color: rgba(232,244,255,.65); font-size: .72rem; padding-left: 10px; }
  `;
  document.head.appendChild(style);

  let pop = null;
  function hide() { if (pop) { pop.remove(); pop = null; } }
  function body(kind) {
    if (!data) return '<div class="it">Loading…</div>';
    if (kind === 'plaid') {
      const banks = data.plaid || [];
      const acct = (a) => String(a).replace(/\.\.\.(\d+)\s*··\1$/, '··$1'); // "Savings ...1284 ··1284" -> "Savings ··1284"
      const list = banks.length ? banks.map(b => `<div class="it"><b>${esc(b.name)}</b></div>${(b.accounts || []).map(a => `<div class="sub">${esc(acct(a))}</div>`).join('')}`).join('') : '<div class="it">No bank connected</div>';
      return list + `<div class="h" style="margin-top:8px">Brings in</div><div class="sub" style="padding-left:0">Zelle, Venmo, SwipeSimple card deposits, Stripe / Melio payouts, checks</div><div class="sub" style="padding-left:0;margin-top:4px">Skips PayPal / Wise / Kurv payouts, our own transfers and cash deposits</div>`;
    }
    const list = data.processors || [];
    return list.length ? list.map(x => `<div class="it"><b>${esc(x.name)}</b>${x.detail ? ` · ${esc(x.detail)}` : ''}${x.live ? '' : ' <span class="sub" style="padding:0">(3-hour sync)</span>'}</div>`).join('') : '<div class="it">No processors connected</div>';
  }
  function show(el) {
    hide();
    const kind = el.dataset.src;
    pop = document.createElement('div');
    pop.className = 'src-pop' + (kind === 'plaid' ? ' plaid' : '');
    pop.style.fontFamily = getComputedStyle(el).fontFamily; // the app's font, not the browser default
    const paint = () => { if (!pop) return; pop.innerHTML = `<div class="h">${kind === 'plaid' ? 'Banks (Plaid)' : 'Processors'}</div>${body(kind)}`; place(el); };
    document.body.appendChild(pop);
    paint();
    if (!data) load().then(paint);
  }
  function place(el) {
    const r = el.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    let left = Math.min(Math.max(12, r.left), window.innerWidth - w - 12);
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
  }

  // Mouse: hover. Touch: long-press (~0.45s) opens it; the next tap anywhere closes it.
  document.addEventListener('mouseover', (e) => { const t = e.target.closest?.('.src-tip'); if (t && !matchMedia('(hover: none)').matches) show(t); });
  document.addEventListener('mouseout', (e) => { const t = e.target.closest?.('.src-tip'); if (t && !matchMedia('(hover: none)').matches && !t.contains(e.relatedTarget)) hide(); });
  let pressTimer = null, pressed = false;
  document.addEventListener('touchstart', (e) => {
    const t = e.target.closest?.('.src-tip');
    if (pop && !t) { hide(); return; }
    if (!t) return;
    pressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => { pressed = true; show(t); if (navigator.vibrate) try { navigator.vibrate(10); } catch {} }, 450);
  }, { passive: true });
  const cancel = () => clearTimeout(pressTimer);
  document.addEventListener('touchmove', cancel, { passive: true });
  document.addEventListener('touchend', (e) => { cancel(); if (pressed && e.cancelable) e.preventDefault(); pressed = false; }, { passive: false });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('.src-tip')) e.preventDefault(); });
  window.addEventListener('scroll', hide, true);

  const label = (kind, text) => `<span class="src-tip src-${kind}" data-src="${kind}">${text}</span>`;
  window.SourceTips = { processors: () => label('processors', 'Processors'), plaid: () => label('plaid', 'Plaid') };
  load();
})();
