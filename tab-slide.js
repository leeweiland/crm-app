// Swipe between tabs with the page sliding under your finger (Lee,
// 2026-11-30: Inbox and Logs used to jump straight to a black "Loading"
// screen). The visible tab content follows the finger; let go past a
// quarter of the screen (or flick) and it slides off while the next tab
// slides in from the other side. Not far enough = springs back. At the
// first/last tab it only stretches a little.
//
// TabSlide.attach({
//   area,        element that receives the touches
//   targets(),   the elements that move (only the visible ones are used)
//   canStart(e), false = leave this touch alone (popups, inputs, sideways scrollers)
//   hasTab(dir), is there a tab in that direction (1 = next, -1 = previous)
//   go(dir),     switch to it (render the new tab)
// })
(function () {
  const EASE = 'cubic-bezier(.2,.7,.2,1)';
  const clear = (el) => { el.style.transition = ''; el.style.transform = ''; el.style.opacity = ''; el.style.willChange = ''; };
  const visible = (list) => list.filter(el => el && el.getClientRects().length);
  function attach({ area, targets, canStart, hasTab, go }) {
    if (!area) return;
    let s = null, busy = false;
    const springBack = (list) => {
      list.forEach(el => { el.style.transition = `transform 200ms ${EASE}, opacity 200ms`; el.style.transform = 'translateX(0)'; el.style.opacity = ''; });
      setTimeout(() => list.forEach(clear), 220);
    };
    area.addEventListener('touchstart', (e) => {
      s = null;
      if (busy || e.touches.length !== 1 || !canStart(e)) return;
      const t = e.touches[0];
      s = { x: t.clientX, y: t.clientY, t: Date.now(), lock: null, dx: 0, els: [] };
    }, { passive: true });
    area.addEventListener('touchmove', (e) => {
      if (!s) return;
      const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
      if (s.lock === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        s.lock = Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
        if (s.lock === 'x') { s.els = visible(targets()); s.els.forEach(el => { el.style.transition = 'none'; el.style.willChange = 'transform'; }); }
      }
      if (s.lock !== 'x') return;
      if (e.cancelable) e.preventDefault();
      const dir = dx < 0 ? 1 : -1;
      s.dx = hasTab(dir) ? dx : dx * 0.25;
      const fade = 1 - Math.min(Math.abs(s.dx) / window.innerWidth, 1) * 0.4;
      s.els.forEach(el => { el.style.transform = `translateX(${s.dx}px)`; el.style.opacity = String(fade); });
    }, { passive: false });
    const end = () => {
      if (!s || s.lock !== 'x') { s = null; return; }
      const { dx, els: list, t } = s;
      s = null;
      const dir = dx < 0 ? 1 : -1, W = window.innerWidth;
      const speed = Math.abs(dx) / Math.max(1, Date.now() - t);
      if (!hasTab(dir) || !(Math.abs(dx) > W * 0.25 || (Math.abs(dx) > 40 && speed > 0.5))) { springBack(list); return; }
      busy = true;
      list.forEach(el => { el.style.transition = `transform 170ms ${EASE}, opacity 170ms`; el.style.transform = `translateX(${-dir * W}px)`; el.style.opacity = '0'; });
      setTimeout(() => {
        try { go(dir); } catch (err) { console.error(err); }
        const now = visible(targets());
        list.filter(el => !now.includes(el)).forEach(clear);
        now.forEach(el => { el.style.transition = 'none'; el.style.transform = `translateX(${dir * W * 0.5}px)`; el.style.opacity = '0'; });
        void document.body.offsetWidth;
        requestAnimationFrame(() => {
          now.forEach(el => { el.style.transition = `transform 230ms ${EASE}, opacity 230ms`; el.style.transform = 'translateX(0)'; el.style.opacity = '1'; });
          setTimeout(() => { now.forEach(clear); busy = false; }, 250);
        });
      }, 170);
    };
    area.addEventListener('touchend', end, { passive: true });
    area.addEventListener('touchcancel', () => { if (s && s.lock === 'x') springBack(s.els); s = null; }, { passive: true });
  }
  window.TabSlide = { attach };
})();
