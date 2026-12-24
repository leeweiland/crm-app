// SAME FILE as chat-app/pra-player.js (copied 2026-12-24 for the CRM chat panel) -- change both.
// pra-player.js -- one video player everywhere (Lee, 2026-12-15): the chat
// panel's player (thin bar with a glowing knob, tap = play/pause with a
// flash, slide sideways to scrub, controls fade 2s into playback) on every
// video that used to show the browser's own controls -- Training, custom
// protocols, katas, the low-ticket program.
//   * Every video has a sound button next to the speed pill and starts
//     muted (Lee, 2026-12-18). data-sound (the low-ticket program's talking
//     videos, "Plays with sound" in the Programs editor) starts with sound;
//     data-no-sound (a file with no sound track) has no button.
//   * Speed pill top left (in chat: right of the sound button). The last
//     speed picked is remembered on this device (per video on Training).
//   * Hold the right side = 2x while held (sound stays as it was).
//   * Hold the left side = rewind at 2x while held (Lee, 2026-12-17).
//   * Double-tap the left / right side = back / forward 5 seconds.
// chat.html keeps its own bar + sound button (.vbox / lightbox / notes
// view); this adds the speed pill and the gestures there, and fades the
// sound, expand and speed buttons out with the bar.
(function () {
  if (window.PRAPlayer) return;
  window.PRAPlayer = true;

  // ── Speed (was video-speed.js) ──
  const RATES = [0.25, 0.5, 1, 1.5, 2, 4, 8];
  const KEY = 'pra-video-speed';
  const label = (r) => `${r}x`.replace(/^0\./, '.');
  function savedRate() {
    let r = 1;
    try { r = Number(localStorage.getItem(KEY)) || 1; } catch {}
    return RATES.includes(r) ? r : 1;
  }
  function saveRate(r) { try { localStorage.setItem(KEY, String(r)); } catch {} }
  // window.PRA_SPEED_PER_VIDEO = true (Training page): a speed applies to
  // that one video only (Douglas 12/08).
  const perVideo = () => !!window.PRA_SPEED_PER_VIDEO;
  const rateFor = (v) => perVideo() ? (v._praRate || 1) : savedRate();
  const settingRate = new WeakSet();
  function applyRate(v, r) {
    if (v.playbackRate === r) return;
    settingRate.add(v);
    try { v.playbackRate = r; v.defaultPlaybackRate = r; } catch { v.playbackRate = 1; }
    setTimeout(() => settingRate.delete(v), 0);
  }

  const style = document.createElement('style');
  style.textContent = `
    .pp-bar { position: absolute; z-index: 3; height: 30px; transition: opacity .3s; }
    .pp-track { position: relative; height: 30px; cursor: pointer; touch-action: none; }
    .pp-track::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; height: 4px; margin-top: -2px; border-radius: 2px; background: rgba(255,255,255,.35); box-shadow: 0 0 3px rgba(0,0,0,.5); }
    .pp-fill { position: absolute; left: 0; top: 50%; height: 4px; margin-top: -2px; width: 0; border-radius: 2px; background: #009bff; }
    .pp-knob { position: absolute; top: 50%; left: 0; width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; border-radius: 50%; background: #fff; box-shadow: 0 0 6px 1px rgba(255,255,255,.75); }
    .pp-bar.dragging .pp-knob { width: 12px; height: 12px; margin: -6px 0 0 -6px; }
    .pp-tip { position: absolute; bottom: 26px; transform: translateX(-50%); padding: 2px 7px; border-radius: 6px; background: rgba(0,0,0,.75); color: #fff; font: 700 11px/1.4 system-ui, sans-serif; white-space: nowrap; pointer-events: none; display: none; }
    .pp-bar.dragging .pp-tip { display: block; }
    .pp-speed { position: absolute; z-index: 5; height: 30px; min-width: 38px; padding: 0 9px; border-radius: 999px; border: none; background: rgba(0,0,0,.55); color: #fff; font: 700 12px/30px system-ui, sans-serif; text-align: center; cursor: pointer; transition: opacity .3s; -webkit-tap-highlight-color: transparent; }
    .pp-speed:hover { background: rgba(0,0,0,.75); }
    .vbox > .pp-speed { left: 46px; top: 8px; height: 32px; line-height: 32px; }
    .lightbox-frame > .pp-speed, .vr-stage > .pp-speed { left: 60px; top: 12px; height: 40px; line-height: 40px; min-width: 46px; font-size: 14px; }
    .vr-stage.drawing > .pp-speed { display: none !important; }
    .media-feed-item > .pp-speed { left: 8px; top: 8px; }
    .pp-sound { position: absolute; z-index: 5; width: 32px; height: 32px; border-radius: 50%; border: none; padding: 0; background: rgba(0,0,0,.55); color: #fff; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: opacity .3s; -webkit-tap-highlight-color: transparent; }
    .pp-sound svg { width: 17px; height: 17px; display: block; pointer-events: none; }
    .pp-idle { opacity: 0 !important; pointer-events: none !important; }
    .pp-exp, .pp-rot { position: absolute; z-index: 5; width: 32px; height: 32px; border-radius: 50%; border: none; padding: 0; background: rgba(0,0,0,.55); color: #fff; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: opacity .3s; -webkit-tap-highlight-color: transparent; }
    .pp-exp:hover, .pp-rot:hover, .pp-sound:hover { background: rgba(0,0,0,.75); }
    .pp-exp svg, .pp-rot svg { width: 17px; height: 17px; display: block; pointer-events: none; }
    /* Expanded: the player over the whole screen (real fullscreen where the
       phone allows it), turns with the phone. */
    .pp-fs { position: fixed; inset: 0; z-index: 2147482000; background: #000; box-sizing: border-box; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); overscroll-behavior: contain; touch-action: none; }
    .pp-fs > video { display: block !important; position: static !important; width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important; margin: 0 !important; border-radius: 0 !important; object-fit: contain !important; background: #000 !important; transform: none !important; }
    .pp-fs > .pp-exp, .pp-fs > .pp-rot, .pp-fs > .pp-speed, .pp-fs > .pp-sound { width: 40px; height: 40px; }
    .pp-fs > .pp-speed { width: auto; min-width: 46px; height: 40px; line-height: 40px; font-size: 14px; }
    html.pp-fs-on, html.pp-fs-on body { overflow: hidden !important; }
    .pp-menu { position: fixed; z-index: 2147483000; display: flex; flex-direction: column; background: rgba(10,12,16,.96); border: 1px solid rgba(255,255,255,.2); border-radius: 10px; padding: 4px; box-shadow: 0 8px 24px rgba(0,0,0,.5); }
    .pp-menu button { background: none; border: 0; color: #fff; font: 600 14px/1.2 system-ui, sans-serif; padding: 8px 18px; text-align: left; border-radius: 6px; cursor: pointer; }
    .pp-menu button:hover, .pp-menu button.on { background: #009bff; }
    .pp-flash { position: absolute; width: 46px; height: 46px; border-radius: 50%; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; pointer-events: none; z-index: 4; filter: drop-shadow(0 0 6px rgba(255,255,255,.85)); animation: ppFlash .65s ease-out forwards; }
    .pp-flash svg { width: 20px; height: 20px; display: block; }
    @keyframes ppFlash { 0% { opacity: 0; transform: scale(.7); } 20% { opacity: 1; transform: scale(1); } 100% { opacity: 0; transform: scale(1.18); } }
    .pp-skip { position: absolute; z-index: 4; padding: 6px 12px; border-radius: 999px; background: rgba(0,0,0,.55); color: #fff; font: 800 13px/1.2 system-ui, sans-serif; pointer-events: none; white-space: nowrap; filter: drop-shadow(0 0 6px rgba(0,155,255,.7)); animation: ppSkip .7s ease-out forwards; }
    @keyframes ppSkip { 0% { opacity: 0; transform: scale(.8); } 20% { opacity: 1; transform: scale(1); } 100% { opacity: 0; } }
    .pp-2x { position: absolute; z-index: 5; padding: 5px 12px; border-radius: 999px; background: rgba(0,0,0,.6); color: #fff; font: 800 13px/1.2 system-ui, sans-serif; pointer-events: none; white-space: nowrap; }
    video[data-pra-player], .vbox > video, .lightbox-frame video, .vr-stage video { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
    video[data-pra-player] { touch-action: pan-y; cursor: pointer; }
    /* Chat: the sound, expand and speed buttons fade out with the bar. */
    .vbox > .v-sound, .vbox > .expand-video-btn, .lightbox-frame > .v-sound, .vr-stage > .v-sound { transition: opacity .3s; }
    :is(.vbox, .lightbox-frame, .vr-stage, .media-feed-item):has(> .vc.vc-hidden) > :is(.v-sound, .expand-video-btn, .pp-speed) { opacity: 0; pointer-events: none; }
  `;
  document.head.appendChild(style);

  const SOUND_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  const SOUND_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="m22 9-6 6M16 9l6 6"/></svg>';
  const EXPAND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  const COLLAPSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
  const ROTATE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 13A8.5 8.5 0 1 1 17.6 6.1L20.5 9"/><path d="M20.5 3.5V9H15"/><rect x="9.5" y="8.5" width="5" height="8" rx="1"/></svg>';
  const PLAY = '<svg viewBox="0 0 20 20"><path d="M6 3.5v13l11-6.5z" fill="#fff"/></svg>';
  const PAUSE = '<svg viewBox="0 0 20 20"><rect x="4.5" y="3.5" width="4" height="13" rx="1" fill="#fff"/><rect x="11.5" y="3.5" width="4" height="13" rx="1" fill="#fff"/></svg>';

  // Which videos: chat.html's own player (a .vc next to the video), or one
  // this file upgraded from native controls.
  const isChat = (v) => !!(v && v.parentElement && v.parentElement.querySelector(':scope > .vc'));
  const isPP = (v) => !!(v && v._pp);
  const managed = (v) => v && v.tagName === 'VIDEO' && !v.closest('#pra-feed') && (isPP(v) || isChat(v));
  const wantsUpgrade = (v) => v.tagName === 'VIDEO' && !v._pp && !v.hasAttribute('data-native') && !v.closest('#pra-feed') && !isChat(v) && (v.hasAttribute('controls') || v.hasAttribute('data-pra-player'));

  // ── Upgrade a native-controls video ──
  function upgrade(v) {
    if (!wantsUpgrade(v)) return;
    const host = v.parentElement;
    if (!host) return;
    v.removeAttribute('controls');
    v.setAttribute('data-pra-player', '');
    const startsMuted = !v.hasAttribute('data-sound');
    const sound = !v.hasAttribute('data-no-sound');
    if (startsMuted) { v.muted = true; v.defaultMuted = true; }
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const bar = document.createElement('div');
    bar.className = 'pp-bar';
    bar.innerHTML = '<div class="pp-track"><div class="pp-fill"></div><div class="pp-knob"></div><div class="pp-tip"></div></div>';
    const speed = document.createElement('button');
    speed.type = 'button'; speed.className = 'pp-speed'; speed.title = 'Playback speed';
    let snd = null;
    if (sound) { snd = document.createElement('button'); snd.type = 'button'; snd.className = 'pp-sound'; }
    const exp = document.createElement('button');
    exp.type = 'button'; exp.className = 'pp-exp'; exp.title = 'Full screen'; exp.innerHTML = EXPAND;
    v.after(bar, speed, ...(snd ? [snd] : []), exp);
    v._pp = { bar, speed, snd, sound, exp };
    bar._v = speed._v = exp._v = v; if (snd) snd._v = v;
    try { new ResizeObserver(() => place(v)).observe(v); } catch {}
    place(v); sync(v); syncSound(v); speedLabel(v);
  }
  function place(v) {
    const p = v._pp;
    if (!p) return;
    const W = v.offsetWidth, H = v.offsetHeight, L = v.offsetLeft, T = v.offsetTop;
    const off = !W || !H || getComputedStyle(v).display === 'none';
    [p.bar, p.speed, p.snd, p.exp, p.rot].forEach(el => { if (el) el.style.display = off ? 'none' : ''; });
    if (off) return;
    const big = !!p.fs, bs = big ? 40 : 32, pad = big ? 12 : 8;
    Object.assign(p.exp.style, { left: (L + W - pad - bs) + 'px', top: (T + pad) + 'px' });
    if (p.rot) Object.assign(p.rot.style, { left: (L + W - pad - bs * 2 - 8) + 'px', top: (T + pad) + 'px' });
    Object.assign(p.bar.style, { left: (L + pad) + 'px', top: (T + H - 28 - pad) + 'px', width: Math.max(0, W - pad * 2) + 'px' });
    const x0 = L + pad;
    if (p.snd) Object.assign(p.snd.style, { left: x0 + 'px', top: (T + pad) + 'px' });
    Object.assign(p.speed.style, { left: (p.snd ? x0 + bs + 6 : x0) + 'px', top: (T + pad) + 'px' });
    p.speed.style.display = W < 140 ? 'none' : '';
  }
  function sync(v) {
    const p = v._pp;
    if (!p || p.bar.classList.contains('dragging')) return;
    const f = v.duration ? Math.min(100, Math.max(0, v.currentTime / v.duration * 100)) : 0;
    p.bar.querySelector('.pp-fill').style.width = f + '%';
    p.bar.querySelector('.pp-knob').style.left = f + '%';
  }
  function syncSound(v) {
    const b = v._pp && v._pp.snd;
    if (!b) return;
    const m = v.muted || v.volume === 0;
    if (b.dataset.m !== String(m)) { b.dataset.m = String(m); b.innerHTML = m ? SOUND_OFF : SOUND_ON; }
    b.title = m ? 'Turn sound on' : 'Mute';
  }
  // Bar + buttons fade 2s into playback, come back on pause / touch / mouse.
  function overlays(v) { const p = v._pp; return p ? [p.bar, p.speed, p.snd, p.exp, p.rot].filter(Boolean) : []; }
  function show(v) {
    const p = v._pp;
    if (!p) return;
    overlays(v).forEach(el => el.classList.remove('pp-idle'));
    clearTimeout(p.hide);
    if (!v.paused && !v.ended) p.hide = setTimeout(() => {
      if (!v.paused && !p.bar.classList.contains('dragging') && !document.querySelector('.pp-menu')) overlays(v).forEach(el => el.classList.add('pp-idle'));
    }, 2000);
  }

  // ── Speed pill ──
  function pillOf(v) {
    if (v._pp) return v._pp.speed;
    const host = v.parentElement;
    let b = host && host.querySelector(':scope > .pp-speed');
    if (!b && host && isChat(v)) {
      b = document.createElement('button');
      b.type = 'button'; b.className = 'pp-speed'; b.title = 'Playback speed'; b._v = v;
      host.appendChild(b);
    }
    return b;
  }
  function speedLabel(v) { const b = pillOf(v); if (b) b.textContent = label(rateFor(v)); }
  function chatPill(v) {
    if (!isChat(v)) return;
    const b = pillOf(v);
    if (!b) return;
    // Small chat bubbles: shows with the sound button (once it plays).
    const big = !v.parentElement.classList.contains('vbox');
    const on = v.style.display !== 'none' && (big ? !!(v.currentSrc || v.getAttribute('src')) : (!v.paused || v.currentTime > 0.05));
    b.style.display = on ? '' : 'none';
    b.textContent = label(rateFor(v));
  }
  function closeMenu() { document.querySelectorAll('.pp-menu').forEach(m => m.remove()); }
  function openMenu(btn) {
    const v = btn._v;
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'pp-menu';
    for (const r of RATES) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label(r);
      if (r === rateFor(v)) b.className = 'on';
      b.addEventListener('click', (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        if (perVideo()) { v._praRate = r; applyRate(v, r); speedLabel(v); }
        else setEverywhere(r);
        closeMenu(); show(v);
      });
      menu.appendChild(b);
    }
    // Real fullscreen shows only the expanded layer, so the menu goes in it.
    (v._pp && v._pp.fs ? v._pp.fs.layer : document.body).appendChild(menu);
    const r = btn.getBoundingClientRect(), mh = menu.offsetHeight, mw = menu.offsetWidth;
    const below = r.bottom + 6 + mh <= innerHeight - 6;
    menu.style.top = Math.max(6, below ? r.bottom + 6 : r.top - 6 - mh) + 'px';
    menu.style.left = Math.max(6, Math.min(innerWidth - mw - 6, r.left)) + 'px';
  }
  function setEverywhere(r) {
    saveRate(r);
    document.querySelectorAll('video').forEach(v => { if (managed(v) && !v._pp2x) { applyRate(v, r); speedLabel(v); } });
  }

  // ── Flash / skip / 2x badges ──
  function boxOf(v) { return { L: v.offsetLeft, T: v.offsetTop, W: v.offsetWidth, H: v.offsetHeight }; }
  function badge(v, cls, html, where) {
    const host = v.parentElement;
    if (!host) return null;
    const { L, T, W, H } = boxOf(v);
    const el = document.createElement('div');
    el.className = cls; el.innerHTML = html;
    host.appendChild(el);
    const w = el.offsetWidth, h = el.offsetHeight;
    const x = where === 'left' ? L + W * 0.2 : where === 'right' ? L + W * 0.8 : L + W / 2;
    const y = where === 'top' ? T + 14 + h / 2 : T + H / 2;
    el.style.left = (x - w / 2) + 'px'; el.style.top = (y - h / 2) + 'px';
    return el;
  }
  function flash(v, playing) {
    v.parentElement && v.parentElement.querySelectorAll(':scope > .pp-flash').forEach(el => el.remove());
    const el = badge(v, 'pp-flash', playing ? PLAY : PAUSE, 'mid');
    if (el) setTimeout(() => el.remove(), 700);
  }
  function skip(v, secs) {
    const dur = v.duration || 0;
    if (!dur) return;
    v.currentTime = Math.min(Math.max(0, (v.currentTime || 0) + secs), Math.max(0, dur - 0.05));
    v.parentElement && v.parentElement.querySelectorAll(':scope > .pp-skip').forEach(el => el.remove());
    const el = badge(v, 'pp-skip', secs > 0 ? '5s &#9654;&#9654;' : '&#9664;&#9664; 5s', secs > 0 ? 'right' : 'left');
    if (el) setTimeout(() => el.remove(), 750);
    if (v._pp) { sync(v); show(v); }
  }
  function toggle(v) {
    const willPlay = v.paused;
    if (willPlay) v.play().catch(() => {}); else v.pause();
    flash(v, willPlay);
    show(v);
  }

  // ── Media events ──
  for (const ev of ['loadedmetadata', 'play', 'pause', 'ended', 'timeupdate', 'seeked', 'emptied', 'volumechange']) {
    document.addEventListener(ev, (e) => {
      const v = e.target;
      if (!v || v.tagName !== 'VIDEO') return;
      if (wantsUpgrade(v)) upgrade(v);
      if (!managed(v)) return;
      if (ev === 'loadedmetadata' || ev === 'play') { if (!v._pp2x) applyRate(v, rateFor(v)); }
      if (v._pp) {
        if (ev === 'volumechange' && !v._pp.sound && !v.muted) v.muted = true; // no sound here
        if (ev === 'loadedmetadata') place(v);
        if (ev === 'play' || ev === 'pause' || ev === 'ended') { place(v); show(v); }
        sync(v); syncSound(v);
      } else if (ev !== 'timeupdate') chatPill(v);
    }, true);
  }
  // The browser's own speed menu (where there still is one) is remembered too.
  document.addEventListener('ratechange', (e) => {
    const v = e.target;
    if (!managed(v) || settingRate.has(v) || v._pp2x || !RATES.includes(v.playbackRate)) return;
    if (perVideo()) { v._praRate = v.playbackRate; speedLabel(v); return; }
    if (v.playbackRate !== savedRate()) setEverywhere(v.playbackRate);
  }, true);

  // New videos (rendered later) get upgraded as they arrive.
  const scan = (root) => {
    if (!root || root.nodeType !== 1) return;
    if (root.tagName === 'VIDEO') upgrade(root);
    else root.querySelectorAll && root.querySelectorAll('video[controls], video[data-pra-player]').forEach(upgrade);
  };
  new MutationObserver((muts) => { for (const m of muts) { m.addedNodes.forEach(scan); if (m.type === 'attributes') upgrade(m.target); } })
    .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['controls'] });
  if (document.body) scan(document.body); else document.addEventListener('DOMContentLoaded', () => scan(document.body));
  addEventListener('resize', () => document.querySelectorAll('video[data-pra-player]').forEach(place));

  // ── Expand: the video over the whole screen with this same player. Real
  //    fullscreen where the phone allows it (Android, computers); on iPhone
  //    a black layer over everything. Turning the phone turns the video; the
  //    rotate button (where the phone lets a page lock it) flips it too.
  //    Collapse button / back button / Esc puts it back where it was. ──
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const canLock = () => !!(screen.orientation && screen.orientation.lock);
  const isLand = () => (screen.orientation && screen.orientation.type) ? screen.orientation.type.startsWith('landscape') : innerWidth > innerHeight;
  let fsV = null;
  function expand(v) {
    const p = v._pp;
    if (!p || p.fs) return;
    if (fsV) collapse(fsV);
    const ph = document.createElement('div');
    ph.className = 'pp-ph';
    ph.style.cssText = `width:${v.offsetWidth}px;height:${v.offsetHeight}px;max-width:100%;`;
    const layer = document.createElement('div');
    layer.className = 'pp-fs';
    v.before(ph);
    document.body.appendChild(layer);
    const wasPlaying = !v.paused;
    layer.append(v, ...overlays(v));
    if (wasPlaying && v.paused) v.play().catch(() => {});
    p.fs = { ph, layer };
    fsV = v;
    p.exp.innerHTML = COLLAPSE; p.exp.title = 'Exit full screen';
    document.documentElement.classList.add('pp-fs-on');
    const req = layer.requestFullscreen || layer.webkitRequestFullscreen;
    if (req) { try { const r = req.call(layer, { navigationUI: 'hide' }); if (r && r.catch) r.catch(() => {}); } catch {} }
    if (window.PRABack) try { PRABack.push('pp-fs', () => collapse(v, true)); } catch {}
    place(v); show(v);
    requestAnimationFrame(() => place(v));
  }
  function collapse(v, fromBack) {
    const p = v && v._pp;
    if (!p || !p.fs) return;
    const { ph, layer } = p.fs;
    p.fs = null;
    if (fsV === v) fsV = null;
    try { screen.orientation && screen.orientation.unlock && screen.orientation.unlock(); } catch {}
    if (fsEl()) { try { const r = (document.exitFullscreen || document.webkitExitFullscreen).call(document); if (r && r.catch) r.catch(() => {}); } catch {} }
    const wasPlaying = !v.paused;
    if (p.rot) p.rot.remove();
    ph.replaceWith(v);
    v.after(...overlays(v).filter(el => el !== p.rot));
    if (wasPlaying && v.paused) v.play().catch(() => {});
    layer.remove();
    p.exp.innerHTML = EXPAND; p.exp.title = 'Full screen';
    document.documentElement.classList.remove('pp-fs-on');
    if (!fromBack && window.PRABack) try { PRABack.closed('pp-fs'); } catch {}
    place(v); show(v);
    setTimeout(() => place(v), 300);
  }
  function rotate(v) {
    if (!canLock()) return;
    const want = isLand() ? 'portrait' : 'landscape';
    try { const r = screen.orientation.lock(want); if (r && r.catch) r.catch(() => {}); } catch {}
    show(v);
  }
  // Left real fullscreen some other way (Android back gesture, Esc): put it back.
  const onFsChange = () => {
    const f = fsV && fsV._pp.fs;
    if (!f) return;
    if (fsEl()) f.real = true;
    else if (f.real) collapse(fsV);
  };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fsV && !fsEl()) collapse(fsV); });
  addEventListener('orientationchange', () => { if (fsV) setTimeout(() => place(fsV), 250); });

  // ── Buttons (speed, sound, expand, rotate) ──
  document.addEventListener('click', (e) => {
    const sp = e.target.closest && e.target.closest('.pp-speed');
    if (sp) {
      e.preventDefault(); e.stopPropagation();
      if (document.querySelector('.pp-menu')) closeMenu(); else openMenu(sp);
      return;
    }
    const ex = e.target.closest && e.target.closest('.pp-exp, .pp-rot');
    if (ex) {
      e.preventDefault(); e.stopPropagation();
      const v = ex._v;
      if (ex.classList.contains('pp-rot')) rotate(v);
      else if (v._pp.fs) collapse(v); else expand(v);
      return;
    }
    const sd = e.target.closest && e.target.closest('.pp-sound');
    if (sd) {
      e.preventDefault(); e.stopPropagation();
      const v = sd._v;
      v.muted = !v.muted;
      if (!v.muted && v.volume === 0) v.volume = 1;
      // One video heard at a time (the last one keeps playing just off screen).
      if (!v.muted) document.querySelectorAll('video[data-pra-player]').forEach(o => { if (o !== v) o.muted = true; });
      if (!v.muted && v.paused) v.play().catch(() => {});
      syncSound(v); show(v);
      return;
    }
    if (!(e.target.closest && e.target.closest('.pp-menu'))) closeMenu();
  }, true);
  document.addEventListener('pointerdown', (e) => { if (e.target.closest && e.target.closest('.pp-speed, .pp-sound, .pp-exp, .pp-rot, .pp-menu')) e.stopPropagation(); }, true);

  // ── Bar drag (upgraded videos) ──
  let drag = null;
  const dragTo = (x) => {
    const r = drag.track.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (x - r.left) / r.width));
    const v = drag.v, dur = v.duration || 0;
    drag.bar.querySelector('.pp-fill').style.width = f * 100 + '%';
    drag.bar.querySelector('.pp-knob').style.left = f * 100 + '%';
    const tip = drag.bar.querySelector('.pp-tip');
    tip.textContent = `${fmt(f * dur)} / ${fmt(dur)}`;
    tip.style.left = f * 100 + '%';
    if (dur) seekTo(v, f * dur);
  };
  // pp-scrub: where the finger is right now (the picture catches up seek by
  // seek), so anything tied to the time -- the notes list -- can follow live.
  function seekTo(v, t) { v._ppSeek = t; if (!v.seeking) v.currentTime = t; try { v.dispatchEvent(new CustomEvent('pp-scrub', { detail: t, bubbles: true })); } catch {} }
  document.addEventListener('seeked', (e) => {
    const v = e.target;
    if (!v || v._ppSeek == null) return;
    if (Math.abs(v.currentTime - v._ppSeek) > 0.04) v.currentTime = v._ppSeek; else v._ppSeek = null;
  }, true);
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  document.addEventListener('pointerdown', (e) => {
    const track = e.target.closest && e.target.closest('.pp-track');
    if (!track) return;
    const bar = track.closest('.pp-bar'), v = bar._v;
    e.preventDefault(); e.stopPropagation();
    drag = { track, bar, v, id: e.pointerId };
    bar.classList.add('dragging');
    show(v);
    try { track.setPointerCapture(e.pointerId); } catch {}
    dragTo(e.clientX);
  }, true);
  document.addEventListener('pointermove', (e) => { if (drag && e.pointerId === drag.id) { e.preventDefault(); dragTo(e.clientX); } }, true);
  const endDrag = (e) => { if (drag && e.pointerId === drag.id) { drag.bar.classList.remove('dragging'); const v = drag.v; drag = null; sync(v); show(v); } };
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('.pp-bar')) e.stopPropagation(); }, true);

  // ── Gestures on the picture: slide-scrub (upgraded videos), hold right
  //    = 2x, double-tap sides = 5s. ──
  let press = null; // { v, id, x0, y0, moved, timer, side, type }
  // In the chat thread and its expanded view a finger held on a video means (Lee 2026-12-19):
  // paused = the message toolbar;
  // playing, autoplay included = 2x speed (left side = rewind).
  const inThread = (v) => !!v.closest('#threadBody');
  const inExpanded = (v) => v.id === 'videoReplyPlayer';
  const holdIsMenu = (v) => (inThread(v) || inExpanded(v)) && (v.paused || v.ended);
  // A paused video can have a drawing laid over it; a hold there counts too.
  const underDrawing = (t) => t && t.classList && t.classList.contains('vn-overlay') ? t.parentElement.querySelector(':scope > video') : null;
  const sideOf = (v, x) => { const r = v.getBoundingClientRect(); const f = (x - r.left) / (r.width || 1); return f < 0.34 ? 'left' : f > 0.66 ? 'right' : 'mid'; };
  window.addEventListener('pointerdown', (e) => {
    if (press) clearTimeout(press.timer); // a second finger (pinch) ends the hold
    const under = underDrawing(e.target);
    if (under && (e.pointerType === 'mouse' || !holdIsMenu(under))) return;
    const v = under || e.target;
    if (!managed(v) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const stage = v.closest('.vr-stage');
    if (stage && stage.classList.contains('drawing')) return;
    if (v._pp) show(v);
    const r = v.getBoundingClientRect();
    const f = (e.clientX - r.left) / (r.width || 1);
    press = { v, id: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, type: e.pointerType, t0: v.currentTime || 0, scrub: false, wasPlaying: !v.paused };
    if (e.pointerType !== 'mouse' && holdIsMenu(v)) {
      // chat.html's own long-press opens the toolbar; the tap that ends the
      // hold must not start the video underneath it.
      press.menu = true;
      if (!e.isPrimary) return;
      const el = e.target, x = e.clientX, y = e.clientY;
      press.timer = setTimeout(() => {
        if (!press || press.v !== v || press.moved) return;
        press.menuHeld = true; v._ppSwallow = true;
        // The expanded view opens its toolbar from a contextmenu event, which
        // an iPhone never sends on a long press.
        if (inExpanded(v)) el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      }, 420);
    } else if (f > 0.5 || (f >= 0.34 && (inThread(v) || inExpanded(v)) && !v.paused)) press.timer = setTimeout(() => start2x(v), 420);
    else if (f < 0.34) press.timer = setTimeout(() => startRew(v), 420);
  }, true);
  function start2x(v) {
    if (!press || press.v !== v || press.moved) return;
    v._pp2x = { wasPaused: v.paused };
    applyRate(v, 2);
    if (v.paused) v.play().catch(() => {});
    v._pp2xBadge = badge(v, 'pp-2x', '2x &#9654;&#9654;', 'top');
    v._ppSwallow = true;
    try { navigator.vibrate && navigator.vibrate(10); } catch {}
  }
  // Rewind: browsers can't play backwards, so step the picture back 0.1s
  // every 50ms (= 2x speed in reverse) while paused.
  function startRew(v) {
    if (!press || press.v !== v || press.moved) return;
    v._pp2x = { wasPaused: v.paused, rew: true };
    v.pause();
    v._pp2x.timer = setInterval(() => {
      const t = Math.max(0, (v._ppSeek != null && v.seeking ? v._ppSeek : v.currentTime) - 0.1);
      seekTo(v, t);
      if (t <= 0) clearInterval(v._pp2x && v._pp2x.timer);
    }, 50);
    v._pp2xBadge = badge(v, 'pp-2x', '&#9664;&#9664; 2x', 'top');
    v._ppSwallow = true;
    try { navigator.vibrate && navigator.vibrate(10); } catch {}
  }
  function end2x(v) {
    if (!v._pp2x) return;
    const was = v._pp2x; v._pp2x = null;
    if (was.rew) {
      clearInterval(was.timer);
      if (!was.wasPaused) v.play().catch(() => {});
      if (v._pp2xBadge) { v._pp2xBadge.remove(); v._pp2xBadge = null; }
      setTimeout(() => { v._ppSwallow = false; }, 450);
      return;
    }
    applyRate(v, rateFor(v));
    if (was.wasPaused) v.pause();
    if (v._pp2xBadge) { v._pp2xBadge.remove(); v._pp2xBadge = null; }
    setTimeout(() => { v._ppSwallow = false; }, 450);
  }
  window.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x0, dy = e.clientY - press.y0;
    if (!press.moved && Math.hypot(dx, dy) > 10) { press.moved = true; clearTimeout(press.timer); }
    // Slide sideways on an upgraded video = scrub (whole width = whole clip).
    // Not on the protocol Flow canvas, where a drag pans the canvas.
    const v = press.v;
    if (!v._pp || v._pp2x || v.closest('#protocolCanvas')) return;
    if (!press.scrub) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
      press.scrub = true;
      try { v.setPointerCapture(e.pointerId); } catch {}
      if (press.wasPlaying) v.pause();
      v._pp.bar.classList.add('dragging');
      show(v);
    }
    e.preventDefault();
    const dur = v.duration || 0;
    if (!dur) return;
    const w = v.getBoundingClientRect().width || 1;
    const t = Math.min(dur, Math.max(0, press.t0 + dx / w * dur));
    seekTo(v, t);
    const f = t / dur, bar = v._pp.bar;
    bar.querySelector('.pp-fill').style.width = f * 100 + '%';
    bar.querySelector('.pp-knob').style.left = f * 100 + '%';
    const tip = bar.querySelector('.pp-tip'); tip.textContent = `${fmt(t)} / ${fmt(dur)}`; tip.style.left = f * 100 + '%';
  }, true);
  const endPress = (e) => {
    if (!press || e.pointerId !== press.id) return;
    const p = press; press = null;
    clearTimeout(p.timer);
    if (p.v._pp2x) end2x(p.v);
    if (p.menuHeld) setTimeout(() => { p.v._ppSwallow = false; }, 450);
    if (p.scrub) {
      p.v._ppSwallow = true; setTimeout(() => { p.v._ppSwallow = false; }, 400);
      p.v._pp.bar.classList.remove('dragging');
      if (p.wasPlaying) p.v.play().catch(() => {});
      show(p.v);
    }
    lastUp = { v: p.v, moved: p.moved, t: Date.now() };
  };
  let lastUp = null;
  // While a 2x / rewind hold runs, a moving finger must not scroll the page:
  // the browser would cancel the press (pointercancel) and end the hold.
  window.addEventListener('touchmove', (e) => { if (press && press.v._pp2x) e.preventDefault(); }, { passive: false, capture: true });
  window.addEventListener('pointerup', endPress, true);
  window.addEventListener('pointercancel', endPress, true);
  // A hold on a playing video is the 2x hold, not the phone's menu or the
  // chat's message menu. (A hold on a paused chat video IS the message menu.)
  window.addEventListener('contextmenu', (e) => {
    const v = e.target;
    if (!managed(v)) return;
    if (press && press.v === v && press.menu) return;
    if (v._pp2x || (press && press.v === v && press.type !== 'mouse')) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  window.addEventListener('touchstart', (e) => {
    const v = e.target;
    if (!managed(v) || e.touches.length !== 1 || !inThread(v)) return;
    if (!holdIsMenu(v)) e.stopPropagation(); // playing: the hold is 2x / rewind, never the chat's long-press menu
  }, { capture: true, passive: true });

  // Taps: middle = play/pause right away; sides wait a moment for a second
  // tap (= 5s back / forward; keep tapping to keep skipping).
  window.addEventListener('click', (e) => {
    const v = e.target, held = underDrawing(v);
    if (held && held._ppSwallow) { held._ppSwallow = false; e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (!managed(v) || e._ppPass) return;
    if (v._ppSwallow) { v._ppSwallow = false; e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (lastUp && lastUp.v === v && lastUp.moved && Date.now() - lastUp.t < 500) return; // a slide, not a tap
    if (window._vrSwallowClick) return;
    const stage = v.closest('.vr-stage');
    if (stage && stage.classList.contains('drawing')) return;
    const side = sideOf(v, e.clientX), now = Date.now();
    const last = v._ppTap;
    if (side !== 'mid' && last && last.side === side && now - last.t < 320) {
      e.preventDefault(); e.stopImmediatePropagation();
      clearTimeout(v._ppTapTimer);
      v._ppTap = { t: now, side, skipping: true };
      skip(v, side === 'right' ? 5 : -5);
      return;
    }
    if (side === 'mid') {
      v._ppTap = null;
      if (v._pp) { e.preventDefault(); e.stopImmediatePropagation(); toggle(v); }
      return; // chat videos: chat.html's own tap handler
    }
    e.preventDefault(); e.stopImmediatePropagation();
    v._ppTap = { t: now, side };
    const cx = e.clientX, cy = e.clientY;
    clearTimeout(v._ppTapTimer);
    v._ppTapTimer = setTimeout(() => {
      v._ppTap = null;
      if (v._pp) return toggle(v);
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: cx, clientY: cy });
      ev._ppPass = true;
      v.dispatchEvent(ev);
    }, 280);
  }, true);
  // Mouse over an upgraded video brings its controls back.
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const v = e.target && e.target.tagName === 'VIDEO' ? e.target : null;
    if (v && v._pp && v._pp.bar.classList.contains('pp-idle')) show(v);
  }, true);
})();
