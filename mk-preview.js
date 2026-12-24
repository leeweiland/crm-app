// mk-preview.js -- SAME FILE in crm-app and chat-app (keep both in step).
// Videos tab of the composer keyboard: the tiles on screen play a muted
// moving preview (Lee 2026-12-24: "not autoplaying"). Every tile at least
// half on screen plays (up to MAX, top-most first) -- "only the top 2, takes
// a very long time" was the first version; a tile that scrolls away stops and drops
// its player so a long list never holds dozens of videos.
//   PRAMkPreview.attach(listEl, { item: (card) => v, driveSrc: (fileId) => url })
// v = { source: 'drive' | 'youtube' | 'website', fileId, id }
(function () {
  if (window.PRAMkPreview) return;
  const MAX = 10;
  // Warm the connections the players need, so the first tiles start sooner.
  for (const h of ['https://www.youtube-nocookie.com', 'https://www.youtube.com', 'https://i.ytimg.com', 'https://www.google.com']) {
    const l = document.createElement('link'); l.rel = 'preconnect'; l.href = h; l.crossOrigin = ''; document.head.appendChild(l);
  }
  // YouTube reports its state (enablejsapi): the tile's thumbnail comes off
  // only while it is really playing and goes back on for anything else, so
  // YouTube's own big play button never shows (Lee 2026-12-24). It loops by
  // seeking back to 0 itself: YouTube's loop/playlist setting is what put
  // previous/next arrows on the tiles.
  const ytBoxes = new Map(); // iframe contentWindow -> box
  const ytCmd = (fr, func, args) => { try { fr.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args: args || [] }), '*'); } catch {} };
  addEventListener('message', (e) => {
    const box = ytBoxes.get(e.source);
    if (!box) return;
    let m; try { m = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    const info = m && m.info;
    if (!info) return;
    const fr = box.querySelector('iframe');
    if (typeof info.playerState === 'number') {
      const st = info.playerState;
      box._st = st;
      // YouTube shows its title + pause icon for ~3s after it starts: the
      // thumbnail stays on until that's gone. Buffering (3) changes nothing.
      if (st === 1) { if (!box.classList.contains('on') && !box._cov) box._cov = setTimeout(() => { box._cov = 0; if (box._st === 1) box.classList.add('on'); }, 3200); }
      else if (st !== 3) {
        clearTimeout(box._cov); box._cov = 0;
        box.classList.remove('on');
        if (st === 0) { ytCmd(fr, 'seekTo', [0, true]); ytCmd(fr, 'playVideo'); }
        else if (st === 2 || st === 5 || st === -1) { clearTimeout(box._kick); box._kick = setTimeout(() => ytCmd(fr, 'playVideo'), 400); }
      }
    }
    // Back to the start just before the end, so it never reaches YouTube's end screen.
    if (typeof info.currentTime === 'number') box._t = info.currentTime;
    if (typeof info.duration === 'number' && info.duration) box._d = info.duration;
    if (box._d && box._t > box._d - 0.6) { box._t = 0; ytCmd(fr, 'seekTo', [0, true]); }
  });
  const css = document.createElement('style');
  css.textContent = `
    .mk-pv { position: absolute; inset: 0; overflow: hidden; pointer-events: none; z-index: 1; }
    .mk-pv video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0; transition: opacity .25s; }
    .mk-pv video.on { opacity: 1; }
    .mk-pv iframe { position: absolute; left: 50%; top: 50%; width: 178%; height: 178%; transform: translate(-50%, -50%); border: 0; }
    .mk-pv .mk-pv-cover { position: absolute; inset: 0; transition: opacity .3s; }
    .mk-pv .mk-pv-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .mk-pv.on .mk-pv-cover { opacity: 0; }
    .mk-video-thumb > img.mk-pv-still { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .mk-video-thumb > :not(img):not(.mk-pv) { z-index: 2; }
  `;
  document.head.appendChild(css);

  function start(card, v, opts) {
    const thumb = card.querySelector('.mk-video-thumb');
    if (!thumb || thumb.querySelector('.mk-pv')) return;
    const box = document.createElement('div');
    box.className = 'mk-pv';
    const img = thumb.querySelector('img');
    if (v.source === 'drive' && v.fileId) {
      box.innerHTML = `<video muted playsinline loop autoplay preload="auto"></video>`;
      const vid = box.firstChild;
      vid.muted = true; vid.defaultMuted = true;
      // Fades in over the thumbnail once it really plays: never a black tile.
      vid.addEventListener('playing', () => vid.classList.add('on'));
      vid.src = opts.driveSrc(v.fileId);
      vid.play().catch(() => {});
    } else if (v.source === 'youtube' && v.id) {
      const id = encodeURIComponent(v.id);
      box.innerHTML = `<iframe allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" tabindex="-1" src="https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&playsinline=1&rel=0&cc_load_policy=0&enablejsapi=1&origin=${encodeURIComponent(location.origin)}"></iframe><div class="mk-pv-cover">${img ? `<img src="${img.src}" referrerpolicy="no-referrer" alt=""/>` : ''}</div>`;
      const fr = box.firstChild;
      fr.addEventListener('load', () => {
        ytBoxes.set(fr.contentWindow, box);
        try { fr.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1 }), '*'); } catch {}
      });
    } else return;
    thumb.appendChild(box);
    card._pv = box;
  }
  function stop(card) {
    const box = card._pv;
    if (!box) return;
    card._pv = null;
    const fr = box.querySelector('iframe');
    if (fr) ytBoxes.delete(fr.contentWindow);
    clearTimeout(box._cov); clearTimeout(box._kick);
    const vid = box.querySelector('video');
    if (vid) {
      // A Drive video with no thumbnail keeps the frame it was on, not black.
      const thumb = card.querySelector('.mk-video-thumb');
      if (thumb && !thumb.querySelector(':scope > img') && vid.videoWidth && vid.classList.contains('on')) {
        try {
          const c = document.createElement('canvas'); c.width = 320; c.height = Math.round(320 * vid.videoHeight / vid.videoWidth) || 180;
          c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
          const still = new Image(); still.className = 'mk-pv-still'; still.alt = ''; still.src = c.toDataURL('image/jpeg', 0.7);
          thumb.prepend(still);
        } catch {}
      }
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch {}
    }
    box.remove();
  }

  function attach(list, opts) {
    if (!list || list._pvAttached || !('IntersectionObserver' in window)) return;
    list._pvAttached = true;
    const root = list.closest('.mk-scroll') || list.parentElement;
    // How much of each tile is on screen. A tile starts at half on screen and
    // keeps playing until it is fully off (Lee: tiles still in view went
    // black and stopped while scrolling).
    const ratio = new Map();
    let tmr = 0;
    const pick = () => {
      tmr = 0;
      const vis = (c) => c.isConnected && c.offsetParent !== null;
      const order = (a, b) => (a.offsetTop - b.offsetTop) || (a.offsetLeft - b.offsetLeft);
      const ok = (c) => { const v = opts.item(c); return v && (v.source === 'drive' || v.source === 'youtube'); };
      const want = new Set();
      [...ratio.keys()].filter(c => c._pv && vis(c) && ratio.get(c) > 0 && ok(c)).sort(order).forEach(c => { if (want.size < MAX) want.add(c); });
      [...ratio.keys()].filter(c => !c._pv && vis(c) && ratio.get(c) >= 0.5 && ok(c)).sort(order).forEach(c => { if (want.size < MAX) want.add(c); });
      list.querySelectorAll('.mk-video').forEach(c => { if (!want.has(c)) stop(c); });
      want.forEach(c => { if (!c._pv) start(c, opts.item(c), opts); });
    };
    const schedule = () => { if (!tmr) tmr = setTimeout(pick, 30); };
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) ratio.set(en.target, en.isIntersecting ? en.intersectionRatio : 0);
      schedule();
    }, { root, threshold: [0, 0.01, 0.5] });
    const scan = () => {
      for (const c of [...ratio.keys()]) if (!c.isConnected) ratio.delete(c);
      list.querySelectorAll('.mk-video').forEach(c => { if (!c._pvObs) { c._pvObs = true; io.observe(c); } });
      schedule();
    };
    new MutationObserver(scan).observe(list, { childList: true, subtree: true });
    // Opening the full-screen view (or the keyboard going up/down) resizes
    // the list without a scroll: re-measure every tile right then, so the
    // ones now on screen play without having to scroll first (Lee).
    const recheck = () => {
      const r = root.getBoundingClientRect();
      if (!r.height) return;
      list.querySelectorAll('.mk-video').forEach(c => {
        const b = c.getBoundingClientRect();
        const v = Math.max(0, Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top));
        ratio.set(c, b.height ? v / b.height : 0);
      });
      schedule();
    };
    let rt = 0;
    const later = () => { clearTimeout(rt); rt = setTimeout(recheck, 120); };
    try { new ResizeObserver(later).observe(root); } catch {}
    addEventListener('resize', later);
    if (window.visualViewport) visualViewport.addEventListener('resize', later);
    scan();
  }
  window.PRAMkPreview = { attach };
})();

// Clear button (Lee 2026-12-24): an X at the right end of every search box in
// the composer keyboard (Videos, GIFs, Emoji, Saved, Links) -- empties it and
// reloads that tab as if the text were deleted by hand. Shows only when the
// box has text (works for text the app fills in too: :placeholder-shown).
(function () {
  if (window.PRAMkSearchClear) return;
  window.PRAMkSearchClear = true;
  const css = document.createElement('style');
  css.textContent = `
    .mk-search-wrap { position: relative; flex-shrink: 0; width: 100%; margin-bottom: 8px; }
    .mk-search-wrap > .mk-search { width: 100%; margin-bottom: 0 !important; padding-right: 42px; box-sizing: border-box; }
    .mk-search-x { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); width: 30px; height: 30px; border-radius: 50%; border: 0; padding: 0; background: rgba(255,255,255,.12); color: #fff; cursor: pointer; display: none; align-items: center; justify-content: center; }
    .mk-search-x:hover { background: rgba(0,155,255,.35); }
    .mk-search-x svg { width: 14px; height: 14px; display: block; }
    .mk-search:not(:placeholder-shown) + .mk-search-x { display: flex; }
    .mk-saved-editing .mk-sec[data-sec="saved"] > .mk-search-wrap { display: none; }
  `;
  document.head.appendChild(css);
  const X = '<svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
  function wrap(input) {
    const host = input.parentElement;
    if (!host || host.classList.contains('mk-search-wrap')) return;
    if (!input.placeholder) input.placeholder = ' ';
    const w = document.createElement('div');
    w.className = 'mk-search-wrap';
    host.insertBefore(w, input);
    w.appendChild(input);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mk-search-x'; b.title = 'Clear'; b.tabIndex = -1; b.innerHTML = X;
    // pointerdown keeps the box focused, so the phone keyboard stays up.
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    });
    w.appendChild(b);
  }
  const scan = (root) => { (root.querySelectorAll ? root : document).querySelectorAll('input.mk-search').forEach(wrap); };
  const go = () => {
    scan(document);
    new MutationObserver((muts) => { for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches('input.mk-search')) wrap(n); else if (n.querySelector('input.mk-search')) scan(n); } })
      .observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) go(); else document.addEventListener('DOMContentLoaded', go);
})();

// Expand / shrink animation for the composer keyboard panel (Lee 2026-12-24:
// "animate the swipe for expand retract"): the panel grows up out of the
// keyboard area to full screen, and closes back down into it. Measures both
// sizes and animates the difference with a clip, so it fits both apps.
//   PRAMkAnimate(panelEl, (on) => { mkFull = on; applyMkFull(); }, wantFull)
(function () {
  if (window.PRAMkAnimate) return;
  const ease = 'cubic-bezier(.2,.8,.2,1)';
  window.PRAMkAnimate = function (panel, set, on) {
    if (!panel || !panel.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) { set(on); return; }
    try { panel._mkAnim && panel._mkAnim.cancel(); } catch {}
    const a = panel.getBoundingClientRect();
    set(on);
    const b = panel.getBoundingClientRect();
    if (!a.height || !b.height) return;
    if (on) {
      const top = a.top - b.top, bottom = Math.max(0, b.bottom - a.bottom);
      if (top < 4) return;
      panel._mkAnim = panel.animate([{ transform: `translateY(${top}px)`, clipPath: `inset(0 0 ${top + bottom}px 0)` }, { transform: 'translateY(0px)', clipPath: 'inset(0 0 0px 0)' }], { duration: 260, easing: ease });
    } else {
      // Show the full panel closing down to the small one's top, then switch.
      const top = b.top - a.top, bottom = Math.max(0, a.bottom - b.bottom);
      if (top < 4) return;
      set(true);
      const anim = panel._mkAnim = panel.animate([{ transform: 'translateY(0px)', clipPath: 'inset(0 0 0px 0)' }, { transform: `translateY(${top}px)`, clipPath: `inset(0 0 ${top + bottom}px 0)` }], { duration: 230, easing: ease, fill: 'forwards' });
      let done = false;
      const fin = () => { if (done) return; done = true; set(false); };
      anim.onfinish = () => { fin(); try { anim.cancel(); } catch {} }; setTimeout(() => { fin(); try { anim.cancel(); } catch {} }, 290);
    }
  };
})();

// Drag to expand / shrink (Lee 2026-12-24: "as i drag ... it shows it moving
// with my finger and then it finishes on release"). A vertical drag on the
// top strip (chevron, search box, filter chips) opens or closes the panel
// under the finger; on release it finishes the way it was going (past
// halfway, or a quick flick) or springs back.
//   PRAMkDrag(panel, { isFull: () => bool, set: (full) => {...}, after: (full) => {...} })
(function () {
  if (window.PRAMkDrag) return;
  const HEAD = '.mk-expand, .mk-search-wrap, .mk-search, .mk-vfilter, .emoji-tabs';
  const clamp = (v) => Math.max(0, Math.min(1, v));
  // p: 0 = full, 1 = small. The panel moves down with the finger (its top
  // strip stays under it) and its bottom is clipped at the keyboard area's.
  const frame = (p, g) => ({ transform: `translateY(${p * g.D}px)`, clipPath: `inset(0 0 ${p * (g.D + g.Db)}px 0)` });
  window.PRAMkDrag = function (panel, o) {
    if (!panel || panel._mkDrag) return;
    panel._mkDrag = true;
    let g = null;
    panel.addEventListener('touchstart', (e) => {
      g = null;
      if (e.touches.length !== 1 || !e.target.closest(HEAD)) return;
      const t = e.touches[0];
      g = { x: t.clientX, y: t.clientY, on: false };
    }, { passive: true });
    panel.addEventListener('touchmove', (e) => {
      if (!g) return;
      const t = e.touches[0], dx = t.clientX - g.x, dy = t.clientY - g.y;
      if (!g.on) {
        if (Math.abs(dy) < 8) return;
        if (Math.abs(dy) < Math.abs(dx) * 1.2) { g = null; return; }
        const full = !!o.isFull();
        if ((dy < 0 && full) || (dy > 0 && !full)) { g = null; return; }
        try { panel._mkAnim && panel._mkAnim.cancel(); } catch {}
        const a = panel.getBoundingClientRect();
        o.set(!full);
        const b = panel.getBoundingClientRect();
        o.set(full);
        const small = full ? b : a, big = full ? a : b;
        g.D = small.top - big.top;
        g.Db = Math.max(0, big.bottom - small.bottom);
        if (!(g.D > 20)) { g = null; return; }
        g.full0 = full;
        if (!full) o.set(true); // the big panel, clipped down to the small one
        g.on = true; g.ly = t.clientY; g.lt = performance.now(); g.v = 0;
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      g.v = (t.clientY - g.ly) / Math.max(1, now - g.lt); g.ly = t.clientY; g.lt = now;
      g.p = g.full0 ? clamp(dy / g.D) : clamp(1 + dy / g.D); // 0 = full, 1 = small
      const f = frame(g.p, g); panel.style.transform = f.transform; panel.style.clipPath = f.clipPath;
    }, { passive: false });
    const end = () => {
      const st = g; g = null;
      if (!st || !st.on) return;
      const p = st.p == null ? (st.full0 ? 0 : 1) : st.p;
      const toFull = st.v < -0.35 ? true : st.v > 0.35 ? false : p < 0.5;
      const to = toFull ? 0 : 1;
      const from = frame(p, st);
      panel.style.transform = ''; panel.style.clipPath = '';
      if (!panel.animate) { o.set(toFull); o.after && o.after(toFull); return; }
      const ms = Math.round(90 + 200 * Math.abs(to - p));
      const anim = panel._mkAnim = panel.animate([from, frame(to, st)], { duration: ms, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' });
      let done = false;
      const fin = () => { if (done) return; done = true; o.set(toFull); try { anim.cancel(); } catch {} o.after && o.after(toFull); };
      anim.onfinish = fin; setTimeout(fin, ms + 60);
    };
    panel.addEventListener('touchend', end);
    panel.addEventListener('touchcancel', end);
  };
})();
