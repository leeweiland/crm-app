// crm-media.js -- pictures and videos in the CRM chat panel (Lee, 2026-12-24).
//   CrmLightbox.open(src, { video })  full screen, pinch / ctrl+wheel /
//     double-tap zoom, drag to pan, Esc / X / tap outside to close. Videos
//     play in the PRA player (pra-player.js).
//   CrmMarkup.edit(src)  draw on a staged picture before sending ("multiple
//     screenshots, draw on each"). Resolves to a JPEG Blob, or null.
//   CrmMedia.lazyVideos(root)  thread videos load only when scrolled to,
//     then play muted; scrolled away = paused.
(function () {
  if (window.CrmLightbox) return;
  if (!window.PRAPlayer) { const s = document.createElement('script'); s.src = '/pra-player.js'; document.head.appendChild(s); }
  const css = document.createElement('style');
  css.textContent = `
    .clb { position: fixed; inset: 0; z-index: 2147481000; background: rgba(0,0,0,.94); display: flex; align-items: center; justify-content: center; touch-action: none; overscroll-behavior: contain; }
    .clb-stage { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
    .clb-stage img { max-width: 96vw; max-height: 92vh; max-height: 92dvh; object-fit: contain; transform-origin: center center; user-select: none; -webkit-user-drag: none; will-change: transform; }
    .clb-vwrap { position: relative; max-width: 96vw; max-height: 90vh; }
    .clb-vwrap video { display: block; max-width: 96vw; max-height: 90vh; max-height: 90dvh; background: #000; border-radius: 8px; }
    .clb-x { position: absolute; top: max(12px, env(safe-area-inset-top)); right: 12px; z-index: 3; width: 42px; height: 42px; border-radius: 50%; border: 1px solid rgba(255,255,255,.25); background: rgba(0,0,0,.55); color: #fff; font-size: 20px; line-height: 1; cursor: pointer; }
    .cmk { position: fixed; inset: 0; z-index: 2147481500; background: #0b0d11; display: flex; flex-direction: column; }
    .cmk-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: max(10px, env(safe-area-inset-top)) 12px 10px; border-bottom: 1px solid rgba(255,255,255,.1); }
    .cmk-bar .sp { flex: 1; }
    .cmk-col { flex-shrink: 0; width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
    .cmk-col.on { border-color: #fff; box-shadow: 0 0 0 2px #009bff; }
    .cmk-btn { height: 34px; padding: 0 14px; border-radius: 999px; border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.06); color: #fff; font: 700 13px system-ui, sans-serif; cursor: pointer; }
    .cmk-btn.primary { background: #009bff; border-color: #009bff; }
    .cmk-stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; padding: 10px; }
    .cmk-stage canvas { max-width: 100%; max-height: 100%; touch-action: none; cursor: crosshair; border-radius: 6px; box-shadow: 0 0 0 1px rgba(255,255,255,.1); }`;
  document.head.appendChild(css);

  let openBox = null;
  function close() { if (!openBox) return; openBox.querySelectorAll('video').forEach(v => { try { v.pause(); } catch {} }); openBox.remove(); openBox = null; document.removeEventListener('keydown', onKey, true); }
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }

  function open(src, opts) {
    opts = opts || {};
    close();
    const box = openBox = document.createElement('div');
    box.className = 'clb';
    box.innerHTML = `<div class="clb-stage"></div><button type="button" class="clb-x" title="Close">✕</button>`;
    const stage = box.querySelector('.clb-stage');
    box.querySelector('.clb-x').onclick = close;
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(box);
    if (opts.video) {
      stage.innerHTML = `<div class="clb-vwrap"><video data-pra-player playsinline autoplay muted src="${String(src).replace(/"/g, '&quot;')}"></video></div>`;
      stage.addEventListener('click', (e) => { if (e.target === stage) close(); });
      return;
    }
    const img = document.createElement('img');
    img.src = src; img.alt = '';
    stage.appendChild(img);
    let s = 1, x = 0, y = 0;
    const apply = () => { img.style.transform = `translate(${x}px, ${y}px) scale(${s})`; };
    const clamp = () => { s = Math.min(8, Math.max(1, s)); if (s === 1) { x = 0; y = 0; } apply(); };
    // Zoom around a screen point so the spot under the finger/mouse stays put.
    const zoomAt = (ns, cx, cy) => {
      const r = stage.getBoundingClientRect(), ox = cx - (r.left + r.width / 2), oy = cy - (r.top + r.height / 2);
      ns = Math.min(8, Math.max(1, ns));
      x = ox - (ox - x) * ns / s; y = oy - (oy - y) * ns / s; s = ns; clamp();
    };
    stage.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX, e.clientY); }, { passive: false });
    const pts = new Map();
    let pinch = null, drag = null, moved = false, lastTap = 0;
    stage.addEventListener('pointerdown', (e) => {
      stage.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = false;
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
        drag = null;
      } else drag = { x: e.clientX, y: e.clientY, ox: x, oy: y };
    });
    stage.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        moved = true;
        zoomAt(pinch.s * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d, (a.x + b.x) / 2, (a.y + b.y) / 2);
        pinch.s = s; pinch.d = Math.hypot(a.x - b.x, a.y - b.y);
      } else if (drag && s > 1) {
        if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 4) moved = true;
        x = drag.ox + e.clientX - drag.x; y = drag.oy + e.clientY - drag.y; apply();
      } else if (drag && Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 6) moved = true;
    });
    const up = (e) => {
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
      if (pts.size) { const [p] = [...pts.values()]; drag = { x: p.x, y: p.y, ox: x, oy: y }; return; }
      drag = null;
      if (moved || e.type === 'pointercancel') return;
      const now = Date.now();
      if (now - lastTap < 300) { lastTap = 0; if (s > 1) { s = 1; clamp(); } else zoomAt(2.5, e.clientX, e.clientY); return; }
      lastTap = now;
      // A single tap outside the picture closes (after the double-tap window).
      if (e.target !== img) setTimeout(() => { if (lastTap === now && s === 1) close(); }, 300);
    };
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
  }

  // ── Draw on a picture ──
  function edit(src) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'cmk';
      const COLORS = ['#ff2d2d', '#ffd400', '#009bff', '#39ff14', '#ffffff', '#000000'];
      wrap.innerHTML = `<div class="cmk-bar">
          <button type="button" class="cmk-btn" data-act="cancel">Cancel</button>
          <span class="sp"></span>
          ${COLORS.map((c, i) => `<button type="button" class="cmk-col${i ? '' : ' on'}" data-col="${c}" style="background:${c}"></button>`).join('')}
          <button type="button" class="cmk-btn" data-act="undo">Undo</button>
          <span class="sp"></span>
          <button type="button" class="cmk-btn primary" data-act="done">Done</button>
        </div><div class="cmk-stage"><canvas></canvas></div>`;
      document.body.appendChild(wrap);
      const canvas = wrap.querySelector('canvas'), ctx = canvas.getContext('2d');
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const strokes = [];
      let color = COLORS[0], cur = null;
      const finish = (val) => { wrap.remove(); document.removeEventListener('keydown', key, true); resolve(val); };
      const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
      document.addEventListener('keydown', key, true);
      const redraw = () => {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        for (const st of strokes) {
          ctx.strokeStyle = st.color; ctx.lineWidth = st.w;
          ctx.beginPath(); st.pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
          if (st.pts.length === 1) ctx.lineTo(st.pts[0][0] + .1, st.pts[0][1]);
          ctx.stroke();
        }
      };
      img.onload = () => {
        const max = 1600, sc = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        canvas.width = Math.round(img.naturalWidth * sc); canvas.height = Math.round(img.naturalHeight * sc);
        redraw();
      };
      img.onerror = () => finish(null);
      img.src = src;
      const pos = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]; };
      canvas.addEventListener('pointerdown', (e) => {
        canvas.setPointerCapture(e.pointerId);
        cur = { color, w: Math.max(4, canvas.width / 160), pts: [pos(e)] };
        strokes.push(cur); redraw();
      });
      canvas.addEventListener('pointermove', (e) => { if (!cur) return; cur.pts.push(pos(e)); redraw(); });
      const end = () => { cur = null; };
      canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
      wrap.addEventListener('click', (e) => {
        const c = e.target.closest('[data-col]');
        if (c) { color = c.dataset.col; wrap.querySelectorAll('.cmk-col').forEach(b => b.classList.toggle('on', b === c)); return; }
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'cancel') finish(null);
        if (act === 'undo') { strokes.pop(); redraw(); }
        if (act === 'done') {
          if (!strokes.length) return finish(null);
          canvas.toBlob(b => finish(b), 'image/jpeg', 0.86);
        }
      });
    });
  }

  // ── Lazy thread videos: load when scrolled to, play muted, pause when gone ──
  let io = null;
  function lazyVideos(root) {
    if (!('IntersectionObserver' in window)) { root.querySelectorAll('video[data-lazy-src]').forEach(v => { v.src = v.dataset.lazySrc; v.removeAttribute('data-lazy-src'); }); return; }
    // Plays once 40% of it is on screen, pauses only once it's fully off
    // screen (a half-visible video used to get paused and then count as
    // paused by hand, so it never played again). Only a real tap on the
    // video counts as the person pausing it.
    io = io || new IntersectionObserver((entries) => {
      for (const en of entries) {
        const v = en.target;
        if (en.isIntersecting && en.intersectionRatio >= 0.4) {
          if (v.dataset.lazySrc) { v.src = v.dataset.lazySrc; v.removeAttribute('data-lazy-src'); }
          if (v.paused && !v._userPaused) v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
        } else if (!en.isIntersecting && !v.paused) v.pause();
      }
    }, { threshold: [0, 0.4] });
    root.querySelectorAll('video.chat-media-video').forEach(v => {
      if (v._lazyWired) return;
      v._lazyWired = true;
      v.muted = true; v.defaultMuted = true; v.autoplay = false;
      const tapped = () => { v._tapAt = Date.now(); };
      (v.parentElement || v).addEventListener('pointerdown', tapped, true);
      v.addEventListener('pause', () => { if (Date.now() - (v._tapAt || 0) < 1500) v._userPaused = true; });
      v.addEventListener('play', () => { v._userPaused = false; });
      io.observe(v);
    });
  }
  function isOnScreen(v) { const r = v.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }

  window.CrmLightbox = { open, close };
  window.CrmMarkup = { edit };
  window.CrmMedia = { lazyVideos };
})();
