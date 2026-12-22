// Every CRM table keeps its header row (the sort bar) on screen while its
// rows scroll (Lee, 2026-12-22). Loaded on every page by crm-nav.js.
// CSS position:sticky can't do this here: the tables sit inside boxes that
// scroll sideways (overflow-x), and a <thead> only sticks to its nearest
// scrolling box, never to the page. So once a header scrolls out of view,
// a copy of it is pinned at the top of whatever is scrolling (the page, or
// the panel the table scrolls in). Clicks on the copy go to the real header,
// so sorting, select-all boxes and menus work the same.
(function () {
  if (window.__praStickyHeads) return;
  window.__praStickyHeads = true;
  const css = document.createElement('style');
  css.textContent = `
  .psh-float { position: fixed; margin: 0; border: 0; z-index: 60; overflow: hidden; pointer-events: auto; display: none; box-shadow: 0 6px 12px -6px rgba(0,0,0,.6); }
  .psh-float table { margin: 0 !important; table-layout: fixed; border-collapse: collapse; }
  .psh-float th { box-sizing: border-box; }
  .psh-float .col-resize-handle, .psh-float [class*="resize"] { display: none !important; }`;
  (document.head || document.documentElement).appendChild(css);

  const floats = new Map(); // table -> { box, inner, html }
  const isScroller = (el, axis) => {
    const s = getComputedStyle(el), o = axis === 'y' ? s.overflowY : s.overflowX;
    return (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'overlay') && (axis === 'y' ? el.scrollHeight > el.clientHeight + 1 : true);
  };
  const bgOf = (el) => {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const b = getComputedStyle(n).backgroundColor;
      if (b && b !== 'transparent' && !/rgba\(\d+, \d+, \d+, 0\)/.test(b)) return b;
    }
    return 'var(--pra-panel, #111)';
  };
  // A table whose header already stays put on its own (CSS sticky that works) is left alone.
  const handled = (t) => t.classList.contains('sticky-head-table') || t.closest('.psh-float') || t.dataset.noStickyHead != null;

  // Where the copy pins: the top of the box the table scrolls in, or under any page chrome pinned at the top.
  function pinTop(t) {
    for (let n = t.parentElement; n && n !== document.body; n = n.parentElement) {
      // On the box's own top edge (over its border, which the copy draws itself): just inside it,
      // a sliver of rows showed above the copy at 150% screen scaling (Lee, 2026-12-22).
      if (isScroller(n, 'y')) { const r = n.getBoundingClientRect(), s = getComputedStyle(n); return { top: r.top, bottom: r.bottom, edge: n.clientTop ? `${n.clientTop}px solid ${s.borderTopColor}` : '', rl: s.borderTopLeftRadius, rr: s.borderTopRightRadius }; }
    }
    let top = 0;
    document.querySelectorAll('.mobile-sticky-header, .lg-sticky').forEach(h => {
      const s = getComputedStyle(h); if (s.position !== 'sticky' && s.position !== 'fixed') return;
      const r = h.getBoundingClientRect(); if (r.height && r.top <= 1 && r.bottom > top && !h.contains(t)) top = r.bottom;
    });
    return { top, bottom: window.innerHeight, edge: '' };
  }
  // Sideways clip: the box that scrolls the table left/right.
  function clipOf(t) {
    let l = 0, r = window.innerWidth;
    for (let n = t.parentElement; n && n !== document.body; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.overflowX !== 'visible') { const b = n.getBoundingClientRect(); l = Math.max(l, b.left + n.clientLeft); r = Math.min(r, b.left + n.clientLeft + n.clientWidth); break; }
    }
    return { l, r };
  }
  function build(t, f) {
    const head = t.tHead;
    const ths = [...head.querySelectorAll('th, td')];
    const copy = head.cloneNode(true);
    copy.removeAttribute('id'); copy.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
    const cths = [...copy.querySelectorAll('th, td')];
    f.frozen = [];
    cths.forEach((c, i) => {
      const w = ths[i] ? ths[i].getBoundingClientRect().width : 0;
      c.style.width = c.style.minWidth = c.style.maxWidth = w + 'px';
      c.style.left = '';
      // Frozen columns (Contacts: First/Last) stay frozen in the copy too.
      if (ths[i] && getComputedStyle(ths[i]).position === 'sticky') { c.style.position = 'relative'; c.style.zIndex = '1'; f.frozen.push([c, ths[i], ths.slice(0, i)]); }
      else { c.style.position = 'static'; c.style.background = ''; }
    });
    const tb = document.createElement('table');
    tb.className = t.className; tb.style.width = t.getBoundingClientRect().width + 'px';
    tb.appendChild(copy);
    f.inner.replaceChildren(tb);
    f.box.style.background = bgOf(head);
    f.html = head.innerHTML; f.w = t.offsetWidth;
  }
  function floatFor(t) {
    let f = floats.get(t);
    if (f) return f;
    const box = document.createElement('div'); box.className = 'psh-float';
    const inner = document.createElement('div'); inner.style.position = 'relative';
    box.appendChild(inner); document.body.appendChild(box);
    f = { box, inner, html: '' };
    // A click on the copy = the same click on the real header.
    box.addEventListener('click', (e) => {
      const path = []; let n = e.target;
      while (n && n !== inner.firstChild) { if (!n.parentElement) return; path.unshift([...n.parentElement.children].indexOf(n)); n = n.parentElement; }
      let real = t; for (const i of path) { real = real && real.children[i]; }
      e.preventDefault(); e.stopPropagation();
      if (!real) return;
      if (real.matches('input[type=checkbox]')) real.click(); else real.click();
      requestAnimationFrame(update);
    }, true);
    floats.set(t, f);
    return f;
  }
  function update() {
    queued = false;
    for (const [t, f] of floats) if (!t.isConnected) { f.box.remove(); floats.delete(t); }
    document.querySelectorAll('table').forEach(t => {
      if (handled(t) || !t.tHead || !t.tBodies.length) return;
      const head = t.tHead, hr = head.getBoundingClientRect();
      const tr = t.getBoundingClientRect();
      const f0 = floats.get(t);
      if (!hr.height || !t.offsetParent || tr.height < hr.height * 3) { if (f0) f0.box.style.display = 'none'; return; }
      const pin = pinTop(t);
      const show = hr.top < pin.top - 1 && tr.bottom - hr.height > pin.top && pin.top < pin.bottom;
      if (!show) { if (f0) f0.box.style.display = 'none'; return; }
      const f = floatFor(t);
      if (f.html !== head.innerHTML || f.w !== t.offsetWidth) build(t, f);
      const clip = clipOf(t);
      Object.assign(f.box.style, { display: 'block', top: pin.top + 'px', left: clip.l + 'px', width: Math.max(0, clip.r - clip.l) + 'px', height: hr.height + 'px', borderTop: pin.edge, boxSizing: 'content-box', borderTopLeftRadius: pin.rl || '', borderTopRightRadius: pin.rr || '' });
      f.inner.style.left = (tr.left - clip.l) + 'px';
      // A frozen column sits where its real header sits; its unfrozen spot is the widths before it.
      for (const [c, th, before] of f.frozen) { const home = before.reduce((x, h) => x + h.getBoundingClientRect().width, 0); c.style.background = f.box.style.background; c.style.transform = `translateX(${th.getBoundingClientRect().left - tr.left - home}px)`; }
    });
  }
  let queued = false;
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  document.addEventListener('scroll', queue, { capture: true, passive: true });
  window.addEventListener('resize', queue);
  const start = () => {
    new MutationObserver((recs) => { if (recs.some(r => !(r.target.closest ? r.target : r.target.parentElement)?.closest('.psh-float'))) queue(); }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style'] });
    queue();
  };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
