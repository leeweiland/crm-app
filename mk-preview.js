// mk-preview.js -- SAME FILE in crm-app and chat-app (keep both in step).
// Videos tab of the composer keyboard: the tiles on screen play a muted
// moving preview (Lee 2026-12-24: "not autoplaying"). At most MAX at a time,
// the top-most fully visible ones; a tile that scrolls away stops and drops
// its player so a long list never holds dozens of videos.
//   PRAMkPreview.attach(listEl, { item: (card) => v, driveSrc: (fileId) => url })
// v = { source: 'drive' | 'youtube' | 'website', fileId, id }
(function () {
  if (window.PRAMkPreview) return;
  const MAX = 2;
  const css = document.createElement('style');
  css.textContent = `
    .mk-pv { position: absolute; inset: 0; overflow: hidden; pointer-events: none; background: #000; z-index: 1; }
    .mk-pv video { width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0; transition: opacity .25s; }
    .mk-pv video.on { opacity: 1; }
    .mk-pv iframe { position: absolute; left: 50%; top: 50%; width: 178%; height: 178%; transform: translate(-50%, -50%); border: 0; }
    .mk-pv .mk-pv-cover { position: absolute; inset: 0; transition: opacity .3s; }
    .mk-pv .mk-pv-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .mk-pv.on .mk-pv-cover { opacity: 0; }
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
      vid.addEventListener('playing', () => vid.classList.add('on'));
      vid.src = opts.driveSrc(v.fileId);
      vid.play().catch(() => {});
    } else if (v.source === 'youtube' && v.id) {
      const id = encodeURIComponent(v.id);
      box.innerHTML = `<iframe allow="autoplay; encrypted-media" referrerpolicy="strict-origin-when-cross-origin" tabindex="-1" src="https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&playsinline=1&rel=0&loop=1&playlist=${id}"></iframe><div class="mk-pv-cover">${img ? `<img src="${img.src}" referrerpolicy="no-referrer" alt=""/>` : ''}</div>`;
      // YouTube's start-up spinner stays under the thumbnail for a moment.
      box.firstChild.addEventListener('load', () => setTimeout(() => box.classList.add('on'), 1400));
    } else return;
    thumb.appendChild(box);
    card._pv = box;
  }
  function stop(card) {
    const box = card._pv;
    if (!box) return;
    card._pv = null;
    const vid = box.querySelector('video');
    if (vid) { try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch {} }
    box.remove();
  }

  function attach(list, opts) {
    if (!list || list._pvAttached || !('IntersectionObserver' in window)) return;
    list._pvAttached = true;
    const root = list.closest('.mk-scroll') || list.parentElement;
    const seen = new Set();
    let tmr = 0;
    const pick = () => {
      tmr = 0;
      const live = [...seen].filter(c => c.isConnected && c.offsetParent !== null)
        .sort((a, b) => (a.offsetTop - b.offsetTop) || (a.offsetLeft - b.offsetLeft));
      const want = new Set();
      for (const c of live) { const v = opts.item(c); if (v && (v.source === 'drive' || v.source === 'youtube')) want.add(c); if (want.size >= MAX) break; }
      list.querySelectorAll('.mk-video').forEach(c => { if (!want.has(c)) stop(c); });
      want.forEach(c => { if (!c._pv) start(c, opts.item(c), opts); });
    };
    const schedule = () => { if (!tmr) tmr = setTimeout(pick, 60); };
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) { if (en.isIntersecting && en.intersectionRatio >= 0.9) seen.add(en.target); else seen.delete(en.target); }
      schedule();
    }, { root, threshold: [0, 0.9] });
    const scan = () => {
      for (const c of [...seen]) if (!c.isConnected) seen.delete(c);
      list.querySelectorAll('.mk-video').forEach(c => { if (!c._pvObs) { c._pvObs = true; io.observe(c); } });
      schedule();
    };
    new MutationObserver(scan).observe(list, { childList: true, subtree: true });
    scan();
  }
  window.PRAMkPreview = { attach };
})();
