// Icon labels (Lee, 2026-11-23): hover an icon on a computer, or long-press
// it on a phone / in the PRA Inbox app, to see what it is -- its title /
// aria-label / data-tip. The label is always kept fully on screen. Loaded on
// every CRM page by crm-nav.js. Same look as the student app's icon-tips.js.
(function () {
  if (window.PRAIconTip) return;
  const st = document.createElement('style');
  st.textContent = `
  .pra-icon-tip { position: fixed; z-index: 100000; pointer-events: none; max-width: min(320px, calc(100vw - 16px)); box-sizing: border-box;
    padding: 7px 11px; border-radius: 9px; background: #15171c; color: #fff; border: 1px solid rgba(255,255,255,.18);
    box-shadow: 0 6px 22px rgba(0,0,0,.55); font: 700 .8rem/1.3 var(--font-primary, sans-serif); letter-spacing: .01em;
    white-space: normal; overflow-wrap: anywhere; text-align: center; opacity: 0; transform: scale(.92); transition: opacity .12s, transform .12s; }
  .pra-icon-tip.on { opacity: 1; transform: scale(1); }
  @media (hover: none) { [title], [data-tip] { -webkit-touch-callout: none; } }`;
  document.head.appendChild(st);

  let tip = null, hideTimer = null, shownFor = null, shownAt = 0;
  // While the mouse is over an icon its title is parked in data-pra-title so
  // the browser's own tooltip doesn't show on top of ours.
  const labelOf = (el) => (el.dataset.tip || el.getAttribute('title') || el.dataset.praTitle || el.getAttribute('aria-label') || '').trim();
  // An "icon": a labeled element whose own visible text is empty or tiny (a
  // glyph, a count, initials) -- text buttons already say what they do.
  function iconFrom(target) {
    const el = target && target.closest && target.closest('[title], [data-tip], [data-pra-title], a[aria-label], button[aria-label], [role="button"][aria-label]');
    if (!el || el === document.body || el === document.documentElement || !labelOf(el)) return null;
    if (el.matches('input, textarea, select, option, iframe, html, body')) return null;
    const text = (el.innerText || '').trim();
    if (text.length > 4 && !el.hasAttribute('data-tip')) return null;
    return el;
  }
  function hide() {
    clearTimeout(hideTimer); hideTimer = null;
    if (tip) { const t = tip; t.classList.remove('on'); setTimeout(() => t.remove(), 140); tip = null; }
  }
  // Above the icon (below it when there's no room), centered on it, clamped
  // to the screen edges.
  function show(el, opts = {}) {
    const text = opts.text || labelOf(el);
    if (!el || !text) return;
    hide();
    tip = document.createElement('div'); tip.className = 'pra-icon-tip'; tip.textContent = text;
    document.body.appendChild(tip);
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth, vh = vv ? vv.height : window.innerHeight;
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, m = 8, gap = 8;
    let top = opts.below ? r.bottom + gap : r.top - gap - h;
    if (top < m && !opts.above) top = r.bottom + gap;
    if (top + h > vh - m && !opts.below) top = Math.max(m, r.top - gap - h);
    top = Math.max(m, Math.min(vh - h - m, top));
    const left = Math.max(m, Math.min(vw - w - m, r.left + r.width / 2 - w / 2));
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
    requestAnimationFrame(() => tip && tip.classList.add('on'));
    shownFor = el; shownAt = Date.now();
    clearTimeout(hideTimer);
    if (opts.ms !== 0) hideTimer = setTimeout(hide, opts.ms || 2200);
  }

  // ── Mouse: hover ──
  let hoverEl = null, hoverTimer = null;
  // (If the page set a new title meanwhile, that one wins.)
  const unpark = (el) => { if (el && el.dataset.praTitle != null) { if (!el.hasAttribute('title')) el.setAttribute('title', el.dataset.praTitle); delete el.dataset.praTitle; } };
  document.addEventListener('mouseover', (e) => {
    if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) return; // synthetic mouse from a tap
    const el = iconFrom(e.target);
    if (el === hoverEl) return;
    clearTimeout(hoverTimer); unpark(hoverEl);
    if (hoverEl && shownFor === hoverEl) hide();
    hoverEl = el;
    if (!el) return;
    if (el.hasAttribute('title')) { el.dataset.praTitle = el.getAttribute('title'); el.removeAttribute('title'); }
    hoverTimer = setTimeout(() => { if (hoverEl === el && document.contains(el)) show(el, { ms: 0 }); }, 280);
  }, true);
  document.addEventListener('mouseout', (e) => {
    if (!hoverEl || (e.relatedTarget && hoverEl.contains(e.relatedTarget))) return;
    if (!hoverEl.contains(e.target)) return;
    clearTimeout(hoverTimer); unpark(hoverEl);
    if (shownFor === hoverEl) hide();
    hoverEl = null;
  }, true);
  document.addEventListener('mousedown', () => { clearTimeout(hoverTimer); hide(); }, true);

  // ── Touch: long-press ──
  let pressTimer = null, pressEl = null, sx = 0, sy = 0;
  document.addEventListener('touchstart', (e) => {
    hide();
    clearTimeout(pressTimer); pressTimer = null;
    const el = iconFrom(e.target);
    if (!el) return;
    // Icons inside a list row: the row's own long-press (its menu) stays out of it.
    if (el.closest('.convo-row, .convo-item')) e.stopPropagation();
    pressEl = el; sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    pressTimer = setTimeout(() => { pressTimer = null; show(pressEl); if (navigator.vibrate) try { navigator.vibrate(8); } catch {} }, 450);
  }, { capture: true, passive: true });
  const cancel = () => { clearTimeout(pressTimer); pressTimer = null; };
  document.addEventListener('touchmove', (e) => {
    if (!pressTimer) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10) cancel();
  }, { capture: true, passive: true });
  document.addEventListener('touchend', cancel, { capture: true, passive: true });
  document.addEventListener('touchcancel', cancel, { capture: true, passive: true });
  // The tap that ends a long-press only reveals the label -- it doesn't also
  // press the icon. Android's long-press context menu is swallowed too.
  const justShown = (target) => shownFor && Date.now() - shownAt < 900 && shownFor.contains(target) && !hoverEl;
  document.addEventListener('click', (e) => { if (justShown(e.target)) { e.preventDefault(); e.stopPropagation(); } }, true);
  document.addEventListener('contextmenu', (e) => {
    if (justShown(e.target) || (pressEl && pressEl.contains(e.target) && pressTimer)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  window.addEventListener('scroll', () => { if (!hoverEl) hide(); }, { capture: true, passive: true });

  window.PRAIconTip = { show, hide };
})();
