// Status history panel (Lee, 2026-11-23): the clock button next to a
// contact's status dropdown (chat panel header + contact popup) opens every
// status they've had, in order, as a little numbered flow -- same look as a
// product's flow steps. Data: GET /api/contacts/:id/status-history.
(function () {
  if (window.StatusHistory) return;
  const css = `
  .sh-btn { width: 30px; height: 30px; flex: 0 0 30px; border-radius: 7px; border: 1px solid var(--pra-border); background: transparent; color: var(--pra-dim);
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
  .sh-btn:hover, .sh-btn.open { color: var(--pra-white); border-color: var(--pra-blue); }
  .sh-btn svg { width: 18px; height: 18px; }
  .sh-panel { position: fixed; z-index: 2000; width: min(320px, calc(100vw - 16px)); max-height: min(70vh, 520px); overflow-y: auto; box-sizing: border-box;
    background: var(--pra-panel, #121418); border: 1px solid var(--pra-border); border-radius: 12px; font-family: var(--font-primary, sans-serif); color: var(--pra-white); box-shadow: 0 10px 34px rgba(0,0,0,.6); padding: 12px 14px 10px; }
  .sh-title { font-weight: 800; font-size: .8rem; letter-spacing: .08em; text-transform: uppercase; color: var(--pra-white); margin-bottom: 10px; }
  .sh-steps { position: relative; }
  .sh-step { position: relative; display: flex; gap: 11px; padding-bottom: 12px; }
  .sh-step:not(:last-child)::before { content: ''; position: absolute; left: 12px; top: 26px; bottom: 0; width: 2px; background: var(--pra-border); }
  .sh-num { flex: 0 0 26px; width: 26px; height: 26px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: .72rem; font-weight: 800;
    border: 2px solid var(--sh-c, var(--pra-dim)); color: var(--sh-c, var(--pra-dim)); background: var(--pra-black-soft, #0b0c0f); box-sizing: border-box; }
  .sh-step.current .sh-num { background: color-mix(in srgb, var(--sh-c, #009bff) 75%, #fff); color: #0b0c0f; box-shadow: 0 0 10px var(--sh-c, transparent); }
  .sh-body { min-width: 0; padding-top: 2px; }
  .sh-status { font-weight: 800; font-size: .82rem; letter-spacing: .03em; color: var(--pra-white); color: color-mix(in srgb, var(--sh-c, #fff) 65%, #fff); text-transform: uppercase; }
  .sh-when { font-size: .72rem; color: var(--pra-dim); margin-top: 1px; }
  .sh-detail { font-size: .72rem; color: var(--pra-dim); margin-top: 2px; overflow-wrap: anywhere; }
  .sh-step.inferred .sh-num { border-style: dashed; }
  .sh-note { font-size: .66rem; color: var(--pra-dim); border-top: 1px solid var(--pra-border); padding-top: 8px; margin-top: 2px; line-height: 1.35; }
  .sh-empty { font-size: .78rem; color: var(--pra-dim); padding: 6px 0 10px; }`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v4h4"/><path d="M12 7v5l3 2"/></svg>';
  const esc = (s) => { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; };
  const colorFor = (status) => {
    try { if (typeof STATUS_GLOW !== 'undefined' && STATUS_GLOW[status]) return STATUS_GLOW[status]; } catch {}
    return '';
  };
  const fmt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' · ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  let panel = null, openBtn = null;
  function close() {
    if (panel) panel.remove();
    panel = null;
    if (openBtn) openBtn.classList.remove('open');
    openBtn = null;
  }
  function place(btn) {
    if (!panel) return;
    const r = btn.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight, m = 8;
    const w = panel.offsetWidth, h = panel.offsetHeight;
    let left = Math.min(vw - w - m, Math.max(m, r.right - w));
    let top = r.bottom + 6;
    if (top + h > vh - m) top = Math.max(m, r.top - 6 - h);
    panel.style.left = left + 'px'; panel.style.top = top + 'px';
  }
  async function toggle(btn, contactId) {
    if (openBtn === btn) { close(); return; }
    close();
    if (!contactId) return;
    openBtn = btn; btn.classList.add('open');
    panel = document.createElement('div'); panel.className = 'sh-panel';
    panel.innerHTML = '<div class="sh-title">Status history</div><div class="sh-empty">Loading…</div>';
    document.body.appendChild(panel);
    place(btn);
    const mine = panel;
    let data = null;
    try { const r = await fetch(`/api/contacts/${encodeURIComponent(contactId)}/status-history`); if (r.ok) data = await r.json(); } catch {}
    if (panel !== mine) return; // closed or reopened meanwhile
    const steps = (data && data.steps) || [];
    const anyInferred = steps.some(s => s.inferred);
    panel.innerHTML = `<div class="sh-title">Status history</div>` + (steps.length ? `<div class="sh-steps">${steps.map((s, i) => {
      const c = colorFor(s.status);
      return `<div class="sh-step${s.current ? ' current' : ''}${s.inferred ? ' inferred' : ''}"${c ? ` style="--sh-c:${c}"` : ''}>
        <div class="sh-num">${i + 1}</div>
        <div class="sh-body"><div class="sh-status">${esc(s.status || 'No status')}</div>
          ${s.at ? `<div class="sh-when">${esc(fmt(s.at))}</div>` : ''}
          ${s.detail ? `<div class="sh-detail">${esc(s.detail)}${s.inferred ? ' (from their history)' : ''}</div>` : ''}</div>
      </div>`;
    }).join('')}</div>` : `<div class="sh-empty">${data ? 'No status history yet.' : 'Could not load the history.'}</div>`)
      + (anyInferred ? `<div class="sh-note">Dashed steps are pieced together from their history (first seen, booked calls, sales). Every status change is logged exactly since Sep 15, 2026.</div>` : '');
    place(btn);
  }
  document.addEventListener('mousedown', (e) => { if (panel && !panel.contains(e.target) && !(openBtn && openBtn.contains(e.target))) close(); }, true);
  document.addEventListener('touchstart', (e) => { if (panel && !panel.contains(e.target) && !(openBtn && openBtn.contains(e.target))) close(); }, { capture: true, passive: true });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  window.addEventListener('resize', () => { if (panel && openBtn) place(openBtn); });

  // The button, for any page to drop in next to a status dropdown.
  const buttonHtml = (id) => `<button type="button" class="sh-btn"${id ? ` id="${id}"` : ''} title="Status history" aria-label="Status history">${ICON}</button>`;
  window.StatusHistory = { toggle, close, buttonHtml };
})();
